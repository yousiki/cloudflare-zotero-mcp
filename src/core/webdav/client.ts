import { basicAuthHeader, type FetchLike, Limiter, parseRetryAfter, sleep } from '../http.js';
import { type AttachmentProps, parseProp, renderProp } from './prop.js';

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

  async getArchive(key: string): Promise<{ bytes: Uint8Array; etag?: string } | null> {
    const response = await this.send(this.url(`${key}.zip`), { method: 'GET' }, [404]);
    if (response.status === 404) return null;

    const declared = Number(response.headers.get('Content-Length') ?? Number.NaN);
    if (Number.isFinite(declared) && declared > this.maxDownloadBytes) {
      throw new WebDavError(
        413,
        'GET',
        `archive is ${declared} bytes, over the ${this.maxDownloadBytes} byte limit`,
      );
    }

    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > this.maxDownloadBytes) {
      throw new WebDavError(
        413,
        'GET',
        `archive is ${buffer.byteLength} bytes, over the ${this.maxDownloadBytes} byte limit`,
      );
    }
    const tag = response.headers.get('ETag');
    return { bytes: new Uint8Array(buffer), etag: tag && /^"[^"]*"$/.test(tag) ? tag : undefined };
  }

  async getProp(key: string): Promise<AttachmentProps | null> {
    const response = await this.send(this.url(`${key}.prop`), { method: 'GET' }, [404]);
    if (response.status === 404) return null;
    return parseProp(await response.text());
  }

  async putZip(key: string, zipped: Uint8Array, etag?: string): Promise<void> {
    await this.send(this.url(`${key}.zip`), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/zip', ...(etag ? { 'If-Match': etag } : {}) },
      body: zipped as unknown as BodyInit,
    });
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
    etag?: string,
  ): Promise<void> {
    const headers: Record<string, string> = { 'Content-Type': 'application/zip' };
    if (etag) headers['If-Match'] = etag;
    if (contentLength !== undefined) headers['Content-Length'] = String(contentLength);
    await this.send(
      this.url(`${key}.zip`),
      {
        method: 'PUT',
        headers,
        body,
      },
      [],
      { retry: false },
    );
  }

  async putProp(key: string, props: AttachmentProps): Promise<void> {
    await this.send(this.url(`${key}.prop`), {
      method: 'PUT',
      headers: { 'Content-Type': 'text/xml; charset=utf-8' },
      body: renderProp(props),
    });
  }

  /** Removes both halves of the pair. Missing files are not an error. */
  async remove(key: string): Promise<void> {
    for (const suffix of ['.zip', '.prop']) {
      await this.send(this.url(`${key}${suffix}`), { method: 'DELETE' }, [404]);
    }
  }
}
