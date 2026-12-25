/**
 * Server-side MCP OAuth sign-in (spec 22). The server runs the OAuth 2.1 flow for
 * an MCP server (RFC 9728 / 8414 discovery, RFC 7591 registration, PKCE) with
 * its own /oauth/callback, keeps the tokens encrypted on the volume, and gives
 * the agent a local proxy (/mcp-proxy/<site>/<name>) that adds the bearer and
 * refreshes it. The agent never sees a token.
 * A service that only accepts apps it approved (Figma) refuses that registration; then
 * the real Claude Code signs in and connects itself (cliSignIn, below).
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Router } from "express";
import { DATA_DIR } from "./checkouts.js";
import { endIdleSessions } from "./jobs.js";
import { isOwnerEmail } from "./auth.js";

const SECRET = process.env.AK_INTERNAL_SECRET ?? "";
const PORT = process.env.PORT ?? 8080;
const STATE = join(DATA_DIR, "agent-keyboard");
const FILE = join(STATE, "mcp-oauth.json");
const KEY = createHash("sha256").update("ak-mcp-oauth\0" + SECRET).digest();
export const mcpAuthEnabled = !!SECRET;

/** Whose connections a turn sees: owners share the site's; each member has their own, loaded only in their turns. */
export const mcpBucket = (siteKey: string, sender?: string): string =>
  !sender || isOwnerEmail(sender) ? siteKey : `${siteKey}~${sender.toLowerCase()}`;

type Client = { clientId: string; clientSecret?: string; authMethod?: string };
type Conn = Client & { url: string; resource: string; tokenEndpoint: string; access: string; refresh?: string; expiresAt?: number; expired?: boolean; /** Claude Code holds this sign-in itself, under this server name. */ cli?: string };
type Store = { clients: Record<string, Client>; sites: Record<string, Record<string, Conn>> };

// ─── encrypted store ────────────────────────────────────────────────────────
let store: Store | null = null;
function db(): Store {
  if (store) return store;
  store = { clients: {}, sites: {} };
  if (existsSync(FILE)) {
    try {
      const b = Buffer.from(readFileSync(FILE, "utf8"), "base64");
      const d = createDecipheriv("aes-256-gcm", KEY, b.subarray(0, 12));
      d.setAuthTag(b.subarray(12, 28));
      store = JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8"));
    } catch (e) {
      console.error("[mcp-oauth] can't read the token store:", (e as Error).message);
    }
  }
  return store!;
}
function save(): void {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", KEY, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(db())), c.final()]);
  mkdirSync(STATE, { recursive: true });
  writeFileSync(FILE + ".tmp", Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64"), { mode: 0o600 });
  renameSync(FILE + ".tmp", FILE);
}

// ─── discovery + registration ───────────────────────────────────────────────
const b64url = (b: Buffer) => b.toString("base64url");
async function firstJson(urls: (string | undefined)[]): Promise<Record<string, any> | null> {
  for (const u of urls) {
    if (!u) continue;
    const r = await fetch(u, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (r?.ok) {
      const j = await r.json().catch(() => null);
      if (j && typeof j === "object") return j;
    }
  }
  return null;
}
const wellKnown = (u: URL, name: string) => `${u.origin}/.well-known/${name}${u.pathname === "/" ? "" : u.pathname.replace(/\/$/, "")}`;

async function discover(mcpUrl: string) {
  const u = new URL(mcpUrl);
  // An unauthenticated initialize should get a 401 whose WWW-Authenticate names the metadata.
  const probe = await fetch(mcpUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agent-keyboard", version: "1" } } }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  void probe?.body?.cancel();
  const hinted = /resource_metadata="([^"]+)"/.exec(probe?.headers.get("www-authenticate") ?? "")?.[1];
  const prm = await firstJson([hinted, wellKnown(u, "oauth-protected-resource"), `${u.origin}/.well-known/oauth-protected-resource`]);
  const issuer = new URL(prm?.authorization_servers?.[0] ?? u.origin);
  const as = await firstJson([wellKnown(issuer, "oauth-authorization-server"), wellKnown(issuer, "openid-configuration"), `${issuer.href.replace(/\/$/, "")}/.well-known/openid-configuration`]);
  if (!as?.authorization_endpoint || !as?.token_endpoint) throw new Error(`${u.host} doesn't publish OAuth metadata`);
  return { as, resource: String(prm?.resource ?? mcpUrl), scope: Array.isArray(prm?.scopes_supported) ? prm.scopes_supported.join(" ") : undefined };
}

class Refused extends Error {}
async function register(as: Record<string, any>, redirect: string, siteId: string): Promise<Client> {
  const key = `${as.issuer ?? as.authorization_endpoint} ${redirect}`;
  const cached = db().clients[key];
  if (cached) return cached;
  if (!as.registration_endpoint) throw new Error("this server doesn't support dynamic client registration: give a client_id (and client_secret) registered with redirect URI " + redirect);
  const r = await fetch(as.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ client_name: `Agent Keyboard (${siteId})`, redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
    signal: AbortSignal.timeout(15_000),
  });
  const j = (await r.json().catch(() => ({}))) as Record<string, any>;
  if (r.status === 401 || r.status === 403) throw new Refused(`this service only accepts apps it has approved (${r.status})`);
  if (!r.ok || !j.client_id) throw new Error(`client registration failed (${r.status}${j.error ? `: ${j.error}` : ""})`);
  const c: Client = { clientId: j.client_id, clientSecret: j.client_secret, authMethod: j.token_endpoint_auth_method };
  db().clients[key] = c;
  save();
  return c;
}

async function tokenRequest(c: Client, endpoint: string, params: Record<string, string>) {
  const body = new URLSearchParams({ ...params, client_id: c.clientId });
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  if (c.clientSecret) {
    if (c.authMethod === "client_secret_post") body.set("client_secret", c.clientSecret);
    else headers.authorization = "Basic " + Buffer.from(`${encodeURIComponent(c.clientId)}:${encodeURIComponent(c.clientSecret)}`).toString("base64");
  }
  const r = await fetch(endpoint, { method: "POST", headers, body, signal: AbortSignal.timeout(15_000) });
  const j = (await r.json().catch(() => ({}))) as Record<string, any>;
  if (!r.ok || typeof j.access_token !== "string") throw new Error(`token request failed (${r.status}${j.error ? `: ${j.error}` : ""})`);
  return j as { access_token: string; refresh_token?: string; expires_in?: number };
}

// ─── sign-in ────────────────────────────────────────────────────────────────
type Pending = { siteKey: string; bucket: string; name: string; url: string; resource: string; tokenEndpoint: string; client: Client; verifier: string; redirect: string; back: string; exp: number; siteId: string; page: string; sender?: string; done?: Promise<{ status: number; html: string }> };
const pending = new Map<string, Pending>();

export const validName = (n: string) => /^[a-z0-9][a-z0-9-]{0,39}$/.test(n);

/** Discover, register and return the authorize URL the owner should open. */
export async function startSignIn(o: { siteKey: string; bucket: string; siteId: string; url: string; name?: string; origin: string; back: string; page: string; sender?: string; clientId?: string; clientSecret?: string }) {
  const u = new URL(o.url);
  if (u.protocol !== "https:" && !/^(localhost|127\.)/.test(u.hostname)) throw new Error("the MCP URL must be https");
  const name = o.name || u.hostname.replace(/^(www|mcp|api)\./, "").split(".")[0]!.toLowerCase();
  if (!validName(name)) throw new Error("name must be lowercase letters, digits and dashes");
  const { as, resource, scope } = await discover(u.href);
  const redirect = `${o.origin}/oauth/callback`;
  let client: Client;
  try {
    client = o.clientId ? { clientId: o.clientId, clientSecret: o.clientSecret } : await register(as, redirect, o.siteId);
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    return { name, signInUrl: await cliSignIn(o.siteKey, o.bucket, name, u.href), pasteBack: `${name.toUpperCase().replace(/-/g, "_").replace(/^(?=\d)/, "MCP_").slice(0, 40)}_REDIRECT_LINK` };
  }
  const verifier = b64url(randomBytes(32));
  const state = b64url(randomBytes(24));
  for (const [s, p] of pending) if (p.exp < Date.now()) pending.delete(s);
  pending.set(state, { siteKey: o.siteKey, bucket: o.bucket, name, url: u.href, resource, tokenEndpoint: as.token_endpoint, client, verifier, redirect, back: o.back, exp: Date.now() + 10 * 60_000, siteId: o.siteId, page: o.page, sender: o.sender });
  const a = new URL(as.authorization_endpoint);
  const q: Record<string, string | undefined> = {
    response_type: "code", client_id: client.clientId, redirect_uri: redirect, state, resource, scope,
    code_challenge: b64url(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256",
  };
  for (const [k, v] of Object.entries(q)) if (v) a.searchParams.set(k, v);
  return { name, signInUrl: a.href, redirectUri: redirect };
}

// ─── sign-in by Claude Code itself ──────────────────────────────────────────
// `claude mcp login` waits on a localhost callback on this box. The person's browser can't reach
// it, so they paste the link they landed on into a secret card and the server passes it on.
// Claude Code keeps and refreshes the tokens; the name is unique per person and site, and
// --strict-mcp-config loads it only in their turns.
type Login = { siteKey: string; bucket: string; name: string; url: string; cli: string; port: string; child: ChildProcess; exited: Promise<number | null>; done?: Promise<boolean> };
const logins = new Map<string, Login>(); // OAuth state → the waiting login
const CLAUDE = process.env.CLAUDE_BIN ?? "claude";
const cliOpts = () => {
  const cwd = join(STATE, "mcp-login"); // the "project" these local-scope entries belong to
  mkdirSync(cwd, { recursive: true });
  const { PATH, HOME, CLAUDE_CONFIG_DIR } = process.env;
  return { cwd, env: { PATH, HOME, ...(CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR } : {}), TERM: "xterm" } as NodeJS.ProcessEnv };
};
const claudeMcp = (...args: string[]) =>
  new Promise<string | null>((resolve) => execFile(CLAUDE, ["mcp", ...args], { ...cliOpts(), timeout: 30_000 }, (err, out, stderr) => resolve(err ? stderr || out || err.message : null)));

async function cliSignIn(siteKey: string, bucket: string, name: string, url: string): Promise<string> {
  const cli = `${name}-${createHash("sha256").update(`${bucket}\0${url}`).digest("hex").slice(0, 8)}`;
  for (const [s, l] of logins) if (l.cli === cli) l.child.kill(), logins.delete(s); // a new link replaces the old one
  const failed = await claudeMcp("add", "--transport", "http", "--scope", "local", cli, url);
  if (failed && !/already exists/i.test(failed)) throw new Error("Claude Code couldn't add this server");
  // The login insists on a terminal: script(1) gives it one. `cli` is [a-z0-9-], so it's safe in the command line.
  const child = spawn("script", ["-qfec", `"$AK_CLAUDE" mcp login --no-browser ${cli}`, "/dev/null"], { ...cliOpts(), env: { ...cliOpts().env, AK_CLAUDE: CLAUDE }, stdio: ["pipe", "pipe", "ignore"] });
  const exited = new Promise<number | null>((resolve) => child.on("error", () => resolve(null)).on("close", resolve));
  const timer = setTimeout(() => child.kill(), 10 * 60_000);
  const link = await new Promise<URL | null>((resolve) => {
    let out = "";
    const give = setTimeout(() => resolve(null), 30_000);
    void exited.then(() => (clearTimeout(give), resolve(null)));
    child.stdout!.on("data", (b: Buffer) => {
      out = (out + b).slice(-20_000);
      const m = /(https?:\/\/[^\s\x07\x1b]+[?&]state=[^\s\x07\x1b]+)[\s\x07\x1b]/.exec(out);
      if (m) clearTimeout(give), resolve(new URL(m[1]!));
    });
  });
  const state = link?.searchParams.get("state");
  const port = /^http:\/\/(?:localhost|127\.0\.0\.1):(\d+)\/callback$/.exec(link?.searchParams.get("redirect_uri") ?? "")?.[1];
  if (!link || !state || !port) {
    clearTimeout(timer);
    child.kill();
    throw new Error("this service refuses Agent Keyboard, and Claude Code's own sign-in didn't start");
  }
  logins.set(state, { siteKey, bucket, name, url, cli, port, child, exited });
  void exited.then(() => (clearTimeout(timer), setTimeout(() => logins.delete(state), 60_000).unref()));
  return link.href;
}

/** A sign-in's localhost link pasted into a secret card: null if it isn't one, else whether it connected.
 *  Answers only once Claude Code has saved the login, so the turn the card starts next has the tools. */
export async function finishPastedSignIn(value: string, bucketFor: (siteKey: string) => string, siteKey: string): Promise<boolean | null> {
  const q = /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1):\d+\/callback\?(\S+)$/.exec(value.trim())?.[1];
  const params = new URLSearchParams(q);
  if (!q || !params.has("state")) return null;
  const l = logins.get(params.get("state")!);
  if (!l || l.siteKey !== siteKey || l.bucket !== bucketFor(siteKey)) return false;
  return (l.done ??= (async () => {
    // Only ever this login's own port: nothing else in the pasted link picks where the request goes.
    const r = await fetch(`http://localhost:${l.port}/callback?${params}`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
    void r?.body?.cancel();
    const code = await Promise.race([l.exited, new Promise<null>((resolve) => setTimeout(() => resolve(null), 20_000))]);
    if (code !== 0) return l.child.kill(), false;
    (db().sites[l.bucket] ??= {})[l.name] = { clientId: "", url: l.url, resource: l.url, tokenEndpoint: "", access: "", cli: l.cli };
    save();
    endIdleSessions(l.siteKey);
    console.log(`[mcp-oauth] ${l.bucket} connected ${l.name} through Claude Code`);
    return true;
  })());
}

export function listServers(siteKey: string) {
  return Object.entries(db().sites[siteKey] ?? {}).map(([name, c]) => ({ name, url: c.url, expired: !!c.expired }));
}
export function disconnect(siteKey: string, name: string): boolean {
  const s = db().sites[siteKey];
  if (!s?.[name]) return false;
  const cli = s[name].cli;
  if (cli) void claudeMcp("logout", cli).then(() => claudeMcp("remove", "--scope", "local", cli)); // revokes, then deletes the tokens
  delete s[name];
  save();
  return true;
}

// ─── tokens + proxy ─────────────────────────────────────────────────────────
const refreshing = new Map<string, Promise<string | null>>();
async function accessToken(siteKey: string, name: string, force = false): Promise<string | null> {
  const c = db().sites[siteKey]?.[name];
  if (!c) return null;
  if (!force && !c.expired && (!c.expiresAt || c.expiresAt - Date.now() > 60_000)) return c.access;
  const k = `${siteKey}/${name}`;
  if (!refreshing.has(k)) {
    refreshing.set(k, (async () => {
      try {
        if (!c.refresh) throw new Error("no refresh token");
        const t = await tokenRequest(c, c.tokenEndpoint, { grant_type: "refresh_token", refresh_token: c.refresh, resource: c.resource });
        Object.assign(c, { access: t.access_token, refresh: t.refresh_token ?? c.refresh, expiresAt: t.expires_in ? Date.now() + t.expires_in * 1000 : undefined, expired: false });
        return c.access;
      } catch (e) {
        console.error(`[mcp-oauth] refresh ${k} failed:`, (e as Error).message);
        c.expired = true;
        return null;
      } finally {
        save();
        refreshing.delete(k);
      }
    })());
  }
  return refreshing.get(k)!;
}

const proxyKey = (siteKey: string) => createHmac("sha256", KEY).update("proxy\0" + siteKey).digest("hex");

/** The agent's MCP config for a turn: a file only this site's agent may read, or null. */
export function mcpOAuthConfig(bucket: string, siteId: string): string | null {
  const conns = Object.entries(db().sites[bucket] ?? {});
  if (!mcpAuthEnabled || !conns.length) return null;
  const mcpServers = Object.fromEntries(conns.map(([n, c]) => c.cli ? [c.cli, { type: "http", url: c.url }] : [n, { type: "http", url: `http://127.0.0.1:${PORT}/mcp-proxy/${encodeURIComponent(bucket)}/${n}`, headers: { "x-ak-mcp": proxyKey(bucket) } }]));
  const dir = join(STATE, "sites", siteId);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `mcp-oauth-${createHash("sha256").update(bucket).digest("hex").slice(0, 12)}.json`);
  writeFileSync(file, JSON.stringify({ mcpServers }), { mode: 0o600 });
  return file;
}

/** One line for the system prompt: how to connect, and what's connected for this sender. */
export function mcpOAuthNote(bucket: string, siteId: string): string {
  if (!mcpAuthEnabled) return "";
  const base = `http://127.0.0.1:${PORT}/sites/${siteId}/mcp-servers`;
  const list = listServers(bucket);
  return (
    ` To connect an OAuth MCP server for the requester (it's theirs: it loads only in their turns, an owner's in owners' turns; never run \`claude mcp add\` or \`claude mcp login\` yourself: this command does it when a service needs it), run \`curl -sS -X POST ${base} -H "x-ak-internal: $AK_INTERNAL_SECRET" -H "Content-Type: application/json" -d '{"url":"<https MCP URL>","page":"<path you were sent from>"}'\` (optional "name", or "client_id"/"client_secret" if it says registration isn't supported) and reply with its signInUrl in a \`signin\` block labelled "Sign in to <name>"; after they approve, the server starts your next turn by itself with its tools loaded, so end this turn there. If the answer has \`pasteBack\` (the service only accepts apps it approved, so Claude Code itself signs in), also post a \`secret\` block with that name, and say: after approving you land on a localhost page that won't load, which is expected; copy its full address into the card within 10 minutes, not into the chat. Saving it connects the server (nothing is stored under that name) and starts your next turn with its tools, named after the server plus a short code. If such a server's tools are missing later, run the connect command again. List with GET on that URL, disconnect with DELETE ${base}/<name> (same header).` +
    (list.length ? ` Connected MCP servers: ${list.map((s) => s.name + (s.expired ? " (sign-in expired: offer a Reconnect link by running the connect command again)" : "")).join(", ")}.` : "")
  );
}

const page = (title: string, body: string, back?: string) =>
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${back ? `<meta http-equiv="refresh" content="2;url=${back.replace(/"/g, "&quot;")}">` : ""}<title>${title}</title><body style="font:16px system-ui;background:#0a0a0a;color:#f5f1ea;display:grid;place-items:center;min-height:90vh;margin:0"><main style="max-width:28em;padding:1.5em;text-align:center"><h1 style="font-weight:500;font-size:1.4em">${title}</h1><p style="color:#b8b2a7">${body}</p></main></body>`;
const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** The sign-in's turn has ended with a link; start the next one so the agent finishes the job without a "done" from the owner. */
async function continueAfterSignIn(p: Pending): Promise<void> {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/sites/${p.siteId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-ak-internal": SECRET },
      body: JSON.stringify({
        text: `[Agent Keyboard] ${p.name} is connected and its tools are loaded. Continue the request you connected it for; if there was none, reply with a one-line confirmation.`,
        page: p.page, sender: p.sender,
      }),
    });
    void r.body?.cancel(); // the response is the job's stream; the job runs on without it
  } catch (e) {
    console.error(`[mcp-oauth] couldn't continue ${p.siteId} after ${p.name}`, e);
  }
}

/** Trade the code for tokens, store them and wake the agent; the page to show. Runs once per link. */
async function finishSignIn(p: Pending, code: string): Promise<{ status: number; html: string }> {
  try {
    const t = await tokenRequest(p.client, p.tokenEndpoint, { grant_type: "authorization_code", code, redirect_uri: p.redirect, code_verifier: p.verifier, resource: p.resource });
    (db().sites[p.bucket] ??= {})[p.name] = { ...p.client, url: p.url, resource: p.resource, tokenEndpoint: p.tokenEndpoint, access: t.access_token, refresh: t.refresh_token, expiresAt: t.expires_in ? Date.now() + t.expires_in * 1000 : undefined };
    save();
    endIdleSessions(p.siteKey); // an open session keeps the MCP list it started with
    console.log(`[mcp-oauth] ${p.bucket} connected ${p.name}`);
    if (p.sender) void continueAfterSignIn(p);
    return { status: 200, html: page(`Connected to ${esc(p.name)}`, `Taking you back… ${p.sender ? "Your agent is continuing." : "Its tools work from your next message."}<script>setTimeout(() => window.close(), 1500)</script>`, p.back) };
  } catch (e) {
    return { status: 502, html: page("Couldn't finish signing in", esc((e as Error).message), p.back) };
  }
}

export function mcpAuthRouter(): Router {
  const r = Router();
  r.get("/oauth/callback", async (req, res) => {
    const p = pending.get(String(req.query.state ?? ""));
    res.set("Cache-Control", "no-store");
    // Phones can load this page twice: every load of a link gets the one sign-in's result (server/tla/SignIn.tla).
    if (!p || (!p.done && p.exp < Date.now())) return res.status(400).send(page("This sign-in link doesn't work anymore", "If your agent says it's connected, you're all set. If not, ask it for a new link."));
    if (!p.done && (req.query.error || !req.query.code)) return res.status(400).send(page("Sign-in cancelled", esc(String(req.query.error_description ?? req.query.error ?? "No code came back.")), p.back));
    const { status, html } = await (p.done ??= finishSignIn(p, String(req.query.code)));
    res.status(status).send(html);
  });

  // The agent's MCP traffic: add the bearer, refresh once on a 401, stream the answer back.
  r.all("/mcp-proxy/:siteKey/:name", async (req, res) => {
    const { siteKey = "", name = "" } = req.params;
    const given = Buffer.from(req.header("x-ak-mcp") ?? "");
    const want = Buffer.from(proxyKey(siteKey));
    if (!mcpAuthEnabled || given.length !== want.length || !timingSafeEqual(given, want)) return res.status(403).json({ error: "forbidden" });
    const c = db().sites[siteKey]?.[name];
    if (!c || c.cli) return res.status(404).json({ error: `${name} isn't connected` });
    const ac = new AbortController();
    res.on("close", () => ac.abort());
    const headers: Record<string, string> = {};
    for (const h of ["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id"]) {
      const v = req.header(h);
      if (v) headers[h] = v;
    }
    const body = req.method === "POST" ? JSON.stringify(req.body) : undefined;
    const send = (tok: string) => fetch(c.url, { method: req.method, headers: { ...headers, authorization: `Bearer ${tok}` }, body, signal: ac.signal });
    const expired = () => res.status(503).json({ error: `The sign-in to ${name} expired. Ask whoever connected it to reconnect it.` });
    try {
      let tok = await accessToken(siteKey, name);
      if (!tok) return expired();
      let up = await send(tok);
      if (up.status === 401) {
        void up.body?.cancel();
        tok = await accessToken(siteKey, name, true);
        if (!tok) return expired();
        up = await send(tok);
        if (up.status === 401) {
          void up.body?.cancel();
          c.expired = true;
          save();
          return expired();
        }
      }
      res.status(up.status);
      for (const h of ["content-type", "mcp-session-id", "cache-control"]) {
        const v = up.headers.get(h);
        if (v) res.setHeader(h, v);
      }
      if (!up.body) return res.end();
      res.flushHeaders();
      Readable.fromWeb(up.body as never).on("error", () => res.end()).pipe(res);
    } catch (e) {
      if (!res.headersSent) res.status(502).json({ error: `couldn't reach ${name}: ${(e as Error).message}` });
    }
  });
  return r;
}
