import { md5Hex } from '../http.js';
import type { WebDavClient } from '../webdav/client.js';
import { zipAttachment, zipStoredStream } from '../webdav/zip.js';
import type { ZoteroClient } from '../zotero/client.js';
import type { ZoteroItem, ZoteroTag } from '../zotero/types.js';
import {
  AttachmentError,
  AttachmentReader,
  guessContentType,
  verifyCurrentAttachment,
} from './read.js';
import { hashAndCount, zipLengthFor } from './remote.js';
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

export interface CreateAttachmentFromStreamInput {
  parentItemKey?: string;
  filename: string;
  body: ReadableStream<Uint8Array>;
  byteLength?: number;
  contentType?: string;
  title?: string;
  url?: string;
  tags?: ZoteroTag[];
  collections?: string[];
}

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
    const webdav = this.requireWebdav();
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
        `Zotero refused to create the attachment item: ${failure?.message ?? JSON.stringify(response)}`,
      );
    }

    const uploaded = await this.uploadFile(webdav, attachmentKey, filename, input.data);
    await this.recordFile(attachmentKey, { filename, ...uploaded });

    return { attachmentKey, filename, bytes: input.data.length, ...uploaded };
  }

  /**
   * Same as `create`, but the file is a stream. Used for OA PDFs that would
   * OOM the isolate if buffered, then zipped, then PUTted.
   */
  async createFromStream(input: CreateAttachmentFromStreamInput): Promise<AttachmentWriteResult> {
    const webdav = this.requireWebdav();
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
    delete payload.md5;
    delete payload.mtime;

    const response = await this.zotero.writeObjects('items', [payload]);
    const attachmentKey = response.success['0'];
    if (!attachmentKey) {
      const failure = response.failed['0'];
      throw new AttachmentError(
        `Zotero refused to create the attachment item: ${failure?.message ?? JSON.stringify(response)}`,
      );
    }

    const uploaded = await this.uploadStream(
      webdav,
      attachmentKey,
      filename,
      input.body,
      input.byteLength,
    );
    await this.recordFile(attachmentKey, { filename, ...uploaded });

    return { attachmentKey, filename, ...uploaded };
  }

  private async verifiedSource(attachment: ZoteroItem) {
    assertStoredFile(attachment);
    const file = await new AttachmentReader(this.zotero, this.webdav).download(attachment);
    await verifyCurrentAttachment(this.zotero, file);
    return file;
  }

  /** Swaps the bytes behind an existing attachment, keeping its item and key. */
  async replace(
    attachmentKey: string,
    data: Uint8Array,
    filename?: string,
  ): Promise<AttachmentWriteResult> {
    const webdav = this.requireWebdav();
    const attachment = await this.zotero.getItem(attachmentKey);
    const { etag } = await this.verifiedSource(attachment);

    const targetName = getValidFileName(
      filename ?? attachment.data.filename ?? `${attachmentKey}.pdf`,
    );
    const uploaded = await this.uploadFile(webdav, attachmentKey, targetName, data, etag);
    await this.recordFile(attachmentKey, { filename: targetName, ...uploaded }, attachment.version);

    return { attachmentKey, filename: targetName, bytes: data.length, ...uploaded };
  }

  async replaceFromStream(
    attachmentKey: string,
    body: ReadableStream<Uint8Array>,
    filename?: string,
    byteLength?: number,
  ): Promise<AttachmentWriteResult> {
    const webdav = this.requireWebdav();
    const attachment = await this.zotero.getItem(attachmentKey);
    const { etag } = await this.verifiedSource(attachment);

    const targetName = getValidFileName(
      filename ?? attachment.data.filename ?? `${attachmentKey}.pdf`,
    );
    const uploaded = await this.uploadStream(
      webdav,
      attachmentKey,
      targetName,
      body,
      byteLength,
      etag,
    );
    await this.recordFile(attachmentKey, { filename: targetName, ...uploaded }, attachment.version);

    return { attachmentKey, filename: targetName, ...uploaded };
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
    const webdav = this.requireWebdav();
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

    const { data, etag } = await this.verifiedSource(attachment);
    const uploaded = await this.uploadFile(webdav, attachmentKey, filename, data, etag);
    const patch: Record<string, unknown> = { filename, md5: uploaded.md5, mtime: uploaded.mtime };
    if (options.updateTitle !== false) patch.title = filename;
    await this.zotero.patchItem(attachmentKey, patch, attachment.version);

    return { attachmentKey, filename, bytes: data.length, ...uploaded };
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

  private async uploadFile(
    webdav: WebDavClient,
    key: string,
    filename: string,
    data: Uint8Array,
    etag?: string,
  ): Promise<{ md5: string; mtime: number }> {
    const md5 = await md5Hex(data);
    const mtime = Date.now();
    await webdav.putZip(key, zipAttachment(filename, data), etag);
    await webdav.putProp(key, { mtime, hash: md5 });
    return { md5, mtime };
  }

  private async uploadStream(
    webdav: WebDavClient,
    key: string,
    filename: string,
    body: ReadableStream<Uint8Array>,
    byteLength?: number,
    etag?: string,
  ): Promise<{ md5: string; mtime: number; bytes: number }> {
    const counted = hashAndCount(body);
    const zipBody = zipStoredStream(filename, counted.stream);
    await webdav.putZipStream(key, zipBody, zipLengthFor(filename, byteLength), etag);
    const md5 = counted.hasher.digest();
    const mtime = Date.now();
    await webdav.putProp(key, { mtime, hash: md5 });
    return { md5, mtime, bytes: counted.bytes() };
  }

  private async recordFile(
    key: string,
    file: { filename: string; md5: string; mtime: number },
    knownVersion?: number,
  ): Promise<void> {
    const version = knownVersion ?? (await this.zotero.getItem(key)).version;
    await this.zotero.patchItem(
      key,
      { filename: file.filename, md5: file.md5, mtime: file.mtime },
      version,
    );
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
