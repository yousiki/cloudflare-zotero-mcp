/**
 * The server's only HTML: the landing page, the consent screen and the error page.
 *
 * Everything is inline — styles in one <style> block, icons as inline SVG — because the
 * Content-Security-Policy below allows nothing else. There is no script at all, so the page
 * works the same with JavaScript off and leaves nothing for an injected string to run.
 */

import { SCOPE_READ, SCOPE_WRITE } from '../context.js';

export function htmlResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      // Preserve the Origin of the same-site consent POST without sending a referrer to the client.
      'Referrer-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      // No form-action: browsers apply it to the *redirect* that follows a form
      // submission, and OAuth redirect URIs are cross-origin by definition
      // (Claude Code listens on http://localhost:<port>/callback). Including it
      // silently strands the user on the approval page.
      // frame-ancestors 'none' keeps the consent screen out of other sites' frames,
      // so nobody can overlay it and click "Allow" for you.
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    },
  });
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* -------------------------------------------------------------------------- */
/* Consent                                                                     */
/* -------------------------------------------------------------------------- */

export interface ConsentView {
  clientName: string;
  /** Where the form posts back to: the /authorize path with its query string. */
  action: string;
  /** Host of the server, shown so the operator can tell which deployment this is. */
  serverHost: string;
  redirectUri: string;
  /** Scopes the operator may grant on this screen. */
  offered: string[];
  /** Scopes ticked when the page renders. */
  checked: string[];
  /** The client sent no `scope`, so everything is on offer. */
  scopeOmitted: boolean;
  error: string | null;
}

const SCOPE_COPY: Record<string, { title: string; detail: string; icon: string }> = {
  [SCOPE_READ]: {
    title: 'Read your library (required)',
    detail: 'Search and read items, collections, tags, notes and attachment files.',
    icon: 'book',
  },
  [SCOPE_WRITE]: {
    title: 'Change your library',
    detail: 'Create, edit, merge or permanently delete items, replace files and update indexes.',
    icon: 'pencil',
  },
};

export function consentPage(view: ConsentView): string {
  const client = escapeHtml(view.clientName);
  const scopeRows = view.offered
    .map((scope) => {
      const copy = SCOPE_COPY[scope] ?? { title: scope, detail: '', icon: 'book' };
      const id = `scope-${scope.replace(/[^a-z0-9]/gi, '-')}`;
      const checked = view.checked.includes(scope) ? ' checked' : '';
      return `<li>
        <label class="perm" for="${id}">
          <span class="perm-icon" aria-hidden="true">${ICONS[copy.icon]}</span>
          <span class="perm-text">
            <span class="perm-title">${escapeHtml(copy.title)}</span>
            <span class="perm-detail">${escapeHtml(copy.detail)} <code>${escapeHtml(scope)}</code></span>
          </span>
          <input class="switch" type="checkbox" id="${id}" name="scope" value="${escapeHtml(scope)}"${checked}${scope === SCOPE_READ ? ' required' : ''}>
        </label>
      </li>`;
    })
    .join('');

  const note = view.scopeOmitted
    ? `<p class="hint">${client} did not name the access it wants, so both are offered.
         Leave <strong>Change your library</strong> off for read-only access.</p>`
    : '';

  const error = view.error
    ? `<div class="alert" role="alert">${ICONS.alert}<span>${escapeHtml(view.error)}</span></div>`
    : '';

  return page(
    `Connect ${view.clientName} to Zotero`,
    `<main class="shell">
      <section class="card" aria-labelledby="title">
        <div class="pair" aria-hidden="true">
          <span class="tile tile-client">${escapeHtml(monogram(view.clientName))}</span>
          <span class="link"><span class="dot"></span><span class="dot"></span><span class="badge">${ICONS.lock}</span><span class="dot"></span><span class="dot"></span></span>
          <span class="tile tile-zotero">${ICONS.zotero}</span>
        </div>

        <h1 id="title"><strong>${client}</strong> wants to connect to your Zotero library</h1>
        <p class="lede">through <span class="host">${escapeHtml(view.serverHost)}</span></p>

        <form method="post" action="${escapeHtml(view.action)}" class="stack">
          ${error}
          <fieldset class="perms">
            <legend>This will allow ${client} to</legend>
            <ul>${scopeRows}</ul>
          </fieldset>
          ${note}

          <div class="field">
            <label for="password">Server password</label>
            <input id="password" name="password" type="password" autocomplete="current-password"
              autofocus required${view.error ? ' aria-invalid="true"' : ''}>
          </div>

          <div class="actions">
            <button type="submit" name="decision" value="approve" class="btn btn-primary">Allow access</button>
            <button type="submit" name="decision" value="deny" class="btn btn-ghost" formnovalidate>Cancel</button>
          </div>
        </form>

        <p class="fine">Only allow this if you started connecting from ${client} just now.
          You will be sent back to <code>${escapeHtml(view.redirectUri)}</code>.</p>
      </section>
      ${footer()}
    </main>`,
  );
}

/* -------------------------------------------------------------------------- */
/* Landing and errors                                                          */
/* -------------------------------------------------------------------------- */

export function landingPage(origin: string): string {
  const endpoint = escapeHtml(`${origin}/mcp`);
  return page(
    'Zotero MCP',
    `<main class="shell">
      <section class="card" aria-labelledby="title">
        <div class="pair solo" aria-hidden="true"><span class="tile tile-zotero">${ICONS.zotero}</span></div>
        <h1 id="title">Zotero MCP server</h1>
        <p class="lede">A remote Model Context Protocol server for a Zotero library with WebDAV file storage.</p>
        <div class="stack">
          <div class="field">
            <label for="endpoint">Add this URL to your MCP client</label>
            <input id="endpoint" class="mono" type="text" value="${endpoint}" readonly>
          </div>
          <ol class="steps">
            <li>In Claude, open <strong>Settings → Connectors → Add custom connector</strong>, or run
              <code>claude mcp add --transport http zotero ${endpoint}</code>.</li>
            <li>Your client opens this server's sign-in page. Enter the server password and choose what to allow.</li>
          </ol>
        </div>
      </section>
      ${footer()}
    </main>`,
  );
}

export function errorPage(message: string, title = 'Something went wrong'): string {
  return page(
    title,
    `<main class="shell">
      <section class="card" aria-labelledby="title">
        <div class="pair solo" aria-hidden="true"><span class="tile tile-error">${ICONS.alert}</span></div>
        <h1 id="title">${escapeHtml(title)}</h1>
        <p class="lede">${escapeHtml(message)}</p>
        <p class="fine">Close this tab and start connecting again from your MCP client.</p>
      </section>
      ${footer()}
    </main>`,
  );
}

/* -------------------------------------------------------------------------- */
/* Shared pieces                                                               */
/* -------------------------------------------------------------------------- */

/** One or two letters for the client's tile; its logo would need an img-src. */
function monogram(name: string): string {
  const words = name
    .replace(/^https?:\/\//, '')
    .split(/[\s._/-]+/)
    .filter(Boolean);
  const letters =
    words.length > 1 ? `${words[0]?.[0]}${words[1]?.[0]}` : (words[0] ?? '?').slice(0, 1);
  return letters.toUpperCase();
}

function footer(): string {
  return `<footer class="foot">
    <a href="https://github.com/yousiki/cloudflare-zotero-mcp" rel="noopener">cloudflare-zotero-mcp</a>
    <span aria-hidden="true">·</span> MCP over OAuth 2.1
  </footer>`;
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body>${body}</body></html>`;
}

const svg = (path: string, extra = ''): string =>
  `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"${extra}>${path}</svg>`;

const ICONS: Record<string, string> = {
  book: svg(
    '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5z"/><path d="M4 20.5A2.5 2.5 0 0 0 6.5 23H20v-5"/>',
  ),
  pencil: svg('<path d="M14.5 4.5l5 5L9 20H4v-5z"/><path d="M12.5 6.5l5 5"/>'),
  lock: svg(
    '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3"/>',
    ' width="14" height="14"',
  ),
  alert: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5"/><path d="M12 16.5h.01"/>'),
  // A plain "Z" lettermark, not Zotero's logo.
  zotero: `<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6h12L6 18h12"/></svg>`,
};

const STYLE = `
:root {
  --bg: #f5f4ef; --card: #ffffff; --fg: #1f1e1b; --muted: #6b6a63; --faint: #8f8d84;
  --line: #e6e3da; --soft: #f0eee6; --accent: #c96442; --accent-fg: #ffffff;
  --primary: #1f1e1b; --primary-fg: #ffffff; --danger: #b42318; --danger-bg: #fdf0ee;
  --zotero: #cc2936; --shadow: 0 1px 2px rgba(31,30,27,.04), 0 8px 32px rgba(31,30,27,.07);
  --serif: ui-serif, "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, "Songti SC", serif;
  --sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", "PingFang SC", "Noto Sans", sans-serif;
  --mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
  color-scheme: light dark;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #1d1c1a; --card: #262522; --fg: #eeece6; --muted: #a8a59b; --faint: #7f7c73;
    --line: #3a3833; --soft: #302e2a; --accent: #d97757; --primary: #eeece6; --primary-fg: #1d1c1a;
    --danger: #f97066; --danger-bg: #3a2220; --shadow: 0 1px 2px rgba(0,0,0,.3), 0 8px 32px rgba(0,0,0,.35);
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; }
body { min-height: 100vh; background: var(--bg); color: var(--fg); font: 15px/1.55 var(--sans);
  -webkit-font-smoothing: antialiased; display: flex; }
.shell { width: 100%; max-width: 30rem; margin: auto; padding: 2.5rem 1rem; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 20px;
  box-shadow: var(--shadow); padding: 2rem 1.75rem 1.5rem; }
@media (max-width: 420px) { .card { padding: 1.5rem 1.15rem 1.25rem; border-radius: 16px; } }

.pair { display: flex; align-items: center; justify-content: center; gap: .6rem; margin-bottom: 1.5rem; }
.tile { width: 3.25rem; height: 3.25rem; border-radius: 14px; display: grid; place-items: center;
  font: 600 1.15rem/1 var(--sans); letter-spacing: .02em; }
.tile-client { background: var(--soft); color: var(--fg); border: 1px solid var(--line); }
.tile-zotero { background: var(--zotero); color: #fff; }
.tile-error { background: var(--danger-bg); color: var(--danger); }
.link { display: flex; align-items: center; gap: .3rem; color: var(--faint); }
.dot { width: 4px; height: 4px; border-radius: 50%; background: currentColor; opacity: .55; }
.badge { width: 1.6rem; height: 1.6rem; border-radius: 50%; display: grid; place-items: center;
  background: var(--card); border: 1px solid var(--line); color: var(--muted); }

h1 { font: 400 1.5rem/1.3 var(--serif); text-align: center; margin: 0 0 .35rem; letter-spacing: -.005em;
  text-wrap: balance; }
h1 strong { font-weight: 600; }
.lede { text-align: center; color: var(--muted); margin: 0 0 1.5rem; text-wrap: balance; }
.host { font-family: var(--mono); font-size: .875em; color: var(--fg); }

.stack { display: grid; gap: 1.1rem; }
.perms { border: 0; margin: 0; padding: 0; min-width: 0; }
.perms legend { padding: 0; margin-bottom: .55rem; font-size: .8125rem; font-weight: 600; color: var(--muted); }
.perms ul { list-style: none; margin: 0; padding: 0; border: 1px solid var(--line); border-radius: 14px; overflow: hidden; }
.perms li + li { border-top: 1px solid var(--line); }
.perm { display: flex; gap: .85rem; align-items: center; padding: .85rem .95rem; cursor: pointer; }
.perm:hover { background: color-mix(in srgb, var(--soft) 60%, transparent); }
.perm-icon { flex: none; width: 2.25rem; height: 2.25rem; border-radius: 10px; display: grid; place-items: center;
  background: var(--soft); color: var(--fg); }
.perm-text { flex: 1; min-width: 0; display: grid; gap: .1rem; }
.perm-title { font-weight: 600; }
.perm-detail { color: var(--muted); font-size: .8438rem; line-height: 1.45; }
.perm-detail code { font-size: .75rem; color: var(--faint); background: none; padding: 0; }

.switch { appearance: none; -webkit-appearance: none; flex: none; margin: 0; cursor: pointer;
  width: 2.5rem; height: 1.5rem; border-radius: 999px; background: var(--line); position: relative;
  transition: background .15s ease; }
.switch::after { content: ""; position: absolute; top: 3px; left: 3px; width: 18px; height: 18px; border-radius: 50%;
  background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,.25); transition: transform .15s ease; }
.switch:checked { background: var(--accent); }
.switch:checked::after { transform: translateX(1rem); }
.switch:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

.hint { margin: -.35rem 0 0; font-size: .8125rem; color: var(--muted); }
.field { display: grid; gap: .4rem; }
.field label { font-size: .8125rem; font-weight: 600; color: var(--muted); }
input[type=password], input[type=text] { width: 100%; padding: .7rem .85rem; font: inherit; font-size: 1rem;
  color: var(--fg); background: var(--card); border: 1px solid var(--line); border-radius: 12px;
  transition: border-color .15s ease, box-shadow .15s ease; }
input.mono { font-family: var(--mono); font-size: .875rem; }
input:focus { outline: none; border-color: var(--accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 22%, transparent); }
input[aria-invalid=true] { border-color: var(--danger); }

.actions { display: grid; grid-template-columns: 1fr 1fr; gap: .65rem; margin-top: .25rem; }
.btn { font: 600 .9375rem/1 var(--sans); padding: .85rem 1rem; border-radius: 12px; cursor: pointer;
  border: 1px solid transparent; transition: filter .15s ease, background .15s ease; }
.btn-primary { background: var(--primary); color: var(--primary-fg); }
.btn-primary:hover { filter: brightness(1.15); }
.btn-ghost { background: transparent; color: var(--fg); border-color: var(--line); }
.btn-ghost:hover { background: var(--soft); }
.btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

.alert { display: flex; gap: .55rem; align-items: center; padding: .7rem .85rem; border-radius: 12px;
  background: var(--danger-bg); color: var(--danger); font-weight: 600; font-size: .875rem; }
.alert svg { flex: none; width: 18px; height: 18px; }
.steps { margin: 0; padding-left: 1.2rem; color: var(--muted); display: grid; gap: .5rem; font-size: .875rem; }
.steps strong { color: var(--fg); font-weight: 600; }
.fine { margin: 1.25rem 0 0; font-size: .75rem; line-height: 1.5; color: var(--faint); text-align: center;
  overflow-wrap: anywhere; }
code { font-family: var(--mono); font-size: .85em; background: var(--soft); padding: .1em .35em; border-radius: 5px;
  overflow-wrap: anywhere; }
.fine code { background: none; padding: 0; }
.foot { margin-top: 1.25rem; text-align: center; font-size: .75rem; color: var(--faint); }
.foot a { color: inherit; text-decoration: none; border-bottom: 1px solid var(--line); }
.foot a:hover { color: var(--muted); }
@media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
`;
