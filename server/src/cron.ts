// Jobs cron — fires scheduled prompt cycles; JOBS_CRONS can define several.
// Without JOBS_CRONS, the legacy job-hunt cycle runs daily at a FIXED wall-clock time.
//
// Two earlier designs failed and both lessons are baked in here:
//   1. setInterval(24h) started at boot — a single Fly restart reset the
//      countdown and silently skipped a day (observed 2026-08-15).
//   2. "24h after the last run" — no restart bug, but the run time drifted
//      later every day.
// So: resolve today's target instant in a named timezone (DST-aware), persist
// the last run on the DATA VOLUME, check every few minutes, and fire when today's
// target has passed and we have not run since it — which also catches up a run
// missed while the machine was down.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import { DATA_DIR } from "./checkouts.js";
import { loadHarness } from "./harness.js";
import { busy, listActive } from "./jobs.js";
import { siteMembers } from "./auth.js";
import { SITES } from "./sites.js";

const TICK_MS = 5 * 60_000;
const BOOT_GRACE_MS = 2 * 60_000;
// How overdue a DAILY slot may get while the site is busy before we fire anyway.
// It used to be a full day, so one long catch-up run silently cost that phase a
// whole day (owner decision 2026-09-09: two hours).
const DAILY_OVERDUE_MS = 2 * 3_600_000;
const SECRET = process.env.AK_INTERNAL_SECRET ?? "";
const PORT = Number(process.env.PORT ?? 8080);

const startedAt = Date.now();

interface CronJob {
  id: string;
  site: string;
  prompt: string;
  hour: number;
  tz: string;
  everyHours?: number;
  state: string;
  page: string;
  /** Clear the context (fresh session, empty history) right before each run. */
  fresh: boolean;
}

interface Clock { year: number; month: number; day: number; hour: number; minute: number; second: number }

function legacyCronJob(): CronJob {
  const target = Number(process.env.JOBS_CRON_TARGET ?? 10);
  const prompt =
    `[scheduled] Run one job-hunt cycle. DAILY TARGET: ${target} applications submitted and verified via ` +
    `cloud/confirmations.py per America/New_York calendar day, counted across ALL runs that day — not per run. ` +
    `First: \`node cloud/ledger.mjs list --status submitted --json\` and count today's appliedOn; if today already ` +
    `has ${target}, do housekeeping only (triage-queue, Gmail cleanup, stamp) and stop. Otherwise apply only up to ` +
    `the remainder. Open CLOUD_WORKER.md at the root of this checkout and follow it end to end; drain the ledger ` +
    `queue (workable rows) before discovering anything new. Every submit runs headed under Xvfb ` +
    `(xvfb-run -a env PLAYWRIGHT_BROWSERS_PATH=/data/pw-browsers APPLY_HEADED=1 …). Pace ~3 per ATS ` +
    `vendor per hour and switch vendors on the first spam refusal. Commit and push after every submit. ` +
    `Reply with: submitted today N/${target}, which ATS each, and anything that blocked you.`;

  return {
    id: "cron",
    site: process.env.JOBS_CRON_SITE ?? "cv-jobs",
    prompt,
    hour: Number(process.env.JOBS_CRON_HOUR ?? 11),
    tz: process.env.JOBS_CRON_TZ ?? "America/New_York",
    state: process.env.JOBS_CRON_STATE ?? "/data/agent-keyboard/jobs-cron.json",
    page: "/jobs",
    fresh: true,
  };
}

function invalidCronJobs(location: string, detail: string): CronJob[] {
  console.error(`[jobs-cron] invalid JOBS_CRONS ${location}: ${detail}; using legacy schedule`);
  return [legacyCronJob()];
}

export function loadCronJobs(): CronJob[] {
  const source = process.env.JOBS_CRONS;
  if (!source?.trim()) return [legacyCronJob()];

  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (err) {
    return invalidCronJobs("at root", `malformed JSON (${String(err)})`);
  }
  if (!Array.isArray(parsed)) return invalidCronJobs("at root", "expected an array");

  const jobs: CronJob[] = [];
  for (const [index, raw] of parsed.entries()) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return invalidCronJobs(`at index ${index}`, "expected an object");
    }
    const entry = raw as Record<string, unknown>;

    if (entry.disabled !== undefined && typeof entry.disabled !== "boolean") {
      return invalidCronJobs(`at index ${index}, field disabled`, "expected a boolean");
    }
    if (entry.disabled === true) continue;
    if (entry.fresh !== undefined && typeof entry.fresh !== "boolean") {
      return invalidCronJobs(`at index ${index}, field fresh`, "expected a boolean");
    }

    if (typeof entry.site !== "string" || !/^[a-z0-9][a-z0-9-]*$/i.test(entry.site)) {
      return invalidCronJobs(`at index ${index}, field site`, "expected a non-empty slug");
    }
    if (typeof entry.prompt !== "string" || !entry.prompt.trim()) {
      return invalidCronJobs(`at index ${index}, field prompt`, "expected a non-empty string");
    }

    const hour = entry.hour === undefined ? 11 : entry.hour;
    if (typeof hour !== "number" || !Number.isInteger(hour) || hour < 0 || hour > 23) {
      return invalidCronJobs(`at index ${index}, field hour`, "expected an integer from 0 through 23");
    }

    const everyHours = entry.everyHours;
    if (everyHours !== undefined &&
        (typeof everyHours !== "number" || !Number.isFinite(everyHours) || everyHours <= 0)) {
      return invalidCronJobs(`at index ${index}, field everyHours`, "expected a finite number greater than 0");
    }

    const tz = entry.tz === undefined ? "America/New_York" : entry.tz;
    if (typeof tz !== "string" || !tz.trim()) {
      return invalidCronJobs(`at index ${index}, field tz`, "expected a non-empty string");
    }
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz }).format();
    } catch {
      return invalidCronJobs(`at index ${index}, field tz`, "expected a valid time zone");
    }

    const state = entry.state === undefined ? `/data/agent-keyboard/cron-${entry.site}.json` : entry.state;
    if (typeof state !== "string" || !state.trim()) {
      return invalidCronJobs(`at index ${index}, field state`, "expected a non-empty string");
    }

    const page = entry.page === undefined ? "/" : entry.page;
    if (typeof page !== "string" || !page.startsWith("/")) {
      return invalidCronJobs(`at index ${index}, field page`, "expected a non-empty string starting with '/'");
    }

    jobs.push({
      id: "cron",
      site: entry.site,
      prompt: entry.prompt,
      hour,
      tz,
      ...(everyHours === undefined ? {} : { everyHours }),
      state,
      page,
      fresh: entry.fresh === true,
    });
  }
  return jobs;
}

// ─── per-site knob crons ──────────────────────────────────────────────────
// Beyond JOBS_CRONS (fixed at boot), each site's agent can set its own
// schedule via the `cron` knob in its settings.json (harness.ts validates it).
// Re-read every tick — cheap (SITES is a handful of sites) — so a site can
// edit its own settings.json and see it apply within one tick, no restart.
const CRON_STATE_ROOT = join(DATA_DIR, "agent-keyboard");
const knobLogCache = new Map<string, string>(); // site -> last-logged descriptor, so `fly logs` only sees changes

/** Enabled CronJobs per site with a cron knob. An empty array means every
 *  entry is paused; the site key still exists so the knob overrides env. */
async function loadKnobJobs(): Promise<Map<string, CronJob[]>> {
  const map = new Map<string, CronJob[]>();
  for (const site of SITES) {
    try {
      const cronSetting = (await loadHarness(site.id)).settings.cron;
      if (!cronSetting) {
        knobLogCache.delete(site.id); // let a later re-add log as "seen" again
        continue;
      }
      const crons = Array.isArray(cronSetting) ? cronSetting : [cronSetting];
      const desc = crons.map((cron) =>
        cron.disabled
          ? `${cron.id} disabled`
          : cron.everyHours !== undefined
            ? `${cron.id} every ${cron.everyHours}h`
            : `${cron.id} daily ${String(cron.hour).padStart(2, "0")}:00 ${cron.tz} (next ${new Date(nextSlot(cron)).toISOString()})`,
      ).join(" · ");
      if (knobLogCache.get(site.id) !== desc) {
        knobLogCache.set(site.id, desc);
        console.log(`[jobs-cron] knob cron for ${site.id}: ${desc}`);
      }
      map.set(site.id, crons.flatMap((cron) => {
        if (cron.disabled) return [];
        const legacyState = !Array.isArray(cronSetting) && cron.id === "cron";
        return [{
          id: cron.id,
          site: site.id,
          prompt: cron.prompt,
          hour: cron.hour,
          tz: cron.tz,
          ...(cron.everyHours === undefined ? {} : { everyHours: cron.everyHours }),
          state: join(CRON_STATE_ROOT, legacyState ? `cron-${site.id}.json` : `cron-${site.id}-${cron.id}.json`),
          page: cron.page,
          fresh: cron.fresh,
        }];
      }));
    } catch (err) {
      // A bad knob on one site must never take down another site's jobs.
      console.error(`[jobs-cron] failed to load cron knob for site ${site.id}`, String(err));
    }
  }
  return map;
}

/** env jobs (JOBS_CRONS, fixed at boot) + per-site knob jobs (re-read every
 *  tick); a site with a knob entry — even a paused one — overrides its env entry. */
export async function effectiveJobs(envJobs: CronJob[]): Promise<CronJob[]> {
  const knobs = await loadKnobJobs();
  const jobs = envJobs.filter((j) => !knobs.has(j.site));
  for (const siteJobs of knobs.values()) jobs.push(...siteJobs);
  return jobs;
}

/** The next instant a daily entry fires: today's slot if it is still ahead,
 *  otherwise tomorrow's. Logged with the knob so "did it skip?" is answerable
 *  from `fly logs` without doing timezone arithmetic in your head. */
function nextSlot(cron: Pick<CronJob, "hour" | "tz">): number {
  const today = scheduledInstant(cron);
  return Date.now() < today ? today : scheduledInstant(cron, 1);
}

/** Calendar/clock parts of an instant as seen in a named timezone. */
function partsIn(instant: Date, tz: string): Clock {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const m = new Map<string, number>(
    dtf.formatToParts(instant).filter((p) => p.type !== "literal").map((p) => [String(p.type), Number(p.value)]),
  );
  const g = (k: string): number => m.get(k) ?? 0;
  return { year: g("year"), month: g("month"), day: g("day"), hour: g("hour"), minute: g("minute"), second: g("second") };
}

/** TZ offset (ms) at a given instant — positive east of UTC. */
function offsetMs(instant: Date, tz: string): number {
  const p = partsIn(instant, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) - instant.getTime();
}

/** UTC instant of the job's local hour, on the TZ calendar day `dayShift` days from now. */
function scheduledInstant(job: Pick<CronJob, "hour" | "tz">, dayShift = 0): number {
  const p = partsIn(new Date(Date.now() + dayShift * 86_400_000), job.tz);
  const naive = Date.UTC(p.year, p.month - 1, p.day, job.hour, 0, 0);
  // Two passes settles the DST edge cases (the offset depends on the instant).
  let utc = naive - offsetMs(new Date(naive), job.tz);
  utc = naive - offsetMs(new Date(utc), job.tz);
  return utc;
}

async function readLastRun(state: string): Promise<number> {
  try {
    const at = Date.parse(JSON.parse(await readFile(state, "utf8"))?.lastRunAt ?? "");
    return Number.isFinite(at) ? at : 0;
  } catch {
    return 0;
  }
}

async function writeLastRun(state: string, when: number): Promise<void> {
  try {
    await mkdir(dirname(state), { recursive: true });
    await writeFile(state, `${JSON.stringify({ lastRunAt: new Date(when).toISOString() }, null, 1)}\n`);
  } catch (err) {
    console.error(`[jobs-cron] could not persist state for ${state}`, String(err));
  }
}

async function fire(job: CronJob): Promise<boolean> {
  const res = await fetch(`http://127.0.0.1:${PORT}/sites/${job.site}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-ak-internal": SECRET },
    body: JSON.stringify({ text: job.prompt, page: job.page, cron: true, freshCron: job.fresh }),
  });
  await res.body?.cancel(); // durable job — don't hold the SSE stream open
  if (!res.ok) {
    console.error(`[jobs-cron] enqueue failed for ${job.site}/${job.id}: ${res.status} ${res.statusText}`);
    return false;
  }
  return true;
}

async function tick(job: CronJob, now0 = false): Promise<void> {
  try {
    if (!SECRET) return;
    const now = Date.now();
    if (!now0 && now - startedAt < BOOT_GRACE_MS) return;

    let dueAt: number;
    let last: number;
    let intervalMs: number | undefined;

    if (job.everyHours === undefined) {
      dueAt = scheduledInstant(job);
      if (now < dueAt) return;                    // today's slot hasn't arrived
      last = await readLastRun(job.state);
      if (last >= dueAt) return;                  // already ran for today's slot
    } else {
      intervalMs = job.everyHours * 3_600_000;
      last = await readLastRun(job.state);
      dueAt = last === 0 ? now : last + intervalMs;
      if (now - last < intervalMs) return;
    }

    // Never stack cycles — but an active job must not silence the schedule for
    // long: a daily slot waits at most DAILY_OVERDUE_MS, an interval one two
    // intervals, and then fires regardless of what else the site is doing.
    if (listActive(job.site).some((active) => active.status === "queued" || active.status === "running")) {
      const overdueLimit = intervalMs === undefined ? DAILY_OVERDUE_MS : 2 * intervalMs;
      if (now - dueAt < overdueLimit) return;
      console.warn(
        intervalMs === undefined
          ? `[jobs-cron] ${job.site}/${job.id} is still active but is over two hours overdue — firing anyway`
          : `[jobs-cron] ${job.site}/${job.id} is still active but is over two intervals overdue — firing anyway`,
      );
    }

    console.log(
      intervalMs === undefined
        ? `[jobs-cron] firing ${job.site}/${job.id} for the ${String(job.hour).padStart(2, "0")}:00 ${job.tz} slot ` +
          `(${new Date(dueAt).toISOString()}); last run ${last ? new Date(last).toISOString() : "never"}`
        : `[jobs-cron] firing ${job.site}/${job.id} on its ${job.everyHours}h interval; ` +
          `last run ${last ? new Date(last).toISOString() : "never"}`,
    );
    const stampedAt = Date.now();
    await writeLastRun(job.state, stampedAt);      // stamp first so a crash can't retry-loop
    try {
      if (!(await fire(job))) await writeLastRun(job.state, last);
    } catch (err) {
      await writeLastRun(job.state, last);
      throw err;
    }
  } catch (err) {
    console.error(`[jobs-cron] tick error for ${job.site}/${job.id}`, String(err));
  }
}

/** One pass over every due job. Exported for src/dev/cron-boot-check.ts, which
 *  drives it against a fake clock to prove a restart never skips a slot. */
export async function tickAll(jobs: CronJob[], now = false): Promise<void> {
  const bySite = new Map<string, CronJob[]>();
  for (const job of jobs) {
    const siteJobs = bySite.get(job.site) ?? [];
    siteJobs.push(job);
    bySite.set(job.site, siteJobs);
  }
  await Promise.all([...bySite.values()].map(async (siteJobs) => {
    for (const job of siteJobs) await tick(job, now);
  }));
}

/** Spec 30: a hosted Sprite sleeps when idle and its timer with it, so every cycle it tells the
 *  control plane when its next slot is due; the control plane wakes it then. The Agent Keyboard server
 *  itself (IDLE_STOP_MINUTES) does the same with its feedback inbox secret, so a new or changed
 *  schedule reaches the control plane within a cycle. */
async function reportWake(jobs: CronJob[]): Promise<void> {
  if (!(process.env.AK_FEEDBACK_KEY || process.env.AK_FEEDBACK_INBOX_SECRET)) return;
  const dues = await Promise.all(jobs.map(async (job) => {
    const last = await readLastRun(job.state);
    if (job.everyHours !== undefined) return last === 0 ? Date.now() : last + job.everyHours * 3_600_000;
    const today = scheduledInstant(job);
    return last >= today ? scheduledInstant(job, 1) : today;
  }));
  await postWake(dues.length ? Math.min(...dues) : null);
}

/** A hosted Sprite pauses once no HTTP request is open, even under a running turn (fb_f8d7014544b9). Every job submit
 *  (and a last viewer leaving, as a backup) asks for a wake now: the control plane starts a watcher session that keeps
 *  the Sprite up while POST /wake says busy (spec 39). Asking only once the viewer left was too late: it froze first. */
/** Ask the control plane to keep a hosted Sprite up (spec 39); awaitable, never throws. */
export async function wakeForJob(): Promise<void> {
  if (!process.env.AK_FEEDBACK_KEY) return;
  const expired = await postWake(Date.now());
  if (expired !== undefined) flyExpired = expired;
}
/** Fly rejects the owner's sign-in, so the control plane can't keep this Sprite up; the bar says so. As of the last wake. */
export let flyExpired = false;

async function postWake(at: number | null): Promise<boolean | undefined> {
  const key = process.env.AK_FEEDBACK_KEY || process.env.AK_FEEDBACK_INBOX_SECRET;
  const res = await fetch(process.env.AK_WAKE_URL || "https://agent-keyboard-cloud.fly.dev/cloud/wake-at", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-ak-feedback": key! },
    // halo (not a Sprite) also hands over its members, so the control plane's MCP lists halo to them only.
    body: JSON.stringify({ at: at === null ? null : new Date(at).toISOString(), ...(!process.env.AK_FEEDBACK_KEY && { members: await siteMembers("halo") }) }),
    signal: AbortSignal.timeout(20_000),
  }).catch((err: Error) => ({ ok: false, status: err.message, json: async () => null }));
  if (!res.ok) return void console.error(`[jobs-cron] wake-at report failed: ${res.status}`);
  return ((await res.json().catch(() => null)) as { flyExpired?: boolean } | null)?.flyExpired;
}

let runCycle = async (_now = false): Promise<void> => {};
/** The control plane's watcher on a woken Sprite (spec 39): POST runs a due slot now (no boot grace, a slot's
 *  last run still stops a double fire); both say whether a turn is queued or running. */
export async function wakeCheck(run: boolean): Promise<{ busy: boolean }> {
  if (run) await runCycle(true);
  return { busy: busy() };
}

export function startJobsCron(): void {
  if (!SECRET) {
    console.warn("[jobs-cron] AK_INTERNAL_SECRET unset — cron disabled");
    return;
  }

  // The legacy default targets cv-jobs; a server without that site must not fire it.
  const envJobs = loadCronJobs().filter((j) => SITES.some((s) => s.id === j.site));
  if (envJobs.length === 0) {
    console.log("[jobs-cron] no enabled JOBS_CRONS schedules — per-site cron knobs are still checked every tick");
  }

  for (const job of envJobs) {
    if (job.everyHours === undefined) {
      const today = scheduledInstant(job);
      const next = Date.now() < today ? today : scheduledInstant(job, 1);
      console.log(
        `[jobs-cron] armed — job ${job.site}/${job.id}; daily at ${String(job.hour).padStart(2, "0")}:00 ${job.tz}; ` +
        `next slot ${new Date(next).toISOString()}; state at ${job.state}`,
      );
    } else {
      console.log(
        `[jobs-cron] armed — job ${job.site}/${job.id}; every ${job.everyHours} hours; state at ${job.state}`,
      );
    }
  }

  // Per-site knob crons can appear, change, or disappear between ticks, so the
  // effective job list is recomputed fresh every cycle (env jobs are static).
  // One cycle at a time: a Sprite thawing with its timer and a watcher's POST /wake both due ran three passes in the
  // same millisecond, each read the slot as not yet run before any stamped it, and fired it three times (minmax.page).
  let cycle = Promise.resolve();
  runCycle = (now = false) =>
    (cycle = cycle.then(() => effectiveJobs(envJobs))
      .then(async (jobs) => { await tickAll(jobs, now); await reportWake(jobs); })
      .catch((err) => console.error("[jobs-cron] cycle error", String(err))));
  void runCycle();
  const timer = setInterval(() => void runCycle(), TICK_MS);
  timer.unref?.();
}
