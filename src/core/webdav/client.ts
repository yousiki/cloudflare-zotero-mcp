import {
  basicAuthHeader,
  blockReader,
  type FetchLike,
  Limiter,
  parseRetryAfter,
  readBounded,
  sleep,
} from '../http.js';
import { type AttachmentProps, parseProp, renderProp } from './prop.js';
import {
  attachmentEntry,
  DIRECTORY_BYTES,
  MAX_REWRITE_ZIP_BYTES,
  streamAttachment,
} from './zip.js';

export interface Archive {
  bytes: Uint8Array;
  etag?: string;
}

export class ArchiveWriteError extends Error {}
type Progress = () => void;

function strongETag(response: Response) {
  const value = response.headers.get('ETag');
  return value && /^"[!#-~\x80-\xff]*"$/.test(value) ? value : undefined;
}

function contentLength(response: Response) {
  const size = Number(response.headers.get('Content-Length') ?? Number.NaN);
  return !response.headers.has('Content-Encoding') && Number.isSafeInteger(size) && size >= 0
    ? size
    : undefined;
}

export class WebDavError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    detail?: string,
  ) {
    super(WebDavError.format(status, method, detail));
    this.name = 'WebDavError';
  }

  private static format(status: number, method: string, detail?: string): string {
    const hint =
      status === 530
        ? ' Cloudflare 530 is Origin DNS. If WEBDAV_URL is an orange-cloud Tunnel hostname, grey-cloud it or set WEBDAV_RESOLVE_OVERRIDE to the tunnel origin.'
        : '';
    return `WebDAV ${method} failed with ${status}.${detail ? ` ${detail}` : ''}${hint}`;
  }
}

export interface WebDavClientOptions {
  /** The WebDAV root as configured in Zotero; `/zotero` is appended if missing. */
  url: string;
  username: string;
  password: string;
  fetch?: FetchLike;
  maxRetries?: number;
  /** Maximum wait for headers or the next block, in milliseconds. */
  timeoutMs?: number;
  /** Refuse to buffer archives larger than this (default 64 MiB). */
  maxDownloadBytes?: number;
  /**
   * Cloudflare `cf.resolveOverride`. Use the Tunnel origin hostname when
   * WEBDAV_URL is an orange-cloud custom hostname (that pairing 530s from a Worker).
   */
  resolveOverride?: string;
}

export class WebDavClient {
  readonly baseUrl: string;
  private readonly auth: string;
  private readonly doFetch: FetchLike;
  private readonly limiter = new Limiter(3);
  private readonly maxRetries: number;
  readonly maxDownloadBytes: number;
  private readonly timeoutMs: number;
  private readonly resolveOverride?: string;

  constructor(options: WebDavClientOptions) {
    const trimmed = options.url.trim().replace(/\/+$/, '');
    // Zotero Desktop appends "/zotero" to the configured URL; mirror that so the
    // files land where the desktop client looks for them.
    this.baseUrl = trimmed.endsWith('/zotero') ? trimmed : `${trimmed}/zotero`;
    this.auth = basicAuthHeader(options.username, options.password);
    this.doFetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.maxRetries = options.maxRetries ?? 3;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.maxDownloadBytes = options.maxDownloadBytes ?? 64 * 1024 * 1024;
    this.resolveOverride = options.resolveOverride;
  }

  private url(name: string): string {
    return `${this.baseUrl}/${encodeURIComponent(name)}`;
  }

  // Time only pending reads. Downstream backpressure is not a download stall.
  private download(body: ReadableStream<Uint8Array>, progress?: Progress) {
    const reader = blockReader(body);
    const timeout = this.timeoutMs;
    return new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          let expired = false;
          const timer = setTimeout(() => {
            expired = true;
            void reader.cancel().catch(() => undefined);
          }, timeout);
          try {
            const { value, done } = await reader.read();
            if (expired) throw new Error('WebDAV download timed out waiting for data.');
            if (done) controller.close();
            else {
              if (value.length) progress?.();
              controller.enqueue(value);
            }
          } catch (error) {
            void reader.cancel().catch(() => undefined);
            throw error;
          } finally {
            clearTimeout(timer);
          }
        },
        cancel: () => reader.cancel(),
      },
      { highWaterMark: 0 },
    );
  }

  private async request(url: string, init: RequestInit, progress?: Progress) {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A PUT can take much longer than the header timeout. Restart the wait
    // each time fetch consumes another block, including the end of the body.
    const reset = () => {
      clearTimeout(timer);
      timer = setTimeout(() => abort.abort(), this.timeoutMs);
    };
    const reader = init.body instanceof ReadableStream ? init.body.getReader() : undefined;
    if (reader) {
      init.body = new ReadableStream(
        {
          async pull(controller) {
            const { value, done } = await reader.read();
            if (timer === undefined) {
              controller.error(new Error('WebDAV upload interrupted.'));
              return;
            }
            if (done || value.byteLength) {
              progress?.();
              reset();
            }
            if (done) controller.close();
            else controller.enqueue(value);
          },
          cancel: () => reader.cancel(),
        },
        { highWaterMark: 0 },
      );
    }
    init.signal = abort.signal;
    const deadline = new Promise<never>((_, reject) => {
      abort.signal.addEventListener('abort', () => reject(new Error('WebDAV request timed out.')));
    });
    reset();
    try {
      const response = this.doFetch(url, init).catch(() => {
        throw new Error('WebDAV request failed. Check connectivity and try again.');
      });
      return await Promise.race([response, deadline]);
    } finally {
      clearTimeout(timer);
      timer = undefined;
      void reader?.cancel().catch(() => undefined);
    }
  }

  private async send(
    url: string,
    init: RequestInit & { method: string },
    allowedStatuses: number[] = [],
    options: { retry?: boolean; progress?: Progress } = {},
  ): Promise<Response> {
    const retry = options.retry ?? true;
    let attempt = 0;
    for (;;) {
      const headers = new Headers(init.headers);
      headers.set('Authorization', this.auth);
      const requestInit: RequestInit = { ...init, headers, redirect: 'manual' };
      if (this.resolveOverride) {
        (requestInit as RequestInit & { cf?: { resolveOverride: string } }).cf = {
          resolveOverride: this.resolveOverride,
        };
      }
      const response = await this.limiter.run(() => {
        options.progress?.();
        return this.request(url, requestInit, options.progress);
      });
      // Only successful GETs have a body the caller will consume.
      if (!response.ok || init.method !== 'GET')
        await response.body?.cancel().catch(() => undefined);

      const retryable =
        retry &&
        (response.status === 429 ||
          (response.status >= 500 && response.status < 600 && response.status !== 530));
      if (retryable && attempt < this.maxRetries) {
        const retryAfter = parseRetryAfter(response.headers.get('Retry-After'));
        if (retryAfter > 60) throw new WebDavError(response.status, init.method);
        await sleep(retryAfter > 0 ? retryAfter * 1000 : 2 ** attempt * 400);
        attempt++;
        continue;
      }

      if (!response.ok && !allowedStatuses.includes(response.status)) {
        throw new WebDavError(response.status, init.method);
      }
      return response;
    }
  }

  /** Cheap reachability + credentials check. */
  async verify(): Promise<{ ok: boolean; status: number }> {
    const response = await this.send(
      `${this.baseUrl}/`,
      { method: 'OPTIONS' },
      [401, 403, 404, 405],
    );
    return { ok: response.ok, status: response.status };
  }

  async exists(key: string): Promise<boolean> {
    const response = await this.send(this.url(`${key}.zip`), { method: 'HEAD' }, [404]);
    return response.status !== 404;
  }

  /** Returns the raw zip bytes, or null when the attachment is not on the server. */
  async getZip(key: string): Promise<Uint8Array | null> {
    return (await this.getArchive(key))?.bytes ?? null;
  }

  /** Ask for just the central directory. If ranges are ignored, retain a
   * bounded suffix and fetch the same revision again for the payload. */
  async inspectZip(key: string, preview = false, progress?: Progress) {
    const response = await this.send(
      this.url(`${key}.zip`),
      {
        method: 'GET',
        headers: { Range: `bytes=-${DIRECTORY_BYTES}`, 'Cache-Control': 'no-cache' },
      },
      [404],
      { progress },
    );
    if (response.status === 404) return null;
    const etag = strongETag(response);
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range') ?? '');
    const total = range ? Number(range[3]) : contentLength(response);
    const reader = response.body && this.download(response.body, progress).getReader();
    const tooLarge = () => new WebDavError(413, 'GET', 'Archive exceeds the ZIP size limit.');
    try {
      if ((total ?? 0) > MAX_REWRITE_ZIP_BYTES) throw tooLarge();
      // Never scan a whole remote archive for a dry run.
      if (preview && !range && (total ?? Infinity) > DIRECTORY_BYTES) return null;
      if (!etag) throw new ArchiveWriteError('A strong WebDAV ETag is required.');
      if (
        !reader ||
        (range
          ? response.status !== 206 ||
            Number(range[2]) + 1 !== total ||
            Number(range[1]) !== Math.max(0, Number(total) - DIRECTORY_BYTES)
          : response.status !== 200 || response.headers.has('Content-Range'))
      )
        throw new WebDavError(response.status, 'GET', 'Expected a complete ZIP directory.');
      const tail = new Uint8Array(DIRECTORY_BYTES);
      let length = range ? Number(range[1]) : 0;

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > MAX_REWRITE_ZIP_BYTES) throw tooLarge();
        if (total !== undefined && length > total)
          throw new WebDavError(502, 'GET', 'ZIP response exceeded its declared length.');
        const n = Math.min(tail.length, value.length);
        tail.copyWithin(0, n);
        tail.set(value.subarray(value.length - n), tail.length - n);
      }
      if (total !== undefined && total !== length)
        throw new WebDavError(502, 'GET', 'Incomplete ZIP directory.');
      const bytes = tail.subarray(Math.max(0, tail.length - length));
      const entry = attachmentEntry(bytes, length);
      const open = async () => {
        if (length <= tail.length) return streamAttachment(new Blob([bytes]).stream(), entry);
        const archive = await this.openArchive(key, progress);
        if (
          !archive?.body ||
          archive.etag !== etag ||
          (archive.declared !== undefined && archive.declared !== length)
        ) {
          await archive?.body?.cancel().catch(() => undefined);
          throw new ArchiveWriteError('WebDAV file changed. Read it again.');
        }
        return streamAttachment(archive.body, entry);
      };
      return { etag, bytes: entry.size, open };
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }

  private async openArchive(key: string, progress?: Progress) {
    const response = await this.send(
      this.url(`${key}.zip`),
      { method: 'GET', headers: { 'Cache-Control': 'no-cache' } },
      [404],
      { progress },
    );
    if (response.status === 404) return null;
    if (response.status !== 200 || response.headers.has('Content-Range')) {
      await response.body?.cancel().catch(() => undefined);
      throw new WebDavError(response.status, 'GET', 'Expected the entire archive.');
    }

    return {
      body: response.body && this.download(response.body, progress),
      etag: strongETag(response),
      declared: contentLength(response),
    };
  }

  async getArchive(key: string): Promise<Archive | null> {
    const response = await this.openArchive(key);
    if (!response) return null;
    const limit = this.maxDownloadBytes;
    const { declared } = response;
    const bytes = response.body
      ? await readBounded(
          response.body,
          limit,
          () => new WebDavError(413, 'GET', `Archive exceeds the ${limit} byte limit.`),
          declared,
        )
      : new Uint8Array();
    if (declared !== undefined && declared !== bytes.length)
      throw new WebDavError(502, 'GET', 'Incomplete archive download.');
    return { bytes, etag: response.etag };
  }

  private async propText(key: string, progress?: Progress): Promise<string | null> {
    const response = await this.send(this.url(`${key}.prop`), { method: 'GET' }, [404], {
      progress,
    });
    if (response.status === 404 || !response.body) return null;
    const bytes = await readBounded(
      this.download(response.body, progress),
      64 * 1024,
      () => new WebDavError(413, 'GET'),
    );
    return new TextDecoder().decode(bytes);
  }

  async getProp(key: string): Promise<AttachmentProps | null> {
    const xml = await this.propText(key);
    return xml ? parseProp(xml) : null;
  }

  /** PUT is always create-only. A streamed source cannot be replayed. */
  async putZip(
    key: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
    contentLength?: number,
    progress?: Progress,
  ) {
    const headers: Record<string, string> = {
      'Content-Type': 'application/zip',
      'If-None-Match': '*',
    };
    if (contentLength !== undefined) headers['Content-Length'] = String(contentLength);
    const response = await this.send(
      this.url(`${key}.zip`),
      { method: 'PUT', headers, body: body as BodyInit },
      [],
      { retry: false, progress },
    );
    return strongETag(response);
  }

  private async statZip(key: string, progress?: Progress) {
    const response = await this.send(
      this.url(`${key}.zip`),
      { method: 'HEAD', headers: { 'Cache-Control': 'no-cache' } },
      [404],
      { progress },
    );
    if (response.status === 404) return null;
    if (response.status !== 200 || response.headers.has('Content-Range'))
      throw new WebDavError(response.status, 'HEAD');
    return { etag: strongETag(response), size: contentLength(response) };
  }

  /** Only MOVE can touch the destination. A failed MOVE may have removed it
   * already, so never put cleanup in a finally block around the move. */
  async publishZip(
    key: string,
    previous: string | null,
    upload: (stage: string) => Promise<{ length: number; etag?: string }>,
    progress?: Progress,
  ) {
    const stage = `mcp-${key}-${crypto.randomUUID()}`;
    const url = this.url(`${stage}.zip`);
    const discard = async (error: unknown): Promise<never> => {
      const detail =
        error instanceof WebDavError || error instanceof ArchiveWriteError
          ? error.message
          : 'Check the source and connection.';
      let cleanup = '';
      try {
        const response = await this.send(url, { method: 'DELETE' }, [404], { retry: false });
        if (response.status === 404) cleanup = ` Check for a late upload at ${stage}.zip.`;
        else if (![200, 204].includes(response.status)) throw new Error();
      } catch {
        cleanup = ` Cleanup unconfirmed. Check ${stage}.zip.`;
      }
      throw new ArchiveWriteError(`ZIP not published. ${detail}${cleanup}`);
    };
    const sent = await upload(stage).catch((error) => {
      // A create-only conflict means the existing name isn't ours.
      if (error instanceof WebDavError && error.status === 412) throw error;
      return discard(error);
    });
    const staged = await this.statZip(stage, progress).catch(discard);
    if (sent.etag && staged?.etag && sent.etag !== staged.etag)
      throw new ArchiveWriteError(`ZIP not published. Temporary file changed. Check ${stage}.zip.`);
    if (!staged?.etag || staged.size !== sent.length)
      return discard(new ArchiveWriteError('Temporary ZIP could not be verified.'));
    const destination = await this.statZip(key, progress).catch(discard);
    if ((destination === null ? null : destination.etag) !== previous)
      return discard(new ArchiveWriteError('WebDAV file changed. Read it again.'));

    try {
      const headers = {
        Destination: new URL(this.url(`${key}.zip`)).pathname,
        Overwrite: previous ? 'T' : 'F',
        'If-Match': staged.etag,
      };
      const response = await this.send(url, { method: 'MOVE', headers }, [], {
        retry: false,
        progress,
      });
      if (response.status === 201 || response.status === 204) return;
      throw new WebDavError(response.status, 'MOVE');
    } catch (error) {
      // hacdias removes the destination before renaming. A timeout can
      // also leave a MOVE in flight. Both cases need the complete source.
      const [current, temp] = await Promise.all([
        this.statZip(key, progress).catch(() => undefined),
        this.statZip(stage, progress).catch(() => undefined),
      ]);
      if (temp === null && current?.etag === staged.etag && current.size === staged.size) return;
      if (
        temp?.etag === staged.etag &&
        error instanceof WebDavError &&
        (previous === null
          ? current === null && [403, 405, 501].includes(error.status)
          : current?.etag === previous && [403, 405, 412, 501].includes(error.status))
      )
        return discard(error);
      const status = error instanceof WebDavError ? ` (${error.status})` : '';
      const location = current === null ? 'Destination missing. ' : '';
      throw new ArchiveWriteError(
        `ZIP MOVE unconfirmed${status}. ${location}Check ${key}.zip and ${stage}.zip. Preserve any temporary copy.`,
      );
    }
  }

  async putProp(key: string, props: AttachmentProps, progress?: Progress): Promise<void> {
    const body = renderProp(props);
    try {
      await this.send(
        this.url(`${key}.prop`),
        {
          method: 'PUT',
          headers: { 'Content-Type': 'text/xml; charset=utf-8' },
          body,
        },
        [],
        { progress },
      );
    } catch (error) {
      if (error instanceof WebDavError && error.status < 500 && error.status !== 408) throw error;
      // A truncated XML file may already contain both values.
      if ((await this.propText(key, progress).catch(() => null)) !== body) throw error;
    }
  }

  /** Removes both halves of the pair. Missing files are not an error. */
  async remove(key: string): Promise<void> {
    for (const suffix of ['.zip', '.prop']) {
      await this.send(this.url(`${key}${suffix}`), { method: 'DELETE' }, [404]);
    }
  }
}
