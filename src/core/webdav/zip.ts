import { unzipSync, Zip, ZipPassThrough, zipSync } from 'fflate';
import { blockReader } from '../http.js';

/**
 * Zotero stores each attachment as a zip holding the file itself plus, often,
 * the desktop client's full-text cache (`.zotero-ft-cache`, `.zotero-ft-info`).
 * Anything starting with a dot is bookkeeping, never the attachment.
 */
const isBookkeeping = (name: string): boolean => {
  const base = name.split('/').pop() ?? name;
  return base.startsWith('.') || base === '';
};

export interface UnzippedAttachment {
  filename: string;
  data: Uint8Array;
  singleFile: boolean;
}

export class AttachmentZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AttachmentZipError';
  }
}

export function zipAttachment(filename: string, data: Uint8Array): Uint8Array {
  // STORE avoids allocating a deflate buffer.
  return zipSync({ [filename]: data }, { level: 0, mtime: new Date() });
}

/**
 * Extracts the attachment payload from a Zotero WebDAV zip.
 *
 * @param preferredFilename the `filename` recorded on the Zotero attachment item;
 *        used to disambiguate when a zip holds several real files.
 */
export function unzipAttachment(
  zipped: Uint8Array,
  preferredFilename?: string,
  maxExpandedBytes = Number.POSITIVE_INFINITY,
): UnzippedAttachment {
  let entries: Record<string, Uint8Array>;
  let files = 0;
  let expanded = 0;
  try {
    // Count entries before fflate collapses duplicate names into one property.
    entries = unzipSync(zipped, {
      filter: ({ name, originalSize, size, compression }) => {
        if (!name.endsWith('/') && name !== '.zotero-ft-cache' && name !== '.zotero-ft-info')
          files++;
        if (isBookkeeping(name)) return false;
        // fflate allocates originalSize before inflating and copies size for STORE.
        expanded += compression === 0 ? size : originalSize;
        if (!Number.isSafeInteger(expanded) || expanded > maxExpandedBytes)
          throw new AttachmentZipError(
            `Expanded archive exceeds the ${maxExpandedBytes} byte limit.`,
          );
        return true;
      },
    });
  } catch (error) {
    if (error instanceof AttachmentZipError) throw error;
    throw new AttachmentZipError('Could not read the WebDAV zip.');
  }

  const candidates = Object.entries(entries).filter(([name]) => !isBookkeeping(name));
  if (candidates.length === 0) {
    throw new AttachmentZipError('The WebDAV zip contains no attachment file.');
  }

  const exact = preferredFilename
    ? candidates.find(([name]) => (name.split('/').pop() ?? name) === preferredFilename)
    : undefined;
  const [filename, data] = exact ?? (candidates[0] as [string, Uint8Array]);
  return { filename: filename.split('/').pop() ?? filename, data, singleFile: files === 1 };
}

// Leave room for Desktop's cache entries and archive headers.
export const MAX_REWRITE_ZIP_BYTES = 96 * 1024 * 1024;
export const DIRECTORY_BYTES = 128 * 1024;
const invalid = () => new AttachmentZipError('Expected a complete single-file WebDAV ZIP.');

/** The central directory gives exact boundaries even when a streaming ZIP
 * uses data descriptors and the attachment itself is a ZIP (e.g. EPUB).
 * Accept classic, single-disk Zotero ZIPs with STORE or DEFLATE only. */
export function attachmentEntry(tail: Uint8Array, total: number) {
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  const u16 = (i: number) => view.getUint16(i, true);
  const u32 = (i: number) => view.getUint32(i, true);
  let end = tail.length - 22;
  while (end >= 0 && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== tail.length)) end--;
  if (end < 0 || u32(end + 4) !== 0 || u16(end + 8) !== u16(end + 10)) throw invalid();
  let pos = end - u32(end + 12);
  const directory = u32(end + 16);
  if (pos < 0 || directory !== total - tail.length + pos) throw invalid();
  let entry:
    | { offset: number; packed: number; size: number; method: number; directory: number }
    | undefined;
  for (let i = 0; i < u16(end + 10); i++) {
    if (pos + 46 > end || u32(pos) !== 0x02014b50) throw invalid();
    const start = pos + 46;
    const name = new TextDecoder().decode(tail.subarray(start, start + u16(pos + 28)));
    const method = u16(pos + 10),
      packed = u32(pos + 20),
      size = u32(pos + 24),
      offset = u32(pos + 42);
    if (u16(pos + 8) & 1 || offset + 30 + packed > directory) throw invalid();
    pos = start + u16(pos + 28) + u16(pos + 30) + u16(pos + 32);
    if (name.endsWith('/') || name === '.zotero-ft-cache' || name === '.zotero-ft-info') continue;
    if (
      entry ||
      isBookkeeping(name) ||
      (method !== 0 && method !== 8) ||
      (!method && packed !== size)
    )
      throw invalid();
    entry = { offset, packed, size, method, directory };
  }
  if (pos !== end || !entry) throw invalid();
  return entry;
}

/** Read only the entry payload. Neither cache entries nor the whole file
 * need to be materialized, even when WebDAV ignores the Range request. */
export function streamAttachment(
  body: ReadableStream<Uint8Array>,
  entry: ReturnType<typeof attachmentEntry>,
) {
  const reader = blockReader(body);
  const header = new Uint8Array(30);
  let position = -entry.offset;
  let start = 0;
  const raw = new ReadableStream<Uint8Array>({
    async pull(c) {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) throw invalid();
          const before = position;
          position += value.length;
          if (position <= 0) continue;
          if (!start) {
            header.set(value.subarray(Math.max(0, -before), 30 - before), Math.max(0, before));
            if (position < 30) continue;
            const v = new DataView(header.buffer);
            start = 30 + v.getUint16(26, true) + v.getUint16(28, true);
            if (
              v.getUint32(0, true) !== 0x04034b50 ||
              v.getUint16(8, true) !== entry.method ||
              v.getUint16(6, true) & 1 ||
              entry.offset + start + entry.packed > entry.directory
            )
              throw invalid();
          }
          const end = start + entry.packed;
          const data = value.subarray(Math.max(0, start - before), end - before);
          if (data.length) c.enqueue(data);
          if (position >= end) {
            c.close();
            await reader.cancel().catch(() => undefined);
            return;
          }
          if (data.length) return;
        }
      } catch {
        await reader.cancel().catch(() => undefined);
        throw invalid();
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return entry.method === 0 ? raw : raw.pipeThrough(new DecompressionStream('deflate-raw'));
}

/**
 * Byte length of a stored (method 0) zip that fflate's `ZipPassThrough` emits
 * for one entry. PDFs barely deflate, so storing avoids a second copy of the
 * file in isolate memory. Overhead is 114 bytes plus twice the UTF-8 filename.
 */
export function storedZipSize(filename: string, dataLength: number): number {
  return dataLength + 114 + 2 * new TextEncoder().encode(filename).byteLength;
}

/** Streams a stored zip of one file. Never holds the payload. */
export function zipStoredStream(
  filename: string,
  reader: Pick<ReadableStreamDefaultReader<Uint8Array>, 'read' | 'cancel'>,
): ReadableStream<Uint8Array> {
  const file = new ZipPassThrough(filename);
  let zip: Zip;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      zip = new Zip((error, chunk, final) => {
        if (error) {
          controller.error(error);
          return;
        }
        if (chunk.byteLength > 0) controller.enqueue(chunk);
        if (final) controller.close();
      });
      zip.add(file);
    },
    async pull() {
      const { done, value } = await reader.read();
      if (done) {
        file.push(new Uint8Array(0), true);
        zip.end();
      } else {
        file.push(value);
      }
    },
    cancel(reason) {
      zip.terminate();
      return reader.cancel(reason);
    },
  });
}
