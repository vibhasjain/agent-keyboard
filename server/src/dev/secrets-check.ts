// Spec 37: keys in and out of the bar. Real routes, a stubbed Supabase /auth/v1/user.
//   node --import tsx src/dev/secrets-check.ts
import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const port = 19_000 + (process.pid % 1_000);
const dir = `/tmp/ak-secrets-check-${process.pid}`;
process.env.PORT = String(port);
process.env.JOBS_CRON_DISABLED = "1";
process.env.AK_INTERNAL_SECRET = "secrets-check";
process.env.AGENT_DATA_DIR = dir;
process.env.ALLOWED_EMAIL = "owner@example.com";
process.env.SUPABASE_URL = "https://secrets-check.supabase.co";
process.env.SUPABASE_ANON_KEY = "anon";
process.env.GH_TOKEN = "gh";
process.env.SITES = JSON.stringify([
  { id: "s", repo: "https://github.com/example/s.git", branch: "main", domain: "s.example.com" },
  { id: "g", repo: "https://github.com/example/g.git", branch: "main", domain: "g.example.com", guest: true },
]);
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.endsWith("/auth/v1/user")) return realFetch(input, init);
  const auth = new Headers(init?.headers).get("authorization");
  return auth === "Bearer o.w.n"
    ? new Response(JSON.stringify({ id: "u1", email: "owner@example.com" }), { status: 200 })
    : new Response("{}", { status: 401 });
}) as typeof fetch;

await import("../index.js");
await new Promise((r) => setTimeout(r, 300));
const base = `http://127.0.0.1:${port}`;
const owner = { Authorization: "Bearer o.w.n", "Content-Type": "application/json" };
const internal = { "x-ak-internal": "secrets-check" };
const call = (path: string, init: RequestInit = {}) => realFetch(base + path, init);
const VALUE = "sk-test-0123456789abcdefWXYZ";

// In: save, list (names only), bad names, sign-in required.
let r = await call("/sites/s/secrets", { method: "POST", headers: owner, body: JSON.stringify({ name: "API_KEY", value: VALUE }) });
assert.equal(r.status, 200);
assert.equal(JSON.parse(readFileSync(join(dir, "agent-keyboard/sites/s/settings.json"), "utf8")).env.API_KEY, VALUE);
r = await call("/sites/s/secrets", { headers: owner });
const list = (await r.json()) as { env: string[] };
assert.deepEqual(list.env, ["API_KEY"]);
assert.ok(!JSON.stringify(list).includes(VALUE));
assert.equal((await call("/sites/s/secrets", { method: "POST", headers: owner, body: JSON.stringify({ name: "bad-name", value: "x" }) })).status, 400);
assert.equal((await call("/sites/s/secrets", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "A", value: "x" }) })).status, 401);
assert.equal((await call("/sites/s/secrets", { method: "POST", headers: { ...owner, Authorization: "Bearer n.o.pe" }, body: JSON.stringify({ name: "A", value: "x" }) })).status, 401);
// The agent can't write keys through this route (it isn't a signed-in person).
assert.equal((await call("/sites/s/secrets", { method: "POST", headers: { ...internal, "Content-Type": "application/json" }, body: JSON.stringify({ name: "A", value: "x" }) })).status, 403);

// Out: only the agent stores; the value is fetched on demand, no-store; forget works.
assert.equal((await call("/sites/s/secrets/out?name=TOKEN", { method: "POST", headers: { Authorization: owner.Authorization }, body: "x" })).status, 403);
r = await call("/sites/s/secrets/out?name=TOKEN", { method: "POST", headers: internal, body: VALUE + "\n" });
assert.equal(r.status, 200);
assert.ok(!(await r.text()).includes(VALUE));
assert.ok(!readFileSync(join(dir, "agent-keyboard/secrets-out.enc")).toString("latin1").includes(VALUE), "sealed on disk");
r = await call("/sites/s/secrets", { headers: owner });
assert.deepEqual(((await r.json()) as { out: { name: string; last4: string }[] }).out.map((o: { name: string; last4: string }) => [o.name, o.last4]), [["TOKEN", "WXYZ"]]);
r = await call("/sites/s/secrets/out/TOKEN", { headers: owner });
assert.equal(r.headers.get("cache-control"), "no-store");
assert.equal(((await r.json()) as { value: string }).value, VALUE);
assert.equal((await call("/sites/s/secrets/out/TOKEN")).status, 401);
assert.equal((await call("/sites/s/secrets/out/TOKEN", { method: "DELETE", headers: owner })).status, 200);
assert.equal((await call("/sites/s/secrets/out/TOKEN", { headers: owner })).status, 404);

// Remove a saved key.
await call("/sites/s/secrets/API_KEY", { method: "DELETE", headers: owner });
assert.equal(JSON.parse(readFileSync(join(dir, "agent-keyboard/sites/s/settings.json"), "utf8")).env.API_KEY, undefined);

// Nothing but settings.json (in) and the sealed store (out) holds the value.
const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
for (const f of walk(dir)) assert.ok(!readFileSync(f).toString("latin1").includes(VALUE), `value leaked into ${f}`);

rmSync(dir, { recursive: true, force: true });
console.log("secrets-check: ok");
process.exit(0);
