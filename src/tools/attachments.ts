import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { assertWritable, type ZoteroMcpContext } from '../context.js';
import { AttachmentError, guessContentType } from '../core/attachment/read.js';
import { MAX_REMOTE_FILE_BYTES, openRemoteFile } from '../core/attachment/remote.js';
import { DEFAULT_RENAME_TEMPLATE } from '../core/attachment/rename.js';
import type { AttachmentWriteResult } from '../core/attachment/write.js';
import { base64Decode } from '../core/http.js';
import { ArchiveWriteError, WebDavError } from '../core/webdav/client.js';
import { AttachmentZipError, MAX_REWRITE_ZIP_BYTES } from '../core/webdav/zip.js';
import type { ZoteroItem } from '../core/zotero/types.js';
import { objectKey, tagSchema, textResult } from './common.js';

// A 4 MiB MCP request includes both the base64 and the JSON envelope.
const MAX_UPLOAD_BYTES = 3 * 1024 * 1024;

export function registerAttachmentTools(server: McpServer, context: ZoteroMcpContext): void {
  registerRead(server, context);
  registerIndex(server, context);
  registerPut(server, context);
  registerDelete(server, context);
  registerRename(server, context);
}

/* -------------------------------------------------------------------------- */

function registerRead(server: McpServer, context: ZoteroMcpContext): void {
  server.registerTool(
    'zotero_read_attachment',
    {
      title: 'Read an attachment',
      description:
        "Read the text of a PDF (or text) attachment. Accepts a parent item key and picks its PDF automatically. Whole-document reads use Zotero's own full-text index when available; page ranges always read the file from WebDAV. To update the full-text index, call zotero_index_attachment separately.",
      inputSchema: z.strictObject({
        itemKey: objectKey.describe('Parent item or attachment key.'),
        mode: z.enum(['text', 'outline', 'info']).default('text'),
        fromPage: z.number().int().min(1).optional(),
        toPage: z.number().int().min(1).optional(),
        maxPages: z
          .number()
          .int()
          .min(1)
          .max(200)
          .default(60)
          .describe('Ceiling on pages read in one call.'),
        forceFile: z
          .boolean()
          .default(false)
          .describe("Bypass Zotero's index and re-extract from the file."),
      }),
      outputSchema: z.object({
        attachmentKey: z.string(),
        source: z.string().optional(),
        totalPages: z.number().nullable().optional(),
        pages: z.array(z.number()).optional().describe('Pages actually read, 1-indexed.'),
        truncated: z.boolean().optional(),
        text: z.string().optional(),
        outline: z.array(z.looseObject({ title: z.string() })).optional(),
        file: z
          .looseObject({ filename: z.string().nullable() })
          .optional()
          .describe('Stored-file details, for mode "info".'),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ itemKey, mode, fromPage, toPage, maxPages, forceFile }) => {
      if (mode === 'outline') {
        const { attachmentKey, outline } = await context.reader.readOutline(itemKey);
        const text =
          outline.length > 0
            ? outline
                .map(
                  (entry) =>
                    `${'  '.repeat(entry.level)}- ${entry.title}${entry.page ? ` (p.${entry.page})` : ''}`,
                )
                .join('\n')
            : '_This PDF has no embedded outline._';
        return textResult(text, { attachmentKey, outline });
      }

      if (mode === 'info') {
        const attachment = await context.reader.resolveAttachment(itemKey);
        const data = attachment.data;
        const lines = [
          `- attachment: ${attachment.key}`,
          `- filename: ${data.filename ?? '(none)'}`,
          `- contentType: ${data.contentType ?? '(unknown)'}`,
          `- linkMode: ${data.linkMode ?? '(unknown)'}`,
          `- md5: ${data.md5 ?? '(not uploaded yet)'}`,
          `- mtime: ${data.mtime ?? '(none)'}`,
        ];
        const onWebDav = context.webdav ? await context.webdav.exists(attachment.key) : null;
        if (onWebDav !== null) lines.push(`- on WebDAV: ${onWebDav ? 'yes' : 'no'}`);

        // Everything interesting about this mode lives in `file`: hosts render
        // structuredContent and never show the lines above.
        return textResult(lines.join('\n'), {
          attachmentKey: attachment.key,
          source: 'metadata',
          totalPages: null,
          file: {
            filename: (data.filename as string | undefined) ?? null,
            contentType: (data.contentType as string | undefined) ?? null,
            linkMode: (data.linkMode as string | undefined) ?? null,
            md5: (data.md5 as string | undefined) ?? null,
            mtime: (data.mtime as number | undefined) ?? null,
            title: (data.title as string | undefined) ?? null,
            parentItem: typeof data.parentItem === 'string' ? data.parentItem : null,
            onWebDav,
          },
        });
      }

      const result = await context.reader.readText(itemKey, {
        fromPage,
        toPage,
        maxPages,
        forceFile,
      });

      const header = [
        `Attachment ${result.attachmentKey} · source: ${
          result.source === 'zotero-index' ? "Zotero's full-text index" : 'WebDAV file'
        }`,
        result.totalPages ? `pages: ${result.totalPages}` : '',
        result.pages?.length
          ? `read: ${result.pages[0]}–${result.pages[result.pages.length - 1]}`
          : '',
        result.truncated ? 'TRUNCATED — call again with fromPage to continue' : '',
      ]
        .filter(Boolean)
        .join(' · ');

      return textResult(`${header}\n\n${result.text}`, {
        attachmentKey: result.attachmentKey,
        source: result.source,
        totalPages: result.totalPages ?? null,
        // Without this the caller cannot tell which slice of a truncated
        // document it just read, and the header saying so is text-only.
        ...(result.pages?.length ? { pages: result.pages } : {}),
        truncated: result.truncated ?? false,
        text: result.text,
      });
    },
  );
}

/* -------------------------------------------------------------------------- */

function registerIndex(server: McpServer, context: ZoteroMcpContext): void {
  server.registerTool(
    'zotero_index_attachment',
    {
      title: 'Update the full-text index for one PDF',
      description:
        "Replace Zotero's full-text index for a complete, verified PDF from WebDAV. Use zotero_read_attachment to read without writing.",
      inputSchema: z.strictObject({
        itemKey: objectKey.describe('Parent item or attachment key.'),
        maxPages: z
          .number()
          .int()
          .min(1)
          .max(200)
          .default(60)
          .describe('Stop without writing if the PDF exceeds this page count.'),
      }),
      outputSchema: z.object({ attachmentKey: z.string(), indexedPages: z.number() }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ itemKey, maxPages }) => {
      assertWritable(context);
      const result = await context.reader.indexAttachment(itemKey, maxPages);
      return textResult(
        `Indexed ${result.indexedPages} pages for ${result.attachmentKey}.`,
        result,
      );
    },
  );
}

function registerPut(server: McpServer, context: ZoteroMcpContext): void {
  server.registerTool(
    'zotero_put_attachment',
    {
      title: 'Upload or replace an attachment',
      description:
        'Store a file on WebDAV and register it with Zotero. Provide either sourceUrl (downloaded server-side) or base64Data. Set replaceAttachmentKey to swap the file behind an existing attachment.',
      inputSchema: z.object({
        parentItemKey: objectKey
          .optional()
          .describe('Item to attach to. Omit for a standalone attachment.'),
        replaceAttachmentKey: objectKey
          .optional()
          .describe("Replace this attachment's file instead of creating a new one."),
        confirmRepair: z
          .boolean()
          .default(false)
          .describe(
            'Only with replaceAttachmentKey and explicit user confirmation. Re-upload a known good copy if the WebDAV file is missing or its checksum is missing or mismatched.',
          ),
        sourceUrl: z
          .url()
          .optional()
          .describe(
            'Public URL fetched over HTTPS. Up to 95 MiB for new files and replacements. Replacing a file requires WebDAV MOVE. The link is not saved.',
          ),
        base64Data: z
          .string()
          .optional()
          .describe(
            'Base64 file contents. Keep the entire MCP request under 4 MiB (less than 3 MiB decoded).',
          ),
        filename: z
          .string()
          .optional()
          .describe(
            'Keeps the current filename on replacement. New uploads default to the URL basename.',
          ),
        contentType: z.string().optional(),
        title: z.string().optional(),
        tags: z.array(tagSchema).optional(),
        collections: z.array(objectKey).optional(),
      }),
      outputSchema: z.object({
        attachmentKey: z.string(),
        filename: z.string(),
        bytes: z.number(),
        md5: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async (input) => {
      assertWritable(context);
      if (input.confirmRepair && !input.replaceAttachmentKey)
        throw new Error('confirmRepair requires replaceAttachmentKey.');
      if (!context.webdav) throw new AttachmentError('WebDAV is not configured.');
      if (Boolean(input.sourceUrl) === Boolean(input.base64Data))
        throw new Error('Provide exactly one of sourceUrl and base64Data.');
      const key = input.replaceAttachmentKey;
      const filename = input.filename ?? uploadFilename(input.sourceUrl);
      const metadata = {
        parentItemKey: input.parentItemKey,
        filename,
        contentType: input.contentType ?? guessContentType(filename),
        title: input.title,
        tags: input.tags,
        collections: input.collections,
      };
      let result: AttachmentWriteResult;
      if (input.sourceUrl) {
        const url = input.sourceUrl;
        if (key) {
          result = await context.writer.replaceFromStream(
            key,
            () => openRemoteFile(url),
            input.filename,
            input.confirmRepair,
          );
        } else {
          const remote = await openRemoteFile(url);
          result = await context.writer.createFromStream({
            ...metadata,
            body: remote.stream,
            byteLength: remote.byteLength,
          });
        }
      } else {
        const data = decodeUpload(input.base64Data as string);
        result = key
          ? await context.writer.replace(key, data, input.filename, input.confirmRepair)
          : await context.writer.create({ ...metadata, data });
      }

      return textResult(
        [
          `${input.replaceAttachmentKey ? 'Replaced' : 'Created'} attachment ${result.attachmentKey}`,
          `- filename: ${result.filename}`,
          `- size: ${result.bytes} bytes`,
          `- md5: ${result.md5}`,
          '',
          'The file is on WebDAV now. Zotero Desktop will pick it up on its next sync.',
        ].join('\n'),
        {
          attachmentKey: result.attachmentKey,
          filename: result.filename,
          bytes: result.bytes,
          md5: result.md5,
        },
      );
    },
  );
}

function uploadFilename(source?: string) {
  if (source) {
    try {
      const name = decodeURIComponent(new URL(source).pathname.split('/').pop() ?? '');
      if (name.includes('.')) return name;
    } catch {
      // A malformed escape in the path should not prevent downloading a file.
    }
  }
  return 'attachment.pdf';
}

function decodeUpload(value: string) {
  const limit = MAX_UPLOAD_BYTES;
  const encoded = value.replace(/^data:[^;]+;base64,/, '');
  if (encoded.length > 4 * Math.ceil(limit / 3))
    throw new Error(`Base64 file exceeds the ${limit} byte limit.`);
  let data: Uint8Array;
  try {
    data = base64Decode(encoded);
  } catch {
    throw new Error('base64Data is not valid base64.');
  }
  if (data.length > limit) throw new Error(`File exceeds the ${limit} byte limit.`);
  return data;
}

/* -------------------------------------------------------------------------- */

function registerDelete(server: McpServer, context: ZoteroMcpContext): void {
  server.registerTool(
    'zotero_delete_attachment',
    {
      title: 'Delete an attachment',
      description: 'Delete an attachment item and remove its file pair from WebDAV.',
      inputSchema: z.object({ attachmentKey: objectKey }),
      outputSchema: z.object({
        attachmentKey: z.string(),
        itemDeleted: z.literal(true),
        webdavCleanup: z.enum(['complete', 'failed', 'not-configured', 'not-applicable']),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ attachmentKey }) => {
      assertWritable(context);
      const webdavCleanup = await context.writer.remove(attachmentKey);
      const followUp =
        webdavCleanup === 'failed' || webdavCleanup === 'not-configured'
          ? ' Check the .zip and .prop files manually.'
          : '';
      return textResult(
        `Deleted attachment item ${attachmentKey}. WebDAV cleanup: ${webdavCleanup}.${followUp}`,
        { attachmentKey, itemDeleted: true, webdavCleanup },
      );
    },
  );
}

/* -------------------------------------------------------------------------- */

function registerRename(server: McpServer, context: ZoteroMcpContext): void {
  const note = `Apply rejects ZIPs over ${MAX_REWRITE_ZIP_BYTES / 1024 ** 2} MiB or files over ${MAX_REMOTE_FILE_BYTES / 1024 ** 2} MiB. Preview checks the ZIP directory for file sizes when available.`;
  server.registerTool(
    'zotero_rename_attachments',
    {
      title: 'Rename attachments from item metadata',
      description:
        "Rename stored attachments using Zotero's filename template. Runs as a dry run by default; set apply=true to write. Renaming requires WebDAV MOVE. " +
        note,
      inputSchema: z.object({
        itemKeys: z.array(objectKey).max(50).optional().describe('Parent items to process.'),
        collectionKey: objectKey
          .optional()
          .describe('Process every top-level item in a collection.'),
        template: z
          .string()
          .default(DEFAULT_RENAME_TEMPLATE)
          .describe('Zotero attachment filename template.'),
        apply: z.boolean().default(false),
        limit: z.number().int().min(1).max(100).default(25),
      }),
      outputSchema: z.object({
        applied: z.boolean(),
        note: z.string().optional(),
        planned: z.array(
          z.object({
            attachmentKey: z.string(),
            from: z.string(),
            to: z.string(),
            status: z.string(),
          }),
        ),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ itemKeys, collectionKey, template, apply, limit }) => {
      if (apply) assertWritable(context);
      if (!itemKeys?.length && !collectionKey) {
        throw new Error('Pass itemKeys or collectionKey to choose what to rename.');
      }

      const parents = itemKeys?.length
        ? await Promise.all(itemKeys.map((key) => context.zotero.getItem(key)))
        : (await context.zotero.getCollectionItems(collectionKey as string, {}, limit, true)).items;

      const planned: Array<{ attachmentKey: string; from: string; to: string; status: string }> =
        [];

      for (const parent of parents.slice(0, limit)) {
        for (const attachment of await storedAttachments(context, parent)) {
          const current = String(attachment.data.filename ?? '');
          const proposed = await context.writer.plannedName(attachment, template);
          if (!proposed || proposed === current) {
            planned.push({
              attachmentKey: attachment.key,
              from: current,
              to: proposed ?? current,
              status: 'unchanged',
            });
            continue;
          }

          if (!apply) {
            let status = 'size unverified';
            try {
              const file = await context.webdav?.inspectZip(attachment.key, true);
              if (file) status = file.bytes > MAX_REMOTE_FILE_BYTES ? 'too large' : 'planned';
            } catch (error) {
              if (error instanceof WebDavError && error.status === 413) status = 'too large';
            }
            planned.push({
              attachmentKey: attachment.key,
              from: current,
              to: proposed,
              status,
            });
            continue;
          }

          try {
            await context.writer.rename(attachment, proposed);
            planned.push({
              attachmentKey: attachment.key,
              from: current,
              to: proposed,
              status: 'renamed',
            });
          } catch (error) {
            planned.push({
              attachmentKey: attachment.key,
              from: current,
              to: proposed,
              status:
                error instanceof AttachmentError ||
                error instanceof AttachmentZipError ||
                error instanceof ArchiveWriteError ||
                error instanceof WebDavError
                  ? `failed: ${error.message}`
                  : 'failed: check the attachment and its current version before retrying',
            });
          }
        }
      }

      const lines = planned.map(
        (entry) =>
          `- ${entry.attachmentKey}: ${entry.from || '(no name)'} → ${entry.to} [${entry.status}]`,
      );
      const header = apply
        ? `Renamed ${planned.filter((entry) => entry.status === 'renamed').length} attachment(s).`
        : `Dry run over ${planned.length} attachment(s). ${note} Re-run with apply=true to write.`;

      return textResult([header, '', ...lines].join('\n'), {
        applied: apply,
        planned,
        ...(!apply ? { note } : {}),
      });
    },
  );
}

async function storedAttachments(
  context: ZoteroMcpContext,
  parent: ZoteroItem,
): Promise<ZoteroItem[]> {
  if (parent.data.itemType === 'attachment') {
    return parent.data.linkMode?.startsWith('imported') ? [parent] : [];
  }
  const children = await context.zotero.getItemChildren(parent.key);
  return children.filter(
    (child) =>
      child.data.itemType === 'attachment' && Boolean(child.data.linkMode?.startsWith('imported')),
  );
}
