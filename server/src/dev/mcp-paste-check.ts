// Spec 22: a service that refuses Agent Keyboard's registration gets the real Claude Code's sign-in,
// finished by pasting its localhost link into a secret card. Real routes and CLI, a mock OAuth MCP server.
//   node --import tsx src/dev/mcp-paste-check.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

const port = 20_000 + (process.pid % 1_000), mockPort = port + 1_000;
const dir = `/tmp/ak-mcp-paste-${process.pid}`, mock = `http://127.0.0.1:${mockPort}`;
Object.assign(process.env, {
  PORT: String(port), JOBS_CRON_DISABLED: "1", AK_INTERNAL_SECRET: "paste-check", AGENT_DATA_DIR: dir, CLAUDE_CONFIG_DIR: `${dir}/claude`,
  AK_PUBLIC_URL: `http://127.0.0.1:${port}`, ALLOWED_EMAIL: "owner@example.com", SUPABASE_URL: "https://paste-check.supabase.co", SUPABASE_ANON_KEY: "anon", GH_TOKEN: "gh",
  SITES: JSON.stringify([{ id: "s", repo: "https://github.com/example/s.git", branch: "main", domain: "s.example.com" }]),
});
// Booting the server must not touch this box's real bot, tailnet, skills or config.
process.env.HOME = dir;
for (const k of ["TELEGRAM_BOT_TOKEN", "TS_AUTHKEY", "AK_FEEDBACK_KEY", "AK_FEEDBACK_INBOX_SECRET", "CODEX_HOME"]) delete process.env[k];
mkdirSync(`${dir}/agent-keyboard`, { recursive: true });
mkdirSync(`${dir}/claude`);
writeFileSync(`${dir}/agent-keyboard/allowed-emails.json`, JSON.stringify(["mate@example.com"]));

const registered: string[] = [];
let challenge = "", exchanges = 0;
const srv = createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  const json = (o: unknown, status = 200, h = {}) => res.writeHead(status, { "content-type": "application/json", ...h }).end(JSON.stringify(o));
  const path = req.url!.split("?")[0]!;
  if (path.startsWith("/.well-known/oauth-protected-resource")) return json({ resource: `${mock}/mcp`, authorization_servers: [mock], scopes_supported: ["x"] });
  if (path.startsWith("/.well-known/")) return json({ issuer: mock, authorization_endpoint: `${mock}/authorize`, token_endpoint: `${mock}/token`, registration_endpoint: `${mock}/register`, response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
  if (path === "/register") {
    const r = JSON.parse(body);
    registered.push(r.client_name);
    return /^Claude Code/.test(r.client_name) ? json({ ...r, client_id: "cc" }, 201) : res.writeHead(403).end("Forbidden");
  }
  if (path === "/token") {
    const p = new URLSearchParams(body);
    exchanges++;
    const ok = p.get("code") === "good" && createHash("sha256").update(p.get("code_verifier") ?? "").digest("base64url") === challenge;
    return ok ? json({ access_token: "tok-1", token_type: "Bearer", expires_in: 3600, refresh_token: "r" }) : json({ error: "invalid_grant" }, 400);
  }
  if (path === "/mcp" && req.headers.authorization !== "Bearer tok-1") return json({ error: "unauthorized" }, 401, { "www-authenticate": `Bearer resource_metadata="${mock}/.well-known/oauth-protected-resource"` });
  res.writeHead(404).end();
}).listen(mockPort, "127.0.0.1");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  if (!String(input instanceof Request ? input.url : input).endsWith("/auth/v1/user")) return realFetch(input, init);
  const who = ({ "Bearer o.w.n": "owner", "Bearer t.e.a": "mate" } as Record<string, string>)[new Headers(init?.headers).get("authorization") ?? ""];
  return new Response(JSON.stringify(who ? { id: who, email: `${who}@example.com` } : {}), { status: who ? 200 : 401 });
}) as typeof fetch;
await import("../index.js");
const { mcpOAuthConfig } = await import("../mcpauth.js");
await new Promise((r) => setTimeout(r, 300));
const as = (token: string) => async (path: string, body?: unknown, method = body ? "POST" : "GET") => {
  const r = await realFetch(`http://127.0.0.1:${port}/sites/s${path}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: (await r.json()) as any };
};
const owner = as("o.w.n"), mate = as("t.e.a");
const connect = async (who: typeof owner) => {
  const r = await who("/mcp-servers", { url: `${mock}/mcp`, name: "fig", page: "/" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.pasteBack, "FIG_REDIRECT_LINK");
  const u = new URL(r.body.signInUrl);
  challenge = u.searchParams.get("code_challenge")!;
  return (code: string) => `${u.searchParams.get("redirect_uri")}?code=${code}&state=${encodeURIComponent(u.searchParams.get("state")!)}`;
};
const paste = (who: typeof owner, value: string) => who("/secrets", { name: "FIG_REDIRECT_LINK", value });
const BUCKET = "s~mate@example.com";
try {
  // Refused as Agent Keyboard, accepted as Claude Code.
  let link = await connect(mate);
  assert.match(registered[0]!, /^Agent Keyboard/);
  assert.match(registered.at(-1)!, /^Claude Code/);
  // Someone else's paste and a made-up link are refused, and neither spends the login.
  assert.equal((await paste(owner, link("good"))).status, 410);
  assert.equal((await paste(mate, "http://localhost:1/callback?code=x&state=nope")).status, 410);
  assert.equal(exchanges, 0);
  // Two taps share one exchange; the login is saved by the time the card gets its answer.
  const both = await Promise.all([paste(mate, link("good")), paste(mate, link("good"))]);
  assert.deepEqual(both.map((r) => r.status), [200, 200]);
  assert.equal(exchanges, 1);
  assert.match(readFileSync(`${dir}/claude/.credentials.json`, "utf8"), /tok-1/);
  // It loads for that person only, straight from Claude Code, and never lands in the site's env.
  const cfg = JSON.parse(readFileSync(mcpOAuthConfig(BUCKET, "s")!, "utf8")).mcpServers as Record<string, { url: string; headers?: unknown }>;
  const [cli] = Object.keys(cfg);
  assert.match(cli!, /^fig-[0-9a-f]{8}$/);
  assert.deepEqual(cfg[cli!], { type: "http", url: `${mock}/mcp` });
  assert.equal(mcpOAuthConfig("s", "s"), null);
  assert.deepEqual((await mate("/secrets")).body.env, []);
  // A refused code says so; a fresh link works again.
  link = await connect(mate);
  assert.equal((await paste(mate, link("bad"))).status, 410);
  link = await connect(mate);
  assert.equal((await paste(mate, link("good"))).status, 200);
  // Disconnect forgets the tokens.
  assert.equal((await mate("/mcp-servers/fig", undefined, "DELETE")).body.removed, true);
  for (let i = 0; i < 40 && /tok-1/.test(readFileSync(`${dir}/claude/.credentials.json`, "utf8")); i++) await new Promise((r) => setTimeout(r, 250));
  assert.doesNotMatch(readFileSync(`${dir}/claude/.credentials.json`, "utf8"), /tok-1/);
  // An ordinary key still saves.
  assert.equal((await mate("/secrets", { name: "API_KEY", value: "abc" })).status, 200);
  console.log("mcp-paste-check: ok");
} finally {
  srv.close();
  rmSync(dir, { recursive: true, force: true });
}
process.exit(0);
