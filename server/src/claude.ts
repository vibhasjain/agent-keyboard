// The heart of Agent Keyboard: drive the real Claude Code CLI (`claude -p`)
// against a site's git checkout, streaming the run as a sequence of [event,
// payload] frames. No Agent SDK.
//
// Each site has one durable, auto-compacting Claude Code session, keyed off a
// deterministic session id (uuidv5 of the site's conversationId). The first
// message creates the session (--session-id); every later message resumes it
// (--resume) so the agent keeps its full memory across turns. The CLI runs with
// cwd = the checkout, bypassPermissions, and a short SCOPE_NOTE system prompt;
// it edits code, commits, and pushes to the branch Netlify deploys from.
//
// Stream parsing handles tool-status condensing, stderr-regex session recovery,
// text/thinking delta parsing, authoritative assistant snapshots, and ≤3 retries
// on throttling.

import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync, mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { v5 as uuidv5 } from "uuid";
import { SITES, getSite, type Site } from "./sites.js";
import { isOwnerEmail } from "./auth.js";
import { randomUUID } from "node:crypto";
import {
  DATA_DIR,
  acquireSiteLock,
  syncCheckout,
  checkoutPath,
  gitSummary,
  readDataFile,
  writeDataFile,
} from "./checkouts.js";
import { cleanupUploads, resetOutputs, collectOutputs } from "./photos.js";
import {
  CONTEXT_WINDOW_TOKENS,
  clearCompactFlag,
  fallbackHarness,
  extractReplyDirectives,
  harnessNote,
  loadHarness,
  readLastUsage,
  saveSettings,
  settingsPathFor,
  writeLastUsage,
  type ResolvedHarness,
  type TurnUsage,
} from "./harness.js";
import { rotationReason, shortHandoff, turnWatchdog } from "./session-policy.js";
import { sessionFilePath, readConversation, readSessionUsage } from "./conversation.js";
import { toolLabel } from "./tool-label.js";
import { mcpBucket, mcpOAuthConfig, mcpOAuthNote } from "./mcpauth.js";
import { talkMcpConfig } from "./talk.js";
import { readFile } from "node:fs/promises";

// NaN-guarded env int: a malformed value must not become setTimeout(fn, NaN)
// (which fires immediately and would SIGKILL every spawn on the next tick).
function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
// 0 = no timeout. Agent Keyboard runs are meant to be long (big multi-file
// changes, browser verification, image gen), so a run is unbounded by default.
// Set CLAUDE_RUN_TIMEOUT_MS to a positive value to re-arm a hard ceiling.
const RUN_TIMEOUT_MS = envInt("CLAUDE_RUN_TIMEOUT_MS", 0);
const COMPACT_TIMEOUT_MS = envInt("CLAUDE_COMPACT_TIMEOUT_MS", 300_000);
// How long to wait after the CLI exits for its stdio to actually close. See the
// "exit" handler in spawnClaude: an orphaned grandchild can hold the pipes open
// forever, and "close" would then never fire.
const EXIT_GRACE_MS = envInt("CLAUDE_EXIT_GRACE_MS", 5_000);
const ASSISTANT_THROTTLE_MS = 180;
const MAX_ATTEMPTS = 3;
// Streaming-input mode: deliver the turn on stdin (--input-format stream-json)
// instead of one-shot -p, so a run can stay open for follow-up messages. On by
// default; AK_STREAMING_INPUT=0 falls back to classic -p.
const STREAMING_INPUT = process.env.AK_STREAMING_INPUT !== "0";
// Keep-alive multi-turn session: a message sent while a job runs is injected into
// the running CLI ("send now", like Claude Code's ctrl+enter) instead of queueing
// behind it. On by default on every instance; AK_STREAMING_SESSION=0 opts out.
export const STREAMING_SESSION = process.env.AK_STREAMING_SESSION !== "0";
// An idle session holds its site's job lock, so keep the window short.
const SESSION_IDLE_MS = envInt("AK_SESSION_IDLE_MS", 45_000);
const SESSION_MAX_MS = envInt("AK_SESSION_MAX_MS", 3_600_000); // absolute session lifetime cap (1h)

// HOME is where Claude Code keeps its session store; on Fly HOME=/data.
export const CLAUDE_HOME = process.env.HOME ?? DATA_DIR;

const STATE_ROOT = join(DATA_DIR, "agent-keyboard");

// Spec 16: a managed Sprite whose owner turned on "use your other sites" gets
// ~/ak-mcp.json (the Agent Keyboard MCP; the Sprite's egress adds the token).
// Only owners' turns load it: teammates' and cron turns spawn without it.
export const AK_MCP = join(CLAUDE_HOME, "ak-mcp.json");
export const mcpFor = (sender?: string, cron?: boolean): boolean =>
  !!sender && !cron && isOwnerEmail(sender) && existsSync(AK_MCP);
// The owner's Cloudflare token and the site's Resend key (managed Sprites, specs
// 13/17) are dropped from teammates' turns. Not airtight: same unix user, so
// ~/ak.env and /proc are still readable by a determined agent.
export const OWNER_ENV = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "RESEND_API_KEY"];
export const isTeammate = (sender?: string): boolean => !!sender && !isOwnerEmail(sender);

// ─── guest fence ─────────────────────────────────────────────────────────────
// A site marked guest:true in SITES is shared with invited people. Its agent
// runs without the owner's personal credentials (dropped from the spawn env)
// and under deny rules for the personal skills, the auth file, and every OTHER
// site's checkout, state, and transcripts. Deny rules hold under
// bypassPermissions (verified 2026-08-27). Not a sandbox: same unix user as the
// server, so /proc and the volume are still reachable by a determined agent.
// ponytail: denylist, not an env allowlist — extend PERSONAL_ENV when a new
// personal secret lands on Fly.
export const PERSONAL_ENV = [
  "AK_INTERNAL_SECRET", "AK_RELAY_SECRET",
  "GMAIL_ADDRESS", "GMAIL_APP_PASSWORD",
  "GOOGLE_CALENDAR_ID", "GOOGLE_CALENDAR_OAUTH_JSON",
  "LINKEDIN_LI_AT", "MDBLIST_KEY", "STREMIO_AUTHKEY",
  "MMP_SUPABASE_SERVICE_ROLE_KEY",
];
export const PERSONAL_SKILLS = ["google-calendar"];

/** Stable Chromium DevTools port for one allow-listed site; a sandbox (not in
 *  SITES) hashes into 9400–9999 so it never shares its parent's browser. */
export function cdpPortFor(siteId: string): number {
  const index = SITES.findIndex((site) => site.id === siteId);
  if (index >= 0) return 9300 + index;
  if (!getSite(siteId)) throw new Error(`unknown site ${JSON.stringify(siteId)}`);
  let h = 0;
  for (const c of siteId) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return 9400 + (h % 600);
}

/** The full env the CLI is spawned with: process.env (minus personal secrets on guest sites, owner secrets on teammates' turns) + harness overrides. */
export function spawnEnv(site: Site, extra: Record<string, string> = {}, sender?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "CODEX_API_KEY"]) delete env[key];
  if (site.guest) for (const k of PERSONAL_ENV) delete env[k];
  if (isTeammate(sender)) for (const k of OWNER_ENV) delete env[k];
  // Forced after harness env so every browser launched for this site is
  // discoverable on its one stable port.
  return { ...env, AK_CDP_PORT: String(cdpPortFor(site.id)) };
}

/** Blame: commits are authored by whoever asked (git prefers these env vars over
 *  the checkout's user.* config, which stays the committer, "Agent Keyboard").
 *  No sender (cron) → the checkout identity, as before. A streaming session
 *  keeps the author of the turn that spawned it. */
export function authorEnv(sender?: string): Record<string, string> {
  return sender ? { GIT_AUTHOR_NAME: sender.split("@")[0]!, GIT_AUTHOR_EMAIL: sender } : {};
}

/** Extra CLI args for a guest site: a --settings blob of deny rules. */
export function guestArgs(site: Site): string[] {
  if (!site.guest) return [];
  const deny = [
    ...PERSONAL_SKILLS.map((name) => `Skill(${name})`),
    `Read(${join(STATE_ROOT, "allowed-emails.json")})`,
  ];
  for (const other of SITES) {
    if (other.id === site.id) continue;
    const dirs = [
      checkoutPath(other.id),
      join(STATE_ROOT, "sites", other.id),
      join(CLAUDE_HOME, ".claude", "projects", checkoutPath(other.id).replace(/[^a-zA-Z0-9]/g, "-")),
    ];
    for (const d of dirs) for (const tool of ["Read", "Edit", "Write"]) deny.push(`${tool}(${d}/**)`);
  }
  return ["--settings", JSON.stringify({ permissions: { deny } })];
}
const CONVERSATIONS_DIR = join(STATE_ROOT, "conversations"); // session-created markers

// uuidv5 URL namespace: a guaranteed-valid RFC 4122 namespace UUID.
const NAMESPACE = uuidv5.URL;

/** Deterministic session id for a conversation. Same input → same session. */
export function sessionIdFor(conversationId: string): string {
  return uuidv5(conversationId, NAMESPACE);
}

/** Pointer-file location for a conversation dimension: the site root ("") or
 *  one page of a page-scoped site (slug from pageSlugFor — [a-z0-9-] only,
 *  so it is safe as a path segment). */
function pointerPath(siteId: string, pageSlug = ""): string {
  return pageSlug
    ? join("agent-keyboard", "sites", siteId, "pages", pageSlug, "current-conversation")
    : join("agent-keyboard", "sites", siteId, "current-conversation");
}

/**
 * The active conversationId for a site — or for one page of a page-scoped site
 * (pageSlug "" = the site root, identical to the pre-page-scope behavior). A
 * pointer file lets "new chat" rotate it (start a fresh session); no file means
 * the default `site:<id>` / `site:<id>:page:<slug>`. Read lazily.
 */
export async function conversationIdFor(siteId: string, pageSlug = ""): Promise<string> {
  const pointer = await readDataFile(pointerPath(siteId, pageSlug));
  return pointer || (pageSlug ? `site:${siteId}:page:${pageSlug}` : `site:${siteId}`);
}

/**
 * Clear the context: point the site (or one page of it) at a brand-new
 * conversation. The next turn gets a fresh Claude Code session (no memory) and
 * the conversation history reads empty (it's keyed off the new session).
 * Destructive — the old session's memory and transcript are abandoned.
 * Returns the new conversationId.
 */
export async function rotateConversation(siteId: string, pageSlug = "", prev?: string): Promise<string> {
  const base = pageSlug ? `site:${siteId}:page:${pageSlug}` : `site:${siteId}`;
  const next = `${base}:${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  // An automatic rotation keeps the chat panel's history: link back to the old one.
  if (prev) await writeDataFile(prevLinkPath(next), prev);
  await writeDataFile(pointerPath(siteId, pageSlug), next);
  return next;
}

const prevLinkPath = (conversationId: string) =>
  join("agent-keyboard", "conversation-links", conversationId.replace(/[^a-zA-Z0-9._-]/g, "_"));

/** The conversation an automatic rotation replaced (null after a clear/restart). */
export async function previousConversation(conversationId: string): Promise<string | null> {
  return readDataFile(prevLinkPath(conversationId));
}

/** Called only while holding the site lock, immediately before a turn. */
export async function prepareConversation(siteId: string, pageSlug: string, harness: ResolvedHarness, force?: string) {
  let conversationId = await conversationIdFor(siteId, pageSlug);
  let usage = await readLastUsage(siteId, pageSlug);
  // A manual/fresh-cron rotation must never inherit an abandoned session's usage.
  if (usage?.conversationId !== conversationId) usage = await readSessionUsage(siteId, conversationId);
  const reason = force ?? rotationReason(usage, harness.settings);
  let handoff = "";
  const site = getSite(siteId);
  if (reason === "idle" && usage && !usage.freshCron && site &&
      sessionFileExists(checkoutPath(siteId), sessionIdFor(conversationId)) &&
      await runCompactTurn(site, sessionIdFor(conversationId), checkoutPath(siteId), harness).catch(() => false)) {
    // Restart the idle clock so a turn that dies before writing usage can't re-compact on every message.
    await writeLastUsage(siteId, { ...usage, at: new Date().toISOString() }, pageSlug).catch(() => {});
    console.log(`[session-rotation] site=${siteId} page=${pageSlug || "/"} context=${usage.contextTokens} reason=idle compacted`);
    return { conversationId, handoff, lastUsage: null };
  }
  if (reason) {
    if (reason !== "fresh cron") handoff = shortHandoff((await readConversation(siteId, { pageSlug, limit: 20 })).messages);
    conversationId = await rotateConversation(siteId, pageSlug, conversationId);
    console.log(`[session-rotation] site=${siteId} page=${pageSlug || "/"} context=${usage?.contextTokens ?? 0} reason=${reason}`);
    usage = null;
  }
  return { conversationId, handoff, lastUsage: usage };
}

export function markerPathFor(conversationId: string): string {
  const safe = conversationId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return join(CONVERSATIONS_DIR, safe);
}

/** True when the CLI already has a transcript for this session in this cwd —
 *  ground truth for create-vs-resume. The marker is only written after a
 *  turn's result, so a first turn killed mid-flight leaves jsonl-but-no-marker
 *  and every later spawn with --session-id fails "already in use" forever
 *  (this bricked makemepixels for 10 days). The marker alone never means resume:
 *  it outlives a transcript the CLI cleaned up, and resuming that failed every
 *  message on estherfell /recipes. Path mirrors the CLI's project-dir
 *  convention (cwd, non-alnum → "-"); cwds are fixed per site so it's stable. */
export function sessionFileExists(cwd: string, sessionId: string): boolean {
  const proj = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  return existsSync(join(CLAUDE_HOME, ".claude", "projects", proj, `${sessionId}.jsonl`));
}

/** A compact UTC stamp (YYYYMMDD-HHMMSS) — substituted for {ts} in a pushBranch. */
function timestampSlug(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}` +
    `-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`
  );
}

/**
 * The branch this job's commit should land on. No site.pushBranch → the deploy
 * branch (push-to-main, the default). Set → the configured review branch, with
 * {ts} substituted ONCE here so the prompt and gitSummary agree for the whole
 * job (retries included). Never returns site.branch when pushBranch is set — the
 * validator (config.ts) guarantees they differ.
 */
export function resolvePushBranch(site: Site): string {
  if (!site.pushBranch) return site.branch;
  return site.pushBranch.replace(/\{ts\}/g, timestampSlug());
}

// Hosted instances (the control plane sets AK_FEEDBACK_KEY) can send Agent Keyboard bug reports (spec 23).
function feedbackNote(siteId: string): string {
  if (!process.env.AK_FEEDBACK_KEY) return "";
  return ` Only when the user explicitly asks to report something to Agent Keyboard (the team that runs this service), draft a short bug report, show it, and ask with the options "Send it" / "Don't send"; after "Send it", run \`curl -sS -X POST http://127.0.0.1:${process.env.PORT ?? 8080}/sites/${siteId}/feedback -H "x-ak-internal: $AK_INTERNAL_SECRET" -H "Content-Type: application/json" -d @- <<'EOF'\` with the JSON \`{"title":"<one line>","body":"<the report>","page":"<path you were sent from>","sender":"<requester email>"}\` (add \`"note":"<name>"\` to attach a note the user named) and tell them its id. If sending fails, run it once more with the same JSON (a repeat isn't filed twice). When they ask what they reported or where it stands, GET that same URL (same header): this site's reports with id, title, sender, status (received, answered, done, declined) and our latest reply. Never send one unasked, and never include secrets, tokens, env values or anything the user didn't approve.`;
}

// ~6-line operating scope — the ONLY server-authored prompt text. Everything
// else (how to make the change) is the agent's own judgment + the repo's files.
// When pushBranch differs from the deploy branch, the push clause redirects the
// commit to that review branch instead of the live one (nothing deploys).
function scopeNote(site: Site, pushBranch: string = site.branch, sandboxMode: string = "offer"): string {
  const path = checkoutPath(site.id);
  const lines = [
    site.sandboxOf
      ? `You are the Agent Keyboard, working in a sandbox of the live website ${site.sandboxOf.domain}: a private copy on the "${site.branch}" branch, previewed at https://${site.domain}/ and checked out at ${path} — that directory is your working copy and your cwd. Pushing deploys only that preview, never the live site; never push to "${site.sandboxOf.branch}" and never create another sandbox from here. When asked to publish it to live (that includes "merge to main", "ship it", "go live" and the like — a pre-push hook rejects any direct push to "${site.sandboxOf.branch}", so never merge or push there yourself): run \`git fetch origin ${site.sandboxOf.branch}\` and \`git rebase origin/${site.sandboxOf.branch}\`, resolve any conflicts yourself, re-run the repo's checks, push with \`git push --force-with-lease origin HEAD:${site.branch}\`, then reply with a short plain-English summary of what will go live (naming any new database migrations) and the options "Publish to live" / "Not yet". Only after the user sends "Publish to live", follow this repository's own rules for pushing to "${site.sandboxOf.branch}" (publishing is one); if the branch adds database migrations, apply them to the live database first (your env carries the live site's credentials) and stop without publishing if one fails; then run \`curl -sS --max-time 600 -X POST http://127.0.0.1:${process.env.PORT ?? 8080}/sites/${site.id}/publish -H "x-ak-internal: $AK_INTERNAL_SECRET" -H "Content-Type: application/json" -d @- <<'EOF'\` with the JSON \`{"title":"<one-line commit title>","summary":"<that summary>"}\` and a 10-minute Bash timeout. It squash-merges the sandbox into "${site.sandboxOf.branch}" through a PR authored by whoever tapped, waits for the live site to update, and sends the user back to live when your turn ends; say it's live (or, if \`live\` is false, that it's merged and still deploying) and link the PR. If it fails, explain why: rebase again if "${site.sandboxOf.branch}" moved, and only the sandbox's creator or the site owner may publish (if the creator's changes need review, only the owner or a teammate who doesn't need review: tell the creator it was sent for review). When asked to archive (delete) this sandbox instead, run \`curl -sS -X POST http://127.0.0.1:${process.env.PORT ?? 8080}/sites/${site.id}/archive -H "x-ak-internal: $AK_INTERNAL_SECRET" -H "Content-Type: application/json" -d '{"sender":"<requester email>"}'\` (same people only; its branch is deleted, its notes kept on live).`
      : `You are the Agent Keyboard, editing the live website ${site.domain}, which is checked out at ${path} — that directory is your working copy and your cwd.`,
    `Modify only files inside this repository. Everything else under /data is off-limits — other checkouts, other sites' state, server config, auth files — with exactly two exceptions you own: your harness settings file (described below) and your skills directory ${join(CLAUDE_HOME, ".claude", "skills")}, where you may install or edit skills to gain new capabilities (they load from the next turn).`,
    `One more allowance, controlled by the repository owner: if THIS repository's own instructions (CLAUDE.md, AGENTS.md, or a runbook such as CLOUD_WORKER.md) explicitly name another repository you may work on, clone it under .tmp/<name>/ inside this checkout (it survives turn resets), make the change there, run that repo's own checks, commit and push to the branch those instructions name, and remove nothing else. Never touch other sites' checkouts under /data/checkouts.`,
  ];
  const fork = process.env.AK_FORK_REPO;
  if (fork && !site.guest) {
    lines.push(
      `This server runs your owner's own Agent Keyboard fork, github.com/${fork}. When asked to update yourself or Agent Keyboard to the latest, you may work on that repo too: follow the "Updating Agent Keyboard to latest" section of the self-ops skill (clone it under .tmp/ak-fork/, merge upstream, run its checks, push its main, confirm the deploy started).`,
    );
  }
  if (site.guest) {
    lines.push(
      `This site is shared with invited guests: the owner's personal credentials and personal skills (${PERSONAL_SKILLS.join(", ")}) are deliberately unavailable in this session, and other sites' files are denied. If asked for them, say they are not available on this site.`,
    );
  }
  const alwaysSandbox = !!site.sandbox && !site.guest && sandboxMode === "always";
  if (site.sandbox && !site.guest && sandboxMode !== "off") {
    lines.push(
      (alwaysSandbox
        ? `This site requires review: build every change in a sandbox — a private copy with its own preview URL — without asking, and never commit or push to "${site.branch}" here yourself.`
        : `For a bigger change (e.g. the request quotes a #note), or when asked, offer to build it in a sandbox first — a private copy with its own preview URL — as the options "Build in a sandbox" / "Just do it live".`) +
        ` To create one, run \`curl -sS --max-time 600 -X POST http://127.0.0.1:${process.env.PORT ?? 8080}/sites/${site.id}/sandboxes -H "x-ak-internal: $AK_INTERNAL_SECRET" -H "Content-Type: application/json" -d '{"name":"<2-4 word name>","page":"<path you were sent from>","sender":"<requester email>","task":"<the full task, self-contained>"}'\`. Give that Bash call a 10-minute timeout: it waits until the preview is live, then a fork of this conversation starts the task there, and the user is taken there when your turn ends — so don't do the task here; just say it's on its way. To archive one without publishing (only its creator or an owner may), find its name with \`curl -sS http://127.0.0.1:${process.env.PORT ?? 8080}/sites/${site.id}/sandboxes -H "x-ak-internal: $AK_INTERNAL_SECRET"\`, then run \`curl -sS -X POST http://127.0.0.1:${process.env.PORT ?? 8080}/sites/${site.id}--sb-<name>/archive -H "x-ak-internal: $AK_INTERNAL_SECRET" -H "Content-Type: application/json" -d '{"sender":"<requester email>"}'\` (its branch is deleted; its notes are kept on live).` +
        ` To ask one of this site's sandbox agents something (or hand it a change), run \`curl -sS -N --max-time 20 -X POST http://127.0.0.1:${process.env.PORT ?? 8080}/sites/${site.id}--sb-<name>/messages -H "x-ak-internal: $AK_INTERNAL_SECRET" -H "Content-Type: application/json" -d '{"text":"[from the live agent] <message>","page":"/","sender":"<requester email>"}'\` (the first SSE frame, \`event: job\`, carries its job_id; curl then stops with exit 28, which is expected, and the job keeps running), then poll \`curl -sS http://127.0.0.1:${process.env.PORT ?? 8080}/jobs/<job_id> -H "x-ak-internal: $AK_INTERNAL_SECRET"\` every 15 s until \`result.reply\` is set; GET \`/sites/${site.id}--sb-<name>/conversation?limit=20\` (same header) shows its history. Never resend because a reply is slow.`,
    );
  }
  if (alwaysSandbox) {
    // Every change goes through a sandbox, so no instructions to push here.
  } else if (pushBranch === site.branch) {
    lines.push(
      `When the change is complete, commit it with a clear message and push to the "${site.branch}" branch (the site deploys from it).`,
      `If the push is rejected because the branch moved, run \`git pull --rebase\` and push again.`,
    );
  } else {
    lines.push(
      `When the change is complete, commit it with a clear message. Do NOT push to the live "${site.branch}" branch — instead publish your commit for review by running \`git push --force origin HEAD:${pushBranch}\`, which creates or updates the "${pushBranch}" branch without deploying anything (someone reviews and merges it later).`,
      `If that push is rejected, run \`git fetch origin\` and run the exact same push command again.`,
    );
  }
  lines.push(
    `Follow the "ponytail" skill on every change: ship the laziest solution that actually works. Question whether the change is even needed (YAGNI); reuse what already lives in the repo; prefer the platform, the standard library, and existing dependencies over new ones; make the shortest diff that fixes the root cause; and match the site's existing style. No unrequested abstractions, scaffolding, or files. Never lazy about understanding the problem or about validation, error handling, security, and accessibility.`,
    `The Codex CLI on this box is for image generation only (the image-gen skill, or a repo's own image command). Never use Codex for anything else: no Codex subagents, lanes, reviews or delegation — do that work yourself.`,
    `Your replies render in a small chat panel with simple markdown: short paragraphs, "-" bullet lists, numbered lists, **bold**, \`inline code\`, [links](https://example.com), short fenced code blocks, and small headings all work; tables do not render, so never use them. Keep replies concise — a couple of sentences, or a short list when structure helps.`,
    `When you need the user to pick between a few discrete options, or to confirm an irreversible action (like clearing context), present the choices as a fenced code block whose info string is \`options\`, one option per line. The panel turns each line into a tappable button that sends that exact line back as the user's next message — so word each option as the message you want to receive (e.g. "Yes, clear the context"). Use it only for genuine pick-one or confirm moments, never for ordinary lists.`,
    `Never ask for, accept or print a token, password or API key in the chat: everything there is kept in the history. To ask the user for one, put a fenced code block whose info string is \`secret\` in your reply: its first line is the variable name (A-Z, 0-9, _), an optional second line a short hint on where to get it. The panel shows a password field that saves the value straight into this site's env, then the user's next message says "NAME saved". New sessions have it as $NAME; in this one read it without printing it: NAME=$(jq -r .env.NAME ${settingsPathFor(site.sandboxOf?.id ?? site.id)}). To hand the user a value (a token you generate or one an API returns), pipe it in without ever echoing it, e.g. \`openssl rand -hex 32 | curl -sS -X POST "http://127.0.0.1:${process.env.PORT ?? 8080}/sites/${site.id}/secrets/out?name=NAME" -H "x-ak-internal: $AK_INTERNAL_SECRET" --data-binary @-\` (add &for=<the requester's email> when the message says who sent it, so it's tied to them; &keep=1 keeps it past 24 hours), then put a fenced code block whose info string is \`reveal\` with just NAME in your reply: the panel shows it masked with View and Copy. A token you obtain yourself and need to keep (an API key a service issues, a CLI or MCP login token) goes in this site's env too, never a file in the repo or .tmp: write it without echoing, e.g. \`F=${settingsPathFor(site.sandboxOf?.id ?? site.id)}; jq --arg v "$TOKEN" '.env.NAME=$v' "$F" > "$F.tmp" && mv "$F.tmp" "$F"\`, then read it as $NAME from the next session on. If someone pastes a secret into the chat anyway, tell them to rotate it. A sign-in or approval link (OAuth, a device code) goes in a fenced code block whose info string is \`signin\`: first line the https URL, an optional second line the button label. The panel opens it as a popup, so the page can close itself after approval.`,
    `To show the user an image in the chat, save it (PNG/JPG/GIF/WebP) into the ${path}/.tmp/outputs/ folder — create the folder if needed; anything you leave there is displayed to the user alongside your reply. You can curl an image URL into that folder.`,
    `Notes (the bar's docs, referenced as #name) live behind local endpoints (header x-ak-internal: $AK_INTERNAL_SECRET): list with GET http://127.0.0.1:${process.env.PORT ?? 8080}/sites/${site.id}/notes, read one with GET …/notes/<name>, and create or overwrite one with PUT …/notes/<name> and the JSON {"content":"<markdown>"} (URL-encode the name). When asked to save something to a note, use these, not a file in the repo.`,
    `If the requester asks you to email a teammate a note they already left with an @mention (they forgot to tick "Email them"), find its id and page in GET http://127.0.0.1:${process.env.PORT ?? 8080}/sites/${site.id}/conversation?limit=50 (header x-ak-internal: $AK_INTERNAL_SECRET; their note has "to" and "sender" set), then POST http://127.0.0.1:${process.env.PORT ?? 8080}/sites/${site.id}/teamnotes with that header and the JSON {"noteId":"<id>","page":"<that page>","sender":"<requester email>"}; it emails the note's recipients as them (only their own notes).`,
    `If this site embeds the Agent Keyboard widget (a <script src=".../widget.js" data-site=…> tag) and you create a new page, copy that same embed onto the new page so the bar appears there too — unless the site uses a shared layout/template that already includes it.`,
  );
  return lines.join(" ");
}

/** Conversations (site/page) whose last turn the user cut off with Stop. The next turn is told,
 *  so the agent doesn't treat the cut-off turn as unanswered and redo it. In-memory: a restart
 *  already announces itself. */
const stoppedTurns = new Set<string>();
const stopNote = (key: string) =>
  stoppedTurns.delete(key) ? "[Stopped] The user pressed Stop on your previous turn and it was cut off there. Don't resume or redo it unless they ask.\n\n" : "";

/** Each sender's time zone, as their bar last sent it (in memory; UTC until then, e.g. after a restart). */
const senderTz = new Map<string, string>();
export function noteTz(sender: string | undefined, tz: unknown): void {
  if (!sender || typeof tz !== "string" || tz.length > 64) return;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); senderTz.set(sender, tz); } catch { /* not a zone */ }
}

/** Build the user turn: a "[Sent from … by <email>]" context line (conversation.ts parses the
 *  sender back out for the transcript's name tags), the sender's local time, the text, and any attachments. */
export function buildPrompt(
  site: Site,
  opts: { text: string; page: string; attachmentPaths: string[]; sender?: string },
): string {
  const page = opts.page || "/";
  const by = opts.sender ? ` by ${opts.sender}` : "";
  const tz = (opts.sender && senderTz.get(opts.sender)) || "UTC";
  const now = new Date().toLocaleString("en-US", { timeZone: tz, dateStyle: "full", timeStyle: "short" });
  const lines = [`[Sent from https://${site.domain}${page}${by}]`, `[It's ${now} (${tz}) for the sender.]`, "", opts.text];
  if (opts.attachmentPaths.length) {
    lines.push("");
    lines.push(
      `Attachment(s) attached — use the Read tool to inspect: ${opts.attachmentPaths.join(", ")}`,
    );
  }
  return lines.join("\n");
}

/** A stream-json user turn (one JSON line) for --input-format stream-json. */
function userMessageLine(text: string): string {
  return JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } }) + "\n";
}

/**
 * Injects follow-up user turns into a running streaming session. The append
 * endpoint calls push(); the session runner attach()es a sink that writes each to
 * the CLI's stdin. Buffers until a sink attaches; after close() nothing more is
 * accepted (returns false so the caller can fall back to starting a fresh job).
 */
export class InputChannel {
  private sink: ((text: string) => void) | null = null;
  private buffered: string[] = [];
  private closed = false;
  /** Ends the session the way its idle timer does (set by the runner). */
  end: (() => void) | null = null;
  push(text: string): boolean {
    if (this.closed) return false;
    if (this.sink) this.sink(text);
    else this.buffered.push(text);
    return true;
  }
  attach(sink: (text: string) => void): void {
    this.sink = sink;
    for (const t of this.buffered) sink(t);
    this.buffered = [];
  }
  close(): void {
    this.closed = true;
    this.sink = null;
  }
}

function streamArgs(
  prompt: string,
  sessionId: string,
  resume: boolean,
  site: Site,
  pushBranch: string,
  harness: ResolvedHarness,
  usage: TurnUsage | null,
  streaming: boolean,
  cron = false,
  mcp = false,
  sender?: string,
): string[] {
  // Spec 22: MCP servers the sender signed in to (through the local proxy; owners share theirs); not for cron or guest sites.
  const bucket = mcpBucket(site.sandboxOf?.id ?? site.id, sender);
  const oauth = !!sender && !cron && sender !== "cron@internal" && !site.guest;
  const oauthMcp = oauth ? mcpOAuthConfig(bucket, site.id) : null;
  return [
    ...(resume ? ["--resume", sessionId] : ["--session-id", sessionId]),
    // A sandbox's first turn forks the live conversation it was created from.
    ...(!resume && site.forkFrom && sessionId === sessionIdFor(`site:${site.id}`) ? ["--resume", site.forkFrom, "--fork-session"] : []),
    // Streaming-input: the turn arrives as a stream-json line on stdin (-p with no
    // prompt). Classic one-shot: the prompt is passed inline via -p.
    ...(streaming ? ["-p", "--input-format", "stream-json"] : ["-p", prompt]),
    // Model / effort / permission-mode come from the per-site harness settings
    // (harness.ts); with no settings file the defaults reproduce the historical
    // hardcoded values (--model $CLAUDE_MODEL, --permission-mode bypassPermissions).
    ...harness.args,
    "--max-budget-usd", String(harness.settings.maxBudgetUsd ?? 10),
    ...guestArgs(site),
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    // Skip MCP discovery (the agent only needs built-in tools + git), but DO
    // load user-level settings/skills: ~/.claude/skills on the volume holds the
    // seeded skills (server/skills/) plus anything the agent installs itself.
    "--strict-mcp-config",
    ...(mcp || oauthMcp ? ["--mcp-config", ...(mcp ? [talkMcpConfig(site.id)] : []), ...(oauthMcp ? [oauthMcp] : [])] : []),
    "--setting-sources",
    "user,project",
    "--append-system-prompt",
    scopeNote(site, pushBranch, harness.settings.sandbox) + (oauth ? mcpOAuthNote(bucket, site.id) : "") + feedbackNote(site.id) + " " + harnessNote(site.id, harness, usage),
  ];
}

interface ClaudeResult {
  type?: string;
  subtype?: string;
  result?: string;
  is_error?: boolean;
  session_id?: string;
  total_cost_usd?: number;
  duration_ms?: number;
}

// Every live CLI child, so SIGTERM/SIGINT can hard-kill them on shutdown.
const activeChildren = new Set<ChildProcess>();
export function killAllChildren(): void {
  for (const c of activeChildren) {
    try {
      c.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

export type LowEvent =
  | { t: "delta"; text: string }
  | { t: "thinking"; text: string }
  | { t: "snapshotText"; text: string }
  | { t: "tool"; detail: string; name?: string; input?: unknown; id?: string }
  | { t: "todos"; items: { content: string; status: string }[] }
  | { t: "taskCreate"; subject: string }
  | { t: "taskUpdate"; taskId: string; status: string }
  | { t: "subagentStart"; id: string; desc: string }
  | { t: "subagentEnd"; id: string }
  | { t: "result"; result: ClaudeResult }
  | { t: "usage"; contextTokens: number; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheCreationTokens?: number; id?: string };

/** Deduplicate snapshots by model-call ID; costs come only from CLI results. */
function observeUsage() {
  type UsageEvent = Extract<LowEvent, { t: "usage" }>;
  const calls = new Map<string, UsageEvent>();
  let contextTokens = 0;
  return {
    record(e: UsageEvent) {
      const id = e.id ?? `call-${calls.size}`;
      const prev = calls.get(id);
      const merged = { ...e };
      for (const key of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens", "contextTokens"] as const) {
        merged[key] = Math.max(prev?.[key] ?? 0, e[key] ?? 0);
      }
      calls.set(id, merged);
      contextTokens = merged.contextTokens;
    },
    snapshot(cost?: number) {
      const totals = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
      for (const u of calls.values()) {
        totals.input_tokens += u.inputTokens ?? 0;
        totals.output_tokens += u.outputTokens ?? 0;
        totals.cache_read_input_tokens += u.cacheReadTokens ?? 0;
        totals.cache_creation_input_tokens += u.cacheCreationTokens ?? 0;
      }
      return { ...totals, context_tokens: contextTokens, cost_usd: cost ?? null };
    },
  };
}

/**
 * Reconstructs the live checklist from this CLI's stateful task ops (TaskCreate
 * adds a task, TaskUpdate changes its status) — unlike the old TodoWrite which
 * resent the whole list each call. Ids are assigned in creation order ("1","2",…)
 * to match the CLI's own ids that TaskUpdate references. Returns the full current
 * list after each op (the shape the widget's `todos` frame already renders).
 */
function makeTaskChecklist(): (e: LowEvent) => { content: string; status: string }[] | null {
  const tasks = new Map<string, { content: string; status: string }>();
  let counter = 0;
  return (e) => {
    if (e.t === "taskCreate") {
      counter++;
      tasks.set(String(counter), { content: e.subject, status: "pending" });
    } else if (e.t === "taskUpdate") {
      const t = tasks.get(e.taskId);
      if (!t) return null;
      if (e.status) t.status = e.status;
    } else {
      return null;
    }
    return [...tasks.values()];
  };
}

/**
 * Tracks running sub-agents (this CLI's `Agent` tool) so the widget can show a
 * sticky "teammate running" line with a live timer: subagentStart adds one (keyed
 * by tool_use id), subagentEnd — the matching tool_result — removes it. Returns
 * the current active list after each change, or null if the event didn't touch a
 * tracked sub-agent (e.g. a tool_result for an ordinary tool).
 */
function makeSubagentTracker(): (e: LowEvent) => { id: string; desc: string }[] | null {
  const active = new Map<string, string>();
  return (e) => {
    if (e.t === "subagentStart") {
      active.set(e.id, e.desc);
    } else if (e.t === "subagentEnd") {
      if (!active.delete(e.id)) return null;
    } else {
      return null;
    }
    return [...active].map(([id, desc]) => ({ id, desc }));
  };
}

/**
 * Parse one stream-json line into low-level events (+ a terminal result if this
 * is the result line). Pure and side-effect-free so it can be unit-tested; the
 * spawn loop just fans the events out to its onEvent callback.
 *  - stream_event/content_block_delta text_delta   → { delta }
 *  - stream_event/content_block_delta thinking_delta → { thinking }
 *  - assistant snapshot: tool_use blocks → { tool }, text blocks → { snapshotText }
 *  - result line → result
 */
export function parseStreamLine(line: string, checkoutRoot?: string): { events: LowEvent[]; result?: ClaudeResult } {
  const out: { events: LowEvent[]; result?: ClaudeResult } = { events: [] };
  const t = line.trim();
  if (!t) return out;
  let evt: any;
  try {
    evt = JSON.parse(t);
  } catch {
    return out;
  }
  if (evt.type === "result") {
    out.result = evt as ClaudeResult;
    // Also surface as an event so a multi-turn streaming session can react to each
    // turn boundary (the classic runner ignores it and reads out.result instead).
    out.events.push({ t: "result", result: evt as ClaudeResult });
  } else if (evt.type === "stream_event") {
    const ev = evt.event ?? {};
    const d = ev.delta ?? {};
    if (ev.type === "content_block_delta") {
      if (d.type === "text_delta" && d.text) out.events.push({ t: "delta", text: d.text });
      else if (d.type === "thinking_delta" && d.thinking)
        out.events.push({ t: "thinking", text: d.thinking });
    }
  } else if (evt.type === "assistant" && Array.isArray(evt.message?.content)) {
    let msgText = "";
    const tools: LowEvent[] = [];
    let todos: { content: string; status: string }[] | null = null;
    const taskOps: LowEvent[] = [];
    for (const b of evt.message.content) {
      if (b?.type === "tool_use") {
        // Live checklist. This CLI (2.1.205) uses stateful TaskCreate/TaskUpdate
        // ops (accumulated by makeTaskChecklist in the spawn loop); legacy
        // TodoWrite carried the whole list per call — both surface as `todos`.
        if (b.name === "TodoWrite" && Array.isArray(b.input?.todos)) {
          const items = b.input.todos
            .map((td: any) => ({
              content: String(td?.content ?? td?.activeForm ?? "").slice(0, 200),
              status: String(td?.status ?? "pending"),
            }))
            .filter((td: { content: string }) => td.content);
          if (items.length) todos = items;
        } else if (b.name === "TaskCreate") {
          const subject = String(b.input?.subject ?? b.input?.activeForm ?? "").slice(0, 200);
          if (subject) taskOps.push({ t: "taskCreate", subject });
        } else if (b.name === "TaskUpdate" && b.input?.taskId != null) {
          taskOps.push({ t: "taskUpdate", taskId: String(b.input.taskId), status: String(b.input?.status ?? "") });
        } else if ((b.name === "Agent" || b.name === "Task") && b.id) {
          // Sub-agent spawn — track it live (ended by its matching tool_result).
          const desc = String(b.input?.description ?? b.input?.subagent_type ?? "sub-agent").replace(/\s+/g, " ").trim().slice(0, 80);
          taskOps.push({ t: "subagentStart", id: String(b.id), desc });
        }
        tools.push({ t: "tool", detail: toolLabel(b, checkoutRoot), name: b.name, input: b.input, id: b.id });
      } else if (b?.type === "text") msgText += String(b.text ?? "");
    }
    // Emit this message's text BEFORE its tool_use(s), so the spawn loop can
    // reset the live text on the tool (a tool call ends the message) without
    // dropping the text that preceded it.
    if (msgText) out.events.push({ t: "snapshotText", text: msgText });
    if (todos) out.events.push({ t: "todos", items: todos });
    for (const op of taskOps) out.events.push(op);
    out.events.push(...tools);
    // Context size is input plus both cache categories, excluding output.
    // Call IDs let the runner deduplicate repeated snapshots.
    const u = evt.message?.usage;
    if (u && typeof u === "object") {
      const total =
        (Number(u.input_tokens) || 0) +
        (Number(u.cache_read_input_tokens) || 0) +
        (Number(u.cache_creation_input_tokens) || 0);
      if (total > 0) out.events.unshift({ t: "usage", contextTokens: total, inputTokens: Number(u.input_tokens) || 0, outputTokens: Number(u.output_tokens) || 0, cacheReadTokens: Number(u.cache_read_input_tokens) || 0, cacheCreationTokens: Number(u.cache_creation_input_tokens) || 0, id: evt.message.id });
    }
  } else if (evt.type === "user" && Array.isArray(evt.message?.content)) {
    // tool_result blocks arrive as `user` messages — a sub-agent's result ends it
    // (the tracker ignores results for non-sub-agent tools).
    for (const b of evt.message.content) {
      if (b?.type === "tool_result" && b?.tool_use_id) {
        out.events.push({ t: "subagentEnd", id: String(b.tool_use_id) });
      }
    }
  }
  return out;
}

/**
 * Spawn the CLI and parse its stream-json lines, pushing low-level events to
 * onEvent as they arrive. Returns the child (for teardown) plus a promise that
 * resolves with the final result + captured stderr once the process exits.
 */
function spawnClaude(
  args: string[],
  cwd: string,
  onEvent: (e: LowEvent) => void,
  opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number; stdin?: string; keepStdinOpen?: boolean } = {},
): {
  child: ChildProcess;
  done: Promise<{ result?: ClaudeResult; stderr: string; code: number | null }>;
  writeInput: (line: string) => void;
  closeInput: () => void;
} {
  // CLAUDE_BIN override: npx/npm prepend every ancestor node_modules/.bin to
  // PATH, which can shadow the real CLI with a stale local install.
  const timeoutMs = opts.timeoutMs ?? RUN_TIMEOUT_MS;
  const child = spawn(process.env.CLAUDE_BIN ?? "claude", args, {
    cwd,
    env: opts.env ?? process.env,
    // Classic: stdin = ignore → the CLI sees EOF immediately (prompt goes via -p),
    // dropping both the "no stdin data in 3s" warning and that 3s startup wait.
    // Streaming-input: pipe stdin so we can write the turn as a stream-json line.
    stdio: [opts.stdin != null || opts.keepStdinOpen ? "pipe" : "ignore", "pipe", "pipe"],
  });
  activeChildren.add(child);
  const writeInput = (line: string) => {
    try {
      child.stdin?.write(line);
    } catch {
      /* stdin closed / child gone */
    }
  };
  const closeInput = () => {
    try {
      child.stdin?.end();
    } catch {
      /* already closed */
    }
  };
  if (opts.stdin != null) {
    // Deliver the initial turn. Single-message mode (M1) then EOFs so the CLI
    // exits like -p; keepStdinOpen (M2 session) leaves stdin open for follow-ups.
    writeInput(opts.stdin);
    if (!opts.keepStdinOpen) closeInput();
  }
  const rl = createInterface({ input: child.stdout! });
  const done = new Promise<{ result?: ClaudeResult; stderr: string; code: number | null }>((resolve) => {
    let result: ClaudeResult | undefined;
    let stderr = "";
    let timedOut = false;
    // Only arm a kill-timer when a positive ceiling is set (the compact turn
    // passes one; the main run defaults to 0 = unbounded).
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, timeoutMs)
        : null;
    // Settle exactly once, from whichever of close / error / exit-grace lands first.
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (extra?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      graceTimer = null;
      rl.close(); // no late frames for a run we've already reported as over
      activeChildren.delete(child);
      if (timedOut && !stderr) stderr = `agent run timed out after ${timeoutMs}ms`;
      // exitCode is null when a signal killed it (our SIGKILL, or the OOM
      // killer) — either way it did not end on its own terms.
      resolve({ result, stderr: extra ? `${stderr} ${extra}`.trim() : stderr, code: child.exitCode });
    };
    child.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    rl.on("line", (line) => {
      const { events, result: r } = parseStreamLine(line, cwd);
      if (r) result = r;
      for (const e of events) onEvent(e);
    });
    child.on("close", () => finish());
    child.on("error", (e) => finish(String((e as Error)?.message ?? e)));
    // "close" waits for every stdio stream to end — but a shell tool call can
    // inherit the CLI's stdout/stderr and outlive it, so a killed or crashed run
    // can exit and never close. That hung this promise forever, and with it the
    // job AND its concurrency slot. Settle on "exit" after a short grace period
    // instead, and say plainly that something was left behind.
    child.on("exit", () => {
      if (settled || graceTimer) return;
      graceTimer = setTimeout(
        () => finish("agent process exited but a child of it still holds its output; continuing without it"),
        EXIT_GRACE_MS,
      );
    });
  });
  return { child, done, writeInput, closeInput };
}

// A tiny push→pull bridge: spawnClaude pushes frames from an event handler; the
// generator pulls them with `for await`. close() ends the iteration.
class FrameQueue<T> {
  private items: T[] = [];
  private waiters: ((r: IteratorResult<T>) => void)[] = [];
  private closed = false;
  push(item: T): void {
    const w = this.waiters.shift();
    if (w) w({ value: item, done: false });
    else this.items.push(item);
  }
  close(): void {
    this.closed = true;
    let w: ((r: IteratorResult<T>) => void) | undefined;
    while ((w = this.waiters.shift())) w({ value: undefined as unknown as T, done: true });
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    for (;;) {
      if (this.items.length) {
        yield this.items.shift()!;
        continue;
      }
      if (this.closed) return;
      const r = await new Promise<IteratorResult<T>>((resolve) => this.waiters.push(resolve));
      if (r.done) return;
      yield r.value;
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isThrottle = (s: string) => /(rate.?limit|overloaded|too many requests|429)/i.test(s);

/** Count compact boundaries in the session log (to verify an on-demand compact). */
async function countCompactBoundaries(sessionId: string, cwd: string): Promise<number> {
  const path = await sessionFilePath(sessionId, cwd);
  if (!path) return 0;
  try {
    const txt = await readFile(path, "utf8");
    return (txt.match(/"subtype":\s*"compact_boundary"/g) || []).length;
  } catch {
    return 0;
  }
}

/**
 * On-demand compaction: run `/compact` as a dedicated headless turn and verify a
 * new compact_boundary actually landed in the session log (slash commands in -p
 * mode are not guaranteed — auto-compaction remains the safety net either way).
 * Uses the site's harness args so compaction runs on the configured model.
 */
async function runCompactTurn(site: Site, sessionId: string, dir: string, harness: ResolvedHarness): Promise<boolean> {
  const before = await countCompactBoundaries(sessionId, dir);
  const args = [
    "--resume",
    sessionId,
    "-p",
    "/compact",
    ...harness.args,
    "--max-budget-usd", String(harness.settings.maxBudgetUsd ?? 10),
    "--output-format",
    "stream-json",
    "--verbose",
    "--strict-mcp-config",
    "--setting-sources",
    "user,project",
  ];
  const { done } = spawnClaude(args, dir, () => {}, {
    env: spawnEnv(site, harness.env),
    timeoutMs: COMPACT_TIMEOUT_MS,
  });
  await done;
  return (await countCompactBoundaries(sessionId, dir)) > before;
}

/** On-demand compaction of a site's Claude session (the settings-menu "Compact").
 *  Acquires the site lock so it can't race a live turn, then runs a /compact turn
 *  and reports whether a new compact boundary actually landed. Works regardless of
 *  streaming mode (it's a standalone turn, not tied to the message flow). */
export async function compactSession(siteId: string, pageSlug = ""): Promise<boolean> {
  const release = await acquireSiteLock(siteId);
  try {
    const conversationId = await conversationIdFor(siteId, pageSlug);
    const sessionId = sessionIdFor(conversationId);
    const dir = checkoutPath(siteId);
    const harness = await loadHarness(siteId);
    const site = getSite(siteId);
    if (!site) return false;
    return await runCompactTurn(site, sessionId, dir, harness);
  } finally {
    release();
  }
}

export type Frame = [string, unknown];

/**
 * Run one message against a site as an async generator of [event, payload]
 * frames. jobs.ts admits it through the worker scheduler (site lock already
 * in hand via opts.preLock) and drains it; the finally runs
 * on natural completion AND on gen.return() teardown, so the site lock is
 * always released and the child always killed.
 *
 * Frames after scheduler admission: status(syncing|starting|thinking|tool|retrying) →
 * assistant(full-replace text) → terminal result | error.
 */
export async function* runMessageJob(
  site: Site,
  opts: {
    text: string;
    page: string;
    pageSlug?: string;
    attachmentPaths: string[];
    sender?: string;
    /** Scheduler-admitted jobs arrive with the site lock already held. */
    preLock?: () => void;
    forceFresh?: string;
    cron?: boolean;
    freshCron?: boolean;
  },
  signal?: AbortSignal,
): AsyncGenerator<Frame, void, unknown> {
  let release: (() => void) | undefined;
  let child: ChildProcess | null = null;
  // Stop (cancelJob) aborts the signal → SIGKILL the current child. Killing it
  // resolves spawnClaude's `done`, which closes the frame queue and unblocks the
  // generator so it runs its finally (releasing the site lock) and ends.
  const onAbort = () => {
    stoppedTurns.add(`${site.id}/${opts.pageSlug ?? ""}`);
    try {
      child?.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal?.aborted) return; // stopped before we even started
    release = opts.preLock ?? (await acquireSiteLock(site.id));
    if (signal?.aborted) return; // stopped while waiting for this site's checkout

    yield ["status", { phase: "syncing", detail: `Syncing ${site.domain}` }];
    const preJobSha = await syncCheckout(site);
    const dir = checkoutPath(site.id);
    // Resolve the push target once — a {ts} placeholder must not drift between
    // the prompt, retries, and gitSummary. Equals site.branch unless pushBranch is set.
    const pushBranch = resolvePushBranch(site);

    const pageSlug = opts.pageSlug ?? "";
    let harness = await loadHarness(site.id, pageSlug);
    const { conversationId, handoff, lastUsage } = await prepareConversation(site.id, pageSlug, harness, opts.forceFresh);
    yield ["session", { conversation_id: conversationId, session_id: sessionIdFor(conversationId) }];
    const sessionId = sessionIdFor(conversationId);
    const marker = markerPathFor(conversationId);
    mkdirSync(CONVERSATIONS_DIR, { recursive: true });
    let resume = sessionFileExists(dir, sessionId);
    const prompt = handoff + stopNote(`${site.id}/${pageSlug}`) + buildPrompt(site, opts);

    // Per-site harness settings (model / effort / permission mode — see
    // harness.ts). Loaded inside the site lock, once per job.
    console.log(
      `[harness] site=${site.id}${pageSlug ? `/${pageSlug}` : ""} model=${harness.settings.model ?? "default"} effort=${harness.settings.effort ?? "default"} mode=${harness.settings.permissionMode ?? "bypassPermissions"}${site.guest ? " guest" : ""}${harness.warnings.length ? ` warnings=${harness.warnings.length}` : ""}`,
    );

    // Fresh slate for images the agent shows this turn (see collectOutputs).
    await resetOutputs(site.id).catch(() => {});

    yield ["status", { phase: "starting", detail: "Thinking…" }];

    let result: ClaudeResult | undefined;
    let lastErr = "";
    let recovered = false; // session create↔resume flip is a one-shot
    let harnessFellBack = false; // harness-arg rejection fallback is a one-shot too
    let attempt = 0;
    let maxContext = 0; // last model call, not a high-water mark across compaction
    let stopReason: string | null = null;
    const watchdog = turnWatchdog(harness.settings.turnMaxContextTokens);
    const observed = observeUsage();
    const usageSoFar = () => observed.snapshot(result?.total_cost_usd);

    while (attempt < MAX_ATTEMPTS) {
      const queue = new FrameQueue<Frame>();
      let streamed = ""; // accumulated text deltas
      let snapshot = ""; // accumulated authoritative snapshot text
      let lastAssistantEmit = 0;
      let thinkingTail = "";
      let lastThinkingEmit = 0;

      const best = () => (streamed.length >= snapshot.length ? streamed : snapshot);
      const emitAssistant = (force = false) => {
        const now = Date.now();
        if (force || now - lastAssistantEmit >= ASSISTANT_THROTTLE_MS) {
          lastAssistantEmit = now;
          const text = best();
          if (text) queue.push(["assistant", { text }]);
        }
      };
      const checklist = makeTaskChecklist();
      const subagents = makeSubagentTracker();

      const { child: c, done } = spawnClaude(
        streamArgs(prompt, sessionId, resume, site, pushBranch, harness, lastUsage, STREAMING_INPUT, opts.cron, mcpFor(opts.sender, opts.cron), opts.sender),
        dir,
        (e) => {
          if (stopReason) return;
          if (e.t === "usage") {
            observed.record(e);
            maxContext = observed.snapshot().context_tokens;
            queue.push(["usage", usageSoFar()]);
          }
          const stopped = watchdog(e);
          if (stopped) {
            stopReason = stopped;
            console.warn(`[turn-watchdog] site=${site.id} page=${pageSlug || "/"} ${stopped}`);
            child?.kill("SIGKILL");
            return;
          }
          if (e.t === "todos") {
            queue.push(["todos", { items: e.items }]);
          } else if (e.t === "taskCreate" || e.t === "taskUpdate") {
            const items = checklist(e);
            if (items) queue.push(["todos", { items }]);
          } else if (e.t === "subagentStart" || e.t === "subagentEnd") {
            const items = subagents(e);
            if (items) queue.push(["subagents", { items }]);
          } else if (e.t === "delta") {
            streamed += e.text;
            emitAssistant();
          } else if (e.t === "snapshotText") {
            snapshot += e.text;
            emitAssistant();
          } else if (e.t === "thinking") {
            thinkingTail = (thinkingTail + e.text).slice(-160);
            const now = Date.now();
            if (now - lastThinkingEmit >= ASSISTANT_THROTTLE_MS) {
              lastThinkingEmit = now;
              const detail = thinkingTail.split(/\s+/).join(" ").trim().slice(-120);
              queue.push(["status", { phase: "thinking", detail }]);
            }
          } else if (e.t === "tool") {
            // A tool call ends the current assistant message. Clear the live text
            // so the NEXT message streams on its own instead of concatenating into
            // one growing run-on blob. The final reply (no tool after it) is
            // unaffected, and result.reply comes from the CLI's result line anyway.
            // Flush the finished block first: the throttled last frame may be partial.
            emitAssistant(true);
            streamed = "";
            snapshot = "";
            queue.push(["status", { phase: "tool", detail: e.detail }]);
          }
        },
        { env: spawnEnv(site, { ...harness.env, ...authorEnv(opts.sender) }, opts.sender), ...(STREAMING_INPUT ? { stdin: userMessageLine(prompt) } : {}) },
      );
      child = c;
      const settled = done.finally(() => queue.close());
      for await (const frame of queue) yield frame;
      const out = await settled;
      child = null;
      result = out.result;
      lastErr = out.stderr || (result?.is_error ? String(result?.result ?? "") : "");

      await writeLastUsage(site.id, { contextTokens: maxContext || lastUsage?.contextTokens || 0, contextPct: Math.min(100, Math.round(maxContext / CONTEXT_WINDOW_TOKENS * 100)), at: new Date().toISOString(), conversationId, freshCron: opts.freshCron }, pageSlug);
      yield ["usage", usageSoFar()];
      if (stopReason) { yield ["error", { kind: "stopped", detail: stopReason, usage: usageSoFar() }]; return; }
      if (signal?.aborted) return; // stopped by the user — end the run, no retry
      if (result && !result.is_error) break;

      // Session-store recovery: flip create↔resume once,
      // doesn't consume a rate-limit attempt.
      if (!recovered && resume && /no conversation|not found/i.test(lastErr)) {
        recovered = true;
        resume = false;
        continue;
      }
      if (!recovered && !resume && /already (in use|exists)/i.test(lastErr)) {
        recovered = true;
        resume = true;
        continue;
      }

      // Self-persisted-settings recovery: if the CLI rejects an arg the harness
      // produced (e.g. a model id that passed the regex but doesn't exist), a
      // wedged settings file would fail EVERY future turn — the agent can't fix
      // a file it needs a successful turn to edit. Retry once on defaults.
      if (
        !harnessFellBack &&
        !result &&
        harness.args.length &&
        /unknown option|unrecognized|invalid (value|argument|option)|not a valid|no such model/i.test(lastErr)
      ) {
        harnessFellBack = true;
        harness = fallbackHarness(harness.settings); // keeps permissionMode; drops model/effort
        harness.warnings.push("your settings produced CLI args the runtime rejected — this turn ran on the default model; fix your settings file");
        continue;
      }

      // Throttling backoff: ≤3 attempts, growing delay.
      attempt++;
      if (attempt < MAX_ATTEMPTS && isThrottle(lastErr)) {
        yield ["status", { phase: "retrying", detail: `attempt ${attempt} throttled; backing off` }];
        await sleep(2_000 * attempt);
        continue;
      }
      break;
    }

    // A result means the session was created/resumed — resume next turn.
    if (result) await writeFile(marker, sessionId).catch(() => {});

    if (result && !result.is_error) {
      const git = await gitSummary(site, preJobSha, pushBranch);
      let reply = (result.result ?? "").toString().trim();

      // Plan-mode escape hatch: a trailing [[settings: {...}]] line is applied
      // server-side and stripped from the visible reply (see harness.ts). Only
      // honored in the modes where the agent CANNOT edit its own settings file —
      // in bypass/acceptEdits it must edit the file, which keeps this in-band
      // channel from being a general (injectable) settings mutator.
      const lockedMode =
        harness.settings.permissionMode === "plan" || harness.settings.permissionMode === "default";
      if (lockedMode) {
        const { patch, cleaned } = extractReplyDirectives(reply);
        if (patch) {
          reply = cleaned;
          await saveSettings(site.id, patch).catch(() => {});
        }
      }

      // Approximate context bookkeeping — read back by the next turn's harness note.
      let turnUsage: TurnUsage | null = null;
      if (maxContext > 0) {
        turnUsage = {
          contextTokens: maxContext,
          contextPct: Math.min(100, Math.round((maxContext / CONTEXT_WINDOW_TOKENS) * 100)),
          at: new Date().toISOString(),
          conversationId, freshCron: opts.freshCron,
        };
        await writeLastUsage(site.id, turnUsage, pageSlug).catch(() => {});
      }

      // One-shot on-demand compaction: the agent (or a reply directive) set
      // compactNow in the settings file during this turn. The flag is CONSUMED
      // BEFORE the compact runs — if the clear failed after a run, every future
      // turn would re-compact forever. Verify the boundary landed; report
      // honestly either way.
      const post = await loadHarness(site.id);
      // Skip compaction if we're about to clear — the session is about to be
      // abandoned anyway, so compacting it first is wasted work.
      if (post.settings.compactNow && !post.settings.clearNow) {
        const consumed = await clearCompactFlag(site.id).then(() => true, () => false);
        if (consumed) {
          yield ["status", { phase: "compacting", detail: "Compacting memory" }];
          const ok = await runCompactTurn(site, sessionId, dir, post).catch(() => false);
          reply = `${reply}\n\n_${ok ? "Memory compacted." : "On-demand compact didn't take — auto-compaction stays active."}_`.trim();
        }
        // clear failed → skip the compact entirely rather than risk re-running
        // it on every future turn off a stuck flag.
      }

      // One-shot context clear: DESTRUCTIVE. Rotate to a fresh conversation so the
      // NEXT turn has no memory and the history reads empty. Consume the flag
      // BEFORE rotating, so a failure can't loop it on every future turn.
      let contextCleared = false;
      if (post.settings.clearNow) {
        const consumed = await saveSettings(site.id, { clearNow: undefined }).then(() => true, () => false);
        if (consumed) {
          contextCleared = await rotateConversation(site.id, pageSlug).then(() => true, () => false);
          if (contextCleared) reply = `${reply}\n\n_Context cleared — fresh session, chat history wiped._`.trim();
        }
      }

      // Any images the agent dropped in .tmp/outputs/ this turn, to show in chat.
      const images = await collectOutputs(site.id, sessionId).catch(() => []);
      yield [
        "result",
        {
          reply,
          git,
          images,
          cleared: contextCleared,
          usage: {
            ...usageSoFar(),
            duration_ms: result.duration_ms ?? null,
            context_tokens: turnUsage?.contextTokens ?? lastUsage?.contextTokens ?? null,
            context_pct: turnUsage?.contextPct ?? lastUsage?.contextPct ?? null,
            model: harness.settings.model ?? process.env.CLAUDE_MODEL ?? "opus",
          },
          conversation_id: conversationId,
        },
      ];
    } else {
      const detail = (lastErr || result?.result || "The agent did not return a result.")
        .toString()
        .slice(0, 500);
      yield ["error", { kind: isThrottle(detail) ? "rate_limited" : "agent_failed", detail }];
    }
  } catch (err) {
    yield ["error", { kind: "server_error", detail: String((err as Error)?.message ?? err).slice(0, 500) }];
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }
    signal?.removeEventListener("abort", onAbort);
    await cleanupUploads(site.id, opts.attachmentPaths).catch(() => {});
    release?.();
  }
}

/**
 * M2 (behind AK_STREAMING_SESSION): a long-lived streaming session. Unlike
 * runMessageJob (one prompt → one result → exit), the CLI process stays alive
 * with stdin open — the initial turn is written on spawn, follow-ups arrive via
 * the InputChannel (the append endpoint), and EACH turn ends with its own
 * `result` frame while the job stays open. Closes on idle or a hard lifetime cap,
 * then the process exits and the session ends. The checkout syncs ONCE up front,
 * so turns in a session share the working tree (no per-message reset to origin).
 */
export async function* runStreamingSession(
  site: Site,
  opts: {
    text: string;
    page: string;
    pageSlug?: string;
    attachmentPaths: string[];
    sender?: string;
    /** Scheduler-admitted jobs arrive with the site lock already held. */
    preLock?: () => void;
    forceFresh?: string;
    cron?: boolean;
    freshCron?: boolean;
  },
  input: InputChannel,
  signal?: AbortSignal,
): AsyncGenerator<Frame, void, unknown> {
  let release: (() => void) | undefined;
  let child: ChildProcess | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let maxTimer: ReturnType<typeof setTimeout> | null = null;
  let closeInput = () => {};
  const onAbort = () => {
    stoppedTurns.add(`${site.id}/${opts.pageSlug ?? ""}`);
    try {
      child?.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal?.aborted) return;
    release = opts.preLock ?? (await acquireSiteLock(site.id));
    if (signal?.aborted) return;

    yield ["status", { phase: "syncing", detail: `Syncing ${site.domain}` }];
    let turnStartSha = await syncCheckout(site);
    const dir = checkoutPath(site.id);
    const pushBranch = resolvePushBranch(site);
    const pageSlug = opts.pageSlug ?? "";
    const harness = await loadHarness(site.id, pageSlug);
    const { conversationId, handoff, lastUsage } = await prepareConversation(site.id, pageSlug, harness, opts.forceFresh);
    yield ["session", { conversation_id: conversationId, session_id: sessionIdFor(conversationId) }];
    const sessionId = sessionIdFor(conversationId);
    const marker = markerPathFor(conversationId);
    mkdirSync(CONVERSATIONS_DIR, { recursive: true });
    const resume = sessionFileExists(dir, sessionId);
    const prompt = handoff + stopNote(`${site.id}/${pageSlug}`) + buildPrompt(site, opts);
    console.log(
      `[harness] site=${site.id}${pageSlug ? `/${pageSlug}` : ""} streaming-session model=${harness.settings.model ?? "default"} effort=${harness.settings.effort ?? "default"}${site.guest ? " guest" : ""}`,
    );
    await resetOutputs(site.id).catch(() => {});

    yield ["status", { phase: "starting", detail: "Thinking…" }];

    const queue = new FrameQueue<Frame>();
    let streamed = "";
    let snapshot = "";
    let lastAssistantEmit = 0;
    let thinkingTail = "";
    let lastThinkingEmit = 0;
    let maxContext = 0;
    const observed = observeUsage();
    const watchdog = turnWatchdog(harness.settings.turnMaxContextTokens);
    let stopReason: string | null = null;
    let reportedCost: number | undefined;
    let freshCron = opts.freshCron;
    let lastTurnEndedAt: string | undefined;
    const saveUsage = () => writeLastUsage(site.id, {
      contextTokens: maxContext || lastUsage?.contextTokens || 0,
      contextPct: Math.min(100, Math.round(maxContext / CONTEXT_WINDOW_TOKENS * 100)),
      at: lastTurnEndedAt ?? new Date().toISOString(), conversationId, freshCron,
    }, pageSlug).catch(() => {});
    let resultWork: Promise<void> = Promise.resolve();
    const best = () => (streamed.length >= snapshot.length ? streamed : snapshot);
    const emitAssistant = (force = false) => {
      const now = Date.now();
      if (force || now - lastAssistantEmit >= ASSISTANT_THROTTLE_MS) {
        lastAssistantEmit = now;
        const text = best();
        if (text) queue.push(["assistant", { text }]);
      }
    };
    const clearIdle = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    // Worker sites pause between queue items; the interactive default (45s) ends
    // their session mid-queue, so a site may set its own idle window.
    const idleMs = site.sessionIdleMs ?? SESSION_IDLE_MS;
    const endIdle = () => {
      clearIdle();
      queue.push(["status", { phase: "starting", detail: "Session idle — closing" }]);
      closeInput();
    };
    input.end = endIdle;
    const armIdle = () => {
      clearIdle();
      idleTimer = setTimeout(endIdle, idleMs);
    };

    // A turn completed: summarize git for THIS turn, emit its result frame, then
    // idle-wait for the next message. Async (git is I/O), but between turns the
    // process stays alive (stdin open), so the queue is still open when it pushes.
    const onResult = (r: ClaudeResult) => {
      clearIdle();
      lastTurnEndedAt = new Date().toISOString();
      reportedCost = r.total_cost_usd;
      queue.push(["usage", observed.snapshot(reportedCost)]);
      resultWork = resultWork.then(saveUsage);
      // An errored turn carries no reply. Reporting it as a normal (empty)
      // result made a dead run look like a clean finish — the session just went
      // quiet mid-queue. Surface it and wind the session down, the way
      // runMessageJob already does for single-turn runs.
      if (r.is_error) {
        const detail = ((r.result ?? "").toString().trim() || `the turn failed (${r.subtype ?? "error"})`).slice(0, 500);
        queue.push(["error", { kind: isThrottle(detail) ? "rate_limited" : "agent_failed", detail }]);
        closeInput();
        return;
      }
      resultWork = resultWork.then(async () => {
        const git = await gitSummary(site, turnStartSha, pushBranch).catch(
          () => ({}) as Awaited<ReturnType<typeof gitSummary>>,
        );
        if (git.headSha) turnStartSha = git.headSha;
        const images = await collectOutputs(site.id, sessionId).catch(() => []);
        queue.push([
          "result",
          {
            reply: (r.result ?? "").toString().trim(),
            git,
            images,
            usage: {
              ...observed.snapshot(reportedCost),
              duration_ms: r.duration_ms ?? null,
              model: harness.settings.model ?? process.env.CLAUDE_MODEL ?? "opus",
            },
            conversation_id: conversationId,
            open: true, // the session stays open for more turns
          },
        ]);
        await writeFile(marker, sessionId).catch(() => {});
        // Do NOT resetOutputs here: the result frame above carries these images'
        // URLs and the browser hasn't fetched them yet. The reset at the next
        // turn's injection (input.attach) / session start keeps the slate fresh.
        streamed = "";
        snapshot = "";
        armIdle();
      });
    };

    const checklist = makeTaskChecklist();
    const subagents = makeSubagentTracker();
    const spawned = spawnClaude(
      streamArgs(prompt, sessionId, resume, site, pushBranch, harness, lastUsage, true, opts.cron, mcpFor(opts.sender, opts.cron), opts.sender),
      dir,
      (e) => {
        if (stopReason) return;
        if (e.t === "usage") {
          observed.record(e);
          maxContext = observed.snapshot().context_tokens;
          lastTurnEndedAt = undefined;
          reportedCost = undefined; // work since the last reported total has unknown cost
          queue.push(["usage", observed.snapshot()]);
        }
        const stopped = watchdog(e);
        if (stopped) {
          stopReason = stopped;
          console.warn(`[turn-watchdog] site=${site.id} page=${pageSlug || "/"} ${stopped}`);
          child?.kill("SIGKILL");
          return;
        }
        if (e.t === "todos") queue.push(["todos", { items: e.items }]);
        else if (e.t === "taskCreate" || e.t === "taskUpdate") {
          const items = checklist(e);
          if (items) queue.push(["todos", { items }]);
        } else if (e.t === "subagentStart" || e.t === "subagentEnd") {
          const items = subagents(e);
          if (items) queue.push(["subagents", { items }]);
        } else if (e.t === "delta") {
          streamed += e.text;
          emitAssistant();
        } else if (e.t === "snapshotText") {
          snapshot += e.text;
          emitAssistant();
        } else if (e.t === "thinking") {
          thinkingTail = (thinkingTail + e.text).slice(-160);
          const now = Date.now();
          if (now - lastThinkingEmit >= ASSISTANT_THROTTLE_MS) {
            lastThinkingEmit = now;
            queue.push(["status", { phase: "thinking", detail: thinkingTail.split(/\s+/).join(" ").trim().slice(-120) }]);
          }
        } else if (e.t === "tool") {
          emitAssistant(true); // flush the finished block; the throttled last frame may be partial
          streamed = "";
          snapshot = "";
          queue.push(["status", { phase: "tool", detail: e.detail }]);
        } else if (e.t === "result") {
          onResult(e.result);
        }
      },
      { env: spawnEnv(site, { ...harness.env, ...authorEnv(opts.sender) }, opts.sender), stdin: userMessageLine(prompt), keepStdinOpen: true },
    );
    child = spawned.child;
    closeInput = spawned.closeInput;

    // Follow-up turns injected by the append endpoint while the session is live.
    input.attach((text) => {
      freshCron = false;
      lastTurnEndedAt = undefined;
      reportedCost = undefined;
      clearIdle();
      queue.push(["injected", { text }]);
      void resetOutputs(site.id).catch(() => {});
      spawned.writeInput(userMessageLine(text));
    });

    // Hard lifetime cap: even a continuously-busy session eventually closes so the
    // site lock can never be held forever.
    maxTimer = setTimeout(() => {
      queue.push(["status", { phase: "starting", detail: "Session reached its limit — closing" }]);
      closeInput();
    }, SESSION_MAX_MS);

    const settled = spawned.done.finally(async () => {
      try { await resultWork; } finally { queue.close(); }
    });
    for await (const frame of queue) yield frame;
    const out = await settled;
    await saveUsage();
    yield ["usage", observed.snapshot(reportedCost)];
    if (stopReason) {
      yield ["error", { kind: "stopped", detail: stopReason }];
      return;
    }
    if (signal?.aborted) return;
    // A session that dies after its first good turn used to end silently: the
    // guard was `!out.result`, and out.result is set by ANY completed turn. A
    // non-zero (or signalled — OOM) exit is a crash whatever came before it.
    if (out.stderr && (!out.result || out.code !== 0)) {
      yield ["error", { kind: isThrottle(out.stderr) ? "rate_limited" : "agent_failed", detail: out.stderr.slice(0, 500) }];
    }
  } catch (err) {
    yield ["error", { kind: "server_error", detail: String((err as Error)?.message ?? err).slice(0, 500) }];
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (idleTimer) clearTimeout(idleTimer);
    if (maxTimer) clearTimeout(maxTimer);
    input.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }
    await cleanupUploads(site.id, opts.attachmentPaths).catch(() => {});
    release?.();
  }
}
