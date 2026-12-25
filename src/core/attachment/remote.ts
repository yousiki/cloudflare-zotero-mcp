import type { FetchLike } from '../http.js';
import { Md5Hasher } from '../md5.js';
import { storedZipSize } from '../webdav/zip.js';

/** Under the 100 MB Worker request-body cap once zip headers are added. */
export const MAX_REMOTE_FILE_BYTES = 95 * 1024 * 1024;

export const FETCH_UA = 'cloudflare-zotero-mcp (+https://github.com/yousiki/cloudflare-zotero-mcp)';

export class RemoteFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemoteFileError';
  }
}

export interface OpenRemoteFile {
  stream: ReadableStream<Uint8Array>;
  byteLength?: number;
}

export async function openRemotePdf(
  url: string,
  options: { fetch?: FetchLike; maxBytes?: number } = {},
): Promise<OpenRemoteFile> {
  return openRemoteFile(url, { ...options, requirePdf: true });
}

/** Only public HTTPS names. The deployed Workers fetch also checks the resolved IP. */
function fileURL(value: string, base?: URL): URL {
  let target: URL;
  try {
    target = new URL(value, base);
  } catch {
    throw new RemoteFileError('Invalid file URL.');
  }
  const name = target.hostname.replace(/\.$/, '');
  // The URL parser canonicalizes numeric IPv4 spellings and brackets IPv6.
  if (
    target.protocol !== 'https:' ||
    target.port ||
    target.username ||
    target.password ||
    !name.includes('.') ||
    name.startsWith('[') ||
    /^[\d.]+$/.test(name) ||
    /\.(localhost|local|internal|lan|home|home\.arpa)$/i.test(name)
  ) {
    throw new RemoteFileError(
      'Use a public HTTPS file URL on the default port without credentials.',
    );
  }
  target.hash = '';
  return target;
}

async function download(url: string, doFetch: FetchLike): Promise<Response> {
  let target = fileURL(url);
  const signal = AbortSignal.timeout(30_000);
  for (let hop = 0; hop <= 5; hop++) {
    let response: Response;
    try {
      response = await doFetch(target.href, {
        headers: { 'User-Agent': FETCH_UA },
        redirect: 'manual',
        signal,
      });
    } catch {
      throw new RemoteFileError('File download failed. Check the source or try again later.');
    }
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel().catch(() => undefined);
    const location = response.headers.get('Location');
    if (!location) throw new RemoteFileError('File redirect is missing its destination.');
    target = fileURL(location, target);
  }
  throw new RemoteFileError('Too many file redirects.');
}

/**
 * Opens a remote file as a byte stream. Enforces `maxBytes` as bytes pass
 * through and never buffers the body.
 */
export async function openRemoteFile(
  url: string,
  options: { fetch?: FetchLike; maxBytes?: number; requirePdf?: boolean } = {},
): Promise<OpenRemoteFile> {
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const maxBytes = options.maxBytes ?? MAX_REMOTE_FILE_BYTES;
  const response = await download(url, doFetch);
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new RemoteFileError(`the server returned ${response.status}`);
  }
  if (!response.body) {
    throw new RemoteFileError('the response had no body');
  }

  const declared = Number(response.headers.get('Content-Length') ?? Number.NaN);
  const byteLength = Number.isFinite(declared) && declared > 0 ? declared : undefined;
  if (byteLength !== undefined && byteLength > maxBytes) {
    await response.body.cancel().catch(() => undefined);
    throw new RemoteFileError(`the file is ${byteLength} bytes, over the ${maxBytes} byte limit`);
  }

  let stream: ReadableStream<Uint8Array> = response.body;
  if (options.requirePdf) {
    stream = await peekPdf(stream);
  }
  return { stream: limitBytes(stream, maxBytes), byteLength };
}

export function hashAndCount(source: ReadableStream<Uint8Array>): {
  stream: ReadableStream<Uint8Array>;
  hasher: Md5Hasher;
  bytes: () => number;
} {
  const hasher = new Md5Hasher();
  let seen = 0;
  const stream = source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        hasher.update(chunk);
        controller.enqueue(chunk);
      },
    }),
  );
  return { stream, hasher, bytes: () => seen };
}

export function zipLengthFor(filename: string, dataLength: number | undefined): number | undefined {
  return dataLength === undefined ? undefined : storedZipSize(filename, dataLength);
}

async function peekPdf(body: ReadableStream<Uint8Array>): Promise<ReadableStream<Uint8Array>> {
  const reader = body.getReader();
  const prefix: Uint8Array[] = [];
  let total = 0;
  while (total < 4) {
    const { done, value } = await reader.read();
    if (done) break;
    prefix.push(value);
    total += value.byteLength;
  }
  const head = concat(prefix);
  const looksLikePdf = head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46;
  if (!looksLikePdf) {
    await reader.cancel().catch(() => undefined);
    throw new RemoteFileError('the source returned other content rather than a PDF');
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (head.byteLength > 0) controller.enqueue(head);
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

function limitBytes(
  source: ReadableStream<Uint8Array>,
  maxBytes: number,
): ReadableStream<Uint8Array> {
  let seen = 0;
  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > maxBytes) {
          throw new RemoteFileError(`the file is ${seen} bytes, over the ${maxBytes} byte limit`);
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

function concat(parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}
