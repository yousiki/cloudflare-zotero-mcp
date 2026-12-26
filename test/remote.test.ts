import { describe, expect, spyOn, test } from 'bun:test';
import {
  MAX_REMOTE_FILE_BYTES,
  openRemoteFile,
  openRemotePdf,
  RemoteFileError,
} from '../src/core/attachment/remote.js';
import { AttachmentWriter } from '../src/core/attachment/write.js';
import { md5Hex } from '../src/core/http.js';
import { Md5Hasher, md5Fallback } from '../src/core/md5.js';
import { WebDavClient } from '../src/core/webdav/client.js';
import { storedZipSize, unzipAttachment, zipStoredStream } from '../src/core/webdav/zip.js';
import { ZoteroClient } from '../src/core/zotero/client.js';
import { jsonResponse, pathOf, route, stubFetch } from './helpers.js';

const PDF = new TextEncoder().encode('%PDF-1.7\nstream of pretend pdf bytes');

describe('Md5Hasher', () => {
  test('matches the one-shot fallback across chunk sizes', () => {
    const payload = new Uint8Array(10_000);
    for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
    const expected = md5Fallback(payload);
    for (const size of [1, 63, 64, 65, 511, 512, 1000]) {
      const hasher = new Md5Hasher();
      for (let offset = 0; offset < payload.length; offset += size) {
        hasher.update(payload.subarray(offset, offset + size));
      }
      expect(hasher.digest()).toBe(expected);
    }
  });
});

describe('stored zip stream', () => {
  test('round-trips without buffering a second copy of the file', async () => {
    const stream = zipStoredStream('paper.pdf', new Blob([PDF]).stream().getReader());
    const zipped = new Uint8Array(await new Response(stream).arrayBuffer());
    expect(zipped.byteLength).toBe(storedZipSize('paper.pdf', PDF.byteLength));
    const unzipped = unzipAttachment(zipped);
    expect(unzipped.filename).toBe('paper.pdf');
    expect(unzipped.data).toEqual(PDF);
  });
});

describe('openRemotePdf', () => {
  test('rejects a declared size over the remote cap without reading the body', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(PDF);
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchLike = async () =>
      new Response(body, {
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Length': String(MAX_REMOTE_FILE_BYTES + 1),
        },
      });

    await expect(
      openRemotePdf('https://arxiv.org/pdf/2609.01560', { fetch: fetchLike }),
    ).rejects.toBeInstanceOf(RemoteFileError);
    expect(cancelled).toBe(true);
  });

  test('rejects a landing page that is not a PDF', async () => {
    const html = new TextEncoder().encode('<html>login</html>');
    const fetchLike = async () => new Response(html, { headers: { 'Content-Type': 'text/html' } });
    await expect(openRemotePdf('https://example.com/paper', { fetch: fetchLike })).rejects.toThrow(
      /rather than a PDF/,
    );
  });
});

describe('AttachmentWriter.createFromStream', () => {
  test('uploads a stored zip and records the source MD5', async () => {
    const zotero = stubFetch([
      route('GET', '/items/new', () =>
        jsonResponse({
          itemType: 'attachment',
          linkMode: 'imported_file',
          title: '',
          filename: '',
        }),
      ),
      route('POST', '/users/1/items', () =>
        jsonResponse({ success: { '0': 'ATTA0001' }, unchanged: {}, failed: {} }),
      ),
      route('GET', '/users/1/items/ATTA0001', () =>
        jsonResponse({
          key: 'ATTA0001',
          version: 5,
          library: { type: 'user', id: 1, name: 'me' },
          data: { key: 'ATTA0001', version: 5, itemType: 'attachment', filename: 'paper.pdf' },
        }),
      ),
      route('PATCH', '/users/1/items/ATTA0001', () => new Response(null, { status: 204 })),
    ]);
    const dav = stubFetch([
      { match: (r) => r.method === 'PUT', respond: () => new Response(null, { status: 201 }) },
    ]);

    const writer = new AttachmentWriter(
      new ZoteroClient({ apiKey: 'k', libraryId: 1, fetch: zotero.fetch }),
      new WebDavClient({
        url: 'https://dav.example.com',
        username: 'u',
        password: 'p',
        fetch: dav.fetch,
      }),
    );

    const result = await writer.createFromStream({
      parentItemKey: 'PARE0001',
      filename: 'paper.pdf',
      body: new Blob([PDF]).stream(),
      byteLength: PDF.byteLength,
      contentType: 'application/pdf',
    });

    expect(result.attachmentKey).toBe('ATTA0001');
    expect(result.md5).toBe(await md5Hex(PDF));
    expect(result.bytes).toBe(PDF.byteLength);
    expect(dav.requests[0]?.headers['content-length']).toBe(
      String(storedZipSize('paper.pdf', PDF.byteLength)),
    );
    expect(unzipAttachment(dav.requests[0]?.binaryBody as Uint8Array).data).toEqual(PDF);
    expect(pathOf(dav.requests[0]?.url as string)).toBe('/zotero/ATTA0001.zip');
  });
});

describe('WebDAV 530', () => {
  test('explains Origin DNS on a 530 PUT', async () => {
    const stub = stubFetch([
      {
        match: () => true,
        respond: () => new Response('error code: 530', { status: 530 }),
      },
    ]);
    const client = new WebDavClient({
      url: 'https://dav.example.com',
      username: 'u',
      password: 'p',
      fetch: stub.fetch,
    });
    await expect(client.putZip('ABCD1234', new Uint8Array([1, 2, 3]))).rejects.toThrow(
      /Origin DNS/,
    );
  });
});

describe('file source policy', () => {
  test('resolves relative links and follows HTTPS publisher and CDN hops', async () => {
    const requests: string[] = [];
    const remote = await openRemotePdf('https://publisher.example.org/article', {
      fetch: async (url, init) => {
        expect(init?.redirect).toBe('manual');
        requests.push(url);
        if (requests.length === 1)
          return new Response(null, { status: 302, headers: { Location: '/paper' } });
        if (requests.length === 2)
          return new Response(null, {
            status: 307,
            headers: { Location: 'https://cdn.example.org/book.pdf?signature=sample' },
          });
        return new Response(PDF);
      },
    });
    expect(requests).toEqual([
      'https://publisher.example.org/article',
      'https://publisher.example.org/paper',
      'https://cdn.example.org/book.pdf?signature=sample',
    ]);
    expect(await new Response(remote.stream).text()).toContain('%PDF');
  });
  test('checks each destination before contacting it', async () => {
    for (const target of [
      'http://example.org:8080',
      'https://localhost',
      'https://127.0.0.1',
      'https://[::1]',
      'https://example.internal',
      'https://user@example.org',
      'https://example.org:8443',
      'file:///example',
    ]) {
      let calls = 0;
      const transport = async () => {
        calls++;
        return new Response(null, { status: 302, headers: { Location: target } });
      };
      await expect(openRemotePdf(target, { fetch: transport })).rejects.toThrow();
      expect(calls).toBe(0);
      await expect(openRemotePdf('https://example.org', { fetch: transport })).rejects.toThrow();
      expect(calls).toBe(1);
    }
  });
  test('bounds redirect chains and omits temporary links from network errors', async () => {
    let count = 0;
    await expect(
      openRemotePdf('https://example.org', {
        fetch: async () => {
          count++;
          return new Response(null, { status: 301, headers: { Location: '/paper' } });
        },
      }),
    ).rejects.toThrow(/redirect/i);
    expect(count).toBeLessThanOrEqual(6);
    const url = 'https://example.org/file?signature=sample';
    const error = await openRemotePdf(url, {
      fetch: async () => {
        throw new Error(url);
      },
    }).catch((e) => String(e));
    expect(String(error)).not.toContain('signature');
  });
});

describe('upstream request boundaries', () => {
  test('keeps private headers on the configured service and omits upstream error bodies', async () => {
    const modes: (string | undefined)[] = [];
    const fetcher = async (_url: string, init?: RequestInit) => {
      modes.push(init?.redirect);
      return new Response('private sample', {
        status: 302,
        headers: { Location: 'https://files.example.org' },
      });
    };
    const dav = new WebDavClient({
      url: 'https://dav.example.org/private',
      username: 'a',
      password: 'b',
      fetch: fetcher,
    });
    const zotero = new ZoteroClient({ apiKey: 'k', libraryId: 1, fetch: fetcher });
    for (const promise of [dav.getZip('TEST0001'), zotero.getItem('TEST0001')]) {
      const error = await promise.catch((e) => String(e));
      expect(String(error)).toContain('302');
      expect(String(error)).not.toContain('private');
      expect(String(error)).not.toContain('TEST0001');
    }
    expect(modes).toEqual(['manual', 'manual']);
  });
  test('keeps malformed service payloads out of tool errors', async () => {
    const zotero = new ZoteroClient({
      apiKey: 'k',
      libraryId: 1,
      fetch: async () => new Response('private sample'),
    });
    const err = await zotero.getItem('TEST0001').catch((e) => String(e));
    expect(String(err)).not.toContain('private');
    expect(String(err)).toContain('Zotero');
  });
});

describe('remote transfer lifetime', () => {
  const url = 'https://example.org/file.pdf';
  test('upgrades the initial HTTP URL but never follows a downgrade', async () => {
    const calls: string[] = [];
    await expect(
      openRemotePdf('http://example.org/file.pdf', {
        fetch: async (target) => {
          calls.push(target);
          return new Response(null, {
            status: 302,
            headers: { Location: 'http://other.example.org/next' },
          });
        },
      }),
    ).rejects.toThrow(/HTTPS/);
    expect(calls).toEqual([url]);
  });

  test('stops the header timer after redirects and allows a slower active body', async () => {
    let signal: AbortSignal | null | undefined;
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const clock = spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(5));
    try {
      const remote = await openRemoteFile(url, {
        headerTimeoutMs: 5,
        idleTimeoutMs: 100,
        fetch: async (_target, init) => {
          signal = init?.signal;
          return new Response(
            new ReadableStream({
              async start(controller) {
                controller.enqueue(PDF);
                await Bun.sleep(20);
                controller.enqueue(PDF);
                controller.close();
              },
            }),
          );
        },
      });
      expect((await new Response(remote.stream).arrayBuffer()).byteLength).toBe(PDF.length * 2);
      expect(signal?.aborted).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });
  test('bounds the wait for final headers', async () => {
    const result = openRemoteFile(url, {
      headerTimeoutMs: 5,
      fetch: async (target, init) => {
        if (target === url)
          return new Response(null, { status: 302, headers: { Location: '/next' } });
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(new Response(PDF)), 100);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('timeout'));
          });
        });
      },
    });
    await expect(result).rejects.toThrow(/download|timed out/i);
  });
  test('cancels a stalled source while waiting for its next chunk', async () => {
    let cancelled = false;
    const remote = await openRemoteFile(url, {
      idleTimeoutMs: 10,
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(PDF);
            },
            cancel() {
              cancelled = true;
            },
          }),
        ),
    });
    const read = new Response(remote.stream).arrayBuffer();
    await expect(Promise.race([read, Bun.sleep(200)])).rejects.toThrow(/idle|timed out/i);
    expect(cancelled).toBe(true);
  });
  for (const failure of ['item creation', 'ZIP rejection', 'transport holding a reader']) {
    test(`cancels unused source data on failure during ${failure}`, async () => {
      let cancelled = false;
      const writer = new AttachmentWriter(
        new ZoteroClient({
          apiKey: 'k',
          libraryId: 1,
          fetch: async () =>
            failure === 'item creation'
              ? new Response(null, { status: 403 })
              : jsonResponse({ success: { 0: 'FILE0001' } }),
        }),
        new WebDavClient({
          url: 'https://dav.example.org',
          username: 'u',
          password: 'p',
          fetch: async (_url, init) => {
            if (failure === 'ZIP rejection') return new Response(null, { status: 403 });
            if (init?.body instanceof ReadableStream) init.body.getReader();
            throw new Error('closed');
          },
        }),
      );
      await expect(
        writer.createFromStream({
          filename: 'file.pdf',
          body: new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
        }),
      ).rejects.toThrow();
      expect(cancelled).toBe(true);
    });
  }
});
