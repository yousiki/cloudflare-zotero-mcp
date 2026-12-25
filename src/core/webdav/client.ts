import {
  basicAuthHeader,
  type FetchLike,
  Limiter,
  parseRetryAfter,
  readBounded,
  sleep,
} from '../http.js';
import { type AttachmentProps, parseProp, renderProp } from './prop.js';

export interface Archive {
  bytes: Uint8Array;
  etag?: string;
}

export class ArchiveWriteError extends Error {}

// Allow for headers and Zotero's bookkeeping in addition to an 8 MiB file.
export const MAX_REWRITE_ZIP_BYTES = 9 * 1024 * 1024;

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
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
  private readonly maxDownloadBytes: number;
  private readonly resolveOverride?: string;

  constructor(options: WebDavClientOptions) {
    const trimmed = options.url.trim().replace(/\/+$/, '');
    // Zotero Desktop appends "/zotero" to the configured URL; mirror that so the
    // files land where the desktop client looks for them.
    this.baseUrl = trimmed.endsWith('/zotero') ? trimmed : `${trimmed}/zotero`;
    this.auth = basicAuthHeader(options.username, options.password);
    this.doFetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.maxRetries = options.maxRetries ?? 3;
    this.maxDownloadBytes = options.maxDownloadBytes ?? 64 * 1024 * 1024;
    this.resolveOverride = options.resolveOverride;
  }

  private url(name: string): string {
    return `${this.baseUrl}/${encodeURIComponent(name)}`;
  }

  private async send(
    url: string,
    init: RequestInit & { method: string },
    allowedStatuses: number[] = [],
    options: { retry?: boolean } = {},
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
      const response = await this.limiter.run(() =>
        this.doFetch(url, requestInit).catch(() => {
          throw new Error('WebDAV request failed. Check connectivity and try again.');
        }),
      );
      if (!response.ok) await response.body?.cancel().catch(() => undefined);

      const retryable =
        retry &&
        (response.status === 429 ||
          (response.status >= 500 && response.status < 600 && response.status !== 530));
      if (retryable && attempt < this.maxRetries) {
        const retryAfter = parseRetryAfter(response.headers.get('Retry-After'));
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

  async getArchive(key: string, maxBytes = this.maxDownloadBytes): Promise<Archive | null> {
    const response = await this.send(this.url(`${key}.zip`), { method: 'GET' }, [404]);
    if (response.status === 404) return null;
    if (response.status !== 200 || response.headers.has('Content-Range')) {
      await response.body?.cancel().catch(() => undefined);
      throw new WebDavError(response.status, 'GET', 'Expected the entire archive.');
    }

    const limit = Math.min(maxBytes, this.maxDownloadBytes);
    const size = Number(response.headers.get('Content-Length') ?? Number.NaN);
    const declared =
      !response.headers.has('Content-Encoding') && Number.isSafeInteger(size) && size >= 0
        ? size
        : undefined;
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
    const tag = response.headers.get('ETag');
    return { bytes, etag: tag && /^"[^"]*"$/.test(tag) ? tag : undefined };
  }

  private async propText(key: string): Promise<string | null> {
    const response = await this.send(this.url(`${key}.prop`), { method: 'GET' }, [404]);
    if (response.status === 404 || !response.body) return null;
    const bytes = await readBounded(response.body, 64 * 1024, () => new WebDavError(413, 'GET'));
    return new TextDecoder().decode(bytes);
  }

  async getProp(key: string): Promise<AttachmentProps | null> {
    const xml = await this.propText(key);
    return xml ? parseProp(xml) : null;
  }

  /** A PUT may have taken effect even if the response was lost. Never replay
   * it at the transport layer. Only retry once against the same revision. */
  async putZip(key: string, zipped: Uint8Array, previous: Archive | null = null): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.writeZip(key, zipped, previous);
        return;
      } catch (error) {
        if (error instanceof WebDavError && error.status < 500 && error.status !== 408) throw error;
      }
      const current = await this.observeZip(key);
      if (current && sameBytes(current.bytes, zipped)) return;
      const unchanged =
        previous === null
          ? current === null
          : current &&
            previous.etag &&
            previous.etag === current.etag &&
            sameBytes(current.bytes, previous.bytes);
      if (unchanged) {
        if (attempt === 0 && this.maxRetries > 0) continue;
        throw new ArchiveWriteError(
          'ZIP upload failed. The previous state was unchanged on recheck.',
        );
      }

      // Only repair a missing destination or a short prefix of our own PUT.
      // Require the observed strong ETag when overwriting. A different file
      // may belong to another writer, even if our PUT also failed.
      if (
        previous &&
        (current === null ||
          (current.etag &&
            current.bytes.length < zipped.length &&
            sameBytes(current.bytes, zipped.subarray(0, current.bytes.length))))
      ) {
        try {
          await this.writeZip(key, previous.bytes, current);
        } catch {
          const latest = await this.observeZip(key);
          if (!latest || !sameBytes(latest.bytes, previous.bytes))
            throw new ArchiveWriteError(
              'ZIP may be incomplete. Could not confirm recovery. Check WebDAV before continuing.',
            );
        }
        throw new ArchiveWriteError('ZIP upload failed. The previous ZIP was restored.');
      }
      throw new ArchiveWriteError(
        'ZIP changed or may be incomplete. Check WebDAV before continuing.',
      );
    }
  }

  private async observeZip(key: string) {
    try {
      return await this.getArchive(key, MAX_REWRITE_ZIP_BYTES);
    } catch (error) {
      const hint = error instanceof WebDavError ? ` ${error.message}` : '';
      throw new ArchiveWriteError(
        `ZIP may be incomplete. Check WebDAV because the upload could not be verified.${hint}`,
      );
    }
  }

  private async writeZip(key: string, zipped: Uint8Array, previous: Archive | null) {
    const headers: Record<string, string> = { 'Content-Type': 'application/zip' };
    if (!previous) headers['If-None-Match'] = '*';
    else if (previous.etag) headers['If-Match'] = previous.etag;
    const response = await this.send(
      this.url(`${key}.zip`),
      {
        method: 'PUT',
        headers,
        body: zipped as unknown as BodyInit,
      },
      [],
      { retry: false },
    );
    await response.body?.cancel().catch(() => undefined);
  }

  /**
   * PUT a zip as a stream. `contentLength` is set when known so WebDAV servers
   * that reject chunked PUT still accept the body. Streamed bodies are not
   * retried — the source cannot be replayed.
   */
  async putZipStream(
    key: string,
    body: ReadableStream<Uint8Array>,
    contentLength?: number,
  ): Promise<void> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/zip',
      'If-None-Match': '*',
    };
    if (contentLength !== undefined) headers['Content-Length'] = String(contentLength);
    const response = await this.send(
      this.url(`${key}.zip`),
      {
        method: 'PUT',
        headers,
        body,
      },
      [],
      { retry: false },
    );
    await response.body?.cancel().catch(() => undefined);
  }

  async putProp(key: string, props: AttachmentProps): Promise<void> {
    const body = renderProp(props);
    try {
      const response = await this.send(
        this.url(`${key}.prop`),
        {
          method: 'PUT',
          headers: { 'Content-Type': 'text/xml; charset=utf-8' },
          body,
        },
        [],
        { retry: false },
      );
      await response.body?.cancel().catch(() => undefined);
    } catch (error) {
      if (error instanceof WebDavError && error.status < 500 && error.status !== 408) throw error;
      // A truncated XML file may already contain both values.
      if ((await this.propText(key).catch(() => null)) !== body) throw error;
    }
  }

  /** Removes both halves of the pair. Missing files are not an error. */
  async remove(key: string): Promise<void> {
    for (const suffix of ['.zip', '.prop']) {
      await this.send(this.url(`${key}${suffix}`), { method: 'DELETE' }, [404]);
    }
  }
}
