// Durable jobs: in-flight Claude work outlives the HTTP connection that started
// it. A job drains one runMessageJob generator to completion no matter who is
// watching; the HTTP layer only ever TAILS a job. The in-memory registry is the
// live truth (single machine, single process); the agent_keyboard_jobs table is
// the durable record a reloaded client re-attaches to.
//
// Admission: a submitted job sits in the pending queue holding NO resources
// until the scheduler admits it — admission requires a free worker slot
// (MAX_WORKERS, env AK_MAX_WORKERS) AND its site's lock free right now
// (tryAcquireSiteLock). Same-site jobs therefore serialize on the site lock
// while different sites run in parallel, and a same-site backlog can never
// starve other sites (the old global FIFO semaphore let queued jobs hold
// pool permits while blocked on their site lock). Among admissible jobs the
// scheduler picks the highest `priority` (submit-time flag, default 0 =
// legacy behavior), FIFO on ties.

import { randomBytes } from "node:crypto";
import type { Frame, InputChannel } from "./claude.js";
import { insertJob, updateJob, type JobStatus } from "./jobstore.js";
import { tryAcquireSiteLock } from "./checkouts.js";
import { withBrowserStatus } from "./screen.js";
import { takeSandboxRedirect } from "./sandboxes.js";
import { emit } from "./events.js";
import { getSite } from "./sites.js";
import { needsReview } from "./auth.js";
import { emailReviewers } from "./team.js";
import { flyExpired, wakeForJob } from "./cron.js";
import { notifyTurn, telegramTouch } from "./telegram.js";
import { outputPath } from "./photos.js";
import { talkTurnEnded, type Talk } from "./talk.js";

const TERMINAL = new Set<JobStatus>(["done", "error", "interrupted"]);
const DB_THROTTLE_MS = 2_000;
const RETENTION_MS = 15 * 60_000; // finished jobs linger 15 min for cheap re-attach
const IDEM_TTL_MS = 10 * 60_000;
// Each admitted job is a Claude CLI subprocess (~500MB); 3 fits the 2GB
// machine + 512MB swap with headroom for headless chromium (cv-jobs worker).
const MAX_WORKERS = Math.max(1, Number(process.env.AK_MAX_WORKERS ?? 3) || 3);

export interface JobSnapshot {
  job_id: string;
  site_id: string;
  kind: string;
  priority: number;
  status: JobStatus;
  status_line: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}

interface Job {
  jobId: string;
  kind: string;
  siteId: string;
  priority: number; // submit-time lane: higher runs first among admissible jobs
  admitted: boolean; // false while still in the pending queue (no lock, no CLI)
  pageSlug: string; // conversation dimension: "" = the site root
  page: string; // the path the turn was sent from (where a Telegram reply goes back to)
  status: JobStatus;
  statusLine: Record<string, unknown>;
  lastAssistant: Record<string, unknown> | null;
  toolAfterText: boolean; // the latest tool call came after lastAssistant, so a replay sends them in that order
  lastTodos: Record<string, unknown> | null;
  idle: boolean; // streaming session resting between turns (its last turn's result already sent)
  result: Record<string, unknown> | null;
  error: Record<string, unknown> | null;
  createdAt: number;
  updatedAt: number;
  subscribers: Set<SubQueue>;
  dbWrites: Promise<void>; // serialize PATCHes so an old write never lands last
  lastDbWrite: number;
  abort: () => void; // signals runMessageJob to kill its CLI child (used by cancelJob)
  streaming: boolean; // long-lived session: a `result` marks a turn boundary, not the end
  input: InputChannel | null; // follow-up injection channel (streaming sessions only)
  mcp: boolean; // spawned with the injected Agent Keyboard MCP (an owner's turn): only owners' turns may join it
  teammate: boolean; // a teammate's turn (spawned without OWNER_ENV): only teammates' turns may join it
  conversationId: string | null; // for auto-resume after a self-triggered redeploy
  sessionId: string | null; //     "
  prompt: string; //               the user intent (short-form persisted for resume)
  resumeCount: number; //          how many times this lineage has auto-resumed (loop cap)
  ask: string; //    this turn's request and who sent it ("cron" for scheduled runs), for site events
  sender: string; //  "
  turnStart: number; // when this turn began (duration_ms)
  talk?: Talk; // this turn answers another site's message, or was started by its reply (spec 45); cleared when it ends
}

function endTalk(job: Job, r: Parameters<typeof talkTurnEnded>[1]): void {
  const t = job.talk;
  job.talk = undefined;
  try { if (t) talkTurnEnded(t, r); } catch (e) { console.error("[talk] turn end", job.jobId, e); }
}

/** Site events for a finished or failed turn (Notes spec 21). Never throws. */
function emitTurn(job: Job, failed: boolean): void {
  const base = { job_id: job.jobId, site: job.siteId, sender: job.sender, ask: job.ask.slice(0, 300) };
  const watching = job.subscribers.size > 0;
  if (failed) {
    const error = String(job.error?.detail ?? job.error?.kind ?? "failed").slice(0, 500);
    endTalk(job, { error });
    void emit(job.siteId, "job.failed", { ...base, error }).catch(() => {});
    notifyTurn({ siteId: job.siteId, page: job.page, sender: job.sender, ask: job.ask, error, watching });
    return;
  }
  const r = job.result ?? {};
  void emit(job.siteId, "job.done", {
    ...base,
    page: job.pageSlug ? `/${job.pageSlug}` : "/",
    reply: String(r.reply ?? "").slice(0, 1000),
    duration_ms: Date.now() - job.turnStart,
  }).catch(() => {});
  const git = r.git as { changed?: boolean; pushed?: boolean; headSha?: string; branch?: string; subject?: string; files?: string[] } | undefined;
  endTalk(job, { reply: String(r.reply ?? ""), git, images: ((r.images ?? []) as { name: string }[]).map((i) => i.name) });
  const repo = getSite(job.siteId)?.repo ?? "";
  const shipped = git?.changed && git.pushed && git.headSha
    ? { subject: git.subject ?? git.headSha.slice(0, 7), ...(repo.includes("github.com") ? { url: `${repo.replace(/\.git$/, "")}/commit/${git.headSha}` } : {}) }
    : undefined;
  notifyTurn({ siteId: job.siteId, page: job.page, sender: job.sender, ask: job.ask, reply: String(r.reply ?? ""), shipped,
    // A push to server/ or widget/ (this repo's own) redeploys within the 2-min wait and the timer dies with it: send now.
    watching: watching && !(shipped && git?.files?.some((f) => /^(server|widget)\//.test(f))),
    files: ((r.images ?? []) as { name: string }[]).map((i) => outputPath(job.siteId, i.name)).filter((p): p is string => !!p) });
  if (git?.changed && git.pushed && git.headSha) {
    void emit(job.siteId, "push", {
      job_id: job.jobId,
      site: job.siteId,
      branch: git.branch,
      commit: git.headSha,
      message: git.subject ?? "",
      ...(repo.includes("github.com") ? { url: `${repo.replace(/\.git$/, "")}/commit/${git.headSha}` } : {}),
      ask: job.ask.slice(0, 300),
    }).catch(() => {});
    // Spec 40 M4: a teammate who needs review got changes onto live anyway (the deploy key is on the box, so the
    // prompt can't stop a push, only report it). Tell the live conversation.
    const site = getSite(job.siteId);
    if (site && !site.sandboxOf && git.branch === site.branch && process.env.AK_INTERNAL_SECRET)
      void needsReview(job.sender).then((r) =>
        r ? (void emailReviewers(site, job.sender!, `${job.sender} pushed to ${site.domain} without review`, `${git.headSha!.slice(0, 7)} ("${git.subject ?? ""}") went straight to ${site.branch}, which is live. Check it, or ask the bar on ${site.domain} to revert it.`, repo.includes("github.com") ? `${repo.replace(/\.git$/, "")}/commit/${git.headSha}` : `https://${site.domain}/`),
          fetch(`http://127.0.0.1:${process.env.PORT ?? 8080}/sites/${site.id}/messages`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-ak-internal": process.env.AK_INTERNAL_SECRET! },
          body: JSON.stringify({
            text: `[Unreviewed push] ${job.sender}, whose changes need review, pushed ${git.headSha!.slice(0, 7)} ("${git.subject ?? ""}") straight to ${site.branch}, which is live. (From Agent Keyboard, not the requester: tell the owner in a line or two, with the commit, so they can check it or revert it. Don't revert it yourself.)`,
            page: "/",
            sender: "Agent Keyboard",
          }),
        }).then((x) => x.body?.cancel())) : undefined,
      ).catch(() => {});
  }
}

// ─── a subscriber's frame queue (null = closed) ───────────────────────────
class SubQueue {
  private items: (Frame | null)[] = [];
  private waiters: ((v: Frame | null) => void)[] = [];
  push(item: Frame | null): void {
    const w = this.waiters.shift();
    if (w) w(item);
    else this.items.push(item);
  }
  get(): Promise<Frame | null> {
    if (this.items.length) return Promise.resolve(this.items.shift()!);
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}

// ─── admission scheduler: at most MAX_WORKERS drains at once, never two on ───
// ─── the same site. Queued jobs hold no slot, so cross-site work never waits ──
// ─── behind one site's backlog. ─────────────────────────────────────────────
interface QueuedJob {
  job: Job;
  makeGen: (preLock: () => void) => AsyncGenerator<Frame>;
}
const pending: QueuedJob[] = [];
let activeWorkers = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

function schedule(): void {
  // Reap jobs cancelled before admission (their generator was never created):
  // deliver the terminal frame cancelJob published, persist, and retain.
  for (let i = pending.length - 1; i >= 0; i--) {
    if (!TERMINAL.has(pending[i]!.job.status)) continue;
    const { job } = pending.splice(i, 1)[0]!;
    closeSubscribers(job);
    void flush(job);
    const t = setTimeout(() => registry.delete(job.jobId), RETENTION_MS);
    t.unref?.();
  }
  let admitted = false;
  while (activeWorkers < MAX_WORKERS && pending.length) {
    // Highest priority first, FIFO among equal priorities (pending is already
    // in submit order). Admission is atomic: the first candidate whose site
    // lock is free takes it with the slot, so a same-site runner-up cleanly
    // waits for the next schedule() pass.
    const order = pending
      .map((_, i) => i)
      .sort(
        (a, b) =>
          pending[b]!.job.priority - pending[a]!.job.priority ||
          pending[a]!.job.createdAt - pending[b]!.job.createdAt,
      );
    let picked = false;
    for (const i of order) {
      const preLock = tryAcquireSiteLock(pending[i]!.job.siteId);
      if (!preLock) continue;
      const { job, makeGen } = pending.splice(i, 1)[0]!;
      job.admitted = true;
      job.status = "running";
      // Admission has begun but no agent-side work has happened yet. `syncing`
      // is both non-queued for API adoption and safe for boot requeue.
      job.statusLine = { phase: "syncing", detail: "Preparing the site" };
      job.updatedAt = job.turnStart = Date.now();
      activeWorkers++;
      admitted = true;
      picked = true;
      // The durable row was inserted as queued. Admission is the exact point at
      // which both live and persisted status become running.
      publish(job, "status", withBrowserStatus(job.siteId, job.statusLine));
      void flush(job);
      void drain(job, makeGen(preLock));
      break;
    }
    if (!picked) break;
  }
  // tryAcquireSiteLock can lose to a lock released earlier in this same tick
  // (its chain entry outlives release() by a microtask). One short re-check
  // covers that transient; genuine busy-sites are re-driven by drain teardown.
  if (!admitted && pending.length && !retryTimer) {
    retryTimer = setTimeout(() => {
      retryTimer = null;
      schedule();
    }, 25);
    retryTimer.unref?.();
  }
}

const registry = new Map<string, Job>();
const idem = new Map<string, { jobId: string; at: number }>();

function snapshot(job: Job): JobSnapshot {
  return {
    job_id: job.jobId,
    site_id: job.siteId,
    kind: job.kind,
    priority: job.priority,
    status: job.status,
    status_line: withBrowserStatus(job.siteId, job.statusLine),
    result: job.result,
    error: job.error,
    created_at: new Date(job.createdAt).toISOString(),
    updated_at: new Date(job.updatedAt).toISOString(),
  };
}

function terminalFrame(job: Job): Frame {
  // A streaming session that ended emits `closed` (its turns already streamed as
  // per-turn `result` frames); a classic job emits its single terminal result.
  if (job.streaming && job.status === "done") return ["closed", {}];
  if (job.status === "done") return ["result", job.result ?? {}];
  return ["error", job.error ?? { kind: "job_failed", detail: "The job failed." }];
}

function publish(job: Job, event: string, payload: unknown): void {
  for (const q of job.subscribers) q.push([event, payload]);
}

/** Keep a hosted Sprite up for this turn, and tell its viewers when that can't work (or works again). */
function askWake(job: Job): void {
  const was = flyExpired;
  void wakeForJob().then(() => (was || flyExpired) && publish(job, "notice", { flyExpired }));
}

function closeSubscribers(job: Job): void {
  for (const q of job.subscribers) q.push(null);
  job.subscribers.clear();
}

async function flush(job: Job): Promise<void> {
  const fields = {
    status: job.status,
    statusLine: job.statusLine,
    result: job.result,
    error: job.error,
  };
  const write = job.dbWrites
    .catch(() => {})
    .then(() => updateJob(job.jobId, fields))
    .catch(() => {});
  job.dbWrites = write;
  await write;
  job.lastDbWrite = Date.now();
}

async function maybeFlush(job: Job): Promise<void> {
  if (Date.now() - job.lastDbWrite >= DB_THROTTLE_MS) await flush(job);
}

async function drain(job: Job, gen: AsyncGenerator<Frame>): Promise<void> {
  try {
    for await (const [event, payload] of gen) {
      job.updatedAt = Date.now();
      if (event === "session") {
        const session = payload as { conversation_id: string; session_id: string };
        job.conversationId = session.conversation_id;
        job.sessionId = session.session_id;
      } else if (event === "usage") {
        job.result = { ...job.result, usage: payload };
        await maybeFlush(job);
      } else if (event === "status") {
        job.idle = false;
        job.statusLine = payload as Record<string, unknown>;
        if (job.statusLine.phase === "tool") job.toolAfterText = true;
        publish(job, event, withBrowserStatus(job.siteId, job.statusLine));
        await maybeFlush(job);
      } else if (event === "assistant") {
        job.idle = false;
        job.lastAssistant = payload as Record<string, unknown>;
        job.toolAfterText = false;
        publish(job, event, payload);
      } else if (event === "todos") {
        // Latest checklist, so a mid-job re-attach can replay it. Live-only:
        // never flushed to the DB, and not replayed once the job is terminal.
        job.lastTodos = payload as Record<string, unknown>;
        publish(job, event, payload);
      } else if (event === "error") {
        job.error = payload as Record<string, unknown>;
        job.status = "error";
        publish(job, event, payload);
        emitTurn(job, true);
        break;
      } else if (event === "result") {
        const sandboxUrl = takeSandboxRedirect(job.siteId, job.pageSlug);
        job.result = { ...(payload as Record<string, unknown>), ...(sandboxUrl ? { sandbox_url: sandboxUrl } : {}) };
        publish(job, event, job.result);
        emitTurn(job, false);
        if (!job.streaming) {
          job.status = "done";
          break;
        }
        // Streaming session: a turn ended, but the session stays open for more.
        job.idle = true;
        job.lastAssistant = null; // it's in the result; a re-attach during the next turn mustn't replay it
        await maybeFlush(job);
      } else {
        publish(job, event, payload);
      }
    }
  } catch (exc) {
    job.error = { kind: "job_failed", detail: `${String((exc as Error)?.message ?? exc)}`.slice(0, 300) };
    job.status = "error";
    publish(job, "error", job.error);
    emitTurn(job, true);
  } finally {
    // Run the generator's own finally (kills the CLI child, releases the site lock).
    try {
      await gen.return(undefined);
    } catch {
      /* ignore */
    }
    if (job.status === "running") {
      if (job.streaming && typeof job.result?.reply === "string") {
        // A streaming session closed normally (idle / lifetime cap) after ≥1 turn.
        job.status = "done";
      } else {
        // Generator ended without a terminal frame — a job must never end silently.
        job.error = { kind: "job_failed", detail: "The job ended without producing a result." };
        job.status = "error";
        publish(job, "error", job.error);
        emitTurn(job, true);
      }
    }
    endTalk(job, { error: String(job.error?.detail ?? "it ended without a reply.") }); // stopped by hand: no emitTurn
    closeSubscribers(job);
    job.updatedAt = Date.now();
    await flush(job);
    activeWorkers--;
    schedule(); // a freed slot (and possibly a freed site) admits the next job
    const t = setTimeout(() => registry.delete(job.jobId), RETENTION_MS);
    t.unref?.();
  }
}

/**
 * Register and queue a job. Inserts the DB row BEFORE admission so a GET right
 * after this resolves finds the row (phase "queued"); the scheduler then admits
 * it when a worker slot and its site lock are both free.
 */
export async function startJob(opts: {
  siteId: string;
  kind?: string;
  prompt: string;
  page: string;
  pageSlug?: string;
  /** Deferred generator construction: the run (and its site lock / CLI spawn)
   *  only exists once the scheduler admits the job. */
  makeGen: (preLock: () => void) => AsyncGenerator<Frame>;
  abort?: () => void;
  idemKey?: string;
  priority?: number;
  streaming?: boolean;
  input?: InputChannel | null;
  mcp?: boolean;
  teammate?: boolean;
  conversationId?: string | null;
  sessionId?: string | null;
  resumeCount?: number;
  sender?: string;
  talk?: Talk;
}): Promise<Job> {
  const now = Date.now();
  const jobId = `job-${now}${randomBytes(2).toString("hex")}`;
  const job: Job = {
    jobId,
    kind: opts.kind ?? "message",
    siteId: opts.siteId,
    priority: Math.max(-100, Math.min(100, Math.trunc(opts.priority ?? 0) || 0)),
    admitted: false,
    pageSlug: opts.pageSlug ?? "",
    page: opts.page,
    status: "queued",
    statusLine: { phase: "queued", detail: "Waiting for a free slot" },
    lastAssistant: null,
    toolAfterText: false,
    lastTodos: null,
    idle: false,
    result: null,
    error: null,
    createdAt: now,
    updatedAt: now,
    subscribers: new Set(),
    dbWrites: Promise.resolve(),
    lastDbWrite: 0,
    abort: opts.abort ?? (() => {}),
    streaming: opts.streaming ?? false,
    mcp: opts.mcp ?? false,
    teammate: opts.teammate ?? false,
    input: opts.input ?? null,
    conversationId: opts.conversationId ?? null,
    sessionId: opts.sessionId ?? null,
    prompt: opts.prompt,
    resumeCount: opts.resumeCount ?? 0,
    ask: opts.prompt,
    sender: opts.sender ?? "",
    turnStart: now,
    talk: opts.talk,
  };
  registry.set(jobId, job);
  telegramTouch(opts.siteId, opts.sender);
  if (opts.idemKey) idem.set(opts.idemKey, { jobId, at: now });

  await insertJob({
    jobId,
    siteId: opts.siteId,
    kind: job.kind,
    prompt: opts.prompt,
    page: opts.page,
  }).catch(() => {});

  pending.push({ job, makeGen: opts.makeGen });
  // Ask for a wake when a job is submitted, while the sender's request still holds a hosted Sprite up: once the last
  // viewer leaves it freezes within seconds. Not at admission: a job queued behind a session's 45 s idle tail was
  // admitted after the sender's request closed, and its "wake now" froze in flight (lingxiao.io, 2026-12-01).
  askWake(job);
  schedule();
  return job;
}

/**
 * One viewer's tail: a `job` identity frame, a replay of current state, then live
 * frames until the terminal one. Detaching removes only this queue. The subscriber
 * is registered with NO await between the terminal check and the add, so no
 * terminal publish can slip past a live tail.
 */
export async function* tail(job: Job, signal?: AbortSignal): AsyncGenerator<Frame> {
  yield ["job", { job_id: job.jobId, target: job.siteId, status: job.status, streaming: job.streaming, idle: job.idle }];
  if (flyExpired) yield ["notice", { flyExpired }];
  if (TERMINAL.has(job.status)) {
    if (Object.keys(job.statusLine).length) yield ["status", withBrowserStatus(job.siteId, job.statusLine)];
    if (job.lastAssistant) yield ["assistant", job.lastAssistant];
    yield terminalFrame(job);
    return;
  }
  const q = new SubQueue();
  job.subscribers.add(q);
  const left = () => job.subscribers.delete(q) && q.push(null); // the viewer left: detach now, not at the next frame
  if (signal?.aborted) left();
  else signal?.addEventListener("abort", left);
  try {
    // Resting between turns: the last turn already landed in history, so don't
    // replay its stale progress frames (they'd show a phantom "Working…").
    if (!job.idle) {
      const text = job.lastAssistant;
      const textFirst = job.toolAfterText;
      if (text && textFirst) yield ["assistant", text];
      if (Object.keys(job.statusLine).length) yield ["status", withBrowserStatus(job.siteId, job.statusLine)];
      if (text && !textFirst) yield ["assistant", text];
      if (job.lastTodos) yield ["todos", job.lastTodos];
    }
    for (;;) {
      const item = await q.get();
      if (item === null) {
        // Closed without a terminal frame reaching this queue: synthesize it.
        yield terminalFrame(job);
        return;
      }
      yield item;
      // A streaming session emits a `result` per turn but stays open — only end
      // the tail on a real terminal (error, or the synthesized `closed` via null).
      // Ending on every `result` made the stream close + reconnect each turn,
      // which is what surfaced spurious transient errors mid-session.
      if (item[0] === "error") return;
      if (item[0] === "result" && !job.streaming) return;
    }
  } finally {
    job.subscribers.delete(q);
    if (!job.subscribers.size && !job.idle && !TERMINAL.has(job.status)) void wakeForJob(); // the last viewer left mid-turn
  }
}

export function getJob(jobId: string): Job | null {
  return registry.get(jobId) ?? null;
}

/** Inject a follow-up message into a running streaming session's CLI. Returns
 *  false if the job is unknown, already terminal, or not a streaming session. */
export function appendToJob(jobId: string, text: string, turn?: { ask: string; sender?: string }): boolean {
  const job = registry.get(jobId);
  if (!job || TERMINAL.has(job.status) || !job.input) return false;
  const ok = job.input.push(text);
  if (ok) {
    job.updatedAt = job.turnStart = Date.now();
    job.idle = false;
    askWake(job); // a follow-up turn too (see admission)
    if (turn) Object.assign(job, { ask: turn.ask, sender: turn.sender ?? "" }), telegramTouch(job.siteId, turn.sender);
  }
  return ok;
}

/** End a site's (and its sandboxes') sessions resting between turns, so the next
 *  message starts a fresh CLI with the current MCP config (a new sign-in). */
export function endIdleSessions(siteKey: string): void {
  for (const j of registry.values()) {
    if (!j.idle || TERMINAL.has(j.status) || !j.input || (j.siteId !== siteKey && !j.siteId.startsWith(`${siteKey}--sb-`))) continue;
    j.input.close();
    j.input.end?.();
  }
}

/**
 * Forcefully stop a running job: publish a terminal 'stopped' error to every
 * tail, then signal the run to abort — which SIGKILLs the CLI child, unblocking
 * the generator so it runs its finally (releases the site lock) and ends. No-op
 * (returns false) if the job is unknown or already terminal. The drain loop sees
 * status !== "running" and won't overwrite the stop with a generic failure.
 */
export function cancelJob(jobId: string): boolean {
  const job = registry.get(jobId);
  if (!job || TERMINAL.has(job.status)) return false;
  job.status = "error";
  job.error = { kind: "stopped", detail: "Stopped." };
  job.updatedAt = Date.now();
  publish(job, "error", job.error);
  try {
    job.abort();
  } catch {
    /* best-effort */
  }
  schedule(); // if it was still queued, the reaper finalizes it now
  return true;
}

export function jobSnapshot(jobId: string): JobSnapshot | null {
  const job = registry.get(jobId);
  return job ? snapshot(job) : null;
}

/** A turn is queued or running (a streaming session resting between turns isn't). */
export const busy = (): boolean => [...registry.values()].some((j) => (j.status === "queued" || j.status === "running") && !j.idle);

export function listActive(siteId?: string, pageSlug?: string): JobSnapshot[] {
  const out: JobSnapshot[] = [];
  for (const job of registry.values()) {
    if (siteId && job.siteId !== siteId) continue;
    if (pageSlug !== undefined && job.pageSlug !== pageSlug) continue;
    out.push(snapshot(job));
  }
  return out;
}

/** The turn a site's agent is working on right now (at most one: the site lock). */
export const siteTurn = (siteId: string): Job | undefined => [...registry.values()].find((j) => j.siteId === siteId && j.status === "running" && !j.idle);
/** The queued or running job for a message (`in-<id>`) or a reply (`out-<id>`) between sites. */
export const talkJob = (key: string): Job | undefined =>
  [...registry.values()].find((j) => j.talk && !TERMINAL.has(j.status) && (key === `in-${j.talk.in}` || key === `out-${j.talk.out}`));

/** Distinct senders of a site's running turns (spec 37: who a revealed value is for). */
export function runningSenders(siteId: string): string[] {
  return [...new Set([...registry.values()].filter((j) => j.siteId === siteId && j.status === "running" && j.sender).map((j) => j.sender))];
}

/** Republish the current status line when a site's browser reachability flips.
 *  The detector calls this only on boolean changes. */
export function publishBrowserStatus(siteId: string): void {
  for (const job of registry.values()) {
    if (job.siteId !== siteId || TERMINAL.has(job.status)) continue;
    publish(job, "status", withBrowserStatus(siteId, job.statusLine));
  }
}

/**
 * For every still-running job, the minimal shape the auto-resume marker needs so
 * that after a self-triggered redeploy the turn can be picked up where it left
 * off (see resume.ts). Live-registry only — nothing durable.
 */
export function runningResumeInputs(): {
  jobId: string;
  siteId: string;
  pageSlug: string;
  conversationId: string | null;
  sessionId: string | null;
  streaming: boolean;
  prompt: string;
  resumeCount: number;
  sender: string;
  ask: string;
  talk?: Talk;
}[] {
  const out: {
    jobId: string;
    siteId: string;
    pageSlug: string;
    conversationId: string | null;
    sessionId: string | null;
    streaming: boolean;
    prompt: string;
    resumeCount: number;
    sender: string;
    ask: string;
    talk?: Talk;
  }[] = [];
  for (const job of registry.values()) {
    if (job.status !== "running") continue;
    // Only admitted jobs have a live Claude session to resume; queued ones are
    // re-entered verbatim by the boot sweep's requeue instead.
    if (!job.admitted) continue;
    out.push({
      jobId: job.jobId,
      siteId: job.siteId,
      pageSlug: job.pageSlug,
      conversationId: job.conversationId,
      sessionId: job.sessionId,
      streaming: job.streaming,
      prompt: job.prompt,
      resumeCount: job.resumeCount,
      sender: job.sender,
      ask: job.ask,
      talk: job.talk,
    });
  }
  return out;
}

/** Record a message injected into a running job, so its outbox re-send (after a lost reply or a
 *  reload) re-tails that job instead of running it again (TLA+ model: the "TLA+ cron model" note). */
export function rememberIdem(key: string, jobId: string): void {
  idem.set(key, { jobId, at: Date.now() });
}

/** Live job for a still-valid idempotency key, or null. Also purges expired keys. */
export function jobForIdem(key: string): Job | null {
  const now = Date.now();
  for (const [k, v] of idem) if (now - v.at > IDEM_TTL_MS) idem.delete(k);
  const hit = idem.get(key);
  if (!hit) return null;
  return registry.get(hit.jobId) ?? null;
}
