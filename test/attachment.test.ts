import { describe, expect, spyOn, test } from 'bun:test';
import { unzipSync, zipSync } from 'fflate';
import { AttachmentError, AttachmentReader } from '../src/core/attachment/read.js';
import { AttachmentWriter } from '../src/core/attachment/write.js';
import { md5Hex } from '../src/core/http.js';
import { WebDavClient } from '../src/core/webdav/client.js';
import { zipAttachment, zipStoredStream } from '../src/core/webdav/zip.js';
import { ZoteroClient } from '../src/core/zotero/client.js';
import type { ZoteroItem } from '../src/core/zotero/types.js';
import { jsonResponse, pathOf, route, stubFetch } from './helpers.js';

const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\nfake pdf body');

function attachmentItem(overrides: Record<string, unknown> = {}): ZoteroItem {
  return {
    key: 'ATTA0001',
    version: 5,
    library: { type: 'user', id: 1, name: 'me' },
    data: {
      key: 'ATTA0001',
      version: 5,
      itemType: 'attachment',
      linkMode: 'imported_file',
      title: 'Full Text PDF',
      filename: 'paper.pdf',
      contentType: 'application/pdf',
      parentItem: 'PARE0001',
      ...overrides,
    },
  };
}

test('enforces the configured download limit on expanded attachments too', async () => {
  const zip = zipSync({ 'paper.pdf': new Uint8Array(4096) });
  expect(zip.length).toBeLessThan(512);
  const reader = new AttachmentReader(
    new ZoteroClient({ apiKey: 'k', libraryId: 1 }),
    new WebDavClient({
      url: 'https://dav.example.com',
      username: 'u',
      password: 'p',
      maxDownloadBytes: 512,
      fetch: async () => new Response(zip as BodyInit),
    }),
  );
  await expect(reader.download(attachmentItem())).rejects.toThrow(/Expanded.*512/);
});

describe('AttachmentWriter.create', () => {
  test('creates the item, uploads the pair, then records md5 and mtime', async () => {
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
      route('GET', '/users/1/items/ATTA0001', () => jsonResponse(attachmentItem())),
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

    const result = await writer.create({
      parentItemKey: 'PARE0001',
      filename: 'paper.pdf',
      data: PDF_BYTES,
      contentType: 'application/pdf',
    });

    expect(result.attachmentKey).toBe('ATTA0001');
    expect(result.md5).toBe(await md5Hex(PDF_BYTES));

    // The zip lands before the metadata does, so a failed upload never leaves
    // Zotero claiming a file exists.
    const davPaths = dav.requests.map((r) => pathOf(r.url));
    expect(davPaths).toEqual(['/zotero/ATTA0001.zip', '/zotero/ATTA0001.prop']);

    const patch = zotero.requests.find((r) => r.method === 'PATCH');
    const body = JSON.parse(patch?.body as string) as Record<string, unknown>;
    expect(body.md5).toBe(result.md5);
    expect(body.filename).toBe('paper.pdf');
    expect(typeof body.mtime).toBe('number');
    expect(patch?.headers['if-unmodified-since-version']).toBe('5');
  });

  test('refuses to write without WebDAV configured', async () => {
    const zotero = stubFetch([]);
    const writer = new AttachmentWriter(
      new ZoteroClient({ apiKey: 'k', libraryId: 1, fetch: zotero.fetch }),
      null,
    );
    await expect(writer.create({ filename: 'a.pdf', data: PDF_BYTES })).rejects.toBeInstanceOf(
      AttachmentError,
    );
  });
});

describe('AttachmentWriter.rename', () => {
  test('rewrites the archive so the entry carries the new filename', async () => {
    const zotero = stubFetch([
      route('GET', '/users/1/items/ATTA0001', () =>
        jsonResponse(attachmentItem({ md5: digest, mtime: 1 })),
      ),
      route('PATCH', '/users/1/items/ATTA0001', () => new Response(null, { status: 204 })),
    ]);
    let uploaded: Uint8Array | undefined;
    const dav = stubFetch([
      route(
        'GET',
        '/zotero/ATTA0001.zip',
        () =>
          new Response(
            zipSync({ 'paper.pdf': PDF_BYTES, '.zotero-ft-cache': PDF_BYTES }) as BodyInit,
            { headers: { ETag: '"original"' } },
          ),
      ),
      {
        match: (r) => r.method === 'PUT' && r.url.endsWith('.zip'),
        respond: (r) => {
          uploaded = r.binaryBody;
          return new Response(null, { status: 201 });
        },
      },
      route(
        'HEAD',
        '/zotero/ATTA0001.zip',
        () => new Response(null, { headers: { etag: '"original"' } }),
      ),
      route(
        'HEAD',
        '/zotero/mcp-',
        () =>
          new Response(null, {
            headers: { etag: '"temp"', 'Content-Length': String(uploaded?.length) },
          }),
      ),
      route('MOVE', '/zotero/mcp-', () => new Response(null, { status: 204 })),
      route('PUT', '/zotero/ATTA0001.prop', () => new Response(null, { status: 201 })),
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

    const result = await writer.rename(
      attachmentItem({ md5: digest }),
      'Vaswani - 2017 - Attention.pdf',
    );
    expect(dav.requests.find((r) => r.method === 'MOVE')?.headers.destination).toBe(
      '/zotero/ATTA0001.zip',
    );

    expect(result.filename).toBe('Vaswani - 2017 - Attention.pdf');
    // The renamed file must be the zip entry name, not just the item metadata.
    expect(Object.keys(unzipSync(uploaded as Uint8Array))).toEqual([
      'Vaswani - 2017 - Attention.pdf',
    ]);
    const patch = zotero.requests.find((r) => r.method === 'PATCH');
    const body = JSON.parse(patch?.body as string) as Record<string, unknown>;
    expect(body.filename).toBe('Vaswani - 2017 - Attention.pdf');
    expect(body.title).toBe('Vaswani - 2017 - Attention.pdf');
    expect(body.md5).toBe(await md5Hex(PDF_BYTES));
  });

  test('is a no-op when the name already matches', async () => {
    const zotero = stubFetch([
      route('GET', '/users/1/items/ATTA0001', () => jsonResponse(attachmentItem({ md5: 'abc' }))),
    ]);
    const dav = stubFetch([]);
    const writer = new AttachmentWriter(
      new ZoteroClient({ apiKey: 'k', libraryId: 1, fetch: zotero.fetch }),
      new WebDavClient({
        url: 'https://dav.example.com',
        username: 'u',
        password: 'p',
        fetch: dav.fetch,
      }),
    );

    await writer.rename(attachmentItem(), 'paper.pdf');

    expect(dav.requests).toHaveLength(0);
  });
});

describe('AttachmentReader', () => {
  function reader(zoteroRoutes: Parameters<typeof stubFetch>[0], zipped?: Uint8Array) {
    const zotero = stubFetch(zoteroRoutes);
    const dav = stubFetch([
      route('GET', '/zotero/ATTA0001.zip', () =>
        zipped
          ? new Response(zipped as unknown as BodyInit)
          : new Response('missing', { status: 404 }),
      ),
    ]);
    const client = new ZoteroClient({ apiKey: 'k', libraryId: 1, fetch: zotero.fetch });
    return {
      zotero,
      reader: new AttachmentReader(
        client,
        new WebDavClient({
          url: 'https://dav.example.com',
          username: 'u',
          password: 'p',
          fetch: dav.fetch,
        }),
      ),
    };
  }

  test('downloads and unpacks the file, flagging hash drift', async () => {
    const zipped = zipAttachment('paper.pdf', PDF_BYTES);
    const { reader: subject } = reader(
      [
        route('GET', '/users/1/items/ATTA0001', () =>
          jsonResponse(attachmentItem({ md5: 'wrong' })),
        ),
      ],
      zipped,
    );

    const file = await subject.download('ATTA0001');

    expect(file.data).toEqual(PDF_BYTES);
    expect(file.filename).toBe('paper.pdf');
    expect(file.hashMismatch).toBe(true);
  });

  test('explains what to do when the file is not on WebDAV yet', async () => {
    const { reader: subject } = reader([
      route('GET', '/users/1/items/ATTA0001', () => jsonResponse(attachmentItem())),
    ]);

    const error = await subject.download('ATTA0001').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AttachmentError);
    expect((error as Error).message).toContain('Sync Zotero Desktop');
  });

  test('prefers the PDF child when handed a parent item key', async () => {
    const parent: ZoteroItem = {
      key: 'PARE0001',
      version: 2,
      library: { type: 'user', id: 1, name: 'me' },
      data: { key: 'PARE0001', version: 2, itemType: 'journalArticle', title: 'Paper' },
    };
    const children = [
      attachmentItem({ key: 'ATTB0002', contentType: 'text/html', filename: 'snapshot.html' }),
      attachmentItem(),
    ];
    children[0] = { ...(children[0] as ZoteroItem), key: 'ATTB0002' };

    const { reader: subject } = reader([
      route('GET', '/users/1/items/PARE0001/children', () => jsonResponse(children)),
      route('GET', '/users/1/items/PARE0001', () => jsonResponse(parent)),
    ]);

    const attachment = await subject.resolveAttachment('PARE0001');
    expect(attachment.key).toBe('ATTA0001');
  });

  test("reads whole documents from Zotero's index without touching WebDAV", async () => {
    const { reader: subject, zotero } = reader([
      route('GET', '/users/1/items/ATTA0001/fulltext', () =>
        jsonResponse({ content: 'indexed text', indexedPages: 3, totalPages: 3 }),
      ),
      route('GET', '/users/1/items/ATTA0001', () => jsonResponse(attachmentItem())),
    ]);

    const result = await subject.readText('ATTA0001');

    expect(result.source).toBe('zotero-index');
    expect(result.text).toBe('indexed text');
    expect(zotero.requests.some((r) => r.url.includes('/fulltext'))).toBe(true);
  });

  test('falls back to the file when a page range is requested', async () => {
    const zipped = zipAttachment('notes.txt', new TextEncoder().encode('plain body'));
    const { reader: subject } = reader(
      [
        route('GET', '/users/1/items/ATTA0001', () =>
          jsonResponse(attachmentItem({ contentType: 'text/plain', filename: 'notes.txt' })),
        ),
      ],
      zipped,
    );

    const result = await subject.readText('ATTA0001', { forceFile: true });

    expect(result.source).toBe('webdav');
    expect(result.text).toBe('plain body');
  });
});

describe('zipAttachment', () => {
  test('produces an archive Zotero Desktop can open', () => {
    const entries = unzipSync(zipAttachment('paper.pdf', PDF_BYTES));
    expect(Object.keys(entries)).toEqual(['paper.pdf']);
    expect(Array.from(entries['paper.pdf'] as Uint8Array)).toEqual(Array.from(PDF_BYTES));
  });
});

const digest = await md5Hex(PDF_BYTES);
describe('stored attachment revisions', () => {
  for (const [scenario, original, hasExtra, changed] of [
    ['content changed', 'different', false, false],
    ['checksum unavailable', null, false, false],
    ['snapshot resources', digest, true, false],
    ['newer revision', digest, false, true],
  ] as const) {
    test(scenario, async () => {
      for (const operation of ['rename', 'replace', 'stream']) {
        const attachment = attachmentItem({ md5: original });
        let version = 5;
        const zotero = stubFetch([
          route('GET', '/users/1/items/ATTA0001', () => jsonResponse({ ...attachment, version })),
          route('PATCH', '/users/1/items/ATTA0001', () => new Response(null, { status: 204 })),
        ]);
        const dav = stubFetch([
          route('GET', '/zotero/ATTA0001.zip', () => {
            if (changed) version++;
            const bytes = zipSync({
              'paper.pdf': PDF_BYTES,
              ...(hasExtra ? { 'resources/figure.png': PDF_BYTES } : {}),
            });
            return new Response(bytes as BodyInit, { headers: { etag: '"old"' } });
          }),
          route('PUT', '/zotero/', () => new Response(null, { status: 201 })),
        ]);
        const writer = new AttachmentWriter(
          new ZoteroClient({ apiKey: 'k', libraryId: 1, fetch: zotero.fetch }),
          new WebDavClient({
            url: 'https://dav.example.org',
            username: 'u',
            password: 'p',
            fetch: dav.fetch,
          }),
        );
        const task =
          operation === 'rename'
            ? writer.rename(attachment, 'book.pdf')
            : operation === 'replace'
              ? writer.replace('ATTA0001', PDF_BYTES)
              : writer.replaceFromStream('ATTA0001', async () => ({
                  stream: new Blob([PDF_BYTES]).stream(),
                }));
        await expect(task).rejects.toThrow();
        expect(
          [...dav.requests, ...zotero.requests].filter((r) => r.method !== 'GET'),
        ).toHaveLength(0);
      }
    });
  }
});

describe('publishing an attachment archive', () => {
  const original = zipSync({ 'paper.pdf': PDF_BYTES, '.zotero-ft-info': new Uint8Array([1]) });
  const other = zipAttachment('elsewhere.txt', new Uint8Array([1, 2]));
  const item = attachmentItem({ md5: digest });
  const finalPath = '/zotero/ATTA0001.zip';

  function fixture(mode = 'normal', initial: Uint8Array = original) {
    const files = new Map<string, Uint8Array>([[finalPath, initial]]);
    const zotero = stubFetch([
      route('GET', '/users/1/items/ATTA0001', () => jsonResponse(item)),
      route(
        'PATCH',
        '/users/1/items/ATTA0001',
        () => new Response(null, { status: mode === 'conflict' ? 412 : 204 }),
      ),
    ]);
    const dav = stubFetch([
      {
        match: () => true,
        respond: (request) => {
          const path = pathOf(request.url);
          const { method } = request;
          if (path.endsWith('.prop'))
            return new Response(null, { status: mode === 'sidecar' ? 403 : 201 });
          if (method === 'PUT') {
            if (mode === 'collision') return new Response(null, { status: 412 });
            if (mode === 'late-upload') return new Response(null, { status: 502 });
            const body = request.binaryBody as Uint8Array;
            files.set(path, mode.startsWith('short') ? body.slice(0, 10) : body);
            if (mode === 'changed') files.set(finalPath, other);
            if (mode === 'disconnect') throw new Error('lost');
            if (mode === 'other-stage') {
              files.set(path, other);
              return new Response(null, { status: 201, headers: { ETag: '"mine"' } });
            }
            return new Response(null, {
              status: mode === 'short405' ? 405 : mode === 'short502' ? 502 : 201,
            });
          }
          if (method === 'DELETE') {
            if (mode === 'late-upload') return new Response(null, { status: 404 });
            if (mode === 'short-cleanup') return new Response(null, { status: 403 });
            files.delete(path);
            return new Response(null, { status: 204 });
          }
          if (method === 'MOVE') {
            if (mode === 'unsupported') return new Response(null, { status: 405 });
            if (mode === 'timeout-pending')
              return Bun.sleep(100).then(() => new Response(null, { status: 204 }));
            if (mode.startsWith('missing')) {
              files.delete(finalPath);
              return new Response(null, { status: 403 });
            }
            if (mode === 'pending') throw new Error('unknown');
            if (mode === 'other') {
              files.set(finalPath, other);
              return new Response(null, { status: 412 });
            }
            files.set(finalPath, files.get(path) as Uint8Array);
            files.delete(path);
            if (mode === 'timeout-complete')
              return Bun.sleep(100).then(() => new Response(null, { status: 204 }));
            if (mode === 'lost') throw new Error('lost');
            return new Response(null, { status: mode === 'late412' ? 412 : 204 });
          }
          if (mode === 'missing-unreadable' && !files.has(finalPath))
            throw new Error('unavailable');
          const body = files.get(path);
          if (!body) return new Response(null, { status: 404 });
          const etag =
            body === initial
              ? mode === 'weak'
                ? 'W/"old"'
                : '"old"'
              : body === other
                ? '"other"'
                : '"new"';
          return new Response(method === 'HEAD' ? null : (body as BodyInit), {
            headers: { etag, 'Content-Length': String(body.length) },
          });
        },
      },
    ]);
    const writer = new AttachmentWriter(
      new ZoteroClient({ apiKey: 'k', libraryId: 1, fetch: zotero.fetch }),
      new WebDavClient({
        url: 'https://dav.example.org',
        username: 'u',
        password: 'p',
        fetch: dav.fetch,
        maxRetries: 1,
        timeoutMs: mode.startsWith('timeout') ? 20 : undefined,
      }),
    );
    const calls = (method: string) => dav.requests.filter((r) => r.method === method);
    return {
      writer,
      files,
      calls,
      requests: dav.requests,
      patches: () => zotero.requests.filter((r) => r.method === 'PATCH'),
    };
  }

  for (const mode of ['normal', 'lost', 'late412', 'timeout-complete']) {
    test(`publishes once and checks both paths on ${mode} MOVE`, async () => {
      const f = fixture(mode);
      await f.writer.replace(item.key, new Uint8Array([2, 3]));
      const stage = pathOf(f.calls('PUT')[0]?.url as string);
      expect(stage).toMatch(/^\/zotero\/mcp-ATTA0001-[0-9a-f-]{36}\.zip$/);
      expect(f.calls('PUT')[0]?.headers['if-none-match']).toBe('*');
      expect(f.calls('MOVE')).toHaveLength(1);
      expect(f.calls('MOVE')[0]?.headers).toMatchObject({ destination: finalPath, overwrite: 'T' });
      const actions = f.requests.map((r) => `${r.method} ${pathOf(r.url)}`);
      expect(actions).toEqual([
        `GET ${finalPath}`,
        `PUT ${stage}`,
        `HEAD ${stage}`,
        `HEAD ${finalPath}`,
        `MOVE ${stage}`,
        ...(mode === 'normal' ? [] : [`HEAD ${finalPath}`, `HEAD ${stage}`]),
        'PUT /zotero/ATTA0001.prop',
      ]);
      expect(f.files.size).toBe(1);
      expect(unzipSync(f.files.get(finalPath) as Uint8Array)['paper.pdf']).toEqual(
        new Uint8Array([2, 3]),
      );
      expect(f.patches()).toHaveLength(1);
    });
  }
  for (const mode of [
    'short405',
    'short502',
    'short-success',
    'disconnect',
    'unsupported',
    'changed',
  ]) {
    test(`keeps the existing ZIP on ${mode} and removes staging files`, async () => {
      const f = fixture(mode);
      await expect(f.writer.rename(item, 'new.pdf')).rejects.toThrow(
        /ATTA0001.*ZIP.*not attempted/i,
      );
      expect(f.files.size).toBe(1);
      expect(f.files.get(finalPath)).toEqual(mode === 'changed' ? other : original);
      expect(f.calls('PUT')).toHaveLength(1);
      expect(f.calls('MOVE')).toHaveLength(mode === 'unsupported' ? 1 : 0);
      expect(f.calls('DELETE')).toHaveLength(1);
      expect(f.patches()).toHaveLength(0);
    });
  }
  for (const mode of [
    'missing',
    'missing-unreadable',
    'pending',
    'timeout-pending',
    'other',
    'short-cleanup',
  ]) {
    test(`names the preserved temporary archive on ${mode}`, async () => {
      const f = fixture(mode);
      const result = await f.writer.rename(item, 'new.pdf').catch((e: Error) => e.message);
      const temp = pathOf(f.calls('PUT')[0]?.url as string);
      expect(result).toContain(temp.split('/').pop() as string);
      expect(result).toContain('not attempted');
      expect(f.calls('MOVE')).toHaveLength(mode === 'short-cleanup' ? 0 : 1);
      if (mode !== 'short-cleanup') expect(f.calls('DELETE')).toHaveLength(0);
      if (mode.startsWith('missing')) {
        expect(f.files.has(finalPath)).toBe(false);
        expect(unzipSync(f.files.get(temp) as Uint8Array)['new.pdf']).toEqual(
          new Uint8Array(PDF_BYTES),
        );
      }
      if (mode === 'other') expect(f.files.get(finalPath)).toEqual(new Uint8Array(other));
      expect(f.patches()).toHaveLength(0);
    });
  }
  test('reports a possible late upload even when cleanup sees no file', async () => {
    const f = fixture('late-upload');
    await expect(f.writer.replace(item.key, PDF_BYTES)).rejects.toThrow(/mcp-ATTA0001-.+\.zip/);
    expect(f.calls('DELETE')).toHaveLength(1);
    expect(f.calls('MOVE')).toHaveLength(0);
  });
  test('cleans up a refused MOVE when the repaired file was missing from the start', async () => {
    const f = fixture('unsupported');
    f.files.clear();
    await expect(f.writer.replace(item.key, PDF_BYTES, undefined, true)).rejects.toThrow(/405/);
    expect(f.calls('DELETE')).toHaveLength(1);
    expect(f.files.size).toBe(0);
  });
  test('preserves the temporary repair when MOVE is still pending', async () => {
    const f = fixture('timeout-pending');
    f.files.clear();
    await expect(f.writer.replace(item.key, PDF_BYTES, undefined, true)).rejects.toThrow(
      /MOVE unconfirmed.*Destination missing.*mcp-ATTA0001-.+\.zip/,
    );
    expect(f.calls('HEAD')).toHaveLength(4);
    expect(f.calls('DELETE')).toHaveLength(0);
    expect(f.files.size).toBe(1);
  });
  test('bounds transfers across writers and releases capacity on success and failure', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const busy = fixture().writer.replaceFromStream(item.key, async () => {
      await pending;
      return { stream: new Blob([PDF_BYTES]).stream() };
    });
    const next = fixture();
    try {
      await expect(next.writer.rename(item, 'new.pdf')).rejects.toThrow(/busy.*try again/i);
      await expect(next.writer.replace(item.key, PDF_BYTES)).rejects.toThrow(/busy.*try again/i);
      let cancelled = false;
      await expect(
        next.writer.createFromStream({
          filename: 'new.pdf',
          body: new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
        }),
      ).rejects.toThrow(/busy.*try again/i);
      expect(cancelled).toBe(true);
      expect(next.requests).toHaveLength(0);
    } finally {
      release();
      await busy;
    }
    await expect(fixture('short405').writer.replace(item.key, PDF_BYTES)).rejects.toThrow(/405/);
    await next.writer.rename(item, 'new.pdf');
  });
  test('a reclaimed transfer cannot publish or release a newer lease', async () => {
    const clock = spyOn(Date, 'now');
    const older = fixture();
    const newer = fixture();
    const hold = (f: ReturnType<typeof fixture>) => {
      const ready = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const result = f.writer.replaceFromStream(item.key, async () => {
        ready.resolve();
        await gate.promise;
        return { stream: new Blob([PDF_BYTES]).stream() };
      });
      return { ready: ready.promise, release: gate.resolve, result };
    };
    const first = hold(older);
    await first.ready;
    clock.mockReturnValue(Date.now() + 60 * 60_000);
    const second = hold(newer);
    try {
      await Promise.race([second.ready, second.result]);
      first.release();
      await expect(first.result).rejects.toThrow();
      expect(older.calls('MOVE')).toHaveLength(0);
      await expect(fixture().writer.rename(item, 'test.pdf')).rejects.toThrow(/busy/);
    } finally {
      first.release();
      second.release();
      await Promise.allSettled([first.result, second.result]);
      clock.mockRestore();
    }
    expect(newer.calls('MOVE')).toHaveLength(1);
  });
  test('data progress renews the lease through a long upload', async () => {
    let now = Date.now();
    const clock = spyOn(Date, 'now').mockImplementation(() => now);
    const other = fixture();
    const file = fixture();
    let n = 0;
    try {
      await file.writer.replaceFromStream(item.key, async () => ({
        stream: new ReadableStream(
          {
            async pull(c) {
              now += 30_000;
              if (++n === 14) {
                await expect(other.writer.replace(item.key, PDF_BYTES)).rejects.toThrow(/busy/);
                c.close();
              } else c.enqueue(PDF_BYTES);
            },
          },
          { highWaterMark: 0 },
        ),
      }));
    } finally {
      clock.mockRestore();
    }
    expect(other.requests).toHaveLength(0);
  });
  test('preserves changed staging content without moving it', async () => {
    const f = fixture('other-stage');
    await expect(f.writer.rename(item, 'new.pdf')).rejects.toThrow(/mcp-ATTA0001-.+\.zip/);
    expect(f.calls('DELETE')).toHaveLength(0);
    expect(f.calls('MOVE')).toHaveLength(0);
    expect(f.files.get(finalPath)).toEqual(original);
    expect(f.files.size).toBe(2);
  });
  test('never deletes a name that failed create-only staging', async () => {
    const f = fixture('collision');
    for (let i = 0; i < 2; i++)
      await expect(f.writer.replace(item.key, PDF_BYTES)).rejects.toThrow(/412/);
    expect(new Set(f.calls('PUT').map((r) => r.url)).size).toBe(2);
    expect(f.calls('DELETE')).toHaveLength(0);
    expect(f.calls('MOVE')).toHaveLength(0);
  });
  test('can replace a streamed EPUB containing its own ZIP entries', async () => {
    const book = zipAttachment('content.xml', new Uint8Array(150000));
    const prior = await new Response(
      zipStoredStream('book.epub', new Blob([new Uint8Array(book)]).stream().getReader()),
    ).bytes();
    const f = fixture('normal', prior);
    await f.writer.replace(item.key, PDF_BYTES, undefined, true);
    expect(f.calls('MOVE')).toHaveLength(1);
  });
  test('requires a strong ETag even with a matching checksum', async () => {
    const f = fixture('weak');
    await expect(f.writer.replace(item.key, PDF_BYTES)).rejects.toThrow(/ETag/);
    expect(f.calls('PUT')).toHaveLength(0);
  });
  for (const issue of ['short', 'expanded', 'damaged']) {
    test(`checks the ${issue} DEFLATE payload even with explicit repair`, async () => {
      const zip = zipSync({ 'paper.pdf': new Uint8Array(10000).fill(5) });
      const meta = new DataView(zip.buffer);
      const dir = meta.getUint32(zip.length - 6, true);
      expect(meta.getUint16(dir + 10, true)).toBe(8);
      if (issue === 'damaged') zip[30 + 'paper.pdf'.length] = 255;
      else meta.setUint32(dir + 24, issue === 'expanded' ? 5 : 11000, true);
      const f = fixture('normal', zip);
      await expect(f.writer.replace(item.key, PDF_BYTES, undefined, true)).rejects.toThrow(
        /WebDAV ZIP/i,
      );
      expect(f.calls('PUT')).toHaveLength(0);
    });
  }
  test('rejects truncated archives before starting a repair', async () => {
    const f = fixture('normal', original.slice(0, -12));
    await expect(f.writer.replace(item.key, PDF_BYTES, undefined, true)).rejects.toThrow();
    expect(f.calls('PUT')).toHaveLength(0);
  });
  test('streams originals and replacements over the old buffered limit', async () => {
    const bytes = new Uint8Array(9 * 1024 * 1024).fill(42);
    const f = fixture('normal', zipAttachment('paper.pdf', bytes));
    const result = await f.writer.replaceFromStream(
      item.key,
      async () => ({ stream: new Blob([bytes]).stream() }),
      'new.pdf',
      true,
    );
    expect(result.bytes).toEqual(bytes.length);
    expect(result.md5).toEqual(await md5Hex(bytes));
    expect(f.calls('MOVE')).toHaveLength(1);
  });
  test('reports a pending sidecar separately from the ZIP and record', async () => {
    const f = fixture('sidecar');
    await expect(f.writer.replace(item.key, PDF_BYTES)).rejects.toThrow(
      /ATTA0001.*ZIP uploaded.*\.prop.*403.*Zotero.*not attempted/i,
    );
    expect(f.patches()).toHaveLength(0);
  });
  test('reports a record conflict after both uploads without retrying', async () => {
    const f = fixture('conflict');
    await expect(f.writer.rename(item, 'new.pdf')).rejects.toThrow(
      /ATTA0001.*ZIP uploaded.*\.prop uploaded.*Zotero.*412/i,
    );
    expect(f.patches()).toHaveLength(1);
  });
  test('does not open a source when preflight fails', async () => {
    const f = fixture('weak');
    let opened = false;
    await expect(
      f.writer.replaceFromStream(item.key, async () => {
        opened = true;
        return { stream: new Blob([PDF_BYTES]).stream() };
      }),
    ).rejects.toThrow();
    expect(opened).toBe(false);
  });
});
