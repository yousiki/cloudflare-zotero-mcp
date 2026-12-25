import { md5Hex, readBounded } from '../http.js';
import {
  type Archive,
  ArchiveWriteError,
  MAX_REWRITE_ZIP_BYTES,
  type WebDavClient,
  WebDavError,
} from '../webdav/client.js';
import { unzipAttachment, zipAttachment, zipStoredStream } from '../webdav/zip.js';
import { ZoteroApiError, type ZoteroClient } from '../zotero/client.js';
import type { ZoteroItem, ZoteroTag } from '../zotero/types.js';
import { AttachmentError, guessContentType, verifyAttachmentVersion } from './read.js';
import { hashAndCount, type OpenRemoteFile, zipLengthFor } from './remote.js';
import { buildRenamedFilename, extensionOf, getValidFileName } from './rename.js';

export interface CreateAttachmentInput {
  parentItemKey?: string;
  filename: string;
  data: Uint8Array;
  contentType?: string;
  title?: string;
  url?: string;
  tags?: ZoteroTag[];
  collections?: string[];
}

export interface CreateAttachmentFromStreamInput extends Omit<CreateAttachmentInput, 'data'> {
  body: ReadableStream<Uint8Array>;
  byteLength?: number;
}

// Keep the old archive available for recovery alongside a fully downloaded
// replacement, its stored ZIP, and a possible read-back in a 128 MiB isolate.
export const MAX_REWRITE_BYTES = 8 * 1024 * 1024;

export interface AttachmentWriteResult {
  attachmentKey: string;
  filename: string;
  md5: string;
  mtime: number;
  bytes: number;
}

/**
 * Attachment writes for WebDAV libraries.
 *
 * Zotero's `POST /items/<key>/file` upload-authorization dance only applies to
 * Zotero File Storage. WebDAV libraries instead push the file to their own
 * server and then write `md5`/`mtime` onto the item — which the Web API
 * explicitly permits for personal libraries.
 *
 * Order matters: create the item first (we need its key for the WebDAV
 * filename), upload the pair, and only then record the hash. If the upload
 * fails the item is left without md5/mtime, which Zotero treats as "file not
 * yet uploaded" rather than as corruption.
 */
export class AttachmentWriter {
  constructor(
    private readonly zotero: ZoteroClient,
    private readonly webdav: WebDavClient | null,
  ) {}

  private requireWebdav(): WebDavClient {
    if (!this.webdav) {
      throw new AttachmentError(
        'WebDAV is not configured, so attachments cannot be written. Set WEBDAV_URL, WEBDAV_USERNAME and WEBDAV_PASSWORD.',
      );
    }
    return this.webdav;
  }

  async create(input: CreateAttachmentInput): Promise<AttachmentWriteResult> {
    return this.createItem(input);
  }

  async createFromStream(input: CreateAttachmentFromStreamInput): Promise<AttachmentWriteResult> {
    try {
      return await this.createItem(input);
    } finally {
      await input.body.cancel().catch(() => undefined);
    }
  }

  private async createItem(input: CreateAttachmentInput | CreateAttachmentFromStreamInput) {
    this.requireWebdav();
    const filename = getValidFileName(input.filename);
    const contentType = input.contentType ?? guessContentType(filename);

    const template = await this.zotero.getTemplate('attachment', 'imported_file');
    const payload: Record<string, unknown> = {
      ...template,
      itemType: 'attachment',
      linkMode: 'imported_file',
      title: input.title ?? filename,
      filename,
      contentType,
      tags: input.tags ?? [],
      collections: input.collections ?? [],
    };
    if (input.parentItemKey) payload.parentItem = input.parentItemKey;
    if (input.url) payload.url = input.url;
    // md5/mtime are written after the file lands on WebDAV.
    delete payload.md5;
    delete payload.mtime;

    const response = await this.zotero.writeObjects('items', [payload]);
    const attachmentKey = response.success['0'];
    if (!attachmentKey) {
      const failure = response.failed['0'];
      throw new AttachmentError(
        `Zotero refused to create the attachment item (status ${Number(failure?.code) || 'unknown'}).`,
      );
    }

    return this.writeFile(attachmentKey, filename, 'data' in input ? input.data : input);
  }

  private async preflight(attachment: ZoteroItem, confirmRepair = false) {
    assertStoredFile(attachment);
    const archive = await this.requireWebdav().getArchive(attachment.key, MAX_REWRITE_ZIP_BYTES);
    if (!archive) {
      if (!confirmRepair)
        throw new AttachmentError(
          'WebDAV file missing. Check the attachment before using confirmRepair to upload a known good copy.',
        );
      await verifyAttachmentVersion(this.zotero, attachment);
      return null;
    }
    const { data, singleFile } = unzipAttachment(
      archive.bytes,
      attachment.data.filename,
      MAX_REWRITE_BYTES,
    );
    if (!singleFile) throw new AttachmentError('Cannot rewrite a multi-file archive.');
    if (!attachment.data.md5 || attachment.data.md5.toLowerCase() !== (await md5Hex(data))) {
      if (!confirmRepair)
        throw new AttachmentError(
          'Missing or mismatched checksum. Check the attachment before using confirmRepair to upload a known good copy.',
        );
      if (!archive.etag) throw new AttachmentError('Repair requires a strong WebDAV ETag.');
    }
    await verifyAttachmentVersion(this.zotero, attachment);
    return { archive, data };
  }

  async replace(
    key: string,
    data: Uint8Array,
    filename?: string,
    confirmRepair = false,
  ): Promise<AttachmentWriteResult> {
    return this.replaceFile(key, data, filename, confirmRepair);
  }

  async replaceFromStream(
    key: string,
    source: ReadableStream<Uint8Array> | (() => Promise<OpenRemoteFile>),
    filename?: string,
    byteLength?: number,
    confirmRepair = false,
  ): Promise<AttachmentWriteResult> {
    try {
      return await this.replaceFile(
        key,
        async () => {
          const remote =
            typeof source === 'function' ? await source() : { stream: source, byteLength };
          const data = await readBounded(
            remote.stream,
            MAX_REWRITE_BYTES,
            () => new AttachmentError('Replacement exceeds the 8 MiB limit.'),
            remote.byteLength,
          );
          if (
            !data.length ||
            (remote.byteLength !== undefined && remote.byteLength !== data.length)
          )
            throw new AttachmentError('Empty or incomplete file download.');
          return data;
        },
        filename,
        confirmRepair,
      );
    } finally {
      if (typeof source !== 'function') await source.cancel().catch(() => undefined);
    }
  }

  private async replaceFile(
    key: string,
    source: Uint8Array | (() => Promise<Uint8Array>),
    filename?: string,
    confirmRepair = false,
  ) {
    this.requireWebdav();
    const attachment = await this.zotero.getItem(key);
    if (attachment.key !== key) throw new AttachmentError('Unexpected attachment key.');
    const previous = (await this.preflight(attachment, confirmRepair))?.archive ?? null;
    const target = getValidFileName(filename ?? attachment.data.filename ?? `${key}.pdf`);
    const data = typeof source === 'function' ? await source() : source;
    if (!data.length || data.length > MAX_REWRITE_BYTES)
      throw new AttachmentError('Provide a non-empty replacement up to 8 MiB.');
    if (typeof source === 'function') await verifyAttachmentVersion(this.zotero, attachment);
    return this.writeFile(key, target, data, previous, attachment.version);
  }

  /**
   * Renames an attachment on both sides. The zip entry carries the filename, so
   * the archive has to be rewritten even though the bytes are unchanged.
   */
  async rename(
    attachment: ZoteroItem,
    newFilename: string,
    options: { updateTitle?: boolean } = {},
  ): Promise<AttachmentWriteResult> {
    this.requireWebdav();
    const attachmentKey = attachment.key;
    assertStoredFile(attachment);

    const filename = getValidFileName(newFilename);
    if (filename === attachment.data.filename) {
      return {
        attachmentKey,
        filename,
        md5: attachment.data.md5 ?? '',
        mtime: attachment.data.mtime ?? 0,
        bytes: 0,
      };
    }

    const file = await this.preflight(attachment);
    if (!file) throw new AttachmentError('Cannot rename a missing file.');
    return this.writeFile(
      attachmentKey,
      filename,
      file.data,
      file.archive,
      attachment.version,
      options.updateTitle !== false,
    );
  }

  /** Computes the new filename for an attachment from its parent's metadata. */
  async plannedName(attachment: ZoteroItem, template?: string): Promise<string | null> {
    const parentKey = attachment.data.parentItem;
    if (!parentKey || typeof parentKey !== 'string') return null;
    const parent = await this.zotero.getItem(parentKey);
    const current = attachment.data.filename ?? '';
    const proposed = buildRenamedFilename(parent.data, current, template, {
      creatorSummary: parent.meta?.creatorSummary,
    });
    // A template that renders to nothing but an extension is a bad rename.
    return extensionOf(proposed) && proposed.startsWith('_.') ? null : proposed;
  }

  async remove(
    attachmentKey: string,
  ): Promise<'complete' | 'failed' | 'not-configured' | 'not-applicable'> {
    const attachment = await this.zotero.getItem(attachmentKey);
    if (attachment.key !== attachmentKey || attachment.data.itemType !== 'attachment')
      throw new AttachmentError('Choose an attachment to delete.');
    await this.zotero.deleteItem(attachmentKey, attachment.version);
    if (!attachment.data.linkMode?.startsWith('imported')) return 'not-applicable';
    if (!this.webdav) return 'not-configured';
    try {
      await this.webdav.remove(attachmentKey);
      return 'complete';
    } catch {
      return 'failed';
    }
  }

  /** Preserve the last confirmed step, including when a later response is lost. */
  private async writeFile(
    attachmentKey: string,
    filename: string,
    source: Uint8Array | CreateAttachmentFromStreamInput,
    previous: Archive | null = null,
    knownVersion?: number,
    updateTitle = false,
  ): Promise<AttachmentWriteResult> {
    const webdav = this.requireWebdav();
    let stage: 'zip' | 'prop' | 'record' = 'zip';
    try {
      let md5: string;
      let bytes: number;
      if (source instanceof Uint8Array) {
        md5 = await md5Hex(source);
        bytes = source.length;
        await webdav.putZip(attachmentKey, zipAttachment(filename, source), previous);
      } else {
        const counted = hashAndCount(source.body);
        const zip = zipStoredStream(filename, counted.stream);
        try {
          await webdav.putZipStream(attachmentKey, zip, zipLengthFor(filename, source.byteLength));
          if (!counted.complete())
            throw new ArchiveWriteError('ZIP upload ended before the source finished.');
        } finally {
          if (!counted.complete()) await counted.cancel();
          await zip.cancel().catch(() => undefined);
        }
        md5 = counted.hasher.digest();
        bytes = counted.bytes();
      }

      stage = 'prop';
      const mtime = Date.now();
      await webdav.putProp(attachmentKey, { mtime, hash: md5 });
      stage = 'record';
      const version = knownVersion ?? (await this.zotero.getItem(attachmentKey)).version;
      await this.zotero.patchItem(
        attachmentKey,
        { filename, md5, mtime, ...(updateTitle ? { title: filename } : {}) },
        version,
      );
      return { attachmentKey, filename, bytes, md5, mtime };
    } catch (error) {
      const detail =
        error instanceof WebDavError || error instanceof ZoteroApiError ? ` (${error.status})` : '';
      let status: string;
      if (stage === 'record') {
        status = `ZIP uploaded. .prop uploaded. Zotero update unconfirmed${detail}.`;
      } else if (stage === 'prop') {
        status = `ZIP uploaded. .prop update unconfirmed${detail}. Zotero update not attempted.`;
      } else {
        const zipStatus =
          error instanceof ArchiveWriteError
            ? error.message
            : error instanceof WebDavError && error.status === 412
              ? 'ZIP refused (412).'
              : `ZIP upload unconfirmed${detail}. The file may be incomplete.`;
        status = `${zipStatus} .prop and Zotero update not attempted.`;
      }
      throw new AttachmentError(
        `Attachment ${attachmentKey}. ${status} Check this attachment before continuing.`,
      );
    }
  }
}

function assertStoredFile(attachment: ZoteroItem): void {
  if (attachment.data.itemType !== 'attachment') {
    throw new AttachmentError(`Item ${attachment.key} is not an attachment`);
  }
  if (!attachment.data.linkMode?.startsWith('imported')) {
    throw new AttachmentError(
      `Attachment ${attachment.key} is a ${attachment.data.linkMode} link and has no stored file`,
    );
  }
}
