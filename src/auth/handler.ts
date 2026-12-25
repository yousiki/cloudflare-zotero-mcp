import {
  AuthorizationError,
  type AuthRequest,
  authorizationErrorRedirect,
  type ClientInfo,
} from '@cloudflare/workers-oauth-provider';
import { ALL_SCOPES, SCOPE_READ } from '../context.js';
import type { Env } from '../env.js';
import { consentPage, errorPage, htmlResponse, landingPage } from './pages.js';

/** Props carried on every access token and surfaced to the MCP handler. */
export interface AuthProps {
  userId: string;
  scopes: string[];
}

const LOGIN_WINDOW_SECONDS = 900;
const MAX_ATTEMPTS = 8;

/**
 * Everything that is not the MCP API: the landing page, a health probe, and the
 * password-gated authorization screen.
 *
 * This is a single-tenant server — the operator's own Zotero credentials live in
 * Worker secrets — so "logging in" only proves you are the operator.
 */
export const authorizationHandler: ExportedHandler<Env> = {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/' || url.pathname === '') return htmlResponse(landingPage(url.origin));
    if (url.pathname === '/health') return healthPage(env);
    if (url.pathname !== '/authorize') return new Response('Not found', { status: 404 });

    if (request.method === 'POST' && request.headers.get('Origin') !== url.origin) {
      return htmlResponse(errorPage('Start a new sign-in from your client.'), 403);
    }

    let oauthRequest: AuthRequest;
    try {
      oauthRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);
    } catch (error) {
      return authorizationErrorResponse(error);
    }

    const requested = url.searchParams.getAll('scope');
    if (
      requested.length > 1 ||
      (requested.length === 1 && !oauthRequest.scope.length) ||
      !offeredScopes(oauthRequest).includes(SCOPE_READ)
    ) {
      return htmlResponse(
        errorPage('This connection requires zotero:read. Request it from the client.'),
        400,
      );
    }
    const client = await env.OAUTH_PROVIDER.lookupClient(oauthRequest.clientId);
    if (!client) {
      return htmlResponse(
        errorPage('This app is not registered with the server.', 'Unknown app'),
        400,
      );
    }

    if (request.method === 'GET') {
      return htmlResponse(consentPage(consentView(client, oauthRequest, url, null)));
    }
    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, POST' } });
    }

    const form = await request.formData();

    if (form.getAll('decision').length !== 1) {
      return htmlResponse(errorPage('Choose whether to allow access.'), 400);
    }
    // Cancelling needs no password: it only tells the client "no", which anyone
    // holding this URL could do by closing the tab.
    if (form.get('decision') === 'deny') {
      return Response.redirect(
        authorizationErrorRedirect(oauthRequest, 'access_denied', 'The user declined access.'),
        303,
      );
    }

    if (form.get('decision') !== 'approve') {
      return htmlResponse(errorPage('Choose whether to allow access.'), 400);
    }
    const ticked = form.getAll('scope').map(String);
    const granted = offeredScopes(oauthRequest).filter((scope) => ticked.includes(scope));
    if (!granted.includes(SCOPE_READ)) {
      return htmlResponse(errorPage('Read access is required. Cancel to decline access.'), 400);
    }

    if (!env.AUTH_PASSWORD) {
      return htmlResponse(
        errorPage(
          'AUTH_PASSWORD is not configured. Run: wrangler secret put AUTH_PASSWORD',
          'Server not configured',
        ),
        500,
      );
    }

    const attemptKey = `login-attempts:${request.headers.get('CF-Connecting-IP') ?? 'unknown'}`;
    const attempts = Number((await env.CACHE_KV.get(attemptKey)) ?? 0);
    if (attempts >= MAX_ATTEMPTS) {
      return htmlResponse(
        errorPage('Too many failed sign-in attempts. Try again later.', 'Locked for now'),
        429,
      );
    }

    const password = String(form.get('password') ?? '');
    if (!(await constantTimeEqual(password, env.AUTH_PASSWORD))) {
      await env.CACHE_KV.put(attemptKey, String(attempts + 1), {
        expirationTtl: LOGIN_WINDOW_SECONDS,
      });
      // Slow brute force down without holding the isolate for long.
      await new Promise((resolve) => setTimeout(resolve, 400 + attempts * 300));
      // Re-render with the operator's switches as they left them, not reset to all-on.
      return htmlResponse(
        consentPage(consentView(client, oauthRequest, url, 'Incorrect password.', ticked)),
        401,
      );
    }
    await env.CACHE_KV.delete(attemptKey);

    // workers-oauth-provider 1.2+ rejects a userId containing ":" (it separates token parts).
    const userId = encodeURIComponent(env.AUTH_USERNAME || 'owner');
    const props: AuthProps = { userId, scopes: granted };

    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request: oauthRequest,
      userId: props.userId,
      metadata: { clientName: client.clientName ?? oauthRequest.clientId },
      scope: granted,
      props,
    });

    // 303 so the browser follows with GET; 302 after a POST is only GET by
    // convention, not by spec.
    return Response.redirect(redirectTo, 303);
  },
};

/**
 * What this authorization may cover at most: what the client asked for, narrowed
 * to what we implement.
 *
 * A client that omits `scope` has not asked for read-only — it has asked for the
 * server's default (RFC 6749 section 3.3). Treating that as read-only made every write
 * tool permanently unreachable for such clients, because the consent page only
 * offers what was requested: Claude Code sends no `scope`, so its tokens came
 * back `zotero:read` and nothing on the page could opt in. So an absent `scope`
 * offers everything and the checkboxes decide.
 */
function offeredScopes(oauthRequest: AuthRequest): string[] {
  if (oauthRequest.scope.length === 0) return [...ALL_SCOPES];
  return oauthRequest.scope.filter((scope) => (ALL_SCOPES as readonly string[]).includes(scope));
}

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  // Hashing first makes the comparison length-independent as well as timing-safe.
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  const x = new Uint8Array(left);
  const y = new Uint8Array(right);
  let difference = 0;
  for (let i = 0; i < x.length; i++) difference |= (x[i] as number) ^ (y[i] as number);
  return difference === 0;
}

function authorizationErrorResponse(error: unknown): Response {
  if (!(error instanceof AuthorizationError)) throw error;
  if (!error.redirectUri) {
    return htmlResponse(errorPage('Invalid authorization request.', 'Cannot connect'), 400);
  }
  const redirect = new URL(error.redirectUri);
  redirect.searchParams.set('error', error.code);
  if (error.state) redirect.searchParams.set('state', error.state);
  if (error.issuer) redirect.searchParams.set('iss', error.issuer);
  return Response.redirect(redirect.toString(), 303);
}

function consentView(
  client: ClientInfo,
  oauthRequest: AuthRequest,
  url: URL,
  error: string | null,
  ticked?: string[],
) {
  const offered = offeredScopes(oauthRequest);
  return {
    clientName: client.clientName ?? oauthRequest.clientId,
    action: url.pathname + url.search,
    serverHost: url.host,
    redirectUri: oauthRequest.redirectUri,
    offered,
    checked: ticked ?? [SCOPE_READ],
    scopeOmitted: oauthRequest.scope.length === 0,
    error,
  };
}

async function healthPage(env: Env): Promise<Response> {
  const checks = {
    zoteroApiKey: Boolean(env.ZOTERO_API_KEY),
    webdav: Boolean(env.WEBDAV_URL && env.WEBDAV_USERNAME && env.WEBDAV_PASSWORD),
    authPassword: Boolean(env.AUTH_PASSWORD),
    aiSearch: Boolean(env.AI_SEARCH),
  };
  const ok = checks.zoteroApiKey && checks.authPassword;
  return Response.json(
    { ok, checks },
    { status: ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } },
  );
}
