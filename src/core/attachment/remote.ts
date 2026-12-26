import { blockReader, type FetchLike, toHex } from '../http.js';
import { Md5Hasher } from '../md5.js';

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
  if (!base && target.protocol === 'http:' && !target.port) target.protocol = 'https:';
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

async function download(
  url: string,
  doFetch: FetchLike,
  headerTimeoutMs: number,
): Promise<Response> {
  let target = fileURL(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), headerTimeoutMs);
  try {
    for (let hop = 0; hop <= 5; hop++) {
      let response: Response;
      try {
        response = await doFetch(target.href, {
          headers: { 'User-Agent': FETCH_UA },
          redirect: 'manual',
          signal: controller.signal,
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
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Opens a remote file as a byte stream. Enforces `maxBytes` as bytes pass
 * through and never buffers the body.
 */
export async function openRemoteFile(
  url: string,
  options: {
    fetch?: FetchLike;
    maxBytes?: number;
    requirePdf?: boolean;
    headerTimeoutMs?: number;
    idleTimeoutMs?: number;
  } = {},
): Promise<OpenRemoteFile> {
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const maxBytes = options.maxBytes ?? MAX_REMOTE_FILE_BYTES;
  const response = await download(url, doFetch, options.headerTimeoutMs ?? 30_000);
  if (response.status !== 200 || response.headers.has('Content-Range')) {
    await response.body?.cancel().catch(() => undefined);
    throw new RemoteFileError(`the server returned ${response.status}`);
  }
  if (!response.body) {
    throw new RemoteFileError('the response had no body');
  }

  const declared = Number(response.headers.get('Content-Length') ?? Number.NaN);
  const byteLength =
    !response.headers.has('Content-Encoding') && Number.isSafeInteger(declared) && declared >= 0
      ? declared
      : undefined;
  if (byteLength !== undefined && byteLength > maxBytes) {
    await response.body.cancel().catch(() => undefined);
    throw new RemoteFileError(`the file is ${byteLength} bytes, over the ${maxBytes} byte limit`);
  }

  const stream = downloadBody(response.body, maxBytes, options.idleTimeoutMs ?? 30_000, byteLength);
  return { stream: options.requirePdf ? await peekPdf(stream) : stream, byteLength };
}

/** Keep a cancellation handle independent of the request body's lock. */
export function hashAndCount(source: ReadableStream<Uint8Array>, declared?: number) {
  const reader = blockReader(source);
  // Workers exposes a streaming WebCrypto digest. Keep the portable
  // implementation for runtimes with only one-shot digests.
  const digest = crypto.DigestStream ? new crypto.DigestStream('MD5') : undefined;
  const writer = digest?.getWriter();
  const fallback = writer ? undefined : new Md5Hasher();
  let hash = '';
  let seen = 0;
  const cancel = () => reader.cancel().catch(() => undefined);
  return {
    cancel,
    get bytes() {
      return seen;
    },
    get hash() {
      return hash;
    },
    async read() {
      const chunk = await reader.read();
      if (chunk.done) {
        if (declared !== undefined && seen !== declared)
          throw new RemoteFileError('Incomplete file.');
        await writer?.close();
        hash = digest ? toHex(new Uint8Array(await digest.digest)) : (fallback?.digest() ?? '');
        return chunk;
      }
      const { value } = chunk;
      seen += value.byteLength;
      if (seen > Math.min(declared ?? MAX_REMOTE_FILE_BYTES, MAX_REMOTE_FILE_BYTES)) {
        await cancel();
        throw new RemoteFileError('File exceeds the declared size or byte limit.');
      }
      if (writer) await writer.write(value);
      else fallback?.update(value);
      return chunk;
    },
  };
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

/** Only time a pending source read. Backpressure from WebDAV is not a source stall. */
function downloadBody(
  source: ReadableStream<Uint8Array>,
  maxBytes: number,
  idleTimeoutMs: number,
  declared?: number,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let seen = 0;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let expired = false;
        const timer = setTimeout(() => {
          expired = true;
          void reader.cancel().catch(() => undefined);
        }, idleTimeoutMs);
        try {
          const { done, value } = await reader.read();
          if (expired) throw new RemoteFileError('File download timed out waiting for data.');
          if (done) {
            if (!seen || (declared !== undefined && seen !== declared))
              throw new RemoteFileError('Empty or incomplete file download.');
            controller.close();
            return;
          }
          seen += value.byteLength;
          if (seen > maxBytes)
            throw new RemoteFileError(`File exceeds the ${maxBytes} byte limit.`);
          controller.enqueue(value);
        } catch (error) {
          await reader.cancel().catch(() => undefined);
          throw error instanceof RemoteFileError
            ? error
            : new RemoteFileError('File download interrupted.');
        } finally {
          clearTimeout(timer);
        }
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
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
