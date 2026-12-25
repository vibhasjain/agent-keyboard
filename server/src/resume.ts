// Auto-resume after a self-triggered Fly redeploy.
//
// When the agent pushes a change to its OWN repo (the site whose repo IS
// agent-keyboard), Fly rebuilds and rolls the machine — SIGKILLing the very job
// that pushed. Without this, that job is silently interrupted mid-task right when
// the deploy it was waiting on goes live. So: on shutdown we synchronously drop a
// per-site "pending-resume" marker (Fly's kill window is ~5s — no time for
// async); on the next boot, if we came up on a genuinely NEW image, we re-launch
// each still-running turn with a short continuation prompt, resuming its Claude
// session with a bounded handoff in a fresh conversation.
//
// The whole feature is gated behind AK_AUTO_RESUME=1 (default OFF) and is fully
// defensive: every fs op is in try/catch and the boot call is .catch'd, so with
// the flag off — or if anything throws — boot and shutdown are unaffected.

import { mkdirSync, writeFileSync, readFileSync, renameSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./checkouts.js";
import { getSite } from "./sites.js";
import {
  conversationIdFor,
  markerPathFor,
  runMessageJob,
  runStreamingSession,
  InputChannel,
} from "./claude.js";
import { startJob } from "./jobs.js";
import type { Talk } from "./talk.js";
import { closedReason, getSandbox } from "./sandboxes.js";

const PENDING_DIR = join(DATA_DIR, "agent-keyboard", "pending-resume");

// The ONLY continuation text the resumed turn receives — a nudge, not a new task.
const CONTINUATION =
  "[Agent Keyboard] The server just redeployed (a change was pushed, maybe by " +
  "you) and your session is back online. If your task was interrupted or waiting " +
  "on that deploy, continue now and finish it (verify it's live if that was the " +
  "plan). If you were already done, reply with a one-line confirmation.";

/** Filesystem-safe marker filename component. */
function safe(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, "_");
}

interface ResumeInput {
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
}

/**
 * SYNCHRONOUS — called from shutdown(), where Fly gives ~5s before SIGKILL, so
 * there's no room for async fs. Writes one marker file per still-running job.
 * A no-op unless AK_AUTO_RESUME=1. Every write is wrapped so one failure never
 * blocks the shutdown path.
 */
export function writePendingResume(jobs: ResumeInput[]): void {
  if (process.env.AK_AUTO_RESUME !== "1") return;
  try {
    mkdirSync(PENDING_DIR, { recursive: true });
  } catch {
    /* best-effort */
  }
  for (const job of jobs) {
    try {
      const marker = {
        jobId: job.jobId,
        siteId: job.siteId,
        pageSlug: job.pageSlug,
        conversationId: job.conversationId,
        sessionId: job.sessionId,
        imageRef: process.env.FLY_IMAGE_REF ?? "",
        streaming: job.streaming,
        intent: String(job.prompt ?? "").slice(0, 200),
        resumeCount: job.resumeCount,
        sender: job.sender,
        ask: job.ask.slice(0, 4000),
        talk: job.talk,
        at: new Date().toISOString(),
      };
      writeFileSync(join(PENDING_DIR, `${safe(job.siteId)}.json`), JSON.stringify(marker));
    } catch {
      /* one bad write must never block shutdown */
    }
  }
}

/**
 * Called once at boot (after the job sweep). For each site with a pending-resume
 * marker: consume it (rename BEFORE resuming — the infinite-loop guard), then run
 * a battery of checks; only if ALL pass do we re-launch the turn. Any failed
 * check just leaves the job interrupted (the honest default). A no-op unless
 * AK_AUTO_RESUME=1 and we're on Fly (FLY_IMAGE_REF set).
 */
type Marker = {
  jobId?: string;
  siteId?: string;
  pageSlug?: string;
  conversationId?: string | null;
  sessionId?: string | null;
  imageRef?: string;
  streaming?: boolean;
  resumeCount?: number;
  sender?: string;
  ask?: string;
  talk?: Talk;
  at?: string;
};

// Decided once per boot (consuming the markers), before any launch rotates the conversation (check e).
let decision: Promise<Marker[]> | null = null;
const decide = () => (decision ??= decideResumes().catch((e) => (console.error("[boot] auto-resume check failed", e), [])));

/** The interrupted jobs this boot continues. Their bar must not re-send their messages as well
 *  (it did, 2026-12-03, so both got answered twice): GET /jobs/:id/stream waits for this and says resumed:true. */
export async function resumedJobIds(): Promise<Set<string>> {
  return new Set((await decide()).map((m) => m.jobId ?? ""));
}

async function decideResumes(): Promise<Marker[]> {
  if (process.env.AK_AUTO_RESUME !== "1" || !process.env.FLY_IMAGE_REF) return [];
  const out: Marker[] = [];

  // Every marker, not just SITES: sandbox jobs (virtual sites) resume too.
  let files: string[] = [];
  try {
    files = readdirSync(PENDING_DIR).filter((f) => f.endsWith(".json"));
  } catch {
    return out;
  }
  for (const file of files) {
    const path = join(PENDING_DIR, file);

    let marker: Marker;
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    try {
      marker = JSON.parse(raw);
    } catch {
      // Corrupt marker — quarantine it so it can't re-fire, and move on.
      try {
        renameSync(path, `${path}.bad`);
      } catch {
        /* ignore */
      }
      continue;
    }

    // CONSUME BEFORE RESUMING: rename the marker before doing anything else, so a
    // resume that itself crashes on boot can never re-fire on the next boot.
    try {
      renameSync(path, `${path}.consumed`);
    } catch {
      /* ignore — validation below still runs; worst case we skip */
    }

    try {
      // (a) A REAL new image — resume ONLY if the digest changed (a genuine
      // redeploy). Same/absent image = a plain restart (OOM, host migration), not
      // our deploy → skip, so we never auto-resume on an ordinary bounce.
      if (!marker.imageRef || marker.imageRef === process.env.FLY_IMAGE_REF) continue;
      // (b) Fresh — don't resurrect a turn from a marker left days ago.
      if (!(Date.now() - Date.parse(marker.at ?? "") < 30 * 60_000)) continue;
      // (c) Loop cap.
      if (!((marker.resumeCount ?? 0) < 3)) continue;
      // (d) Site still allow-listed, and not a sandbox published or archived since (its branch is gone).
      const s = getSite(marker.siteId ?? "");
      if (!s || closedReason(getSandbox(s.id))) continue;
      // (e) Conversation not cleared / rotated since the marker was written.
      // Old (pre-page-scope) markers lack pageSlug → "" → the site root, which
      // is correct: every pre-deploy job was root-scoped.
      if ((await conversationIdFor(s.id, marker.pageSlug ?? "")) !== marker.conversationId) continue;
      // (f) The old conversation exists for the continuation handoff.
      if (!marker.conversationId || !existsSync(markerPathFor(marker.conversationId))) continue;
      out.push(marker);
    } catch (e) {
      console.error("[boot] auto-resume check failed", e);
    }
  }
  return out;
}

export async function resumeAfterRedeploy(): Promise<void> {
  for (const marker of await decide()) {
    try {
      const s = getSite(marker.siteId ?? "")!;
      // All checks pass — rotate under the site lock at admission and hand off.
      const ac = new AbortController();
      const input = marker.streaming ? new InputChannel() : null;
      const pageSlug = marker.pageSlug ?? "";
      // ponytail: lossy page reconstruction; only feeds the "[Sent from]" prompt line
      const page = pageSlug ? `/${pageSlug}` : "/";
      const job = await startJob({
        talk: marker.talk, // another site may be waiting for this turn's reply
        sender: marker.sender, // so its end still notifies the person whose turn it finishes (Telegram)
        siteId: s.id,
        prompt: CONTINUATION,
        page,
        pageSlug,
        makeGen: (preLock) =>
          input
            ? runStreamingSession(s, { text: CONTINUATION, page, pageSlug, attachmentPaths: [], preLock, forceFresh: "redeploy continuation" }, input, ac.signal)
            : runMessageJob(s, { text: CONTINUATION, page, pageSlug, attachmentPaths: [], preLock, forceFresh: "redeploy continuation" }, ac.signal),
        abort: () => ac.abort(),
        streaming: !!input,
        input,
        conversationId: marker.conversationId,
        sessionId: marker.sessionId ?? null,
        resumeCount: (marker.resumeCount ?? 0) + 1,
      });
      if (marker.ask) job.ask = marker.ask; // their original ask, not the continuation prompt
      console.log(`[resume] auto-resumed ${s.id} after redeploy (chain ${(marker.resumeCount ?? 0) + 1})`);
    } catch (e) {
      console.error("[boot] auto-resume launch failed", e);
    }
  }
}
