/**
 * Spec 37: values the agent hands to a user without printing them. The agent pipes one
 * into POST /sites/:id/secrets/out; the bar's `reveal NAME` card fetches it only on tap.
 * Kept AES-GCM sealed on the volume (like mcpauth.ts), 24 h unless `keep`.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./checkouts.js";

const STATE = join(DATA_DIR, "agent-keyboard");
const FILE = join(STATE, "secrets-out.enc");
const KEY = createHash("sha256").update("ak-secrets-out\0" + (process.env.AK_INTERNAL_SECRET ?? "")).digest();
const DAY = 86_400_000;
export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

type Out = { v: string; for?: string; exp: number | null };
type Store = Record<string, Record<string, Out>>; // site → name → value

function load(): Store {
  if (!existsSync(FILE)) return {};
  try {
    const b = readFileSync(FILE);
    const d = createDecipheriv("aes-256-gcm", KEY, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    const s = JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8")) as Store;
    for (const site of Object.values(s)) for (const [n, o] of Object.entries(site)) if (o.exp && o.exp < Date.now()) delete site[n];
    return s;
  } catch (e) {
    console.error("[secrets] can't read the store:", (e as Error).message);
    return {};
  }
}
function save(s: Store): void {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", KEY, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(s)), c.final()]);
  mkdirSync(STATE, { recursive: true });
  writeFileSync(FILE + ".tmp", Buffer.concat([iv, c.getAuthTag(), ct]), { mode: 0o600 });
  renameSync(FILE + ".tmp", FILE);
}

export function putOut(site: string, name: string, v: string, forEmail: string | undefined, keep: boolean): void {
  const s = load();
  (s[site] ??= {})[name] = { v, for: forEmail, exp: keep ? null : Date.now() + DAY };
  save(s);
}
export function getOut(site: string, name: string): Out | undefined {
  return load()[site]?.[name];
}
export function delOut(site: string, name: string): boolean {
  const s = load();
  if (!s[site]?.[name]) return false;
  delete s[site][name];
  save(s);
  return true;
}
/** Names, last 4 and expiry only (for the cards and the Keys list). */
export function listOut(site: string): { name: string; last4: string; expiresAt: number | null; for?: string }[] {
  return Object.entries(load()[site] ?? {}).map(([name, o]) => ({ name, last4: o.v.slice(-4), expiresAt: o.exp, for: o.for }));
}
