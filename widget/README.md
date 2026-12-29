# Agent Keyboard widget

The embeddable prompt bar. A single self-contained IIFE that mounts a Shadow-DOM-isolated bar on any
page, with **two surfaces and no others**: a small status rectangle parked in the bottom-right corner,
and the full terminal-style transcript you get by clicking it. It re-attaches to running jobs after a
reload.

The rectangle carries one line — `Log in` signed out (`Try it` on a tour bar, whose login form hides behind an "Owner sign-in" link), `Whatsup?` idle, and while a job runs it
becomes the streaming pill (ticker + timer + `+N` queue badge), then the summary or the error. The
transcript owns everything else: the scripted tour or the real conversation in the body, and in the
footer exactly one of the composer (signed in), the login form (signed out), or the set-a-password
form (arriving from an invite link).

- **Zero runtime dependencies.** TypeScript → one `dist/widget.js` via esbuild.
- **~27 KB gzip.** The whole bar — styles, auth, SSE reader, photo upload, voice — ships in that.
- **Shadow-DOM isolated.** Styles are scoped to a shadow root, so the host page can't leak in and the
  bar can't leak out.

## Build

```bash
cd widget
npm i
npm run build     # → dist/widget.js (minified IIFE)
npm run dev       # same, unminified, for debugging
npm run check     # tsc --noEmit
npm run mock      # zero-dep mock server + a hostile host page under dev/
```

`npm run mock` serves a fake API and a deliberately hostile host page (aggressive global CSS, reset
attempts) so you can confirm the Shadow-DOM isolation holds.

## How config resolves

The widget reads its own `<script>` tag and needs no config from the embedder:

- **`data-site`** (required) — the site id; must match an entry in the server's `SITES` allow-list.
  With no `data-site` the widget refuses to mount.
- **`data-api`** (optional) — overrides the API base. Defaults to the origin the script was served
  from, so one server serving both `widget.js` and the API needs nothing here.
- **`data-hide-paths`** / **`data-only-paths`** (optional) — scope which pages the bar appears on
  without editing each one. The bar shows on **every page the embed is on by default**; set
  `data-hide-paths="/admin/,/checkout"` to skip those (a trailing `/` means the whole subtree, `*`
  matches within a path segment, `**` across segments), or `data-only-paths="/blog/**"` to restrict
  it to just those. Handy when the embed lives in a shared template.
- **`data-accent`** (optional) — the bar's accent colour (send button, highlights, focus rings), any
  CSS colour, e.g. `data-accent="#e11d48"`, or `rainbow` (accent text drifts a rainbow left to right; icons and rings
  cycle the same colours). Without it the bar takes the host page's brand colour
  from `--brand`, `--primary`, `--color-primary`, `--accent` or `--color-accent` (bare shadcn HSL
  channels work too), then `<meta name="theme-color">`; greys are skipped, and the colour is
  lightened or darkened until it reads on the bar's surface. No match = neutral white (or ink on a
  light bar). The surface is the opposite of the host page: near-black on light pages, warm
  off-white on dark ones (body/html background luminance); `data-theme="dark"` or `"light"` pins
  it. State colours keep their meaning.
- **`data-guest-demo`** (optional) — turns the signed-out bar into a scripted, client-only onboarding
  tour loaded from `/agent-keyboard-demo.json` on the host site (or from the URL supplied as the
  attribute value). It never starts an agent job or uses owner credentials. Omit it for the normal
  sign-in gate; customer and fork embeds do not inherit AgentKeyboard.com's tour by default.
- **Supabase URL + anon key** — *not* set by the embedder. The bundle ships with the placeholders
  `__AK_SUPABASE_URL__` / `__AK_SUPABASE_ANON_KEY__`, which the server replaces from its
  `SUPABASE_URL` / `SUPABASE_ANON_KEY` env at serve time. If they're still placeholders (server didn't
  inject them) the widget logs "Server did not inject Supabase config" and won't authenticate.

Auth is hand-rolled GoTrue REST (no `supabase-js`); the session is stored under
`localStorage['agent-keyboard-auth']`.

## Page API

The host page can drive the bar through `window.__agentKeyboard`:

- `show()` / `hide()` / `toggle()` / `visible()`: the whole widget.
- `send(text)`: hand the bar a prompt from the page's own button. It is sent as the signed-in person,
  from the current page. Returns `false` when nobody is signed in (the transcript opens on its sign-in form).
- `agentkeyboard:job` (a `CustomEvent` on `window`, fired when the job changes): `detail` is
  `{ working, phase, line }`, where `line` is the status line the pill shows. Enough for a button to
  show a busy state and what the agent is doing.
- `agentbar:open` (a `CustomEvent` on `window`, shared with other chat bars): the bar fires it with
  `detail: { id: 'agentkeyboard' }` when its transcript opens, and minimizes when another bar fires it
  with a different `id`, so two bars on one page take turns. If that bar isn't docked (a full-screen sheet),
  the corner box also hides (`agentbar:pill` height 0) until that bar's pill or dock comes back.
- `agentbar:dock` (same channel): when the docked transcript (wide screens) opens or closes, the bar fires
  `detail: { id: 'agentkeyboard', width }` (the panel's width, or 0); when another bar fires it, the corner
  box moves left by the widest such `width` (back on 0), so it sits beside that bar's docked panel. While
  docked, the bar answers another bar's `agentbar:hello` with its `agentbar:dock` as well as its `agentbar:pill`.
- The full convention (four rules, including pill stacking) is https://github.com/anymcp-chat/agentbar.md.

## Protocol

The widget talks to the server over a small HTTP + SSE contract. Auth is a `Bearer <jwt>` header on
every request (which is why the streams use a fetch-based reader, not `EventSource` — it can't carry
headers).

### Endpoints

| Method + path | Purpose |
|---------------|---------|
| `POST /sites/:id/messages` | Send a prompt (`{text, page, idemKey, attachmentIds?}`). **The response IS the SSE stream.** A duplicate `idemKey` re-tails the original job. |
| `GET /jobs/:jobId/stream` | Re-attach to a running or finished job; replays current state (the latest text and status, in the order they happened), then live frames. |
| `GET /jobs?siteId=` | List active jobs plus a short finished window for a site. |
| `GET /sites/:id/screen` | View-only live browser screencast. The authenticated SSE stream stays open while Chromium is absent and is torn down when the viewer closes. |
| `GET /sites/:id/events` | Site events after `?after=<id>` (`job.done`, `job.failed`, `push`, `sandbox.created`/`published`/`archived`; envelope `{id,type,site,at,data}`, the id is the cursor); `?wait=0..50` long-polls → `{events, cursor}`. Owners, the internal secret and the Cloud relay only. `POST /sites/:id/webhooks` `{url, events?, remove?}` adds or removes one webhook (the secret is returned once). Not used by the bar itself. |
| `POST /sites/:id/restart` | Clean slate: stop active work, discard local checkout changes, reset to latest `origin/<branch>`, and rotate to a fresh conversation. |
| `POST /sites/:id/uploads` | Upload one attachment (multipart, field `photo` or `file`, ≤15 MB) → `{id, path}` to attach. |
| `GET /sites/:id/conversation` | Chat history (`?limit`, `?before`) from the agent's durable session. User turns carry `sender` (the email that typed them, parsed from the server's `[Sent from … by <email>]` prompt header); the widget renders it as a color-coded name tag. |
| `GET /sites/:id/notes` · `GET`/`PUT /sites/:id/notes/:name` | Notes: list (newest first), read `{name, content}`, save `{content, from?}` (`from` renames; 409 if taken). One `.md` per note in the checkout's `.tmp/notes/`; a prompt's `#name` (or `[[name]]`) points the agent at it. The editor is a separate lazy bundle, `GET /notes.js`. |
| `POST /realtime/token` | Mint a short-lived OpenAI realtime token for voice dictation. |

### SSE frames

Each frame is `event: <name>\ndata: <json>\n\n`. Comment lines (`: ka`) are keepalives and ignored.
Over one job's stream you'll see:

| Frame | Payload | Meaning |
|-------|---------|---------|
| `job` | `{job_id, target, status}` | Job opened; carries its id for re-attach. |
| `status` | `{phase, detail, browser}` | Progress line plus current CDP browser reachability. `browser` is always boolean; changes are emitted without disturbing the current phase/detail. |
| `notice` | `{flyExpired}` | Hosted only: Fly rejects the owner's sign-in, so the site can pause once the bar closes. The composer shows a "Reconnect Fly" line until a later frame says `false`. |
| `screen` | `{jpeg, w, h, url, title}` or `{jpeg:null, reason}` | A throttled JPEG browser frame (base64), or the waiting state while no browser is reachable. |
| `assistant` | `{text}` | The streaming reply. **Full replace** — each frame is the complete text so far, not a delta. |
| `result` | `{reply, git, usage, …}` | Terminal success: the final reply plus git info (`changed`, `pushed`, `headSha`, `branch`) and `usage` (`cost_usd`, `duration_ms`, `context_tokens`, `context_pct` — approximate — and `model`). |
| `error` | `{kind, detail}` | Terminal failure (`server_error`, `not_found`, `interrupted`, …). |

### Reliability behaviors (client-side)

- **Durable outbox** — queued and in-flight sends persist to `localStorage` (`ak:<site>:outbox`) and
  are re-sent after a reload with their original `idemKey`, which the server re-tails instead of
  re-running (10-min window). A send made while a job runs goes to the server as soon as that job
  has an id: injected into its streaming session, or else queued server-side as its own job (the bar
  attaches to it next). Its outbox copy is dropped once the server takes it, so a reload never
  re-sends it.
- **Orphan discovery** — boot and first-expand call `GET /jobs?siteId=` to attach to a running job
  this device doesn't have a persisted key for (cleared storage, another device), filtered through
  the handled-jobs ledger.
- **Transcript reconciliation** — turns completed this page load are deduped against fetched history
  by normalized user-turn text, and the tail is refetched on re-expand, so a turn never renders twice
  and ordering stays canonical.
- **Live page swap** (`liveswap.ts`, spec 26) — a job's start snapshots this page's HTML (`fetch(location.href,
  {cache:'no-store'})`) and its same-origin stylesheet and script files. After a result that pushed a change (its
  `git.files`, from `git diff --name-only` in `gitSummary`, say what the turn touched), the bar polls every 5 s; a change
  counts once it holds steady across two polls. **HTML/CSS/docs only** (plus dotfiles and server code: `functions/`,
  `server/`, `api/`, host config): the smallest changed elements are replaced in place (head styles and `<title>`
  synced, scroll kept, the page's JS state untouched; a changed stylesheet file is loaded fresh beside the old link) and
  the pill reads "live — page updated"; up to 4 min, then nothing. Swaps wait while a field on the page is focused. The
  page is **never reloaded**: when a `<script>` or own script file changed, the `<body>` changed shape, or a changed
  element no longer matches the snapshot (the page's JS redrew it), the pill reads "live — refresh to see it" and stays
  until the next job. A new image (its file name isn't in the old page or its stylesheets) counts as swappable too.
  **Any other file** (JS, changed images, code the page loads): the same ask once a change is seen, or
  after 90 s if none is. A changed same-origin iframe is reloaded on its own.

Any site pipeline that launches Playwright can opt into the live view with the port the server injects
into every agent spawn:

```js
args: process.env.AK_CDP_PORT ? ['--remote-debugging-port=' + process.env.AK_CDP_PORT] : []
```

## Size budget

The bar is meant to be a nearly-free addition to a page — currently ~29.6 KB gzip, with a hard 30 KB
gzip budget enforced by `build.mjs`: no runtime dependencies, no framework. Check the size `npm run
build` prints if you add anything heavy.

---

Project overview: [../README.md](../README.md) · self-hosting: [../SELF_HOSTING.md](../SELF_HOSTING.md).
