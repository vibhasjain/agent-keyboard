// Per-site git checkouts on the Fly volume. Each site has ONE checkout at a
// FIXED absolute path — Claude Code keys its durable session files by a hash of
// the cwd, so the checkout must never move or --resume silently loses the
// session. The agent runs with cwd = the checkout; it edits, commits, and pushes
// from there.
//
// syncCheckout runs at the start of every job (inside the per-site mutex): it
// re-applies the push token, fetches, and hard-resets to the remote branch head so
// each turn starts from a clean, up-to-date tree. gitSummary (after the CLI
// exits) reports what the turn actually did.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { mkdir, appendFile, readFile, writeFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Site } from "./sites.js";

const execFileP = promisify(execFile);

export const DATA_DIR = process.env.AGENT_DATA_DIR ?? "/data";
const CHECKOUTS_DIR = join(DATA_DIR, "checkouts");
const GH_TOKEN = process.env.GH_TOKEN ?? "";

const GIT_USER_NAME = process.env.GIT_AUTHOR_NAME ?? "Agent Keyboard";
const GIT_USER_EMAIL = process.env.GIT_AUTHOR_EMAIL ?? "agent@agentkeyboard.com";

/** Absolute path to a site's checkout. FIXED — never move it (cwd-hashed sessions). */
export function checkoutPath(siteId: string): string {
  return join(CHECKOUTS_DIR, siteId);
}

/** Inject the push token into an https clone URL. Never logged. */
function tokenizedRemote(repo: string): string {
  if (!GH_TOKEN) return repo;
  return repo.replace(/^https:\/\//, `https://x-access-token:${GH_TOKEN}@`);
}

// execFile puts the whole command line in its error message, and two of ours carry
// the tokenized remote (clone, and remote set-url). That message rides the SSE
// error frame straight to the browser, so redact in place — keeping the original
// error object, since callers read its other fields.
function scrubToken(e: unknown): unknown {
  if (!GH_TOKEN || !e || typeof e !== "object") return e;
  const err = e as { message?: string; stdout?: string; stderr?: string };
  for (const key of ["message", "stdout", "stderr"] as const) {
    if (typeof err[key] === "string") err[key] = err[key]!.split(GH_TOKEN).join("***");
  }
  return e;
}

export async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
  try {
    const { stdout } = await execFileP("git", args, {
      cwd,
      env,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  } catch (e) {
    throw scrubToken(e);
  }
}

// One in-process FIFO mutex per site: two jobs for the same checkout must never
// run concurrently (they'd fight over the working tree and the durable session
// JSONL). Different sites still run in parallel. Manual acquire/release (not a
// withLock wrapper) because the holder is an async generator that yields status
// frames while it holds the lock.
const siteQueues = new Map<string, Promise<void>>();

/** Acquire a site's FIFO lock. Resolves with release() once the lock is held. */
export function acquireSiteLock(siteId: string): Promise<() => void> {
  const prev = siteQueues.get(siteId) ?? Promise.resolve();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => held);
  siteQueues.set(siteId, tail);
  // Drop the map entry once the last waiter in the chain releases.
  void tail.finally(() => {
    if (siteQueues.get(siteId) === tail) siteQueues.delete(siteId);
  });
  return prev.then(() => release);
}

/**
 * Non-blocking acquire for the job scheduler (jobs.ts): returns release() only
 * when the site's lock is free THIS instant — no holder and no FIFO waiters —
 * else null. A queued job must never occupy a worker slot while blocked behind
 * its own site's queue, so the scheduler admits only with the lock in hand.
 * The chain entry outlives release() by a microtask, so a same-tick retry can
 * see a false busy; the scheduler re-checks on a short timer.
 */
export function tryAcquireSiteLock(siteId: string): (() => void) | null {
  if (siteQueues.has(siteId)) return null;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  siteQueues.set(siteId, held);
  void held.finally(() => {
    if (siteQueues.get(siteId) === held) siteQueues.delete(siteId);
  });
  return release;
}

// The first clone must not race itself; memoize the in-flight (and resolved)
// clone so concurrent callers await one checkout. On failure, drop it so a
// later call can retry.
const ensuring = new Map<string, Promise<string>>();

/** Clone the site once if missing; configure identity + ignore our staging dir. */
export function ensureCheckout(site: Site): Promise<string> {
  const inflight = ensuring.get(site.id);
  if (inflight) return inflight;
  const p = doEnsureCheckout(site);
  ensuring.set(site.id, p);
  void p.catch(() => ensuring.delete(site.id));
  return p;
}

async function doEnsureCheckout(site: Site): Promise<string> {
  const dir = checkoutPath(site.id);
  if (existsSync(join(dir, ".git"))) return guardLive(site, dir);

  await mkdir(CHECKOUTS_DIR, { recursive: true });
  // Clone beside the target and rename when done: a clone that fails or is killed
  // mid-way (restart) would otherwise leave a .git the check above takes for good.
  const tmp = `${dir}.cloning`;
  await rm(tmp, { recursive: true, force: true });
  await rm(dir, { recursive: true, force: true });
  try {
    await execFileP(
      "git",
      ["clone", "--branch", site.branch, tokenizedRemote(site.repo), tmp],
      { env: process.env, maxBuffer: 16 * 1024 * 1024 },
    );
    await rename(tmp, dir);
  } catch (e) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
    const err = scrubToken(e) as { message?: string };
    // GitHub answers a token that can't see the repo with 403 / "not found" /
    // auth failed, none of which say what to fix. Name it (this rides to the bar too).
    if (/\b403\b|not found|authentication failed|could not read username|could not read from remote|write access/i.test(err?.message ?? "")) {
      const hint = site.repo.startsWith("git@")
        ? `this machine's ssh key cannot access ${site.repo} — add ~/.ssh's public key to the repo as a deploy key with write access`
        : `GH_TOKEN cannot access ${site.repo} — give the token this repo (Repository access → Only select repositories) with Contents: Read and write`;
      console.error(`agent-keyboard: ${hint}`);
      if (err) err.message = `${hint}\n${err.message}`;
    }
    throw err;
  }
  await git(dir, ["config", "user.name", GIT_USER_NAME]);
  await git(dir, ["config", "user.email", GIT_USER_EMAIL]);
  // Keep our photo-staging dir out of every diff/status the agent might commit.
  await appendFile(join(dir, ".git", "info", "exclude"), "\n.tmp/\n").catch(() => {});
  return guardLive(site, dir);
}

/** A sandbox may only push its own branch: going live is the publish step (a squashed PR + retire). On a hosted Sprite
 *  (spec 40) every push first re-checks that the running turns' senders can still push to the repo; only a 403 stops it. */
async function guardLive(site: Site, dir: string): Promise<string> {
  const hosted = !!process.env.AK_FEEDBACK_KEY;
  if (!site.sandboxOf && !hosted) return dir;
  const live = site.sandboxOf?.branch;
  const team = hosted
    ? `f=$(mktemp); code=$(curl -s --max-time 15 -o "$f" -w '%{http_code}' -X POST "http://127.0.0.1:${process.env.PORT ?? 8080}/sites/${site.id}/push-check" -H "x-ak-internal: $AK_INTERNAL_SECRET")\n` +
      `[ "$code" = 403 ] && { echo "Push refused: $(cat "$f")" >&2; rm -f "$f"; exit 1; }\nrm -f "$f"\n`
    : "";
  await mkdir(join(dir, ".git", "hooks"), { recursive: true });
  await writeFile(
    join(dir, ".git", "hooks", "pre-push"),
    `#!/bin/sh\n` +
      (live ? `while read -r _ _ ref _; do\n  [ "$ref" = "refs/heads/${live}" ] && { echo "A sandbox never pushes to ${live}. To go live, rebase onto origin/${live}, push ${site.branch}, and use the publish step (POST /sites/${site.id}/publish)." >&2; exit 1; }\ndone\n` : "") +
      team +
      `exit 0\n`,
    { mode: 0o755 },
  );
  return dir;
}

// ─── nightly cleanup ─────────────────────────────────────────────────────────
// The volume is 10 GB and a checkout never shrinks on its own. Two things go:
//  - a checkout with no job in IDLE_DAYS (its last fetch) is deleted outright;
//    ensureCheckout re-clones it on the next job (a one-off 10-30 s). Session
//    JSONLs live under ~/.claude, keyed by the path, so memory survives.
//  - syncCheckout's "ak-autosync" stashes older than IDLE_DAYS are dropped and
//    the repo gc'd. Daily cron sites piled up 100+ of them.
// `.tmp/` is never touched: it holds browser logins and repo clones jobs reuse.
const IDLE_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Last time a job synced this checkout (every sync fetches → FETCH_HEAD). */
export async function lastUsed(dir: string): Promise<number> {
  for (const f of [join(dir, ".git", "FETCH_HEAD"), join(dir, ".git")]) {
    const s = await stat(f).catch(() => null);
    if (s) return s.mtimeMs;
  }
  return Date.now();
}

/** One pass over every site. Skips a site whose lock is held (a job is running). */
export async function pruneCheckouts(sites: Site[], now = Date.now()): Promise<void> {
  const cutoff = now - IDLE_DAYS * DAY_MS;
  for (const site of sites) {
    const dir = checkoutPath(site.id);
    if (!existsSync(join(dir, ".git"))) continue;
    const release = tryAcquireSiteLock(site.id);
    if (!release) continue;
    try {
      if ((await lastUsed(dir)) < cutoff) {
        await rm(dir, { recursive: true, force: true });
        ensuring.delete(site.id); // else ensureCheckout returns the deleted dir
        console.log(`[prune] ${site.id}: idle ${IDLE_DAYS}+ days, checkout deleted (re-clones on next job)`);
        continue;
      }
      // Newest first, so dropping from the end never shifts an index still to visit.
      const stashes = (await git(dir, ["stash", "list", "--format=%gd %ct %gs"]).catch(() => ""))
        .split("\n")
        .filter((l) => l.includes("ak-autosync"))
        .map((l) => l.split(" "))
        .filter(([, ct]) => Number(ct) * 1000 < cutoff)
        .map(([ref]) => ref!)
        .reverse();
      for (const ref of stashes) await git(dir, ["stash", "drop", "--quiet", ref]);
      if (stashes.length) {
        await git(dir, ["gc", "--prune=now", "--quiet"]).catch(() => "");
        console.log(`[prune] ${site.id}: dropped ${stashes.length} old autosync stashes`);
      }
    } catch (e) {
      console.error(`[prune] ${site.id} failed`, scrubToken(e));
    } finally {
      release();
    }
  }
}

/** Prune at boot and daily. */
export function startCheckoutPruning(sites: Site[]): void {
  const run = () => void pruneCheckouts(sites).catch((e) => console.error("[prune] failed", e));
  run();
  setInterval(run, DAY_MS).unref();
}

/**
 * Reset a checkout to a clean copy of origin/<branch>. Re-applies the remote URL
 * first — GH_TOKEN is a long-lived fine-grained PAT read from env, and re-setting
 * origin at the start of every job means rotating it is just
 * `fly secrets set GH_TOKEN=…` (the next job picks up the new value). Then
 * fetches, hard-resets, and cleans everything EXCEPT our .tmp staging dir (staged
 * attachments for the in-flight job live there). Returns the post-sync HEAD sha
 * (preJobSha). MUST be called inside withSiteLock.
 */
export async function syncCheckout(site: Site): Promise<string> {
  const dir = await ensureCheckout(site);
  await git(dir, ["remote", "set-url", "origin", tokenizedRemote(site.repo)]);
  await git(dir, ["fetch", "origin", site.branch]);
  // Preserve, don't destroy. If a prior (e.g. interrupted) turn left uncommitted
  // work, stash it — recoverable via `git stash pop` — instead of the reset/clean
  // below blowing it away. .tmp is git-ignored, so status/stash never touch the
  // in-flight job's staged attachments. Best-effort: a stash failure just falls through
  // to the old hard-reset behaviour, never worse.
  const dirty = (await git(dir, ["status", "--porcelain"]).catch(() => "")).trim();
  if (dirty) {
    await git(dir, [
      "stash",
      "push",
      "--include-untracked",
      "-m",
      `ak-autosync ${new Date().toISOString()}`,
    ]).catch(() => {});
  }
  await git(dir, ["reset", "--hard", `origin/${site.branch}`]);
  await git(dir, ["clean", "-fd", "-e", ".tmp"]);
  const head = (await git(dir, ["rev-parse", "HEAD"])).trim();
  return head;
}

export interface GitSummary {
  changed: boolean; // HEAD moved vs the pre-job sha (the agent committed)
  pushed: boolean; // those commits reached origin/<branch>
  headSha: string;
  branch: string;
  dirty: boolean; // uncommitted changes left in the tree
  subject?: string; // HEAD's commit title, when HEAD moved
  files?: string[]; // paths the turn's commits touched (first 100), so the bar knows whether it can swap the page in place
}

/**
 * Describe what a turn did to the checkout. Called after the CLI exits, inside
 * the same site lock. `changed` = HEAD moved; `pushed` = there are no local
 * commits ahead of origin (i.e. everything the agent committed is on the
 * remote); `dirty` = uncommitted leftovers. `pushBranch` is the branch the agent
 * was told to push to — the deploy `site.branch` by default, or a review branch
 * (config.ts pushBranch, resolved in claude.ts). "Ahead of origin" and the
 * reported `branch` are measured against it so the reply names the right branch.
 */
export async function gitSummary(
  site: Site,
  preJobSha: string,
  pushBranch: string = site.branch,
): Promise<GitSummary> {
  const dir = checkoutPath(site.id);
  // Refresh the remote ref so "ahead of origin" reflects the agent's push.
  await git(dir, ["fetch", "origin", pushBranch]).catch(() => {});
  const headSha = (await git(dir, ["rev-parse", "HEAD"]).catch(() => preJobSha)).trim();
  const ahead = (
    await git(dir, ["rev-list", `origin/${pushBranch}..HEAD`]).catch(() => "")
  ).trim();
  const status = (await git(dir, ["status", "--porcelain"]).catch(() => "")).trim();
  // Ignore our own staging dir when judging "dirty".
  const dirtyLines = status.split("\n").filter((l) => l.trim() && !/\s\.tmp\//.test(l));
  const changed = headSha !== preJobSha;
  const subject = changed ? (await git(dir, ["log", "-1", "--format=%s"]).catch(() => "")).trim() : "";
  const files = changed ? (await git(dir, ["diff", "--name-only", preJobSha, headSha]).catch(() => "")).split("\n").filter(Boolean).slice(0, 100) : [];
  return {
    changed,
    ...(subject ? { subject } : {}),
    ...(files.length ? { files } : {}),
    pushed: ahead === "",
    headSha,
    branch: pushBranch,
    dirty: dirtyLines.length > 0,
  };
}

/**
 * Write one file in a site's checkout and push it to the site's deploy branch.
 * Call it with the site lock HELD (tryAcquireSiteLock) so it can never race an
 * agent job over the same working tree. `relPath` is a constant at every call
 * site — never user input — so there is no traversal surface here. An unchanged
 * file commits nothing and reports the sha it found.
 */
export async function commitFile(
  site: Site,
  relPath: string,
  content: string,
  message: string,
): Promise<{ headSha: string; changed: boolean }> {
  await syncCheckout(site);
  const dir = checkoutPath(site.id);
  const full = join(dir, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content);
  const dirty = (await git(dir, ["status", "--porcelain", "--", relPath])).trim();
  if (!dirty) {
    return { headSha: (await git(dir, ["rev-parse", "HEAD"])).trim(), changed: false };
  }
  await git(dir, ["add", "--", relPath]);
  await git(dir, ["commit", "-m", message, "--", relPath]);
  await git(dir, ["push", "origin", `HEAD:${site.branch}`]);
  return { headSha: (await git(dir, ["rev-parse", "HEAD"])).trim(), changed: true };
}

export interface CheckoutReset {
  headSha: string;
  branch: string;
  dirty: boolean;
}

/**
 * Restart action reset: discard every local checkout change and land exactly on
 * origin/<branch>. Unlike syncCheckout(), this intentionally does NOT stash
 * dirty work; Restart means "clean slate."
 */
export async function resetCheckoutToOrigin(site: Site): Promise<CheckoutReset> {
  const dir = await ensureCheckout(site);
  await git(dir, ["remote", "set-url", "origin", tokenizedRemote(site.repo)]);
  await git(dir, ["fetch", "origin", site.branch]);
  await git(dir, ["reset", "--hard", `origin/${site.branch}`]);
  await git(dir, ["clean", "-fdx", "-e", ".tmp/notes"]); // notes outlive a Restart
  const headSha = (await git(dir, ["rev-parse", "HEAD"])).trim();
  const status = (await git(dir, ["status", "--porcelain"]).catch(() => "")).trim();
  return { headSha, branch: site.branch, dirty: status.length > 0 };
}

/** Read a small pointer file inside a checkout's data area (best-effort). */
export async function readDataFile(relPath: string): Promise<string | null> {
  try {
    return (await readFile(join(DATA_DIR, relPath), "utf8")).trim() || null;
  } catch {
    return null;
  }
}

/** Write a small state file under DATA_DIR atomically (tmp + rename) — the CLI
 *  child may be reading the same file. Creates parent dirs as needed. */
export async function writeDataFile(relPath: string, content: string): Promise<void> {
  const path = join(DATA_DIR, relPath);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, content, "utf8");
  await rename(tmp, path);
}

/** Create `branch` on origin at the head of the site's deploy branch (a sandbox's
 *  start point). Refs only — the site's working tree is never touched, so it is
 *  safe while a job holds the site lock. */
export async function createRemoteBranch(site: Site, branch: string): Promise<void> {
  const dir = await ensureCheckout(site);
  await git(dir, ["remote", "set-url", "origin", tokenizedRemote(site.repo)]);
  await git(dir, ["fetch", "origin", site.branch]);
  await git(dir, ["push", "origin", `origin/${site.branch}:refs/heads/${branch}`]);
}

/** Delete a checkout (a published sandbox's). Call with the site lock held. */
export async function removeCheckout(siteId: string): Promise<void> {
  await rm(checkoutPath(siteId), { recursive: true, force: true });
  ensuring.delete(siteId);
}
