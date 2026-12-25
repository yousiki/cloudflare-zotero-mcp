import { describe, expect, mock, test } from 'bun:test';
import { effectiveScopes } from '../src/context.js';
import type { Env } from '../src/env.js';

// The OAuth provider package reaches for the workerd-only `cloudflare:workers`
// module at import time, which bun cannot resolve. The handler itself only
// needs the runtime to exist, not to work.
mock.module('cloudflare:workers', () => ({ WorkerEntrypoint: class {} }));
const { authorizationHandler } = await import('../src/auth/handler.js');

const CLIENT_REDIRECT = 'http://localhost:57321/callback';

const AUTH_REQUEST = {
  responseType: 'code',
  clientId: 'client-123',
  redirectUri: CLIENT_REDIRECT,
  scope: ['zotero:read', 'zotero:write'],
  state: 'xyz',
};

/** A client that sends no `scope` parameter, the way Claude Code does. */
const noScopeProvider = {
  parseAuthRequest: async () => ({ ...AUTH_REQUEST, scope: [] }),
  lookupClient: async () => ({ clientId: 'client-123', clientName: 'Claude Code' }),
};

class FakeKv {
  readonly store = new Map<string, string>();
  async get(key: string) {
    return this.store.get(key) ?? null;
  }
  async put(key: string, value: string) {
    this.store.set(key, value);
  }
  async delete(key: string) {
    this.store.delete(key);
  }
}

function fakeEnv(overrides: Partial<Env> = {}): {
  env: Env;
  granted: { scope?: string[] };
  kv: FakeKv;
} {
  const granted: { scope?: string[] } = {};
  const kv = new FakeKv();
  const env = {
    AUTH_PASSWORD: 'correct horse battery staple',
    CACHE_KV: kv as unknown as KVNamespace,
    ZOTERO_API_KEY: 'k',
    OAUTH_PROVIDER: {
      parseAuthRequest: async () => AUTH_REQUEST,
      lookupClient: async () => ({ clientId: 'client-123', clientName: 'Claude Code' }),
      completeAuthorization: async (options: { scope: string[] }) => {
        granted.scope = options.scope;
        return { redirectTo: `${CLIENT_REDIRECT}?code=abc&state=xyz` };
      },
    },
    ...overrides,
  } as unknown as Env;
  return { env, granted, kv };
}

const authorizeUrl =
  'https://zotero-mcp.example.com/authorize?response_type=code&client_id=client-123';

function approvalRequest(password: string, scopes: string[] = ['zotero:read', 'zotero:write']) {
  const form = new URLSearchParams({ password, decision: 'approve' });
  for (const scope of scopes) form.append('scope', scope);
  return new Request(authorizeUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: new URL(authorizeUrl).origin,
      'CF-Connecting-IP': '203.0.113.1',
    },
    body: form,
  });
}

const handle = (request: Request, env: Env) =>
  (authorizationHandler.fetch as (r: Request, e: Env, c: ExecutionContext) => Promise<Response>)(
    request,
    env,
    {} as ExecutionContext,
  );

describe('authorization page', () => {
  test('renders a login form for GET', async () => {
    const { env } = fakeEnv();
    const response = await handle(new Request(authorizeUrl), env);
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain('type="password"');
    expect(body).toContain('Claude Code');
    expect(body).toContain('zotero:write');
  });

  test('never sets form-action, which would block the OAuth redirect', async () => {
    const { env } = fakeEnv();
    const response = await handle(new Request(authorizeUrl), env);

    // Browsers apply form-action to the redirect that follows a form POST, so
    // including it strands the user on this page instead of returning the code.
    const csp = response.headers.get('Content-Security-Policy') ?? '';
    expect(csp).not.toContain('form-action');
    expect(csp).toContain("default-src 'none'");
  });

  test('redirects to the client with 303 once the password checks out', async () => {
    const { env, granted } = fakeEnv();
    const response = await handle(approvalRequest('correct horse battery staple'), env);

    // 303 makes the browser follow with GET; 302 after POST is convention only.
    expect(response.status).toBe(303);
    expect(response.headers.get('Location')).toBe(`${CLIENT_REDIRECT}?code=abc&state=xyz`);
    expect(granted.scope).toEqual(['zotero:read', 'zotero:write']);
  });

  test('grants only the scopes left ticked', async () => {
    const { env, granted } = fakeEnv();
    await handle(approvalRequest('correct horse battery staple', ['zotero:read']), env);
    expect(granted.scope).toEqual(['zotero:read']);
  });

  test('offers write when the client names no scope at all', async () => {
    // Claude Code omits `scope`. Reading that as "read-only" left every write
    // tool unreachable, with no checkbox on the page to opt in.
    const { env, granted } = fakeEnv({
      OAUTH_PROVIDER: {
        ...noScopeProvider,
        completeAuthorization: async (options: { scope: string[] }) => {
          granted.scope = options.scope;
          return { redirectTo: `${CLIENT_REDIRECT}?code=abc` };
        },
      },
    } as unknown as Partial<Env>);

    const page = await (await handle(new Request(authorizeUrl), env)).text();
    expect(page).toContain('value="zotero:write">');
    expect(page).toContain('did not name the access it wants');

    await handle(approvalRequest('correct horse battery staple'), env);
    expect(granted.scope).toEqual(['zotero:read', 'zotero:write']);
  });

  test('requires read consent', async () => {
    const { env, granted } = fakeEnv();
    for (const checked of [[], ['zotero:write']]) {
      expect((await handle(approvalRequest(env.AUTH_PASSWORD, checked), env)).status).toBe(400);
      expect(granted.scope).toBeUndefined();
    }
  });

  test('never grants a scope the client did not request', async () => {
    const { env, granted } = fakeEnv();
    await handle(
      approvalRequest('correct horse battery staple', ['zotero:read', 'zotero:admin']),
      env,
    );
    expect(granted.scope).toEqual(['zotero:read']);
  });

  test('rejects a wrong password without redirecting', async () => {
    const { env, granted } = fakeEnv();
    const response = await handle(approvalRequest('hunter2'), env);

    expect(response.status).toBe(401);
    expect(await response.text()).toContain('Incorrect password');
    expect(granted.scope).toBeUndefined();
  });

  test('locks out once the failure count is spent', async () => {
    // Seeded rather than driven through eight real attempts: each failure
    // deliberately sleeps longer than the last, which is the point of the
    // counter but would make this test take ~12s.
    const { env, kv, granted } = fakeEnv();
    kv.store.set('login-attempts:203.0.113.1', '8');

    const response = await handle(approvalRequest('correct horse battery staple'), env);

    expect(response.status).toBe(429);
    expect(await response.text()).toContain('Too many failed sign-in attempts');
    // Even the right password must not get through while locked out.
    expect(granted.scope).toBeUndefined();
  });

  test('clears the failure count after a successful sign-in', async () => {
    const { env, kv } = fakeEnv();
    kv.store.set('login-attempts:203.0.113.1', '3');

    await handle(approvalRequest('correct horse battery staple'), env);

    expect(kv.store.has('login-attempts:203.0.113.1')).toBe(false);
  });

  test('cancel sends access_denied back to the client without a password', async () => {
    const { env, granted } = fakeEnv();
    const form = new URLSearchParams({ decision: 'deny' });
    const response = await handle(
      new Request(authorizeUrl, {
        method: 'POST',
        headers: {
          Origin: new URL(authorizeUrl).origin,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form,
      }),
      env,
    );

    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('Location') ?? '');
    expect(`${location.origin}${location.pathname}`).toBe(CLIENT_REDIRECT);
    expect(location.searchParams.get('error')).toBe('access_denied');
    expect(location.searchParams.get('state')).toBe('xyz');
    expect(granted.scope).toBeUndefined();
  });

  test('a wrong password keeps the switches as the operator left them', async () => {
    const { env } = fakeEnv();
    const body = await (await handle(approvalRequest('hunter2', ['zotero:read']), env)).text();

    expect(body).toMatch(/value="zotero:read" checked/);
    expect(body).toMatch(/value="zotero:write">/);
  });

  test('escapes a hostile client name', async () => {
    const { env } = fakeEnv({
      OAUTH_PROVIDER: {
        parseAuthRequest: async () => AUTH_REQUEST,
        lookupClient: async () => ({ clientId: 'c', clientName: '<script>alert(1)</script>' }),
      },
    } as unknown as Partial<Env>);
    const body = await (await handle(new Request(authorizeUrl), env)).text();

    expect(body).not.toContain('<script>');
    expect(body).toContain('&lt;script&gt;');
  });

  test('refuses to be framed', async () => {
    const { env } = fakeEnv();
    const response = await handle(new Request(authorizeUrl), env);
    expect(response.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
  });

  test('serves health without leaking secret values', async () => {
    const { env } = fakeEnv();
    const response = await handle(new Request('https://zotero-mcp.example.com/health'), env);
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain('"authPassword":true');
    expect(body).not.toContain('correct horse battery staple');
  });
});

describe('consent choices', () => {
  test('offers the requested scopes and defaults to reading for both registration methods', async () => {
    for (const clientId of ['client-123', 'https://client.example.org/client.json']) {
      for (const scope of [['zotero:read'], AUTH_REQUEST.scope, [], ['zotero:write']]) {
        const { env, granted } = fakeEnv();
        Object.assign(env.OAUTH_PROVIDER, {
          parseAuthRequest: async () => ({ ...AUTH_REQUEST, clientId, scope }),
        });
        const response = await handle(new Request(authorizeUrl), env);
        const html = await response.text();
        if (scope.length && !scope.includes('zotero:read')) {
          expect(response.status).toBe(400);
          await handle(approvalRequest(env.AUTH_PASSWORD), env);
          expect(granted.scope).toBeUndefined();
          continue;
        }
        expect(html).toContain('value="zotero:read" checked');
        expect(html).not.toContain('value="zotero:write" checked');
        expect(html.includes('value="zotero:write"')).toBe(scope.length !== 1);
        await handle(approvalRequest(env.AUTH_PASSWORD), env);
        expect(granted.scope).toEqual(scope.length === 1 ? scope : AUTH_REQUEST.scope);
      }
    }
  });
  test('requires an explicit decision on a same-origin form', async () => {
    for (const [origin, decision] of [
      ['', 'approve'],
      ['null', 'approve'],
      ['https://other.example.org', 'approve'],
      [new URL(authorizeUrl).origin, ''],
      [new URL(authorizeUrl).origin, 'other'],
    ] as const) {
      const { env, granted } = fakeEnv();
      const response = await handle(
        new Request(authorizeUrl, {
          method: 'POST',
          headers: origin ? { Origin: origin } : {},
          body: new URLSearchParams({
            password: env.AUTH_PASSWORD,
            scope: 'zotero:read',
            decision,
          }),
        }),
        env,
      );
      expect(response.status).toBe(decision === 'approve' ? 403 : 400);
      expect(granted.scope).toBeUndefined();
    }
  });
});

describe('resource permissions', () => {
  test('uses the token scope and limits older grants to known rights', async () => {
    const read = ['zotero:read'];
    const full = [...read, 'zotero:write'];
    expect(effectiveScopes(full, full)).toEqual(full);
    expect(effectiveScopes(read, full)).toEqual(read);
    expect(effectiveScopes(full, read)).toEqual(read);
    expect(effectiveScopes(full, undefined)).toEqual(read);
    expect(effectiveScopes(full, [])).toEqual(read);
    expect(effectiveScopes([], full)).toEqual([]);
    expect(effectiveScopes(['zotero:write'], full)).toEqual([]);
    expect(effectiveScopes(undefined, full)).toEqual([]);
  });
});

describe('worker origin', () => {
  const domain = 'library.example.org';
  test('checks the public host before discovery and MCP dispatch', async () => {
    const { default: worker } = await import('../src/index.js');
    const { env } = fakeEnv();
    const ctx = {} as ExecutionContext;
    const call = (host: string, origin?: string, expected: string | undefined = domain) =>
      worker.fetch(
        new Request(`https://${domain}/mcp`, {
          method: 'POST',
          headers: { Host: host, ...(origin !== undefined ? { Origin: origin } : {}) },
        }),
        { ...env, ZOTERO_MCP_DOMAIN: expected },
        ctx,
      );
    expect((await call(domain)).status).toBe(401);
    expect((await call(domain, `https://${domain}`)).status).toBe(401);
    for (const bad of [
      'null',
      'http://library.example.org',
      'https://other.example.org',
      'https://library.example.org/',
    ]) {
      expect((await call(domain, bad)).status).toBe(403);
    }
    expect((await call('other.example.org')).status).toBe(403);
    expect((await call(domain, undefined, 'other.example.org')).status).toBe(403);
    expect((await call(domain, undefined, '')).status).toBe(403);
  });
});
