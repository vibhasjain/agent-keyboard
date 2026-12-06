// Supabase session verification. The widget sends the user's Supabase access
// token as a Bearer; we verify it by asking Supabase who it belongs to, then
// require it to be on the allow-list (the agent has write access to real repos,
// so the gate is deliberately strict: allow-listed accounts only, no public
// signups, no multi-tenancy).
// Read-only viewers may instead use a Google ID token from a configured client:
// hypertrack.io Workspace accounts (optionally site-scoped), env allow-listed
// personal accounts, or runtime-provisioned accounts (with their saved scope).
//
// The allowed identities come from env: ALLOWED_EMAIL — one email, or a
// comma-separated few (a client, a partner) — matched case-insensitively, and
// an optional ALLOWED_USER_ID pin (one or more Supabase UUIDs, checked only if
// set — it pins Supabase identities; Google viewers are identified by email only). A 60s in-memory cache keeps us from hitting Supabase on every SSE
// re-attach / poll.
//
// Emails provisioned at runtime (the provision-user skill: "invite
// esther@example.com") land in /data/agent-keyboard/allowed-emails.json — the
// gate accepts the union of the env list and that file. NOTE: if
// ALLOWED_USER_ID is set, it still pins auth to those ids and provisioned
// users are rejected — unset it to use runtime provisioning.

import type { Request, Response, NextFunction } from "express";
import { createHash, createHmac, createPublicKey, randomBytes, createVerify, timingSafeEqual, type JsonWebKey } from "node:crypto";
import { readDataFile, writeDataFile } from "./checkouts.js";
import { parentId } from "./sandboxes.js";

const SUPABASE_URL = process.env.SUPABASE_URL ?? "";
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY ?? "";

// Extra Supabase projects whose sessions we also accept — a provisioned user's
// OWN site login (e.g. Esther's estherfell.com project) so her site's Google
// sign-in doubles as her Agent Keyboard viewer session. JSON array of
// {url, anon}. Identities from these projects must be runtime-provisioned
// (allowed-emails.json) — never an ALLOWED_EMAIL owner — so a foreign project
// can't mint an owner identity. ponytail: env JSON, no per-site mapping.
interface SupabaseProject { url: string; anon: string; external: boolean }
function viewerProjects(): SupabaseProject[] {
  const raw = process.env.VIEWER_SUPABASE_PROJECTS ?? "";
  if (!raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error("not an array");
    return parsed
      .filter((p): p is { url: string; anon: string } => !!p && typeof p.url === "string" && typeof p.anon === "string")
      .map((p) => ({ url: p.url, anon: p.anon, external: true }));
  } catch (err) {
    console.error("[auth] VIEWER_SUPABASE_PROJECTS ignored — invalid JSON array of {url, anon}:", String(err));
    return [];
  }
}
const SUPABASE_PROJECTS: SupabaseProject[] = [
  { url: SUPABASE_URL, anon: SUPABASE_ANON_KEY, external: false },
  ...viewerProjects(),
];
const AK_INTERNAL_SECRET = process.env.AK_INTERNAL_SECRET ?? "";
const AK_RELAY_SECRET = process.env.AK_RELAY_SECRET ?? "";
const SESSION_SECRET = process.env.SESSION_SECRET ?? "";
const GOOGLE_HD = "hypertrack.io";
const GOOGLE_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
function isInternalSecret(got: string): boolean {
  const a = Buffer.from(got);
  const b = Buffer.from(AK_INTERNAL_SECRET);
  return a.length === b.length && timingSafeEqual(a, b);
}
function isRelaySecret(got: string): boolean {
  const a = Buffer.from(got);
  const b = Buffer.from(AK_RELAY_SECRET);
  return a.length === b.length && timingSafeEqual(a, b);
}
// `trust proxy` is never enabled (see index.ts), so req.ip is the real socket
// peer and cannot be spoofed via X-Forwarded-For. Undefined/empty fails closed.
function isLoopback(req: Request): boolean {
  const ip = req.ip ?? req.socket.remoteAddress ?? "";
  return ip === "::1" || ip.startsWith("127.") || ip.startsWith("::ffff:127.");
}
const csv = (v: string | undefined): Set<string> =>
  new Set(
    (v ?? "")
      .toLowerCase()
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
const ALLOWED_EMAILS = csv(process.env.ALLOWED_EMAIL);
/** True for an env-listed owner (ALLOWED_EMAIL). */
export const isOwnerEmail = (email: string): boolean => ALLOWED_EMAILS.has(email.toLowerCase());
const ALLOWED_USER_IDS = csv(process.env.ALLOWED_USER_ID);
// Case-preserving: client ids and site ids are compared exactly (csv() lower-cases
// for email matching, which would silently mis-match a mixed-case site id).
const csvExact = (v: string | undefined): Set<string> =>
  new Set((v ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const GOOGLE_CLIENT_IDS = csvExact(process.env.GOOGLE_OAUTH_CLIENT_ID);
const GOOGLE_HD_SITES = csvExact(process.env.GOOGLE_HD_SITES);

// A provisioned entry may carry a scope: which site ids the user may operate
// on, and (optionally) a repo path prefix their change requests are confined
// to. Env-listed owners (ALLOWED_EMAIL) are never scoped. `null` scope = full
// access (a plain string entry).
export interface UserScope {
  sites: string[];
  pathPrefix?: string;
  /** Per-site path prefix (siteId → prefix); wins over pathPrefix on that site. */
  paths?: Record<string, string>;
}

/** Parse allowed-emails.json content: entries are "email" strings (full access)
 *  or {email, sites, pathPrefix?, paths?} objects (scoped). Malformed entries are
 *  skipped — a typo must never widen access. Exported for the dev check. */
export function parseAllowedList(raw: string): Map<string, UserScope | null> {
  const out = new Map<string, UserScope | null>();
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) return out;
  for (const entry of parsed) {
    if (typeof entry === "string") {
      out.set(entry.toLowerCase().trim(), null);
    } else if (entry && typeof entry === "object" && typeof entry.email === "string") {
      const sites = Array.isArray(entry.sites) ? entry.sites.map(String).filter(Boolean) : [];
      if (!sites.length) continue; // a scoped entry with no sites grants nothing
      const pathPrefix = typeof entry.pathPrefix === "string" && entry.pathPrefix ? entry.pathPrefix : undefined;
      // paths: keep only non-empty string prefixes for sites the entry grants.
      const paths: Record<string, string> = {};
      if (entry.paths && typeof entry.paths === "object" && !Array.isArray(entry.paths)) {
        for (const [site, p] of Object.entries(entry.paths)) {
          if (sites.includes(site) && typeof p === "string" && p) paths[site] = p;
        }
      }
      out.set(entry.email.toLowerCase().trim(), {
        sites,
        pathPrefix,
        ...(Object.keys(paths).length ? { paths } : {}),
      });
    }
  }
  return out;
}

/** The server-authored path constraint appended to every prompt and follow-up
 *  from a path-scoped user on this site (its per-site path, else the global
 *  pathPrefix). It rides the user turn because Claude sessions are shared per
 *  site/page — the session-level scope note can't be per-user. */
export function pathScopeNote(user: AuthedUser | undefined, siteId: string): string {
  const p = user?.scope?.paths?.[siteId] ?? user?.scope?.pathPrefix;
  if (!p) return "";
  return (
    `\n\n[Server note — sent by ${user!.email}, a restricted user: for this request you may only create, modify, or delete files under "${p}" in this repo (committing and pushing as usual). ` +
    `If the request would require touching anything outside that path, make no change and reply that this user's access is limited to ${p}.]`
  );
}

// Runtime-provisioned emails (allowed-emails.json on the volume), cached
// briefly so the auth hot path doesn't stat the disk per request.
const LIST_TTL_MS = 10_000;
let listCache: { entries: Map<string, UserScope | null>; review: Set<string>; at: number } = { entries: new Map(), review: new Set(), at: 0 };
async function loadList(): Promise<typeof listCache> {
  const now = Date.now();
  if (now - listCache.at < LIST_TTL_MS) return listCache;
  let entries = new Map<string, UserScope | null>();
  const review = new Set<string>();
  try {
    const raw = await readDataFile("agent-keyboard/allowed-emails.json");
    if (raw) {
      entries = parseAllowedList(raw);
      for (const e of JSON.parse(raw)) if (e?.review === true && typeof e.email === "string") review.add(e.email.toLowerCase().trim());
    }
  } catch {
    /* unreadable list = nobody extra */
  }
  listCache = { entries, review, at: now };
  return listCache;
}
async function provisionedEntries(): Promise<Map<string, UserScope | null>> {
  return (await loadList()).entries;
}

/** A teammate whose changes need review (spec 40 M4, set per teammate by a hosted site's owner). Owners never do. */
export async function needsReview(email?: string): Promise<boolean> {
  return !!email && !isOwnerEmail(email) && (await loadList()).review.has(email.toLowerCase().trim());
}

/** The per-turn note for a sender who needs review: build in a sandbox, never push live (rides the user turn like pathScopeNote). */
export async function reviewNote(email: string | undefined, sandboxes: boolean): Promise<string> {
  if (!(await needsReview(email))) return "";
  return sandboxes
    ? `\n\n[Server note — sent by ${email}, whose changes need review: build this request in a sandbox without asking (even a small change), and never commit or push to the live branch here. In that sandbox they can't publish: the owner or a teammate who doesn't need review does.]`
    : `\n\n[Server note — sent by ${email}, whose changes need review, but this site has no sandboxes: make no commit or push, and reply that the site owner has to turn review off for them, or make the change themselves.]`;
}

/** Allowed → the user's scope (null = unrestricted); not allowed → undefined. */
async function allowedScope(email: string): Promise<UserScope | null | undefined> {
  const e = email.toLowerCase();
  if (ALLOWED_EMAILS.has(e)) return null;
  const entries = await provisionedEntries();
  return entries.has(e) ? entries.get(e) : undefined;
}

/** Every email that may use this site (env owners + provisioned, scoped or not). */
export async function siteMembers(siteId: string): Promise<string[]> {
  const out = new Set(ALLOWED_EMAILS);
  for (const [email, scope] of await provisionedEntries()) if (!scope || scope.sites.includes(siteId)) out.add(email);
  return [...out];
}

/** True when this user may operate on the given site (unscoped users always may). */
export function allowsSite(user: AuthedUser, siteId: string): boolean {
  return !user.scope || user.scope.sites.includes(parentId(siteId)); // a sandbox follows its site
}

/** 403 + true when the caller is a scoped user and this site isn't theirs. */
export function denySite(req: Request, res: Response, siteId: string): boolean {
  const user = (req as Request & { user?: AuthedUser }).user;
  if (user && !allowsSite(user, siteId)) {
    res.status(403).json({ error: "not authorized for this site" });
    return true;
  }
  return false;
}

const CACHE_TTL_MS = 60_000;
// Cap the verification cache so a flood of unique tokens from an unauthenticated
// caller can't grow it without bound; once full, entries evict FIFO (the Map
// preserves insertion order). A no-token request never reaches here — it's a
// bare 401 in requireOwner — so this only bounds token-bearing traffic.
const CACHE_MAX = 500;
// A Supabase access token is a JWT: three non-empty base64url segments. Anything
// else is rejected locally, without spending an outbound /auth/v1/user call — so
// a garbage token is as cheap to reject as no token at all.
const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export interface AuthedUser {
  id: string;
  email: string;
  // Present for verified Workspace viewers; personal Google viewers omit it.
  hd?: string;
  // Present for scoped provisioned users or site-confined Workspace viewers.
  scope?: UserScope;
  /** Set when the caller authenticated with a long-lived agent key (its label). */
  agentKey?: string;
}

interface CacheEntry {
  user: AuthedUser | null; // null = a verified-invalid token (also cached, briefly)
  at: number;
}
interface GoogleCacheEntry extends CacheEntry {
  expiresAt: number;
}
const cache = new Map<string, CacheEntry>();
const googleCache = new Map<string, GoogleCacheEntry>();

const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_JWKS_DEFAULT_TTL_MS = 60 * 60_000;
const GOOGLE_JWKS_REFETCH_MS = 60_000;
let googleKeys = new Map<string, JsonWebKey>();
let googleKeysExpiresAt = 0;
let googleKeysFetchedAt = 0;
let googleKeysFetch: Promise<void> | null = null;

function bearer(req: Request): string {
  const h = req.header("Authorization") ?? "";
  return h.replace(/^Bearer\s+/i, "").trim();
}

/**
 * Verify a Supabase token. Three outcomes, deliberately distinguished:
 * - user:    /auth/v1/user confirmed the token and the identity is allowed.
 * - invalid: Supabase answered definitively (401/403 — bad, expired, or
 *            revoked-session token). Cached briefly per token.
 * - unavailable: the verifier itself could not answer (network error or
 *            Supabase 5xx). NEVER cached and NEVER reported to the caller as
 *            401 — clients treat any 401 as "session dead" and sign the user
 *            out, so a transient verifier blip would nuke a healthy session.
 *            Callers answer 503 instead so the client retries.
 */
export type VerifyOutcome =
  | { kind: "user"; user: AuthedUser }
  | { kind: "invalid" }
  | { kind: "unavailable" };

async function verify(token: string): Promise<VerifyOutcome> {
  if (!JWT_RE.test(token)) return { kind: "invalid" }; // not a JWT — reject before any I/O or caching
  const now = Date.now();
  const hit = cache.get(token);
  if (hit && now - hit.at < CACHE_TTL_MS) {
    return hit.user ? { kind: "user", user: hit.user } : { kind: "invalid" };
  }

  let user: AuthedUser | null = null;
  let unavailable = false;
  // A token belongs to exactly one project: the first /auth/v1/user that
  // answers 200 decides; the rest are never asked.
  for (const project of SUPABASE_PROJECTS) {
    let res: globalThis.Response;
    try {
      res = await fetch(`${project.url.replace(/\/$/, "")}/auth/v1/user`, {
        headers: { Authorization: `Bearer ${token}`, apikey: project.anon },
      });
    } catch {
      // Network failure talking to this project — the token's validity is
      // unknown, not disproven.
      unavailable = true;
      continue;
    }
    if (res.status >= 500) {
      // Supabase itself is erroring — again, validity unknown.
      unavailable = true;
      continue;
    }
    if (!res.ok) continue; // definitive rejection (bad/expired/revoked token) — try the next project
    try {
      const body = (await res.json()) as { id?: string; email?: string };
      const scope = body?.email ? await allowedScope(body.email) : undefined;
      const idOk = ALLOWED_USER_IDS.size === 0 || (!!body?.id && ALLOWED_USER_IDS.has(body.id.toLowerCase()));
      // External projects may only vouch for SCOPED provisioned users (scope is
      // an object); env owners and unscoped entries resolve to null → rejected.
      const ownerOk = !project.external || scope !== null;
      if (scope !== undefined && idOk && ownerOk && body.id && body.email) {
        user = { id: body.id, email: body.email, ...(scope ? { scope } : {}) };
      }
    } catch {
      unavailable = true;
    }
    break;
  }
  if (!user && unavailable) return { kind: "unavailable" };
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value; // FIFO evict to bound memory
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(token, { user, at: now });
  return user ? { kind: "user", user } : { kind: "invalid" };
}

async function refreshGoogleKeys(): Promise<void> {
  if (googleKeysFetch) return googleKeysFetch;
  const now = Date.now();
  if (now - googleKeysFetchedAt < GOOGLE_JWKS_REFETCH_MS) return;
  googleKeysFetchedAt = now;
  googleKeysFetch = (async () => {
    const res = await fetch(GOOGLE_JWKS_URL);
    if (!res.ok) throw new Error(`Google JWKS returned ${res.status}`);
    const body = (await res.json()) as { keys?: JsonWebKey[] };
    const keys = new Map<string, JsonWebKey>();
    for (const key of body.keys ?? []) {
      if (typeof key.kid === "string") keys.set(key.kid, key);
    }
    const maxAge = /(?:^|,)\s*max-age\s*=\s*"?(\d+)"?/i.exec(res.headers.get("cache-control") ?? "");
    const ttl = maxAge ? Number(maxAge[1]) * 1000 : GOOGLE_JWKS_DEFAULT_TTL_MS;
    googleKeys = keys;
    googleKeysExpiresAt = Date.now() + ttl;
  })();
  try {
    await googleKeysFetch;
  } finally {
    googleKeysFetch = null;
  }
}

async function googleKey(kid: string): Promise<JsonWebKey | null> {
  if (Date.now() >= googleKeysExpiresAt) {
    await refreshGoogleKeys();
    if (Date.now() >= googleKeysExpiresAt) return null;
  }
  let key = googleKeys.get(kid);
  if (!key) {
    await refreshGoogleKeys();
    key = googleKeys.get(kid);
  }
  return key ?? null;
}

export async function verifyGoogle(token: string): Promise<AuthedUser | null> {
  if (!GOOGLE_CLIENT_IDS.size || !JWT_RE.test(token)) return null;
  const now = Date.now();
  const hit = googleCache.get(token);
  if (hit && now - hit.at < CACHE_TTL_MS && now < hit.expiresAt) return hit.user;

  try {
    const [encodedHeader, encodedPayload, encodedSignature] = token.split(".");
    if (!encodedHeader || !encodedPayload || !encodedSignature) return null;
    const header = JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8")) as Record<string, unknown>;
    const payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as Record<string, unknown>;
    if (header.alg !== "RS256" || typeof header.kid !== "string") return null;
    const jwk = await googleKey(header.kid);
    if (!jwk) return null;
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${encodedHeader}.${encodedPayload}`);
    verifier.end();
    if (!verifier.verify(createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(encodedSignature, "base64url"))) {
      return null;
    }

    const nowSeconds = Math.floor(now / 1000);
    const issuerOk = payload.iss === "https://accounts.google.com" || payload.iss === "accounts.google.com";
    const issuedAtOk = payload.iat === undefined ||
      (typeof payload.iat === "number" && payload.iat <= nowSeconds + 300);
    const claimsOk = issuerOk && typeof payload.aud === "string" &&
      GOOGLE_CLIENT_IDS.has(payload.aud) &&
      typeof payload.exp === "number" && payload.exp > nowSeconds && issuedAtOk &&
      payload.email_verified === true && typeof payload.email === "string" &&
      typeof payload.sub === "string";
    let user: AuthedUser | null = null;
    if (claimsOk) {
      const id = String(payload.sub);
      const email = String(payload.email);
      if (payload.hd === GOOGLE_HD) {
        const scope = GOOGLE_HD_SITES.size ? { sites: [...GOOGLE_HD_SITES] } : undefined;
        user = { id, email, hd: GOOGLE_HD, ...(scope ? { scope } : {}) };
      } else if (payload.hd === undefined) {
        // Personal Google accounts have no hosted-domain claim. A foreign
        // hosted domain must not inherit access merely because its email is on
        // an allow-list.
        const scope = await allowedScope(email);
        if (scope !== undefined) user = { id, email, ...(scope ? { scope } : {}) };
      }
    }
    if (googleCache.size >= CACHE_MAX) {
      const oldest = googleCache.keys().next().value;
      if (oldest !== undefined) googleCache.delete(oldest);
    }
    const expiresAt = user && typeof payload.exp === "number"
      ? payload.exp * 1000
      : now + CACHE_TTL_MS;
    googleCache.set(token, { user, at: now, expiresAt });
    return user;
  } catch {
    return null;
  }
}

interface GoogleSessionPayload {
  email: string;
  hd: string | null;
  iat: number;
  exp: number;
}

function encodeSessionPart(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function sessionSignature(message: string): Buffer {
  return createHmac("sha256", SESSION_SECRET).update(message).digest();
}

export function googleSessionsConfigured(): boolean {
  return !!SESSION_SECRET;
}

/** Mint a 30-day viewer session after a Google ID token is verified. */
export function mintGoogleSession(
  user: AuthedUser,
  nowSeconds = Math.floor(Date.now() / 1000),
): { sessionToken: string; exp: number } {
  if (!SESSION_SECRET) throw new Error("SESSION_SECRET unset");
  const exp = nowSeconds + GOOGLE_SESSION_TTL_SECONDS;
  const header = encodeSessionPart({ alg: "HS256", typ: "JWT" });
  const payload = encodeSessionPart({ email: user.email, hd: user.hd ?? null, iat: nowSeconds, exp });
  const message = `${header}.${payload}`;
  return {
    sessionToken: `${message}.${sessionSignature(message).toString("base64url")}`,
    exp,
  };
}

/** Verify a server-minted Google viewer session and refresh its current scope. */
export async function verifyGoogleSession(token: string): Promise<AuthedUser | null> {
  if (!SESSION_SECRET || !JWT_RE.test(token)) return null;
  try {
    const [encodedHeader, encodedPayload, encodedSignature] = token.split(".");
    if (!encodedHeader || !encodedPayload || !encodedSignature) return null;
    const message = `${encodedHeader}.${encodedPayload}`;
    const got = Buffer.from(encodedSignature, "base64url");
    const expected = sessionSignature(message);
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null;

    const header = JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8")) as Record<string, unknown>;
    const payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as Partial<GoogleSessionPayload>;
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (header.alg !== "HS256" || header.typ !== "JWT" ||
        typeof payload.email !== "string" || !payload.email ||
        !Number.isInteger(payload.iat) || !Number.isInteger(payload.exp) ||
        (payload.iat as number) > nowSeconds + 300 || (payload.exp as number) <= nowSeconds ||
        (payload.exp as number) <= (payload.iat as number)) {
      return null;
    }
    if (payload.hd === GOOGLE_HD) {
      const scope = GOOGLE_HD_SITES.size ? { sites: [...GOOGLE_HD_SITES] } : undefined;
      return {
        id: payload.email,
        email: payload.email,
        hd: GOOGLE_HD,
        ...(scope ? { scope } : {}),
      };
    }
    if (payload.hd !== null) return null;
    const scope = await allowedScope(payload.email);
    if (scope === undefined) return null;
    return { id: payload.email, email: payload.email, ...(scope ? { scope } : {}) };
  } catch {
    return null;
  }
}

// ─── long-lived agent keys ─────────────────────────────────────────────────
// Scripts/agents can't share a Supabase session: refresh tokens are single-use,
// so two refreshers race and one ends up with refresh_token_already_used. A
// signed-in user mints a key per agent (POST /agent-keys {label}); the key is a
// Bearer anywhere a session is accepted, acts as the minter, never expires, and
// is revoked with DELETE /agent-keys/:id. Only the sha256 is stored, and the
// minter's CURRENT allow-list scope applies on every use, so un-inviting a user
// kills their keys too.
const AGENT_KEY_PREFIX = "akk_";
const AGENT_KEYS_FILE = "agent-keyboard/agent-keys.json";
export interface AgentKeyRecord {
  id: string;
  label: string;
  email: string;
  userId: string;
  hash: string;
  createdAt: string;
}
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

export async function listAgentKeys(): Promise<AgentKeyRecord[]> {
  try {
    const parsed: unknown = JSON.parse((await readDataFile(AGENT_KEYS_FILE)) ?? "[]");
    return Array.isArray(parsed) ? (parsed as AgentKeyRecord[]) : [];
  } catch {
    return [];
  }
}

// ponytail: read-modify-write of one small JSON file; minting is rare and manual.
export async function mintAgentKey(user: AuthedUser, label: string): Promise<{ key: string; record: AgentKeyRecord }> {
  const key = AGENT_KEY_PREFIX + randomBytes(32).toString("base64url");
  const record: AgentKeyRecord = {
    id: randomBytes(6).toString("hex"),
    label,
    email: user.email,
    userId: user.id,
    hash: sha256(key),
    createdAt: new Date().toISOString(),
  };
  await writeDataFile(AGENT_KEYS_FILE, JSON.stringify([...(await listAgentKeys()), record], null, 2));
  return { key, record };
}

/** Revoke a key the caller owns (by email). False when no such key. */
export async function revokeAgentKey(user: AuthedUser, id: string): Promise<boolean> {
  const keys = await listAgentKeys();
  const kept = keys.filter((k) => !(k.id === id && k.email.toLowerCase() === user.email.toLowerCase()));
  if (kept.length === keys.length) return false;
  await writeDataFile(AGENT_KEYS_FILE, JSON.stringify(kept, null, 2));
  return true;
}

async function verifyAgentKey(token: string): Promise<AuthedUser | null> {
  const got = Buffer.from(sha256(token), "hex");
  const rec = (await listAgentKeys()).find((k) => {
    const want = Buffer.from(String(k.hash), "hex");
    return want.length === got.length && timingSafeEqual(want, got);
  });
  if (!rec) return null;
  const scope = await allowedScope(rec.email);
  if (scope === undefined) return null; // minter no longer allowed
  return { id: rec.userId, email: rec.email, agentKey: rec.label, ...(scope ? { scope } : {}) };
}

interface OwnerAuth {
  user: AuthedUser | null;
  token: string;
  configured: boolean;
  /** True when no project could answer — caller must 503, not 401. */
  unavailable: boolean;
}

async function authenticateOwner(req: Request): Promise<OwnerAuth> {
  if (AK_INTERNAL_SECRET && isInternalSecret(req.header("x-ak-internal") ?? "")) {
    if (isLoopback(req)) {
      return {
        user: { id: "internal", email: "cron@internal" },
        token: "",
        configured: true,
        unavailable: false,
      };
    }
    console.warn(
      `[auth] x-ak-internal presented from non-loopback peer ${req.ip ?? req.socket.remoteAddress ?? "unknown"} — ignoring`,
    );
  }
  if (AK_RELAY_SECRET && isRelaySecret(req.header("x-ak-relay") ?? "")) {
    return {
      user: { id: "relay", email: "relay@internal" },
      token: "",
      configured: true,
      unavailable: false,
    };
  }
  const token = bearer(req);
  if (token.startsWith(AGENT_KEY_PREFIX)) {
    return { user: await verifyAgentKey(token), token, configured: true, unavailable: false };
  }
  const configured = !!SUPABASE_URL && !!SUPABASE_ANON_KEY;
  const outcome = configured && token ? await verify(token) : null;
  return {
    user: outcome?.kind === "user" ? outcome.user : null,
    token,
    configured,
    unavailable: outcome?.kind === "unavailable",
  };
}

function allow(req: Request, user: AuthedUser, next: NextFunction): void {
  (req as Request & { user?: AuthedUser }).user = user;
  next();
}

/** Express middleware: 401 without a token, 403 for a valid-but-wrong identity. */
export function requireOwner() {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const owner = await authenticateOwner(req);
    if (owner.user) {
      allow(req, owner.user, next);
      return;
    }
    if (!owner.configured) {
      res.status(500).json({ error: "server not configured: SUPABASE_URL / SUPABASE_ANON_KEY unset" });
      return;
    }
    if (!owner.token) {
      res.status(401).json({ error: "sign in required" });
      return;
    }
    if (owner.unavailable) {
      // Verifier outage is not an auth failure — clients sign the user out on
      // any 401, which would destroy a healthy session over a network blip.
      res.setHeader("Retry-After", "5");
      res.status(503).json({ error: "auth verification temporarily unavailable" });
      return;
    }
    // We can't cheaply distinguish "invalid token" (401) from "valid but not
    // the owner" (403) without a second lookup; a wrong/expired token is by
    // far the common case, so answer 401 and keep it simple.
    res.status(401).json({ error: "invalid session or not authorized" });
  };
}

/** Owner auth plus verified Google access for read-only site routes. */
export function requireOwnerOrGoogle() {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const token = bearer(req);
    if ((req.header("X-Auth-Kind") ?? "").trim().toLowerCase() === "google") {
      if (!token) {
        res.status(401).json({ error: "sign in required" });
        return;
      }
      const user = (await verifyGoogleSession(token)) ?? await verifyGoogle(token);
      if (user) {
        allow(req, user, next);
        return;
      }
      res.status(401).json({ error: "invalid session or not authorized" });
      return;
    }

    const owner = await authenticateOwner(req);
    if (owner.user) {
      allow(req, owner.user, next);
      return;
    }
    if (!token) {
      res.status(401).json({ error: "sign in required" });
      return;
    }
    if (owner.unavailable) {
      res.setHeader("Retry-After", "5");
      res.status(503).json({ error: "auth verification temporarily unavailable" });
      return;
    }
    const user = (await verifyGoogleSession(token)) ?? await verifyGoogle(token);
    if (!user) {
      res.status(401).json({ error: "invalid session or not authorized" });
      return;
    }
    allow(req, user, next);
  };
}
