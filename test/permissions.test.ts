import { describe, expect, spyOn, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { effectiveScopes, SCOPE_READ, SCOPE_WRITE } from '../src/context.js';
import { md5Hex } from '../src/core/http.js';
import { zipAttachment } from '../src/core/webdav/zip.js';
import { buildContext, type Env } from '../src/env.js';
import { createServer } from '../src/server.js';
import { jsonResponse } from './helpers.js';

const key = 'BOOK0001';
const itemKey = 'FILE0001';
const collectionKey = 'COLL0001';
type Action = [string, Record<string, unknown>];
const reads: Action[] = [
  ['search', { query: 'book' }],
  ['semantic_search', { query: 'book' }],
  ['get_item', { key }],
  ['list_collections', {}],
  ['list_tags', {}],
  ['notes', { action: 'list' }],
  ['notes', { action: 'search', query: 'book' }],
  ['annotations', { itemKey }],
  ['read_attachment', { itemKey }],
  ['read_attachment', { itemKey, mode: 'info' }],
  ['read_attachment', { itemKey, mode: 'outline' }],
  ['find_duplicates', {}],
  ['rename_attachments', { itemKeys: [key] }],
];
const writes: Action[] = [
  ['find_duplicates', { mergeKeys: [key, 'BOOK0002'] }],
  ['create_items', { items: [{ itemType: 'book' }] }],
  ['update_item', { keys: [key], fields: { title: 'book' } }],
  ['delete_items', { keys: [key] }],
  ['delete_items', { keys: [key], permanent: true }],
  ...['create', 'rename', 'delete', 'addItems', 'removeItems'].map(
    (action): Action => [
      'manage_collections',
      { action, name: 'name', collectionKey, itemKeys: [key] },
    ],
  ),
  ...['create', 'update', 'delete'].map(
    (action): Action => ['notes', { action, itemKey: 'NOTE0001', note: 'note' }],
  ),
  ['annotations', { action: 'create', itemKey, page: 1, type: 'note' }],
  ['annotations', { action: 'create', itemKey, page: 1, text: 'Example' }],
  ['index_attachment', { itemKey }],
  ['put_attachment', { base64Data: 'QQ==' }],
  ['put_attachment', { base64Data: 'QQ==', replaceAttachmentKey: itemKey }],
  ['delete_attachment', { attachmentKey: itemKey }],
  ['rename_attachments', { itemKeys: [key], apply: true }],
  ['import_reference', { identifier: '10.1000/sample', attachPdf: false }],
  ['find_duplicates', { merge: true }],
  ['reindex', {}],
];

// A two-page document for the real text, outline and annotation paths.
function documentBytes() {
  const page =
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>';
  const text = 'BT /F1 12 Tf 30 120 Td (Example) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    page,
    page,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  let xref = 'xref\n0 7\n0000000000 65535 f \n';
  for (const [i, object] of objects.entries()) {
    xref += `${String(pdf.length).padStart(10, '0')} 00000 n \n`;
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  return new TextEncoder().encode(
    `${pdf}${xref}trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF`,
  );
}
const pdf = documentBytes();
const digest = await md5Hex(pdf);
const archive = zipAttachment('file.pdf', pdf);
const full = [SCOPE_READ, SCOPE_WRITE];
const read = [SCOPE_READ];

function fixture(
  scopes: string[],
  md5: string | null = digest,
  responseFor?: (path: string, method: string) => Response | undefined,
) {
  const changes: string[] = [];
  const record = (key: string, itemType: string, data: Record<string, unknown> = {}) => ({
    key,
    version: 1,
    library: { type: 'user', id: 1 },
    data: { key, version: 1, itemType, ...data },
  });
  const books = [key, 'BOOK0002'].map((id) =>
    record(id, 'book', { title: 'An example title', DOI: '10.1000/book' }),
  );
  const file = record(itemKey, 'attachment', {
    linkMode: 'imported_file',
    parentItem: key,
    filename: 'file.pdf',
    contentType: 'application/pdf',
    md5,
  });
  const collection = record(collectionKey, 'collection', { name: 'example' });
  const items = [...books, file, collection, record('NOTE0001', 'note')];
  const fetchMock = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: { method?: string }) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        const path = url.pathname;
        if (!['GET', 'HEAD'].includes(method)) changes.push(`${method} ${path}`);
        const response = responseFor?.(path, method);
        if (response) return response;
        if (!['GET', 'HEAD'].includes(method)) {
          if (method === 'POST')
            return jsonResponse({ success: { 0: itemKey }, unchanged: {}, failed: {} });
          return new Response(null, { status: 204 });
        }
        if (url.hostname === 'api.crossref.org')
          return jsonResponse({ message: { title: ['Example'] } });
        if (path.endsWith('.zip')) return new Response(archive as BodyInit);
        if (path.endsWith('/children')) {
          const children = path.includes(key) ? [file] : [];
          return jsonResponse(children, { headers: { 'Total-Results': String(children.length) } });
        }
        if (path.endsWith('/fulltext')) return new Response(null, { status: 404 });
        if (path.endsWith('/new')) return jsonResponse({});
        if (path.endsWith('/collections')) return jsonResponse([collection]);
        if (path.endsWith('/tags')) return jsonResponse([]);
        if (url.searchParams.get('format') === 'versions')
          return jsonResponse({ [key]: 1 }, { version: 1 });
        if (path.endsWith('/items') || path.endsWith('/top')) return jsonResponse(books);
        const found = items.find((obj) => path.endsWith(`/${obj.key}`));
        if (found) return jsonResponse(found);
        throw new Error('Unexpected synthetic request');
      },
      { preconnect: fetch.preconnect },
    ),
  );
  const context = buildContext(
    {
      ZOTERO_API_KEY: 'local',
      ZOTERO_LIBRARY_ID: '1',
      WEBDAV_URL: 'https://dav.example.org',
      WEBDAV_USERNAME: 'local',
      WEBDAV_PASSWORD: 'local',
      CACHE_KV: { get: async () => null, put: async () => {} },
    } as unknown as Env,
    scopes,
  );
  context.semantic = {
    id: 'local',
    ensure: async () => ({ created: false }),
    query: async () => [{ itemKey: key }],
    stats: async () => ({ vectors: 1, failed: 0, running: 0, queued: 0 }),
    upsertItems: async () => {
      changes.push('index');
      return 1;
    },
    removeItems: async () => {
      changes.push('remove');
    },
  };
  const client = new Client({ name: 'test', version: '1' });
  return {
    context,
    changes,
    client,
    async connect() {
      const [a, b] = InMemoryTransport.createLinkedPair();
      await createServer(context).connect(b);
      await client.connect(a);
    },
    async close() {
      fetchMock.mockRestore();
      await client.close();
    },
  };
}

describe('library operations by authorization', () => {
  for (const [label, token, grant, canWrite] of [
    ['read', read, read, false],
    ['full', full, full, true],
    ['narrowed token', read, full, false],
    ['older grant', full, undefined, false],
  ] as const) {
    test(label, async () => {
      const f = fixture(effectiveScopes(token, grant));
      try {
        await f.connect();
        const catalogue = await f.client.listTools();
        expect(new Set([...reads, ...writes].map(([name]) => `zotero_${name}`))).toEqual(
          new Set(catalogue.tools.map((tool) => tool.name)),
        );
        for (const actions of [reads, writes]) {
          for (const [name, args] of actions) {
            f.changes.length = 0;
            const result = await f.client.callTool({ name: `zotero_${name}`, arguments: args });
            const denied = actions === writes && !canWrite;
            const detail = `${name} ${args.action ?? ''}`;
            expect(f.changes.length > 0, detail).toBe(actions === writes && canWrite);
            expect(Boolean(result.isError), detail).toBe(denied);
            if (denied) expect(JSON.stringify(result.content), detail).toContain(SCOPE_WRITE);
          }
        }
      } finally {
        await f.close();
      }
    });
  }
  test('a missing base permission stops the entire catalogue', async () => {
    for (const token of [[], [SCOPE_WRITE]]) {
      const f = fixture(effectiveScopes(token, full));
      try {
        expect(() => createServer(f.context)).toThrow(SCOPE_READ);
        expect(f.changes).toHaveLength(0);
      } finally {
        await f.close();
      }
    }
  });
  test('shared clients enforce the request permissions', async () => {
    const f = fixture(read);
    try {
      await expect(f.context.zotero.patchItem(key, {}, 1)).rejects.toThrow(SCOPE_WRITE);
      await expect(f.context.webdav?.remove(itemKey)).rejects.toThrow(SCOPE_WRITE);
      expect(f.changes).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
  test('describes the strongest effect available on each mixed tool', async () => {
    const f = fixture(read);
    try {
      await f.connect();
      const { tools } = await f.client.listTools();
      for (const [name] of writes) {
        const tool = tools.find((tool) => tool.name === `zotero_${name}`);
        expect(tool?.annotations?.readOnlyHint, name).toBe(false);
        if (!['create_items', 'annotations', 'import_reference'].includes(name))
          expect(tool?.annotations?.destructiveHint, name).toBe(true);
      }
    } finally {
      await f.close();
    }
  });
});

describe('batch progress', () => {
  const record = (key: string, title: string, extra: Record<string, unknown> = {}) => ({
    key,
    version: 1,
    library: { type: 'user', id: 1 },
    data: { key, itemType: 'book', title, ...extra },
  });
  const books = ['BOOK0001', 'BOOK0002', 'BOOK0003', 'BOOK0004', 'BOOK0005', 'BOOK0006'].map(
    (id, i) => record(id, `Synthetic book ${Math.floor(i / 2)}`),
  );
  const children = (ids: string[], parentItem: string, deleted = false) =>
    jsonResponse(
      ids.map((id) => record(id, 'child', { itemType: 'note', parentItem, deleted })),
      { headers: { 'Total-Results': String(ids.length) } },
    );
  for (const failure of ['GET', 'DELETE']) {
    test(`lists permanent deletion outcomes on a failed ${failure}`, async () => {
      const f = fixture(full, digest, (path, method) =>
        path.endsWith('BOOK0002') && method === failure
          ? new Response(null, { status: method === 'GET' ? 404 : 412 })
          : undefined,
      );
      try {
        await f.connect();
        const result = await f.client.callTool({
          name: 'zotero_delete_items',
          arguments: {
            keys: [key, 'BOOK0002', 'BOOK0003'],
            permanent: true,
          },
        });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          deleted: [key],
          failed: 'BOOK0002',
          unattempted: ['BOOK0003'],
          permanent: true,
        });
        expect(JSON.stringify(result.content)).toMatch(/BOOK0001.*BOOK0002.*BOOK0003/);
        expect(f.changes.some((c) => c.includes('BOOK0003'))).toBe(false);
      } finally {
        await f.close();
      }
    });
  }
  test('skips groups with trashed children and merges independent groups', async () => {
    const f = fixture(full, digest, (path) => {
      if (path.endsWith('/top')) return jsonResponse(books.slice(0, 4));
      if (path.endsWith('BOOK0002/children')) return children(['NOTE0002'], 'BOOK0002', true);
    });
    try {
      await f.connect();
      const result = await f.client.callTool({
        name: 'zotero_find_duplicates',
        arguments: { merge: true },
      });
      expect(result.structuredContent).toMatchObject({
        groups: [
          {
            keys: [key, 'BOOK0002'],
            status: 'skipped',
            merged: false,
            detail: expect.stringMatching(/BOOK0002.*trash/i),
          },
          { keys: ['BOOK0003', 'BOOK0004'], status: 'merged', merged: true, trashed: ['BOOK0004'] },
        ],
      });
      expect(f.changes).toEqual(['PATCH /users/1/items/BOOK0003', 'PATCH /users/1/items/BOOK0004']);
    } finally {
      await f.close();
    }
  });
  test('tracks a completed group, partial child transfer and unattempted group', async () => {
    const f = fixture(full, digest, (path, method) => {
      if (path.endsWith('/top')) return jsonResponse(books);
      if (path.endsWith('BOOK0004/children'))
        return children(['NOTE0002', 'NOTE0003', 'NOTE0004'], 'BOOK0004');
      if (method === 'PATCH' && path.endsWith('NOTE0003'))
        return new Response(null, { status: 412 });
    });
    try {
      await f.connect();
      const result = await f.client.callTool({
        name: 'zotero_find_duplicates',
        arguments: { merge: true },
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        groups: [
          { status: 'merged', merged: true, trashed: ['BOOK0002'], masterUpdated: true },
          {
            status: 'failed',
            merged: false,
            movedChildren: ['NOTE0002'],
            failedKey: 'NOTE0003',
            masterUpdated: false,
            unattempted: ['NOTE0004', 'BOOK0003', 'BOOK0004'],
          },
          { status: 'unattempted', merged: false, keys: ['BOOK0005', 'BOOK0006'] },
        ],
      });
      expect(JSON.stringify(result.content)).toMatch(
        /BOOK0002.*NOTE0002.*NOTE0003.*NOTE0004.*BOOK0005/,
      );
      expect(f.changes).toHaveLength(4);
    } finally {
      await f.close();
    }
  });
  test('reports an explicit merge stopped after trashing one duplicate', async () => {
    const f = fixture(full, digest, (path, method) => {
      if (path.endsWith('BOOK0003'))
        return method === 'GET' ? jsonResponse(books[2]) : new Response(null, { status: 412 });
    });
    try {
      await f.connect();
      const result = await f.client.callTool({
        name: 'zotero_find_duplicates',
        arguments: { mergeKeys: [key, 'BOOK0002', 'BOOK0003'] },
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        groups: [
          {
            status: 'failed',
            masterUpdated: true,
            trashed: ['BOOK0002'],
            failedKey: 'BOOK0003',
            unattempted: [],
          },
        ],
      });
    } finally {
      await f.close();
    }
  });
});

describe('index updates', () => {
  test('exposes a read-only PDF reader and a separate full-text update', async () => {
    const f = fixture(full);
    try {
      await f.connect();
      const reader = (await f.client.listTools()).tools.find(
        (t) => t.name === 'zotero_read_attachment',
      );
      expect(reader?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(reader?.inputSchema.properties).not.toHaveProperty('writeBackIndex');
      const legacy = await f.client.callTool({
        name: 'zotero_read_attachment',
        arguments: { itemKey, writeBackIndex: true },
      });
      expect(legacy.isError).toBe(true);
      expect(f.changes).toEqual([]);
      const result = await f.client.callTool({
        name: 'zotero_index_attachment',
        arguments: { itemKey },
      });
      expect(result.structuredContent).toMatchObject({ attachmentKey: itemKey, indexedPages: 2 });
      expect(f.changes).toEqual(['PUT /users/1/items/FILE0001/fulltext']);
    } finally {
      await f.close();
    }
  });
  for (const [label, md5, args] of [
    ['partial', digest, { maxPages: 1 }],
    ['range', digest, { fromPage: 1 }],
    ['unknown', null, {}],
    ['mismatch', 'other', {}],
  ] as const) {
    test(label, async () => {
      const f = fixture(full, md5);
      try {
        await f.connect();
        const result = await f.client.callTool({
          name: 'zotero_index_attachment',
          arguments: { itemKey, ...args },
        });
        expect(f.changes).toHaveLength(0);
        expect(result.isError).toBe(true);
      } finally {
        await f.close();
      }
    });
  }
});

describe('item and file outcomes', () => {
  test('checks the target type before attachment removal', async () => {
    const f = fixture(full);
    try {
      await f.connect();
      const result = await f.client.callTool({
        name: 'zotero_delete_attachment',
        arguments: { attachmentKey: key },
      });
      expect(f.changes).toEqual([]);
      expect(result.isError).toBe(true);
    } finally {
      await f.close();
    }
  });
  test('distinguishes cleanup from item deletion', async () => {
    const f = fixture(full, digest, (path, method) =>
      method === 'DELETE' && path.endsWith('.prop')
        ? new Response(null, { status: 403 })
        : undefined,
    );
    try {
      await f.connect();
      const result = await f.client.callTool({
        name: 'zotero_delete_attachment',
        arguments: { attachmentKey: itemKey },
      });
      expect(result.structuredContent).toMatchObject({
        itemDeleted: true,
        webdavCleanup: 'failed',
      });
      expect(JSON.stringify(result.content)).toContain('failed');
    } finally {
      await f.close();
    }
  });
  test('requires distinct parent items and counts each input once', async () => {
    const f = fixture(full);
    try {
      await f.connect();
      for (const mergeKeys of [[], [key], [key, key], [key, itemKey]]) {
        const result = await f.client.callTool({
          name: 'zotero_find_duplicates',
          arguments: { mergeKeys },
        });
        expect(result.isError).toBe(true);
        expect(f.changes).toEqual([]);
      }
      const merged = await f.client.callTool({
        name: 'zotero_find_duplicates',
        arguments: { mergeKeys: [key, key, 'BOOK0002', 'BOOK0002'] },
      });
      expect(merged.structuredContent).toMatchObject({ scanned: 2 });
      expect(f.changes).toEqual(['PATCH /users/1/items/BOOK0001', 'PATCH /users/1/items/BOOK0002']);
    } finally {
      await f.close();
    }
  });
  test('checks every child list before moving any children', async () => {
    for (const headers of [
      { 'Total-Results': '101' },
      {},
      { 'Total-Results': '0', Link: '<https://example.org>; rel="next"' },
    ] as HeadersInit[]) {
      const f = fixture(full, digest, (path) =>
        path.endsWith('BOOK0002/children')
          ? jsonResponse([], { headers })
          : path.endsWith('BOOK0003')
            ? jsonResponse({
                key: 'BOOK0003',
                version: 1,
                library: { type: 'user', id: 1 },
                data: { itemType: 'book' },
              })
            : undefined,
      );
      try {
        await f.connect();
        const result = await f.client.callTool({
          name: 'zotero_find_duplicates',
          arguments: { mergeKeys: ['BOOK0003', key, 'BOOK0002'] },
        });
        expect(f.changes).toEqual([]);
        expect(result.isError).toBe(true);
      } finally {
        await f.close();
      }
    }
  });
});

test('only trashes the duplicate after its child list is empty', async () => {
  for (const emptied of [true, false]) {
    let count = 0;
    const f = fixture(full, digest, (path) => {
      if (path.endsWith(`${key}/children`) && ++count > 1 && emptied)
        return jsonResponse([], { headers: { 'Total-Results': '0' } });
    });
    try {
      await f.connect();
      const result = await f.client.callTool({
        name: 'zotero_find_duplicates',
        arguments: { mergeKeys: ['BOOK0002', key] },
      });
      expect(Boolean(result.isError)).toBe(!emptied);
      expect(f.changes[0]).toBe('PATCH /users/1/items/FILE0001');
      expect(f.changes.includes('PATCH /users/1/items/BOOK0001')).toBe(emptied);
    } finally {
      await f.close();
    }
  }
});

test('reports the outcome without echoing file download details', async () => {
  const f = fixture(full, digest, (path) =>
    path === '/paper.pdf' ? new Response('private sample', { status: 403 }) : undefined,
  );
  try {
    await f.connect();
    const result = await f.client.callTool({
      name: 'zotero_import_reference',
      arguments: {
        identifier: '10.1000/sample',
        pdfUrl: 'https://cdn.example.org/paper.pdf?signature=sample',
      },
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('Could not attach');
    expect(JSON.stringify(result)).not.toContain('signature');
  } finally {
    await f.close();
  }
});
test('limits batch errors to object numbers and status', async () => {
  const f = fixture(full, digest, (_path, method) =>
    method === 'POST'
      ? jsonResponse({
          success: {},
          unchanged: {},
          failed: { 0: { code: 400, message: 'private sample' } },
        })
      : undefined,
  );
  try {
    await f.connect();
    const result = await f.client.callTool({
      name: 'zotero_create_items',
      arguments: { items: [{ itemType: 'book', title: 'private title' }] },
    });
    expect(JSON.stringify(result)).toContain('400');
    expect(JSON.stringify(result)).not.toContain('private');
  } finally {
    await f.close();
  }
});

test('service failures do not expose private diagnostics', async () => {
  const f = fixture(full);
  try {
    await f.connect();
    const fail = async () => {
      throw new Error('private sample');
    };
    if (!f.context.semantic) throw new Error('Expected synthetic index');
    f.context.semantic.query = fail;
    f.context.semantic.ensure = fail;
    for (const name of ['zotero_semantic_search', 'zotero_reindex']) {
      const result = await f.client.callTool({ name, arguments: { query: 'sample' } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('private sample');
    }
  } finally {
    await f.close();
  }
});
