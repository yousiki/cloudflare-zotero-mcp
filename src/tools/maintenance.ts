import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { assertWritable, type ZoteroMcpContext } from '../context.js';
import { yearOf } from '../core/format/items.js';
import { normalizeDoi } from '../core/sources/identifiers.js';
import { ZoteroApiError } from '../core/zotero/client.js';
import type { ZoteroItem } from '../core/zotero/types.js';
import { syncSemanticIndex } from '../jobs/index-sync.js';
import { objectKey, textResult } from './common.js';

/** Child types that follow an item when duplicates are merged. */
const CHILD_TYPES = new Set(['attachment', 'note']);

const mergeReportSchema = z.object({
  reason: z.string(),
  keys: z.array(z.string()),
  titles: z.array(z.string()),
  merged: z.boolean(),
  status: z.enum(['preview', 'skipped', 'merged', 'failed', 'unattempted']),
  movedChildren: z.array(z.string()),
  masterUpdated: z.boolean(),
  trashed: z.array(z.string()),
  failedKey: z.string().optional(),
  unattempted: z.array(z.string()),
  detail: z.string().optional(),
});
type MergeReport = z.infer<typeof mergeReportSchema>;

export function registerMaintenanceTools(server: McpServer, context: ZoteroMcpContext): void {
  server.registerTool(
    'zotero_reindex',
    {
      title: 'Rebuild the semantic search index',
      description:
        'Bring the index behind zotero_semantic_search in step with the library. Runs incrementally; pass full=true to re-submit everything. A scheduled job does this every six hours, so this is for the first run or after a reset. Indexing is asynchronous: complete=true means every change was submitted, and backlog is what is still being processed.',
      inputSchema: z.object({
        full: z
          .boolean()
          .default(false)
          .describe('Ignore the cursor and re-submit the whole library.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(2000)
          .optional()
          .describe('Cap on items submitted in this call. Anything left over is queued.'),
      }),
      outputSchema: z.object({
        submitted: z.number().describe('Items sent to the index in this run.'),
        removed: z.number(),
        remaining: z.number().describe('Changed items left for the next run.'),
        backlog: z
          .number()
          .nullable()
          .describe(
            'Items accepted but not yet searchable. Null means this could not be determined — not the same as zero.',
          ),
        failed: z.number().nullable().describe('Items the index rejected. Null when unknown.'),
        complete: z.boolean().describe('Every change submitted — not the same as indexed.'),
        warning: z
          .string()
          .nullable()
          .describe(
            'A configuration problem this run could not fix, or null. A sync can finish cleanly and still be writing into a misconfigured index.',
          ),
        message: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async ({ full, limit }) => {
      assertWritable(context);
      const report = await syncSemanticIndex({
        zotero: context.zotero,
        index: context.semantic,
        store: context.store,
        full,
        limit,
      }).catch(() => {
        throw new Error('Index sync failed. Check the configured services before resuming.');
      });
      return textResult(
        [
          report.message,
          `- submitted: ${report.submitted}`,
          `- removed: ${report.removed}`,
          `- still queued locally: ${report.remaining}`,
          `- indexing backlog: ${report.backlog ?? 'unknown'}`,
          report.failed === null || report.failed > 0
            ? `- failed to index: ${report.failed ?? 'unknown'}`
            : '',
          report.complete ? '' : '- call again to continue',
          report.warning ? `\n> ${report.warning}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
        {
          submitted: report.submitted,
          removed: report.removed,
          remaining: report.remaining,
          backlog: report.backlog,
          failed: report.failed,
          complete: report.complete,
          warning: report.warning,
          message: report.message,
        },
      );
    },
  );

  server.registerTool(
    'zotero_find_duplicates',
    {
      title: 'Find and merge duplicate items',
      description:
        'Group items that share a DOI, ISBN or title+year. With merge=true the richest copy is kept, children and collections move onto it, and the others go to the trash. Groups that fail preflight are skipped. A write failure stops the batch. Check each group status.',
      inputSchema: z.object({
        collectionKey: objectKey.optional().describe('Restrict the scan to one collection.'),
        itemType: z.string().optional().describe('Restrict the scan to one item type.'),
        scanLimit: z
          .number()
          .int()
          .min(10)
          .max(2000)
          .default(500)
          .describe('How many items to examine.'),
        merge: z.boolean().default(false),
        mergeKeys: z
          .array(objectKey)
          .max(20)
          .optional()
          .describe('Merge only these keys, treating the first as the item to keep.'),
      }),
      outputSchema: z.object({
        scanned: z.number(),
        groups: z.array(mergeReportSchema),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async ({ collectionKey, itemType, scanLimit, merge, mergeKeys }) => {
      if (merge || mergeKeys) assertWritable(context);

      if (mergeKeys) {
        const keys = [...new Set(mergeKeys)];
        if (keys.length < 2) throw new Error('Choose at least two distinct items to merge.');
        const items = await Promise.all(keys.map((key) => context.zotero.getItem(key)));
        return processGroups(context, [{ reason: 'explicit', items }], items.length, true);
      }

      const page = collectionKey
        ? await context.zotero.getCollectionItems(collectionKey, { itemType }, scanLimit, true)
        : await context.zotero.getTopItems({ itemType }, scanLimit);

      const candidates = page.items.filter(
        (item) => !CHILD_TYPES.has(String(item.data.itemType)) && !item.data.deleted,
      );
      return processGroups(context, groupDuplicates(candidates), candidates.length, merge);
    },
  );
}

async function processGroups(
  context: ZoteroMcpContext,
  groups: DuplicateGroup[],
  scanned: number,
  merge: boolean,
) {
  const reports: MergeReport[] = [];
  const plans: { plan: MergePlan; report: MergeReport }[] = [];
  for (const group of groups) {
    const items = group.reason === 'explicit' ? group.items : [...group.items].sort(byRichness);
    const [master, ...duplicates] = items as [ZoteroItem, ...ZoteroItem[]];
    const report: MergeReport = {
      reason: group.reason,
      keys: items.map((i) => i.key),
      titles: items.map((i) => String(i.data.title ?? '')),
      merged: false,
      status: merge ? 'unattempted' : 'preview',
      movedChildren: [],
      masterUpdated: false,
      trashed: [],
      unattempted: [],
    };
    reports.push(report);
    if (!merge) continue;
    try {
      const plan = await planMerge(context, master, duplicates);
      report.unattempted = [...plan.children, master, ...duplicates].map((item) => item.key);
      plans.push({ plan, report });
    } catch (error) {
      report.status = 'skipped';
      report.detail =
        error instanceof MergeCheckError
          ? error.message
          : 'Could not verify the group. Check the library before continuing.';
    }
  }
  // A group that fails preflight has made no changes. After a write fails,
  // stop the batch and keep the remaining plans explicitly unattempted.
  let failed = false;
  for (const { plan, report } of plans) {
    try {
      await mergeGroup(context, plan, report);
      report.status = 'merged';
      report.merged = true;
    } catch (error) {
      report.status = 'failed';
      report.failedKey = report.unattempted.shift();
      report.detail =
        error instanceof ZoteroApiError || error instanceof MergeCheckError
          ? error.message
          : 'Operation unconfirmed. Check the item before continuing.';
      failed = true;
      break;
    }
  }
  const lines = [
    reports.length
      ? `Scanned ${scanned} items and found ${reports.length} duplicate group(s).`
      : `Scanned ${scanned} items; no duplicates found.`,
  ];
  for (const r of reports) {
    lines.push(
      `- ${r.status} (${r.reason}) ${r.titles[0]} — keep ${r.keys[0]}, duplicates ${r.keys.slice(1).join(', ')}`,
    );
    if (r.movedChildren.length) lines.push(`  moved children: ${r.movedChildren.join(', ')}`);
    if (r.masterUpdated) lines.push(`  updated: ${r.keys[0]}`);
    if (r.trashed.length) lines.push(`  trashed: ${r.trashed.join(', ')}`);
    if (r.failedKey) lines.push(`  failed or unconfirmed: ${r.failedKey}`);
    if (r.unattempted.length) lines.push(`  not attempted: ${r.unattempted.join(', ')}`);
    if (r.detail) lines.push(`  ${r.detail}`);
  }
  if (!merge && reports.length)
    lines.push('Re-run with merge=true to apply, or pass mergeKeys to merge one group.');
  const result = textResult(lines.join('\n'), { scanned, groups: reports });
  return failed || (merge && reports.length > 0 && !plans.length)
    ? { ...result, isError: true }
    : result;
}

class MergeCheckError extends Error {}

interface DuplicateGroup {
  reason: string;
  items: ZoteroItem[];
}

export function groupDuplicates(items: ZoteroItem[]): DuplicateGroup[] {
  const buckets = new Map<string, { reason: string; items: ZoteroItem[] }>();

  for (const item of items) {
    for (const [reason, value] of fingerprints(item)) {
      const bucketKey = `${reason}:${value}`;
      const bucket = buckets.get(bucketKey) ?? { reason, items: [] };
      bucket.items.push(item);
      buckets.set(bucketKey, bucket);
      // One fingerprint is enough; DOI beats title, so stop at the strongest.
      break;
    }
  }

  return [...buckets.values()].filter((bucket) => bucket.items.length > 1);
}

/** Strongest signal first, so a DOI match never degrades into a title match. */
function fingerprints(item: ZoteroItem): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const doi = item.data.DOI ? normalizeDoi(String(item.data.DOI)) : '';
  if (doi) out.push(['DOI', doi]);

  const isbn = String(item.data.ISBN ?? '').replace(/[\s-]/g, '');
  if (isbn) out.push(['ISBN', isbn]);

  const title = normalizeTitle(String(item.data.title ?? ''));
  if (title.length >= 12) out.push(['title+year', `${title}|${yearOf(item.data)}`]);

  return out;
}

function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** The copy with the most filled fields and children is the one worth keeping. */
function byRichness(a: ZoteroItem, b: ZoteroItem): number {
  const score = (item: ZoteroItem): number =>
    Object.values(item.data).filter(
      (value) => value !== '' && value !== null && value !== undefined,
    ).length +
    (item.meta?.numChildren ?? 0) * 3;
  const difference = score(b) - score(a);
  if (difference !== 0) return difference;
  // Tie-break on age so the result is stable across runs.
  return String(a.data.dateAdded ?? '').localeCompare(String(b.data.dateAdded ?? ''));
}

interface MergePlan {
  master: ZoteroItem;
  duplicates: ZoteroItem[];
  children: ZoteroItem[];
}

async function planMerge(
  context: ZoteroMcpContext,
  master: ZoteroItem,
  duplicates: ZoteroItem[],
): Promise<MergePlan> {
  assertWritable(context);
  const items = [master, ...duplicates];
  const seen = new Set(items.map((item) => item.key));
  if (
    !duplicates.length ||
    seen.size !== items.length ||
    items.some(
      (item) =>
        item.data.deleted ||
        item.data.parentItem ||
        CHILD_TYPES.has(item.data.itemType) ||
        item.data.itemType === 'annotation' ||
        item.library.type !== master.library.type ||
        item.library.id !== master.library.id,
    )
  ) {
    throw new MergeCheckError('Merge distinct top-level library items only.');
  }
  const children: ZoteroItem[] = [];
  for (const duplicate of duplicates) {
    const listed = await context.zotero.getCompleteChildren(duplicate.key).catch(() => {
      throw new MergeCheckError(
        `Cannot verify every child of ${duplicate.key} in one page. Check the library or merge in Zotero.`,
      );
    });
    if (listed.some((child) => child.data.deleted))
      throw new MergeCheckError(`${duplicate.key} has children in the trash. Merge in Zotero.`);
    if (duplicate.meta?.numChildren !== undefined && duplicate.meta.numChildren !== listed.length) {
      throw new MergeCheckError(
        `Child count changed for ${duplicate.key}. Check the library before merging.`,
      );
    }
    for (const child of listed) {
      if (
        seen.has(child.key) ||
        child.data.parentItem !== duplicate.key ||
        !CHILD_TYPES.has(child.data.itemType)
      ) {
        throw new MergeCheckError(
          `Cannot safely transfer every child of ${duplicate.key}. Merge in Zotero instead.`,
        );
      }
      seen.add(child.key);
      children.push(child);
    }
  }
  return { master, duplicates, children };
}

async function mergeGroup(
  context: ZoteroMcpContext,
  { master, duplicates, children }: MergePlan,
  report: MergeReport,
): Promise<void> {
  assertWritable(context);
  const prefix = await context.zotero.prefix();
  const tags = new Map((master.data.tags ?? []).map((tag) => [tag.tag, tag]));
  const collections = new Set(master.data.collections ?? []);
  const replaces = new Set(toArray(master.data.relations?.['dc:replaces']));

  for (const duplicate of duplicates) {
    for (const tag of duplicate.data.tags ?? []) tags.set(tag.tag, tag);
    for (const collection of duplicate.data.collections ?? []) collections.add(collection);
    replaces.add(`http://zotero.org${prefix}/items/${duplicate.key}`);
  }

  for (const child of children) {
    await context.zotero.patchItem(child.key, { parentItem: master.key }, child.version);
    report.movedChildren.push(child.key);
    report.unattempted.shift();
  }

  await context.zotero.patchItem(
    master.key,
    {
      tags: [...tags.values()],
      collections: [...collections],
      relations: { ...(master.data.relations ?? {}), 'dc:replaces': [...replaces] },
    },
    master.version,
  );
  report.masterUpdated = true;
  report.unattempted.shift();

  for (const duplicate of duplicates) {
    if ((await context.zotero.getCompleteChildren(duplicate.key)).length) {
      throw new MergeCheckError(
        'Children remain after transfer. Check the library before continuing.',
      );
    }
    await context.zotero.patchItem(duplicate.key, { deleted: 1 }, duplicate.version);
    report.trashed.push(duplicate.key);
    report.unattempted.shift();
  }
}

function toArray(value: string | string[] | undefined): string[] {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}
