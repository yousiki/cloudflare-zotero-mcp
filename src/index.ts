import { WorkerEntrypoint } from 'cloudflare:workers';
import {
  insufficientScope,
  OAuthProvider,
  type OAuthResourceContext,
} from '@cloudflare/workers-oauth-provider';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { type AuthProps, authorizationHandler } from './auth/handler.js';
import { ALL_SCOPES, effectiveScopes, SCOPE_READ } from './context.js';
import type { Env } from './env.js';
import { buildContext, semanticIndex, syncBatchLimit, textCache, zoteroClient } from './env.js';
import { syncSemanticIndex } from './jobs/index-sync.js';
import { createServer } from './server.js';

/**
 * The MCP endpoint. OAuthProvider has already validated the bearer token by the
 * time this runs and hands us the grant's props.
 */
class ZoteroMcpApi extends WorkerEntrypoint<Env, AuthProps> {
  override async fetch(request: Request): Promise<Response> {
    const { auth, props } = this.ctx as OAuthResourceContext<AuthProps>;
    if (!auth) return new Response('Unauthorized', { status: 401 });
    const scopes = effectiveScopes(auth.scope, props?.scopes);
    if (!scopes.includes(SCOPE_READ)) return insufficientScope(auth, [SCOPE_READ]);

    const handler = createMcpHandler(() => createServer(buildContext(this.env, scopes)));
    return handler.fetch(request, {
      authInfo: {
        token: '',
        clientId: auth.clientId ?? '',
        scopes,
      },
    });
  }
}

/**
 * The provider for one public origin.
 *
 * Since workers-oauth-provider 1.0 the RFC 8707 resource is fixed at construction
 * and becomes every token's audience. The hostname is not in wrangler.jsonc (see
 * `scripts/deploy.ts`), so the provider is built for the origin a request arrives
 * on and kept for the life of the isolate. With `workers_dev` and preview URLs
 * off there is only ever one, so in practice this builds once.
 *
 * The resource is `<origin>/mcp`, not the bare origin: 0.x advertised the path the
 * client connected to, so that is what every existing grant carries, and 1.x
 * compares audiences exactly. A bare origin would sign every client out.
 */
const providers = new Map<string, OAuthProvider<Env>>();

function providerFor(request: Request): OAuthProvider<Env> {
  const { origin } = new URL(request.url);
  let provider = providers.get(origin);
  if (!provider) {
    provider = new OAuthProvider<Env>({
      apiRoute: '/mcp',
      apiHandler: ZoteroMcpApi,
      defaultHandler: authorizationHandler,

      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/oauth/token',
      // Deprecated in the 2026-07-28 spec but still the only path some clients have.
      clientRegistrationEndpoint: '/oauth/register',
      // Client ID Metadata Documents: the spec's preferred replacement for DCR.
      clientIdMetadataDocumentEnabled: true,

      resourceMetadata: { resource: `${origin}/mcp`, resource_name: 'Zotero MCP' },
      scopesSupported: [...ALL_SCOPES],
      onError: ({ status, code, internal }) => {
        // A 401 is every client's first request to /mcp; anything else is worth a line.
        if (status !== 401) console.warn('oauth:', { status, code, ...internal });
      },
    });
    providers.set(origin, provider);
  }
  return provider;
}

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) =>
    providerFor(request).fetch(request, env, ctx),

  /** Keeps the semantic index in step with the library. */
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      syncSemanticIndex({
        zotero: zoteroClient(env),
        index: semanticIndex(env),
        store: textCache(env),
        limit: syncBatchLimit(env),
      })
        .then((report) => {
          console.log('ai search sync:', report.message);
          // The scheduled run is the only one nobody is watching, so a
          // misconfigured index would otherwise go unmentioned until a search
          // came back short.
          if (report.warning) console.warn('ai search sync:', report.warning);
        })
        .catch((error) => console.error('ai search sync failed:', error)),
    );
  },
} satisfies ExportedHandler<Env>;

export { ZoteroMcpApi };
