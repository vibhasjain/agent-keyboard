# Self-hosting Agent Keyboard

A fork-to-working-bar walkthrough. Target: a competent developer gets from `git clone` to a live bar
that edits one of their apps in **under an hour**. Most of that time is waiting on Fly builds.

You will run your own server (on Fly.io) and your own Supabase project. The bar then edits repos you
own and pushes to them; wherever those repos deploy from (Netlify, Vercel, GitHub Pages, …) redeploys.

**The fast way:** clone the repo, run `claude` in it, and ask it to *"set up Agent Keyboard"*. The
bundled `self-host` skill (`.claude/skills/self-host/`) walks you through every step below, runs the
commands with you, and checks each one before moving on. Plan on about an hour.

**What you need to sign up for**

Everything except the Claude subscription has a usable free tier. The Claude subscription is the one
real cost, and it's what actually does the editing.

- [ ] **[GitHub](https://github.com)** — holds your site repos and issues the fine-grained push token.
  You almost certainly have this already.
- [ ] **A [Claude](https://claude.ai) Pro or Max subscription** — `claude setup-token` mints the OAuth
  token the server's CLI authenticates with. This is the cost that matters.
- [ ] **[Supabase](https://supabase.com)** — auth (your one login) and optional durable job history.
  Free tier is fine.
- [ ] **[Fly.io](https://fly.io)** — hosts the server and the durable checkout volume. This guide
  prescribes Fly and the committed config targets it; a Dockerfile exists if you're determined to run
  elsewhere, but you're on your own there. Fly is usage-billed — see the cost note in
  [step 5](#5-flyio-deploy-the-server-15-min).
- [ ] **[Resend](https://resend.com)**, if anyone besides you will use the bar. Supabase's built-in
  mailer only sends about 2 invites an hour, and @mentions need Resend. Free tier is fine; see
  [Email](#email-set-up-resend-recommended-for-more-than-one-user).
- [ ] **An app host you already use** — [Vercel](https://vercel.com),
  [Netlify](https://netlify.com), [Fly.io](https://fly.io), [Cloudflare Pages](https://pages.cloudflare.com), or
  similar: whatever redeploys your repo when the agent pushes. **Agent Keyboard does not host your
  app** — it only edits the repo and pushes; your existing host does the deploy.

You'll also want **`flyctl`** installed, and (for local dev only) **Node 22+**. Each app you point the
bar at must be a git repo that your host deploys from a branch.

Times below are rough and assume you have the accounts already.

---

## 1. Clone and look around (2 min)

```bash
git clone https://github.com/vibhasjain/agent-keyboard.git
cd agent-keyboard
```

- `server/` — the API and CLI runner you'll deploy to Fly.
- `widget/` — the embed bundle; baked into the server image at build time.
- `site/` — this project's own marketing site. You don't need it; it's here because the site
  dogfoods the bar.

---

## 2. Supabase: auth + job history (10 min)

The widget authenticates you with Supabase and sends the resulting JWT to your server, which checks it
belongs to your one allowed email. Supabase also (optionally) stores a durable record of each job so
the bar can re-attach after a reload.

1. Create a new project at [supabase.com](https://supabase.com). Pick a region near your Fly region.
2. **Authentication → Providers:** leave **Email** enabled; disable every other provider you don't
   want.
3. **Authentication → Sign In / Providers (or Settings):** turn **off** "Allow new users to sign up".
   This matters: the anon key ships inside the public widget bundle, so anyone can hit your Supabase
   auth endpoint. With signups off, the only account that can ever exist is the one you create by hand.
4. **Authentication → Users → Add user:** create a user with an email + password — your login for the
   bar. Want to give someone else access (a client whose site you built, a partner)? Add a user for
   them too, and list every address in `ALLOWED_EMAIL`, comma-separated. Access is exactly that list;
   nothing else can sign in.
5. **SQL Editor:** open [`server/sql/jobs.sql`](./server/sql/jobs.sql) from this repo, paste it, run
   it. It creates `agent_keyboard_jobs` with row-level security enabled and **no policies** — meaning
   no anon or authenticated client can read or write it; only your server (using the service key,
   which bypasses RLS) touches it. Skipping this just disables durable job history; the bar still
   works.
6. **Project Settings → API:** copy three values —
   - **Project URL** → `SUPABASE_URL`
   - **anon / public key** → `SUPABASE_ANON_KEY`
   - **service_role key** → `SUPABASE_SERVICE_KEY` (secret; enables job history)

---

## 3. GitHub token: push access, tightly scoped (5 min)

The server clones and pushes your site repos with a fine-grained personal access token.

1. GitHub → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate
   new token**.
2. **Repository access → Only select repositories:** pick *exactly* the repos you'll list in `SITES`,
   **plus your `agent-keyboard` fork**. The fork is how the server updates itself (step 6): without it,
   "update yourself" fails with `403: Permission denied`. Nothing else.
3. **Permissions → Repository permissions:**
   - **Contents:** Read and write (clone, commit, push).
   - **Metadata:** Read-only (auto-selected).
   - **Pull requests:** Read and write — needed for [sandboxes](#sandboxes-preview-a-change-before-it-goes-live)
     (publishing one opens and merges a PR). Grant it unless you'll never use them.
   - Leave **everything else off** — in particular do **not** grant **Workflows**.
4. Generate; copy the token → `GH_TOKEN`.

If the repo belongs to an organization, the org may need to approve fine-grained tokens first (org
**Settings → Personal access tokens**); until it does, clones fail with `403: Write access to repository
not granted`. A classic token with the `repo` scope also works, but it reaches every repo you can, so
prefer the fine-grained one.

Why no Workflows permission: without it, GitHub rejects any push that adds or edits files under
`.github/workflows/`. That caps the agent's blast radius — even with permissions bypassed in the VM, it
cannot rewrite your CI to do something else. Leave it off on purpose.

---

## 4. Claude Code token (2 min)

The server runs the actual Claude Code CLI, authenticated as you.

```bash
claude setup-token
```

This requires a Claude Pro or Max subscription. It prints a token → `CLAUDE_CODE_OAUTH_TOKEN`. The
server never reads this value itself; it's consumed directly by the CLI it spawns. If it's missing the
server still boots (and warns), but every job will fail because the CLI can't authenticate.

---

## 5. Fly.io: deploy the server (15 min)

Everything runs in one small Fly app with one volume.

1. **Install + log in:**
   ```bash
   # https://fly.io/docs/flyctl/install/
   flyctl auth login
   ```
2. **Launch (don't deploy yet).** From the repo root:
   ```bash
   fly launch --no-deploy --config server/fly.toml
   ```
   Fly app names are global, so pick a unique one — e.g. `agent-keyboard-yourname`. Let it update the
   `app = ` line in `server/fly.toml` (or edit it yourself). Everywhere below, `YOUR-APP` is that name.
3. **Create the volume.** The checkout dir and Claude session files live here and must survive
   restarts. It's mounted at `/data` (which is also `HOME`):
   ```bash
   fly volumes create agent_data --size 3 --region <your-region> -a YOUR-APP
   ```
   The name **must** be `agent_data` — that's what `server/fly.toml` mounts.
4. **Set secrets.** `SITES` is the fiddly one — it's JSON with quotes, so wrap the whole value in
   single quotes so your shell passes it through intact:
   ```bash
   fly secrets set -a YOUR-APP \
     SUPABASE_URL="https://YOURPROJECT.supabase.co" \
     SUPABASE_ANON_KEY="eyJhbGciOi..." \
     SUPABASE_SERVICE_KEY="eyJhbGciOi..." \
     ALLOWED_EMAIL="you@example.com" \
     GH_TOKEN="github_pat_..." \
     CLAUDE_CODE_OAUTH_TOKEN="sk-ant-oat..." \
     OPENAI_API_KEY="sk-..." \
     AK_INTERNAL_SECRET="$(openssl rand -hex 32)" \
     SITES='[{"id":"blog","repo":"https://github.com/you/blog.git","branch":"main","domain":"blog.example.com","sandbox":{"preview":"https://{branch}--YOUR-NETLIFY-SITE.netlify.app"}}]'
   ```
   The `sandbox` entry lets the agent *offer* a sandbox (a preview branch) for bigger changes; small ones still go straight live, and you pick each time.
   Swap in your host's preview URL pattern, or drop it to push every change straight to `branch`. See
   [Sandboxes](#sandboxes-preview-a-change-before-it-goes-live) for the pattern and the one host setting it needs.
   `OPENAI_API_KEY` is optional (voice); omit it to leave voice off. If you'll invite other people, add `RESEND_API_KEY` and `EMAIL_FROM` too (see [Email](#email-set-up-resend-recommended-for-more-than-one-user)). `AK_INTERNAL_SECRET` is any random
   string the agent uses to call its own server on 127.0.0.1; without it, sandboxes and scheduled `cron`
   runs fail with "sign in required". The built-in image-generation
   skill uses Codex's image tool, so it works once Codex on the box is logged in to ChatGPT
   (`fly ssh console` → `HOME=/data codex login --device-auth`). Non-secret tuning vars (`CLAUDE_MODEL`, `AK_PUBLIC_URL`, `PORT`, …)
   can go in the `[env]` block of `server/fly.toml` instead — set `AK_PUBLIC_URL` to
   `https://YOUR-APP.fly.dev` so user-provisioning invite emails land on your `/welcome` page.

   For Google read-only viewers, set `GOOGLE_OAUTH_CLIENT_ID` to one client ID or a comma-separated list
   and set `SESSION_SECRET`. Viewers may be Workspace (`hd`) accounts or emails in `ALLOWED_EMAIL` / the
   provisioned list; their `sites` scopes apply to viewer routes. `GOOGLE_HD_SITES` optionally confines Workspace viewers to listed site IDs.

   > Upgrading an existing deployment? Run `fly ssh console -a YOUR-APP -C "ls -la /data/.claude"`
   > first — the server now loads user-level Claude settings/skills from the volume
   > (`--setting-sources user,project`), so anything already sitting in `/data/.claude` starts being
   > honored after this deploy.
5. **Deploy.** The build context **must** be the repo root so the Dockerfile's widget stage can bake
   `widget/` into the image:
   ```bash
   flyctl deploy . --config server/fly.toml --dockerfile server/Dockerfile --remote-only -a YOUR-APP
   ```
6. **Check it's up:**
   ```bash
   curl https://YOUR-APP.fly.dev/health          # → {"ok":true,"service":"agent-keyboard"}
   curl -I https://YOUR-APP.fly.dev/widget.js     # → 200, content-type text/javascript
   ```
   If the server can't find a required var it exits at boot; `fly logs -a YOUR-APP` will name the
   missing one.

### Cost, and the always-on trade-off

Fly bills for usage. The committed `server/fly.toml` keeps **one machine always running**
(`auto_stop_machines = "off"`, `min_machines_running = 1`) on purpose: jobs are fire-and-forget, so
they keep running server-side after you close the tab. If Fly stopped an idle-looking machine mid-job,
that detached job would die. That always-on small VM (a `shared-cpu-2x` with 2 GB) is what costs
money — on the order of a few dollars a month.

If you'd rather pay less and don't need the guarantee, set `auto_stop_machines = "stop"` (and
optionally `min_machines_running = 0`) in `server/fly.toml`. The machine then sleeps when idle and
wakes on the next request. The trade-offs: a job still in flight when you close the tab can be killed
when the machine stops, and the first request after a sleep is slower while the machine boots. For a
bar you poke a few times a day and watch to completion, that can be a fine trade; for true
fire-and-forget, leave it always-on.

---

## 6. CI autodeploy (optional, 3 min)

The included workflow `.github/workflows/agent-keyboard-deploy.yml` redeploys on any push to `main` that
touches `server/**` or `widget/**`. It deploys whichever app `server/fly.toml` names — which you renamed
in step 5 — so the only thing your fork needs is the token:

```bash
fly tokens create deploy -a YOUR-APP          # prints an app-scoped deploy token
gh secret set FLY_API_TOKEN --body "<that token>"
```

**Turn Actions on.** GitHub disables workflows on forks until you enable them once: open your fork's
**Actions** tab and click *I understand my workflows, go ahead and enable them*. Until then a push
deploys nothing.

Now `git push` handles deploys. Without this you just re-run the `flyctl deploy` command from step 5 by
hand.

**Self-updates.** Tell the server which repo is its fork, and every site's bar can then handle "update
yourself" (merge upstream, run the checks, push, confirm the deploy started) in one turn:

```bash
fly secrets set -a YOUR-APP AK_FORK_REPO="you/agent-keyboard" FLY_API_TOKEN="<that token>"
```

`GH_TOKEN` must be able to push the fork (step 3); boot logs a warning if it can't. If a push is ever
refused, **Sync fork → Update branch** on the fork's GitHub page does the same merge by hand.

---

## 7. Embed the bar on your site (2 min)

Add one line before `</body>` on any page of a site whose repo is in `SITES`:

```html
<script src="https://YOUR-APP.fly.dev/widget.js" data-site="blog" defer></script>
```

Two things must line up or the bar won't work:

- **`data-site` must equal a `SITES` id** (`"blog"` above).
- **The page's domain must equal that site's `domain`** in `SITES`. CORS only allows the site's own
  `https://domain` and `https://www.domain` (plus `localhost` for dev, plus anything in
  `EXTRA_ORIGINS`). If your page is served from a different host, add it to `EXTRA_ORIGINS`.

`data-api` is optional and defaults to the script's own origin, so you normally don't set it.

---

## 8. First run (2 min)

1. Load the page. The bar appears at the bottom.
2. Tap it, then sign in with the Supabase email + password from step 2.
3. Ask for something trivial and safe — "change the footer year to 2026".
4. Watch the ticker: *syncing → thinking → editing →* the streamed reply.
5. The agent commits as `Agent Keyboard` and pushes to your branch. Check the repo's commit history.
6. Your host redeploys on the push; the live change lands in a minute or so.

Close the tab mid-job and reopen it — the bar re-attaches to the running job. That's the
fire-and-forget path working.

---

## Harness controls: configure the agent by asking it

There is no settings UI. The agent's own runtime is steered in the same chat:

- **Introspection** — "what model are you on?", "how much context are we using?" (approximate).
- **Model / effort** — "switch to sonnet", "set effort to max" (`low·medium·high·xhigh·max`).
  Applied from the next message.
- **Context and turn limits** — optional positive numeric settings at site level or inside
  `pages` (same validation/override rules as model and effort):

  | Knob | Default | Behavior |
  | --- | --- | --- |
  | `maxContextTokens` | `150000` | Rotate at CLI-process admission when the last call's input + cache tokens exceed this. |
  | `idleRotateMinutes` | `60` | Idle threshold measured from the previous turn's end. |
  | `idleRotateMinTokens` | `60000` | Idle chats rotate only above this size; small chats retain history. |
  | `idleAction` | `rotate` | `compact` keeps an idle session and runs `/compact` on it instead of starting fresh (falls back to rotate if the compact fails). |
  | `turnMaxContextTokens` | `300000` | Stop the running process when any model call exceeds this context. |
  | `maxBudgetUsd` | `10` | CLI `--max-budget-usd` once per process, covering all live follow-ups. |

  Token/minute settings require positive integers; budget accepts a positive finite number.
  Automatic rotations prepend up to six recent user/assistant messages, each capped at
  500 characters, under “Earlier in this chat (for context)”. Usage is isolated by page
  and conversation. A fresh cron still starts without a handoff; an idle follow-up to
  that cron starts fresh even if its context is small. Redeploy continuations and boot
  requeues always start fresh with the bounded handoff. Rotation runs under the site lock.
  Twenty consecutive calls with identical tool name and input stop the turn as a polling
  loop. Both watchdog reasons appear in chat and server logs.

  Open streaming jobs keep one CLI process with stream-json stdin open. Follow-ups
  are injected live, including mid-turn steering; they are not queued or re-spawned.
  Rotation and handoff run only at process admission. The identical-tool watchdog
  spans the whole process stream, including result boundaries; the context cap and
  CLI budget also bound that process. The checkout syncs once at the job's start.
  Interrupted/error jobs persist observed input/output/cache tokens as they arrive.
  Cost comes only from the CLI's reported `total_cost_usd`. Work killed without a
  reported total retains `cost_usd: null`; there is no price table or cost estimate.
  Tokens are deduplicated by model-call ID across the process, and reported process
  cost totals are never added together. Tokens not emitted before termination cannot
  be recovered from the stream.

- **Plan mode** — "switch to plan mode" makes the next turns propose without committing; "go back to
  dangerously bypass permissions" leaves it (the agent can exit plan mode even though it can't edit
  files there — the server handles it).
- **Compact** — "compact your memory" compresses the conversation right after the current turn.
- **Clear context** — "clear the context" is destructive: a fresh session (the agent forgets this
  conversation) *and* a wiped chat history. The agent confirms once before it does it.
- **Skills** — "install a skill that does X" writes to `/data/.claude/skills`; it loads next turn and
  survives deploys. Six ship built in (committed in `server/skills/`, so every fork inherits them):
  `image-gen` (needs Codex logged in to ChatGPT), `verify-in-browser` (headless Chromium is preinstalled),
  `provision-user` (below), `self-ops` (needs `FLY_API_TOKEN`), `frontend-design`, and `ponytail`
  (lazy-senior-dev discipline, on by default).

- **Extra env vars** — "log into your own Supabase account" or "add a GMAIL_APP_PASSWORD" makes the
  agent write `{"env": {"NAME": "value"}}` into its own settings file, e.g. `SUPABASE_ACCESS_TOKEN` or
  `GMAIL_APP_PASSWORD` (paste the value in chat; the agent applies it and won't print it back).
- **Its own daily cron** — "run every morning at 8am" or "pause my daily run" makes the agent write a
  `{"cron": {...}}` block into its own settings file (`hour`, `tz`, `everyHours`, `page`, `fresh`,
  `disabled`, `prompt`) — this is on top of any server-wide `JOBS_CRONS` schedule and overrides it for
  that site. Changes apply within one tick (≤5 min), no redeploy.

State lives in `/data/agent-keyboard/sites/<id>/settings.json`. If the agent ever wedges its own
settings, reset from your machine:

```bash
fly ssh console -a YOUR-APP -C "rm /data/agent-keyboard/sites/<id>/settings.json"
```

### Inviting more users

Ask the bar: *"invite esther@example.com"*. The agent runs the `provision-user` skill — Supabase
emails them a link to set a password (landing on `$AK_PUBLIC_URL/welcome`), and their email is added
to `/data/agent-keyboard/allowed-emails.json`, which the auth gate accepts alongside `ALLOWED_EMAIL`.

**Scoped users** — an entry in that file can also be an object:
`{"email": "boss@example.com", "sites": ["closeout"], "pathPrefix": "report/"}`. `sites` is
auth-enforced (their login only works for those site ids); `pathPrefix` rides every prompt they send
as a server note confining changes to that repo path — a guardrail for a trusted guest, not a hard
sandbox (the agent runs with full repo access, and every change is still an auditable, revertible git
commit). Ask the bar: *"invite boss@example.com scoped to the closeout site, report/ only"*.
Re-inviting an email replaces its entry, so the same flow changes someone's scope. Env-listed
`ALLOWED_EMAIL` owners are never scoped.

Setup requirements, once:

1. `SUPABASE_SERVICE_KEY` must be set (it's the same key durable jobs use).
2. Make sure your site domains are in Supabase **Auth → URL Configuration → Redirect URLs** (the
   Site URL usually already covers this) — the invite link lands on the site and the bar there
   finishes the set-password flow. No `/welcome` allow-list entry is required.
3. Don't set `ALLOWED_USER_ID` — it pins auth to specific user ids and blocks provisioned users.

Revoke someone by removing their email from the JSON file (`fly ssh console`), or deleting the user
in Supabase.

### Email: set up Resend (recommended for more than one user)

Without Resend, invites go through Supabase's built-in mailer, which on the free tier is limited to
about 2 emails an hour and sends from a shared address with a generic template. That's fine for
inviting yourself, but too slow for a team. @mentions need Resend outright: without `RESEND_API_KEY`
they fail with "RESEND_API_KEY is not set". If you'll invite anyone, set Resend up from the start.

Create a free
[Resend](https://resend.com) account, verify your domain (3 DNS records), plug Resend's SMTP
credentials into Supabase (Project Settings → Auth → SMTP), and paste the templates from
[`server/email-templates/`](./server/email-templates) into Auth → Email Templates. Details in that
directory's README. Then `fly secrets set RESEND_API_KEY=re_... EMAIL_FROM="Agent Keyboard <invites@yourdomain.com>"`
and the provision-user flow and @mentions send branded emails.

### Telegram notifications (optional)

Make a bot with [@BotFather](https://t.me/BotFather) (`/newbot`), then
`fly secrets set TELEGRAM_BOT_TOKEN=<its token>` (with `AK_PUBLIC_URL` set: the bot's webhook goes to
`<AK_PUBLIC_URL>/telegram/webhook`). The bar's settings menu then shows **Connect Telegram**: each person links
their Telegram once, turns it on per site, and gets a message when their requests finish (or fail, ship, or
someone emails them a mention). Replying to one sends it to that page as them.

---

## Webhooks: tell other apps when something happens

Ask the bar "send push events to https://…" and the agent adds a `webhooks` entry to the site's settings
(up to 5 public https URLs; events `job.done`, `job.failed`, `push`, `sandbox.created`, `sandbox.published`,
`sandbox.archived`, or `"*"`). Each event is a signed `POST` of `{ id, type, site, at, data }` with headers
`X-AK-Event`, `X-AK-Delivery` (dedupe on it) and `X-AK-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<body>">`.
The server generates the secret on the first event and the agent tells you. Failed deliveries are retried after 30 s,
2 min and 10 min; after 20 failures in a row the hook is turned off. A `hooks.slack.com` URL gets a one-line
Slack message instead. The payload carries the ask and a reply excerpt. Owners can also read events with
`GET /sites/:id/events?after=<id>&wait=<0..50>` (it long-polls).

```js
import { createHmac, timingSafeEqual } from "node:crypto";
// header = req.headers["x-ak-signature"], body = the raw request body (string)
function verifyAk(secret, header, body, toleranceS = 300) {
  const { t, v1 = "" } = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  const want = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  const fresh = Math.abs(Date.now() / 1000 - Number(t)) <= toleranceS;
  return fresh && v1.length === want.length && timingSafeEqual(Buffer.from(v1), Buffer.from(want));
}
```

## A review step instead of straight-to-main

By default the agent pushes to your deploy `branch`, so an accepted change goes live on the next
redeploy. If you'd rather look before it ships, add an optional `pushBranch` to that site's `SITES`
entry. The agent then commits as usual but publishes to `pushBranch` — a branch your host does **not**
deploy from — and nothing goes live until you merge it yourself (open a PR from it, review, merge).

```jsonc
{ "id": "blog", "repo": "https://github.com/you/blog.git", "branch": "main",
  "domain": "blog.example.com", "pushBranch": "agent-keyboard/{ts}" }
```

- `pushBranch` must differ from `branch`. Everything else about a job is unchanged — the checkout still
  syncs from your live `branch` each turn, so every change starts from what's actually deployed.
- A `{ts}` placeholder is replaced with a UTC timestamp per job (`agent-keyboard/20260702-181500`),
  giving each change its own branch — clean for one-PR-per-change review, and it never needs a force
  push. A static name like `"agent-keyboard"` keeps a single rolling review branch instead (the agent
  force-updates it each turn; that branch is agent-only, so nothing else is clobbered).
- The reply names the branch it pushed to, so you can tell at a glance that a change is staged for
  review rather than live.

This is a safety valve, not a full PR workflow — the agent publishes the branch; opening and merging
the PR is on you.

---

## Sandboxes: preview a change before it goes live

Sandboxes are off until you turn them on per site. With them on, the agent offers to build a bigger
change in a **sandbox**: it pushes a branch `ak/<slug>`, your host builds a preview of it, and the bar
moves you to that preview to keep working there. Nothing reaches `branch` until you ask the sandbox's
agent to publish (it squashes the work into one PR and merges it).

1. **Make your host build every branch.** On Netlify: Site configuration → Build & deploy → Branches
   and deploy contexts → **Branch deploys: All** ("Deploy only the production branch" means sandboxes
   never get a preview). Deploy Previews don't matter here.
2. **Add `sandbox` to the site's `SITES` entry**, with your host's preview URL pattern. `{branch}` is
   the sandbox branch with `/` turned into `-` (`ak/new-hero` → `ak-new-hero`):

   ```jsonc
   // Netlify: "mysite" is your Netlify site name — the part before .netlify.app in the site's
   // default URL (Site configuration → General → Site details).
   { "id": "blog", "repo": "https://github.com/you/blog.git", "branch": "main",
     "domain": "blog.example.com", "sandbox": { "preview": "https://{branch}--mysite.netlify.app" } }
   ```

   If your host serves branches at subdomains of your own domain (`ak-new-hero.blog.example.com`),
   `"sandbox": {}` is enough.
3. **Give `GH_TOKEN` Pull requests: Read and write** (step 3), or publishing fails.
4. **Set `AK_INTERNAL_SECRET`** (step 5), or creating a sandbox fails with "sign in required". Sites
   marked `"guest": true` run their agent without it (it's one of the owner's personal secrets), so
   sandboxes don't work on guest sites.

Changing `SITES` restarts the server. At boot it logs `sandbox not configured for site "<id>"` for every
site that has neither `sandbox` nor `pushBranch`, so you can see which ones still push straight to live.
Once it's on, the `sandbox` harness setting picks how it's used — ask the bar: `"offer"` (the default:
offer one for bigger changes), `"always"` (every change goes through a sandbox, so nothing reaches the
live branch without review), or `"off"`.

---

## 9. Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| Server exits at boot, log names a var | A required var is unset | Set it: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `ALLOWED_EMAIL`, `SITES`, `GH_TOKEN`. |
| Widget console: "Server did not inject Supabase config" | `SUPABASE_URL` / `SUPABASE_ANON_KEY` not set, so the served bundle kept its placeholders | Set both on the server and redeploy. |
| Bar loads but requests are CORS-blocked | The page's domain doesn't match the site's `domain` in `SITES` | Fix the `domain`, or add the page's origin to `EXTRA_ORIGINS`. |
| 401 on login | Wrong email/password, or the user doesn't exist, or signups left on and you signed up a different address | Confirm the user in Supabase; the login email must equal `ALLOWED_EMAIL`. |
| Tapping the mic goes *connecting* then errors | No `OPENAI_API_KEY`, so the server refuses to mint voice tokens | Set it and redeploy. (The mic button is always shown; only token minting is gated.) |
| First job fails with "GH_TOKEN cannot access …" | The token doesn't include that repo, or lacks Contents write | Edit the token: Repository access → Only select repositories → add the repo; Contents: Read and write. |
| No "Build in a sandbox" offer, or the preview never loads | `sandbox` missing from the site's `SITES` entry, or the host doesn't build branch deploys | See [Sandboxes](#sandboxes-preview-a-change-before-it-goes-live): Netlify Branch deploys → All, and add `sandbox`. |
| Publishing a sandbox fails | `GH_TOKEN` lacks Pull requests: Read and write | Grant it on the token (no redeploy needed if the token value is unchanged). |
| Job runs but push is rejected | `GH_TOKEN` lacks the repo, lacks Contents write, or the push touched `.github/workflows/` | Add the repo to the token's selection / grant Contents write. Workflow files are blocked by design. |
| "Update yourself" can't push, or pushes but nothing deploys (boot: "GH_TOKEN can't push AK_FORK_REPO") | The token doesn't include the fork; or Actions were never enabled on the fork / `FLY_API_TOKEN` repo secret missing | Add the fork to the token (step 3); enable Actions in the fork's Actions tab and set the secret (step 6). |
| Job history / re-attach doesn't persist across restarts | No `SUPABASE_SERVICE_KEY` | Set the service_role key and redeploy; re-run `server/sql/jobs.sql` if you skipped it. |
| Everything works but the agent errors immediately | `CLAUDE_CODE_OAUTH_TOKEN` missing or expired | Re-run `claude setup-token` and update the secret. |
| "Image generation isn't available" | Codex on the box isn't logged in to ChatGPT | `fly ssh console` → `HOME=/data codex login --device-auth`. |
| Agent stuck in plan mode / weird settings | Its `settings.json` got wedged | Ask it to "go back to dangerously bypass permissions" (works from plan mode), or `fly ssh console -C "rm /data/agent-keyboard/sites/<id>/settings.json"`. |
| Invite email link lands on a page with no bar | The invited site domain isn't in Supabase's allowed redirect URLs (so it fell back to the Site URL) | Add the site's domain to Auth → URL Configuration → Redirect URLs. The bar on any of your sites can still complete the flow. |
| Invited user gets 401 after setting a password | `ALLOWED_USER_ID` is set — it pins auth to specific user ids and blocks provisioned users | `fly secrets unset ALLOWED_USER_ID` (email allow-list stays the gate). |
| Agent can't create a sandbox, or `cron` never runs ("sign in required" / boot: "AK_INTERNAL_SECRET unset") | `AK_INTERNAL_SECRET` is unset, or the site is `"guest": true` (its agent never gets it) | `fly secrets set AK_INTERNAL_SECRET=$(openssl rand -hex 32)`; drop `guest` on sites that need sandboxes. |
| Provisioned user still gets 401 | `ALLOWED_USER_ID` is set (pins auth to specific ids) | Unset it, or add the new user's Supabase UUID. |

---

Back to the [README](./README.md) · widget internals in [widget/README.md](./widget/README.md).
