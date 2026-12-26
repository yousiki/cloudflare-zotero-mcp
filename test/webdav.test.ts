import { describe, expect, test } from 'bun:test';
import { zipSync } from 'fflate';
import { WebDavClient, WebDavError } from '../src/core/webdav/client.js';
import { parseProp, renderProp } from '../src/core/webdav/prop.js';
import { AttachmentZipError, unzipAttachment, zipAttachment } from '../src/core/webdav/zip.js';
import { pathOf, route, stubFetch } from './helpers.js';

const creds = { username: 'user', password: 'pass' };

describe('prop files', () => {
  test('round-trips', () => {
    const props = { mtime: 1712345678901, hash: '5eb63bbbe01eeed093cb22bb8f5acdc3' };
    expect(parseProp(renderProp(props))).toEqual(props);
  });

  test('parses whitespace-tolerant XML from other clients', () => {
    const parsed = parseProp(
      '<properties version="1">\r\n\t<mtime> 1700000000000 </mtime>\r\n\t<hash>D41D8CD98F00B204E9800998ECF8427E</hash>\r\n</properties>',
    );
    expect(parsed).toEqual({ mtime: 1700000000000, hash: 'd41d8cd98f00b204e9800998ecf8427e' });
  });

  test('returns null for malformed content', () => {
    expect(parseProp('<properties version="1"></properties>')).toBeNull();
    expect(parseProp('not xml at all')).toBeNull();
  });
});

describe('attachment zips', () => {
  test('round-trips a single file', () => {
    const data = new TextEncoder().encode('%PDF-1.7 pretend');
    const unzipped = unzipAttachment(zipAttachment('paper.pdf', data));
    expect(unzipped.filename).toBe('paper.pdf');
    expect(unzipped.data).toEqual(data);
  });

  test('skips the desktop client full-text cache entries', () => {
    const payload = new TextEncoder().encode('real content');
    const archive = zipSync({
      '.zotero-ft-cache': new TextEncoder().encode('cached text'),
      '.zotero-ft-info': new TextEncoder().encode('version=1'),
      'Smith - 2020 - Paper.pdf': payload,
    });

    const unzipped = unzipAttachment(archive);

    expect(unzipped.filename).toBe('Smith - 2020 - Paper.pdf');
    expect(unzipped.data).toEqual(payload);
  });

  test('prefers the filename recorded on the Zotero item', () => {
    const wanted = new TextEncoder().encode('wanted');
    const archive = zipSync({
      'other.pdf': new TextEncoder().encode('other'),
      'wanted.pdf': wanted,
    });

    expect(unzipAttachment(archive, 'wanted.pdf').data).toEqual(wanted);
  });

  test('fails loudly when the archive holds only bookkeeping files', () => {
    const archive = zipSync({ '.zotero-ft-cache': new TextEncoder().encode('x') });
    expect(() => unzipAttachment(archive)).toThrow(AttachmentZipError);
  });
});

describe('WebDavClient', () => {
  test('bounds the response header wait and aborts a stalled request', async () => {
    let signal: AbortSignal | null | undefined;
    const dav = new WebDavClient({
      url: 'https://dav.example.com',
      ...creds,
      timeoutMs: 20,
      fetch: async (_, init) => {
        signal = init?.signal;
        await Bun.sleep(100);
        return new Response(null);
      },
    });
    await expect(dav.exists('ATTA0001')).rejects.toThrow(/timed out/i);
    expect(signal?.aborted).toBe(true);
  });

  test('cancels stalled archive and property reads', async () => {
    let cancelled = 0;
    const dav = new WebDavClient({
      url: 'https://dav.example.com',
      ...creds,
      timeoutMs: 20,
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array([1]));
            },
            cancel() {
              cancelled++;
            },
          }),
          { headers: { ETag: '"1"' } },
        ),
    });
    await expect(dav.getZip('ATTA0001')).rejects.toThrow(/timed out/i);
    await expect(dav.getProp('ATTA0001')).rejects.toThrow(/timed out/i);
    await expect(dav.inspectZip('ATTA0001')).rejects.toThrow(/timed out/i);
    expect(cancelled).toBe(3);
  }, 1000);

  test('progress extends both upload and download timeouts', async () => {
    function slowStream() {
      let sent = 0;
      return new ReadableStream<Uint8Array>({
        async pull(c) {
          await Bun.sleep(12);
          if (++sent > 6) c.close();
          else c.enqueue(new Uint8Array([sent]));
        },
      });
    }
    const dav = new WebDavClient({
      url: 'https://dav.example.com',
      ...creds,
      timeoutMs: 45,
      fetch: async (_, init) => {
        if (init?.method === 'GET') return new Response(slowStream());
        await new Response(init?.body).arrayBuffer();
        return new Response(null, { headers: { ETag: '"new"' } });
      },
    });
    expect(await dav.putZip('ATTA0001', slowStream())).toBe('"new"');
    expect(await dav.getZip('ATTA0001')).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6]));
  });

  test('ends a pending body read when an upload stalls', async () => {
    let cancelled = false;
    let interrupted: Promise<boolean> | undefined;
    const dav = new WebDavClient({
      url: 'https://dav.example.com',
      ...creds,
      timeoutMs: 20,
      fetch: async (_, init) => {
        if (init?.body instanceof ReadableStream)
          interrupted = init.body
            .getReader()
            .read()
            .then(
              () => false,
              () => true,
            );
        await Bun.sleep(100);
        return new Response(null);
      },
    });
    const source = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    await expect(dav.putZip('ATTA0001', source)).rejects.toThrow(/timed out/i);
    expect(cancelled).toBe(true);
    expect(await Promise.race([interrupted, Bun.sleep(150)])).toBe(true);
  });

  test('appends /zotero to the configured root exactly once', () => {
    const a = new WebDavClient({ url: 'https://dav.example.com/dav/', ...creds });
    const b = new WebDavClient({ url: 'https://dav.example.com/dav/zotero', ...creds });
    expect(a.baseUrl).toBe('https://dav.example.com/dav/zotero');
    expect(b.baseUrl).toBe('https://dav.example.com/dav/zotero');
  });

  test('sends basic auth and writes the zip/prop pair', async () => {
    const stub = stubFetch([
      { match: (r) => r.method === 'PUT', respond: () => new Response(null, { status: 201 }) },
    ]);
    const client = new WebDavClient({
      url: 'https://dav.example.com',
      ...creds,
      fetch: stub.fetch,
    });

    await client.putZip('ABCD1234', zipAttachment('a.pdf', new Uint8Array([1, 2, 3])));
    await client.putProp('ABCD1234', { mtime: 100, hash: 'd41d8cd98f00b204e9800998ecf8427e' });

    expect(pathOf(stub.requests[0]?.url as string)).toBe('/zotero/ABCD1234.zip');
    expect(pathOf(stub.requests[1]?.url as string)).toBe('/zotero/ABCD1234.prop');
    expect(stub.requests[0]?.headers.authorization).toBe(`Basic ${btoa('user:pass')}`);
    expect(stub.requests[1]?.body).toContain('<hash>d41d8cd98f00b204e9800998ecf8427e</hash>');
  });

  test('treats a missing file as null rather than an error', async () => {
    const stub = stubFetch([
      route('GET', '/zotero/MISSING1.zip', () => new Response('nope', { status: 404 })),
    ]);
    const client = new WebDavClient({
      url: 'https://dav.example.com',
      ...creds,
      fetch: stub.fetch,
    });

    expect(await client.getZip('MISSING1')).toBeNull();
  });

  test('refuses archives past the size limit', async () => {
    const stub = stubFetch([
      route(
        'GET',
        '/zotero/BIG.zip',
        () => new Response('x', { headers: { 'Content-Length': '99999999' } }),
      ),
    ]);
    const client = new WebDavClient({
      url: 'https://dav.example.com',
      ...creds,
      fetch: stub.fetch,
      maxDownloadBytes: 1024,
    });

    await expect(client.getZip('BIG')).rejects.toBeInstanceOf(WebDavError);
  });

  test('retries transient server errors', async () => {
    let calls = 0;
    const stub = stubFetch([
      route('GET', '/zotero/FLAKY.zip', () => {
        calls++;
        return calls === 1
          ? new Response('busy', { status: 503, headers: { 'Retry-After': '0' } })
          : new Response(new Uint8Array([1, 2, 3]));
      }),
    ]);
    const client = new WebDavClient({
      url: 'https://dav.example.com',
      ...creds,
      fetch: stub.fetch,
    });

    expect(await client.getZip('FLAKY')).toEqual(new Uint8Array([1, 2, 3]));
    expect(calls).toBe(2);
  });

  test('deletes both halves of the pair and tolerates 404s', async () => {
    const stub = stubFetch([
      { match: (r) => r.method === 'DELETE', respond: () => new Response(null, { status: 404 }) },
    ]);
    const client = new WebDavClient({
      url: 'https://dav.example.com',
      ...creds,
      fetch: stub.fetch,
    });

    await client.remove('ABCD1234');

    expect(stub.requests.map((r) => pathOf(r.url))).toEqual([
      '/zotero/ABCD1234.zip',
      '/zotero/ABCD1234.prop',
    ]);
  });
});

test('stops an unbounded archive stream at the byte limit', async () => {
  let cancelled = false;
  let reads = 0;
  const client = new WebDavClient({
    url: 'https://dav.example.org',
    ...creds,
    maxDownloadBytes: 4,
    fetch: async () =>
      new Response(
        new ReadableStream({
          pull(c) {
            if (++reads > 8) c.close();
            else c.enqueue(new Uint8Array(3));
          },
          cancel() {
            cancelled = true;
          },
        }),
      ),
  });
  await expect(client.getArchive('TEST0001')).rejects.toThrow(/limit/);
  expect(cancelled).toBe(true);
  expect(reads).toBeLessThan(5);
});
test('enforces the combined expanded byte limit before unpacking', () => {
  const bytes = zipSync({ '1.pdf': new Uint8Array(50), '2.pdf': new Uint8Array(50) });
  expect(() => unzipAttachment(bytes, undefined, 90)).toThrow(/limit/);
});

test('stops immediately when the server declines the initial archive write', async () => {
  for (const status of [401, 403, 404, 412, 413, 423]) {
    const dav = stubFetch([{ match: () => true, respond: () => new Response(null, { status }) }]);
    const client = new WebDavClient({ url: 'https://dav.example.org', ...creds, fetch: dav.fetch });
    await expect(client.putZip('FILE0001', new Uint8Array([1]))).rejects.toThrow(String(status));
    expect(dav.requests.map((r) => r.method)).toEqual(['PUT']);
  }
});

for (const status of [429, 502, 503]) {
  test(`retries the same sidecar after a temporary ${status}`, async () => {
    const props = { mtime: 9000, hash: 'd41d8cd98f00b204e9800998ecf8427e' };
    let attempts = 0;
    const dav = stubFetch([
      route(
        'PUT',
        '/zotero/FILE0001.prop',
        () => new Response(null, { status: ++attempts === 1 ? status : 201 }),
      ),
      route('GET', '/zotero/FILE0001.prop', () => new Response(null, { status: 404 })),
    ]);
    const client = new WebDavClient({
      url: 'https://dav.example.org',
      ...creds,
      maxRetries: 1,
      fetch: dav.fetch,
    });
    await client.putProp('FILE0001', props);
    expect(dav.requests.map((r) => r.method)).toEqual(['PUT', 'PUT']);
    expect(dav.requests.map((r) => r.body)).toEqual([renderProp(props), renderProp(props)]);
  });
}

test('bounds sidecar retries and checks the last outcome', async () => {
  const props = { mtime: 9000, hash: 'd41d8cd98f00b204e9800998ecf8427e' };
  const dav = stubFetch([
    route('PUT', '/zotero/FILE0001.prop', () => new Response(null, { status: 503 })),
    route('GET', '/zotero/FILE0001.prop', () => new Response(null, { status: 404 })),
  ]);
  const client = new WebDavClient({
    url: 'https://dav.example.org',
    ...creds,
    maxRetries: 1,
    fetch: dav.fetch,
  });
  await expect(client.putProp('FILE0001', props)).rejects.toThrow('503');
  expect(dav.requests.map((r) => r.method)).toEqual(['PUT', 'PUT', 'GET']);
});

test('confirms a sidecar after an ambiguous PUT without repeating it', async () => {
  const props = { mtime: 9000, hash: 'd41d8cd98f00b204e9800998ecf8427e' };
  const dav = stubFetch([
    route('PUT', '/zotero/FILE0001.prop', () => new Response(null, { status: 502 })),
    route('GET', '/zotero/FILE0001.prop', () => new Response(renderProp(props))),
  ]);
  const client = new WebDavClient({
    url: 'https://dav.example.org',
    ...creds,
    maxRetries: 0,
    fetch: dav.fetch,
  });
  await client.putProp('FILE0001', props);
  expect(dav.requests.map((r) => r.method)).toEqual(['PUT', 'GET']);
});

test('does not accept a truncated sidecar after a lost PUT response', async () => {
  const props = { mtime: 9000, hash: 'd41d8cd98f00b204e9800998ecf8427e' };
  const dav = stubFetch([
    route('PUT', '/zotero/FILE0001.prop', () => {
      throw new Error('lost response');
    }),
    route('GET', '/zotero/FILE0001.prop', () => new Response(renderProp(props).slice(0, -3))),
  ]);
  const client = new WebDavClient({ url: 'https://dav.example.org', ...creds, fetch: dav.fetch });
  await expect(client.putProp('FILE0001', props)).rejects.toThrow();
  expect(dav.requests.map((r) => r.method)).toEqual(['PUT', 'GET']);
});

describe('ZIP inspection', () => {
  const data = new Uint8Array(140000).fill(9);
  const original = zipSync(
    { '.zotero-ft-info': new Uint8Array(5), 'paper.pdf': data },
    { level: 0 },
  );
  const tail = original.slice(-128 * 1024);
  const etag = '"first"';
  const range = `bytes ${original.length - tail.length}-${original.length - 1}/${original.length}`;
  function client(reply: () => Response, revision = etag) {
    const dav = stubFetch([
      route('GET', '/zotero/', (r) => {
        if (r.headers.range) return reply();
        let i = 0;
        return new Response(
          new ReadableStream({
            pull(c) {
              if (i === original.length) return c.close();
              const end = Math.min(original.length, i + (i < 110 ? 1 : 4000));
              c.enqueue(original.slice(i, end));
              i = end;
            },
          }),
          { headers: { etag: revision } },
        );
      }),
    ]);
    return new WebDavClient({ url: 'https://dav.example.org', ...creds, fetch: dav.fetch });
  }
  const suffix = () =>
    new Response(tail, { status: 206, headers: { etag, 'Content-Range': range } });
  test('reads a split local header after the cache entry', async () => {
    const file = await client(suffix).inspectZip('TEST0001');
    expect(file?.bytes).toBe(data.length);
    expect(await new Response(await file?.open()).bytes()).toEqual(data);
  });
  test('stops an oversized range response at the requested suffix', async () => {
    let reads = 0,
      cancelled = false;
    const dav = client(
      () =>
        new Response(
          new ReadableStream({
            pull(c) {
              if (++reads > 10) c.close();
              else c.enqueue(new Uint8Array(65536));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 206, headers: { etag, 'Content-Range': range } },
        ),
    );
    await expect(dav.inspectZip('TEST0001', true)).rejects.toThrow();
    expect(cancelled).toBe(true);
    expect(reads).toBeLessThan(6);
  });
  test('checks the ETag of the payload against the directory', async () => {
    const file = await client(suffix, '"changed"').inspectZip('TEST0001');
    if (!file) throw Error('missing file');
    await expect(file.open()).rejects.toThrow(/changed/);
  });
  for (const [name, value] of [
    ['short response', tail.slice(10)],
    ['missing range', tail],
    ['wrong range', tail],
  ] as const) {
    test(`rejects a ${name} in a partial response`, async () => {
      const headers = new Headers({ etag });
      if (name !== 'missing range')
        headers.set('Content-Range', name === 'wrong range' ? 'bytes 0-99/1000' : range);
      const dav = client(() => new Response(value, { status: 206, headers }));
      await expect(dav.inspectZip('TEST0001')).rejects.toThrow();
    });
  }
});
