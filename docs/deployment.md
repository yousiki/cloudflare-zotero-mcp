# Deployment Guide

**English** | [简体中文](deployment.zh-CN.md)

Everything beyond the quick start in the [README](../README.md): how the origin, the KV
namespaces and the AI Search instance come into being, what is configurable, and how
releases deploy from GitHub Actions.

## One stable origin

The OAuth issuer and the RFC 8707 token audience are both derived from the hostname a request
arrived on, so a token is only valid for the origin it was minted against — which is why
`workers_dev` and preview URLs are off, and why the hostname is a deploy-time parameter
(`ZOTERO_MCP_DOMAIN`) rather than a value in `wrangler.jsonc` (wrangler does not expand
environment variables there).

The deployment wrapper sets both the route and the required `ZOTERO_MCP_DOMAIN` Worker
variable. Direct deployments must pass `--var "ZOTERO_MCP_DOMAIN:$ZOTERO_MCP_DOMAIN"`
with the exact public host. Only loopback development works without it. Native MCP clients
may omit Origin. Browser MCP requests and consent submissions must be same-origin.

Prefer not to own a domain? Set `"workers_dev": true` in `wrangler.jsonc`, ship with
`bun x wrangler deploy --var "ZOTERO_MCP_DOMAIN:zotero-mcp.<subdomain>.workers.dev"`, and use `https://zotero-mcp.<subdomain>.workers.dev` as the origin
throughout. Enable exactly one of the two.

## Provisioning

The two KV namespaces and the AI Search namespace are created on the first deploy; the KV ids
are written back into `wrangler.jsonc`. If your account already has namespaces named
`zotero-mcp-OAUTH_KV` or `zotero-mcp-CACHE_KV`, provisioning fails with error 10014; add the
existing `id`s to `wrangler.jsonc` instead.

**Nothing is created by hand.** The `zotero-mcp` AI Search namespace is created by wrangler on
deploy, and the instance named by `AI_SEARCH_INSTANCE` is created by the first sync from the
configuration in `src/core/search/aisearch.ts`: hybrid retrieval with RRF fusion, the embedding
model, the reranker, the 512-token chunking, and the two custom metadata fields are declared in
code rather than clicked into the dashboard. That code only ever *creates* an instance, never
updates one, because changing `custom_metadata`, the embedding model or the chunking re-indexes
the whole library — which is not something a cron run should do behind your back. Changing any
of them therefore means deleting the instance, so the next sync recreates it from the new
configuration.

Because of that, an instance created by an older version of this worker keeps its old chunking,
and a smaller `chunk_size` splits each item across more chunks than a query budgets result slots
for — so searches come back short without anything looking broken. Every sync compares the two
and reports the difference: `zotero_reindex` returns it as `warning` and the scheduled run logs
it. If you see it, delete the instance and let the next sync rebuild it.

## Library selection

`ZOTERO_LIBRARY_ID` is optional — the server asks Zotero which library the key belongs to. Set
it (plus `ZOTERO_LIBRARY_TYPE=group`) only for a group library. Note that **Zotero does not
support WebDAV file sync for group libraries**, so file operations only work on your personal
library.

## Optional variables

Set in `wrangler.jsonc`, with the values it ships with:

| Variable | Default | Purpose |
|---|---|---|
| `CONTACT_EMAIL` | unset | Polite-pool access to CrossRef and OpenAlex |
| `AI_SEARCH_INSTANCE` | `zotero-items` | Name of the AI Search instance |
| `EMBEDDING_MODEL` | `@cf/baai/bge-m3` | Workers AI embedding model |
| `RERANKING_MODEL` | `@cf/baai/bge-reranker-base` | Workers AI reranking model |
| `SYNC_BATCH_LIMIT` | `100` | Items per semantic-index sync run |
| `AUTH_USERNAME` | unset | Optional username for the OAuth login page |

## Deploy releases with GitHub Actions

Publishing a GitHub Release deploys that exact tag, through the
[release workflow](../.github/workflows/release.yml); pushing to `main` deploys nothing. The
pipeline keeps itself current without anyone stepping in:

| When (Asia/Shanghai) | What happens |
|---|---|
| Every morning | Renovate opens one PR for minor/patch updates and one per major, and merges each once [CI](../.github/workflows/ci.yml) passes. |
| Tuesday 10:00 | [Auto release](../.github/workflows/auto-release.yml) verifies `main`; if anything landed since the last release it bumps the version (minor for a `feat` commit, otherwise patch), publishes the release and deploys it. |
| Every deploy | Checks run again on the tag, the Worker ships, and the job stays red until the live `/health` answers 200 and `/mcp` answers the OAuth 401. |

Run **Auto release** by hand from the Actions tab to ship `main` now. To roll back, dispatch
**Release** at an earlier tag. Add these repository or `production` environment secrets under **Settings →
Secrets and variables → Actions**:

| GitHub secret | Value |
|---|---|
| `CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account ID that owns the Worker and domain |
| `CLOUDFLARE_API_TOKEN` | A scoped Cloudflare API token used by Wrangler |
| `ZOTERO_MCP_DOMAIN` | Bare hostname, for example `zotero-mcp.example.com` |
| `ZOTERO_API_KEY` | Zotero API key with read/write access |
| `WEBDAV_URL` | WebDAV root configured in Zotero; `/zotero` is appended |
| `WEBDAV_USERNAME` | WebDAV username |
| `WEBDAV_PASSWORD` | WebDAV password |
| `AUTH_PASSWORD` | Long password protecting the OAuth authorization page |

Create the API token from Cloudflare's **Edit Cloudflare Workers** template and restrict its
account and zone resources to this deployment. The token must be able to edit Workers scripts,
create the two KV namespaces and the AI Search namespace on the first deployment, and attach
the Worker to the custom domain. No search resource has to be created ahead of time: the
namespace comes from the deploy and the instance from the first sync.

Every deploy runs the normal format, lint, type, test and bundle checks first. The
five runtime secrets are then uploaded with the Worker as one version; they are never written
to the repository or printed in the job log. GitHub's `production` environment is optional, but
creating it lets you add required reviewers or deployment protection rules.

## Static tokens for headless clients

Your MCP client normally opens the login page, you type the `AUTH_PASSWORD`, choose whether to
grant `zotero:write`, and it stores the token. For clients that only take a static header, mint
a token with `bun run scripts/get-token.ts <origin> --out .token` and send it as
`Authorization: Bearer <token>`. That script needs a TTY to prompt; in CI or an agent harness,
set `ZOTERO_MCP_PASSWORD` or pipe the password in on stdin.

Read access is required. Opt in to writes on the consent page, or add `--write` to
the token command for write operations such as reindexing. Choose a new output filename.
Existing tokens keep only their confirmed permissions. Reconnect to add missing scopes.

## How WebDAV writes work

Zotero's `POST /items/<key>/file` upload flow is exclusive to Zotero File Storage. For WebDAV
libraries the API instead lets you write `md5` and `mtime` directly, so an upload is:

1. Create the attachment item — that allocates the key the WebDAV filenames are built from.
2. Upload `{key}.zip` (the uncompressed file) and `{key}.prop` (mtime and hash) to WebDAV.
3. Patch the item with `filename`, `md5` and `mtime`.

URL uploads and replacements stream up to 95 MiB. Downloads use HTTPS, upgrading an initial HTTP link
before making any request. A 30-second deadline covers redirects and response headers.
Each subsequent read has a 30-second idle timeout. For `base64Data` the entire MCP request
must fit in 4 MiB, so the decoded file must be smaller than 3 MiB.

**Replacing and renaming.** The Worker checks the item version, the original ZIP's
strong ETag and the file checksum before opening a replacement URL. Replacements keep
the existing name unless you supply `filename`. Renaming streams the file again.
These operations support one file up to 95 MiB inside a ZIP up to
96 MiB, including Desktop cache entries. The archive must use a standard ZIP directory
in the last 128 KiB and a stored or DEFLATE-compressed file. Use Zotero Desktop for
larger or unsupported archives. When reading attachments, the ZIP and the combined
size of its extracted files must each fit within 64 MiB.

The rename preview requests the ZIP directory. It reports `too large` for files or archives
above the limits and `size unverified` if the size cannot be checked cheaply. A server that
ignores ranges can require another full read when applying a change.

Each Worker isolate handles one upload, replacement or rename at a time. Retry after
the active transfer finishes. If interrupted, the next request can reclaim the slot
after five minutes without progress. WebDAV waits up to 60 seconds for response
headers or the next block of data. Upload progress restarts the response timer.

**WebDAV requirements.** Give the account permission to read, create, update, move and
delete files in the Zotero directory. Keep enough space for both ZIPs. The server and proxy
must preserve strong ETags, support HEAD with the stored size, honor create-only PUT and
support MOVE with the Overwrite header. The Worker uploads to a unique temporary ZIP,
checks its length and revision, and rechecks the item and original ETag before MOVE.
It never falls back to overwriting an existing ZIP with PUT. Avoid editing the same file
during a transfer. A change between the final check and MOVE can still race with the update.

**Recovery.** MOVE, the `.prop` upload and the Zotero update are separate steps. If MOVE
has an uncertain outcome, the Worker checks both paths before continuing. It retries
transient `.prop` failures a limited number of times. If an operation stops, check the
reported key and completed steps before retrying. Keep any named `mcp-<key>-<uuid>.zip`
until the final ZIP, sidecar and item agree. Some servers remove the destination before
renaming the source. If the destination is missing, immediately save the temporary ZIP
elsewhere before Desktop can clean up old orphaned files. A stopped Worker may leave
a temporary file even when it cannot report its name.

After checking the item and securing a known good copy, explicitly set `confirmRepair: true`
with `replaceAttachmentKey` in `zotero_put_attachment` to re-upload a missing file or one
with a missing or mismatched checksum. Missing ZIPs use MOVE with overwrite disabled.
All existing ZIPs require strong ETags. Unreadable archives
and multi-file snapshots require manual recovery.

Cloudflare HTTP 530 on a WebDAV PUT is Origin DNS. A Worker `fetch` to an orange-cloud Tunnel
hostname often 530s, especially with smart placement. Keep WebDAV public via Tunnel, but
grey-cloud the DAV hostname (DNS-only) so the Worker talks to the Tunnel origin directly. If
the hostname must stay orange-clouded, set `WEBDAV_RESOLVE_OVERRIDE` to the `*.cfargotunnel.com`
origin. Zotero Desktop can keep using the same public URL.

**Uploads appear in Zotero Desktop only after it syncs.** Nothing is wrong if a file does not
show up immediately.
