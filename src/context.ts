import type { AttachmentReader, TextCache } from './core/attachment/read.js';
import type { AttachmentWriter } from './core/attachment/write.js';
import type { SemanticIndex } from './core/search/types.js';
import type { WebDavClient } from './core/webdav/client.js';
import type { ZoteroClient } from './core/zotero/client.js';

export const SCOPE_READ = 'zotero:read';
export const SCOPE_WRITE = 'zotero:write';
export const ALL_SCOPES = [SCOPE_READ, SCOPE_WRITE] as const;

/** The provider can narrow a grant at exchange or refresh. Only explicit agreement permits writes. */
export function effectiveScopes(
  token: string[] | undefined,
  grant: string[] | undefined,
): string[] {
  if (!Array.isArray(token) || !token.includes(SCOPE_READ)) return [];
  if (
    Array.isArray(grant) &&
    ALL_SCOPES.every((scope) => grant.includes(scope) && token.includes(scope))
  )
    return [...ALL_SCOPES];
  return [SCOPE_READ];
}

/** Everything a tool handler needs, assembled once per request. */
export interface ZoteroMcpContext {
  zotero: ZoteroClient;
  webdav: WebDavClient | null;
  reader: AttachmentReader;
  writer: AttachmentWriter;
  semantic: SemanticIndex | null;
  /** Durable key/value used for extracted text and the semantic sync cursor. */
  store: TextCache;
  /** Scopes granted by the access token backing this request. */
  scopes: string[];
  /** Sent to CrossRef/OpenAlex for polite-pool access. Optional. */
  contactEmail?: string;
}

export class ScopeError extends Error {
  constructor(required: string) {
    super(
      `This tool needs the "${required}" scope, which the current access token does not grant. Re-authorize with the required access.`,
    );
    this.name = 'ScopeError';
  }
}

export function assertReadable(context: Pick<ZoteroMcpContext, 'scopes'>): void {
  if (!context.scopes.includes(SCOPE_READ)) throw new ScopeError(SCOPE_READ);
}

export function assertWritable(context: Pick<ZoteroMcpContext, 'scopes'>): void {
  assertReadable(context);
  if (!context.scopes.includes(SCOPE_WRITE)) throw new ScopeError(SCOPE_WRITE);
}
