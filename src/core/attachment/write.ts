import { ArchiveWriteError, type WebDavClient, WebDavError } from '../webdav/client.js';
import { storedZipSize, zipStoredStream } from '../webdav/zip.js';
import { ZoteroApiError, type ZoteroClient } from '../zotero/client.js';
import type { ZoteroItem, ZoteroTag } from '../zotero/types.js';
import { AttachmentError, guessContentType, verifyAttachmentVersion } from './read.js';
import { MAX_REMOTE_FILE_BYTES, hashAndCount, type OpenRemoteFile } from './remote.js';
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

function bufferedFile(data: Uint8Array): OpenRemoteFile {
  return {
    stream: new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(data);
        c.close();
      },
    }),
    byteLength: data.length,
  };
}

export interface AttachmentWriteResult {
  attachmentKey: string;
  filename: string;
  md5: string;
  mtime: number;
  bytes: number;
}

// Requests in one isolate share its memory budget. Keep only a counter here.
// Queued work or streams would belong to a different request's I/O context.
let activeTransfers = 0;
async function transfer(task: () => Promise<AttachmentWriteResult>) {
  if (activeTransfers >= 2)
    throw new AttachmentError('Attachment transfers are busy. Try again after one finishes.');
  activeTransfers++;
  try {
    return await task();
  } finally {
    activeTransfers--;
  }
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
    return transfer(() => this.createItem(input));
  }

  async createFromStream(input: CreateAttachmentFromStreamInput): Promise<AttachmentWriteResult> {
    try {
      return await transfer(() => this.createItem(input));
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

    return this.writeFile(
      attachmentKey,
      filename,
      'data' in input
        ? bufferedFile(input.data)
        : { stream: input.body, byteLength: input.byteLength },
    );
  }

  private async preflight(attachment: ZoteroItem, confirmRepair = false) {
    assertStoredFile(attachment);
    const file = await this.requireWebdav().inspectZip(attachment.key);
    if (!file && !confirmRepair)
      throw new AttachmentError(
        'WebDAV file missing. Check the attachment before using confirmRepair to upload a known good copy.',
      );
    if (file) {
      if (file.bytes > MAX_REMOTE_FILE_BYTES)
        throw new AttachmentError('Expanded file exceeds the attachment size limit.');
      const checked = hashAndCount(await file.open(), file.bytes);
      try {
        while (!(await checked.read()).done) {
          // Drain without retaining the plaintext.
        }
      } catch {
        await checked.cancel();
        throw new AttachmentError(
          'Could not verify the full WebDAV ZIP. Check it before retrying.',
        );
      }
      if (!confirmRepair && checked.hash !== attachment.data.md5?.toLowerCase())
        throw new AttachmentError(
          'Missing or mismatched checksum. Check the attachment before using confirmRepair to upload a known good copy.',
        );
    }
    await verifyAttachmentVersion(this.zotero, attachment);
    return file;
  }

  async replace(key: string, data: Uint8Array, filename?: string, confirmRepair = false) {
    return this.replaceFromStream(key, async () => bufferedFile(data), filename, confirmRepair);
  }

  async replaceFromStream(
    key: string,
    open: () => Promise<OpenRemoteFile>,
    filename?: string,
    confirmRepair = false,
  ) {
    return transfer(async () => {
      this.requireWebdav();
      const attachment = await this.zotero.getItem(key);
      if (attachment.key !== key) throw new AttachmentError('Unexpected attachment key.');
      const previous = await this.preflight(attachment, confirmRepair);
      const target = getValidFileName(filename ?? attachment.data.filename ?? `${key}.pdf`);
      return this.writeFile(key, target, await open(), {
        attachment,
        previous: previous?.etag ?? null,
      });
    });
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

    return transfer(async () => {
      const previous = await this.preflight(attachment);
      if (!previous) throw new AttachmentError('Cannot rename a missing file.');
      // Reopen the verified revision for repacking instead of retaining the file.
      return this.writeFile(
        attachmentKey,
        filename,
        { stream: await previous.open(), byteLength: previous.bytes },
        {
          attachment,
          previous: previous.etag,
          rename: true,
          updateTitle: options.updateTitle !== false,
        },
      );
    });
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
    source: OpenRemoteFile,
    rewrite?: {
      attachment: ZoteroItem;
      previous: string | null;
      rename?: boolean;
      updateTitle?: boolean;
    },
  ): Promise<AttachmentWriteResult> {
    const webdav = this.requireWebdav();
    let stage: 'zip' | 'prop' | 'record' = 'zip';
    const counted = hashAndCount(source.stream, source.byteLength);
    const zip = zipStoredStream(filename, counted);
    try {
      const upload = async (key: string) => {
        const etag = await webdav.putZip(
          key,
          zip,
          source.byteLength === undefined ? undefined : storedZipSize(filename, source.byteLength),
        );
        const { hash: md5, bytes } = counted;
        if (!md5 || !bytes) throw new ArchiveWriteError('ZIP source was empty or incomplete.');
        if (rewrite) {
          if (rewrite.rename && md5 !== rewrite.attachment.data.md5?.toLowerCase())
            throw new ArchiveWriteError('ZIP contents changed.');
          try {
            await verifyAttachmentVersion(this.zotero, rewrite.attachment);
          } catch {
            throw new ArchiveWriteError('Attachment changed or its version could not be verified.');
          }
        }
        return { etag, length: storedZipSize(filename, bytes) };
      };
      if (rewrite) await webdav.publishZip(attachmentKey, rewrite.previous, upload);
      else await upload(attachmentKey);
      const { hash: md5, bytes } = counted;
      stage = 'prop';
      const mtime = Date.now();
      await webdav.putProp(attachmentKey, { mtime, hash: md5 });
      stage = 'record';
      const version =
        rewrite?.attachment.version ?? (await this.zotero.getItem(attachmentKey)).version;
      await this.zotero.patchItem(
        attachmentKey,
        { filename, md5, mtime, ...(rewrite?.updateTitle ? { title: filename } : {}) },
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
    } finally {
      if (!counted.hash) await counted.cancel();
      await zip.cancel().catch(() => undefined);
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
