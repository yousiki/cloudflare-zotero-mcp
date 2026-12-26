import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { assertWritable, type ZoteroMcpContext } from '../context.js';
import { AttachmentError } from '../core/attachment/read.js';
import { openRemotePdf } from '../core/attachment/remote.js';
import { buildRenamedFilename } from '../core/attachment/rename.js';
import { formatItemList } from '../core/format/items.js';
import { detectIdentifier } from '../core/sources/identifiers.js';
import { type ResolvedReference, resolveReference } from '../core/sources/metadata.js';
import type { ZoteroItem } from '../core/zotero/types.js';
import { assertNoFailures, objectKey, summarizeWrite, tagSchema, textResult } from './common.js';

export function registerImportTools(server: McpServer, context: ZoteroMcpContext): void {
  server.registerTool(
    'zotero_import_reference',
    {
      title: 'Import a reference by DOI, arXiv id or ISBN',
      description:
        'Resolve an identifier to full metadata (CrossRef, arXiv or Open Library), create the item, and optionally attach an openly available PDF to WebDAV. Checks for an existing copy first.',
      inputSchema: z.object({
        identifier: z.string().describe('A DOI, arXiv id, ISBN, doi.org URL or arxiv.org URL.'),
        collections: z.array(objectKey).optional(),
        tags: z.array(tagSchema).optional(),
        attachPdf: z
          .boolean()
          .default(true)
          .describe('Download and attach an open-access PDF when one is found.'),
        pdfUrl: z.url().optional().describe('Explicit PDF URL, overriding automatic discovery.'),
        allowDuplicate: z
          .boolean()
          .default(false)
          .describe('Import even when a matching item already exists.'),
      }),
      outputSchema: z.object({
        itemKey: z.string().optional(),
        existingKeys: z.array(z.string()),
        attachmentKey: z.string().nullable(),
        attachmentWarning: z.string().optional(),
        source: z.string(),
        title: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ identifier, collections, tags, attachPdf, pdfUrl, allowDuplicate }) => {
      assertWritable(context);

      const detected = detectIdentifier(identifier);
      if (!detected) {
        throw new Error(
          'Provide a DOI, arXiv id or ISBN. Create the item manually with zotero_create_items if it has no identifier.',
        );
      }

      const reference = await resolveReference(detected, {
        contactEmail: context.contactEmail,
      }).catch(() => {
        throw new Error('Could not resolve the reference. Check its identifier and try again.');
      });
      const existing = await findExisting(context, reference);

      if (existing.length > 0 && !allowDuplicate) {
        return textResult(
          [
            `${reference.title}`,
            '',
            `This is already in the library (${detected.kind}: ${detected.value}):`,
            formatItemList(existing),
            '',
            'Pass allowDuplicate=true to import anyway.',
          ].join('\n'),
          {
            existingKeys: existing.map((item) => item.key),
            attachmentKey: null,
            source: reference.source,
            title: reference.title,
          },
        );
      }

      const template = await context.zotero.getTemplate(reference.itemType);
      const payload: Record<string, unknown> = {
        ...template,
        itemType: reference.itemType,
        title: reference.title,
        creators: reference.creators,
        tags: tags ?? [],
        collections: collections ?? [],
      };
      for (const [field, value] of Object.entries(reference.fields)) {
        if (field in template || field === 'extra') payload[field] = value;
      }

      const response = await context.zotero.writeObjects('items', [payload]);
      const summary = summarizeWrite(response);
      assertNoFailures(summary.failures, 'creating the imported item');
      const itemKey = summary.created[0] as string;

      const lines = [
        `Imported "${reference.title}" as ${itemKey} (${reference.itemType}, via ${reference.source})`,
      ];

      let attachmentKey: string | null = null;
      let attachmentWarning: string | undefined;
      const candidatePdf = pdfUrl ?? reference.pdfUrl;
      if (attachPdf && candidatePdf) {
        try {
          attachmentKey = await attachPdfFrom(context, itemKey, candidatePdf);
          lines.push(`Attached PDF as ${attachmentKey}`);
        } catch (error) {
          attachmentWarning =
            error instanceof AttachmentError
              ? error.message
              : 'Could not attach the PDF. Check the source and existing attachments before retrying.';
          lines.push(attachmentWarning);
        }
      } else if (attachPdf) {
        lines.push('No open-access PDF was found. Supply pdfUrl if you have one.');
      }

      return textResult(lines.join('\n'), {
        itemKey,
        existingKeys: existing.map((item) => item.key),
        attachmentKey,
        attachmentWarning,
        source: reference.source,
        title: reference.title,
      });
    },
  );
}

async function findExisting(
  context: ZoteroMcpContext,
  reference: ResolvedReference,
): Promise<ZoteroItem[]> {
  const needle = reference.fields.DOI ?? reference.fields.ISBN ?? reference.fields.archiveID;
  if (!needle) return [];
  const page = await context.zotero.getItems({ q: needle, qmode: 'everything' }, 10);
  const normalized = needle.toLowerCase();
  return page.items.filter((item) =>
    [item.data.DOI, item.data.ISBN, item.data.archiveID, item.data.extra]
      .filter(Boolean)
      .some((value) => String(value).toLowerCase().includes(normalized)),
  );
}

async function attachPdfFrom(
  context: ZoteroMcpContext,
  parentItemKey: string,
  url: string,
): Promise<string> {
  if (!context.webdav) throw new AttachmentError('WebDAV is not configured.');

  // Name it through the same template the rename tool uses, reading the parent
  // back for Zotero's own `creatorSummary`. Hand-rolling the name here produced
  // files that `zotero_rename_attachments` then wanted to rename immediately:
  // no "et al.", no character sanitising, and a byte cap that could eat ".pdf".
  const parent = await context.zotero.getItem(parentItemKey);
  const filename = buildRenamedFilename(parent.data, 'attachment.pdf', undefined, {
    creatorSummary: parent.meta?.creatorSummary,
  });
  const remote = await openRemotePdf(url);
  const result = await context.writer.createFromStream({
    parentItemKey,
    filename,
    contentType: 'application/pdf',
    body: remote.stream,
    byteLength: remote.byteLength,
    title: 'Full Text PDF',
  });
  return result.attachmentKey;
}
