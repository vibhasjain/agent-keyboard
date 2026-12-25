// Spec 37: keys in and out of the bar. Real routes, a stubbed Supabase /auth/v1/user.
//   node --import tsx src/dev/secrets-check.ts
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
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
// Booting the server must not touch this box's real bot, tailnet, skills or config.
process.env.HOME = dir;
for (const k of ["TS_AUTHKEY", "AK_FEEDBACK_KEY", "AK_FEEDBACK_INBOX_SECRET", "CODEX_HOME"]) delete process.env[k];
mkdirSync(`${dir}/agent-keyboard`, { recursive: true });
// Telegram: a made-up bot and signing key; its API is stubbed below.
const tgKey = generateKeyPairSync("ed25519");
process.env.TELEGRAM_BOT_TOKEN = "42:test";
process.env.TELEGRAM_WEBAPP_KEY = tgKey.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
process.env.AK_PUBLIC_URL = "https://ak.example.com";
writeFileSync(`${dir}/agent-keyboard/telegram.json`, JSON.stringify({ links: { "mate@example.com": { chat: 7, sites: ["s", "g"] }, "gone@example.com": { chat: 8, sites: ["s"] } }, msgs: {}, last: {},
  bots: { "owner@example.com": { api: "https://api.telegram.org/gw", bot: "b", owner: 9, secret: "x" } } }));
const tgSent: { url: string; body: any }[] = [];
writeFileSync(`${dir}/agent-keyboard/allowed-emails.json`, JSON.stringify(["mate@example.com"]));
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith("https://api.telegram.org/")) {
    tgSent.push({ url, body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ ok: true, result: { id: 43, username: "b", message_id: tgSent.length } }));
  }
  if (!url.endsWith("/auth/v1/user")) return realFetch(input, init);
  const auth = new Headers(init?.headers).get("authorization");
  return auth === "Bearer o.w.n"
    ? new Response(JSON.stringify({ id: "u1", email: "owner@example.com" }), { status: 200 })
    : auth === "Bearer t.e.a"
      ? new Response(JSON.stringify({ id: "u2", email: "mate@example.com" }), { status: 200 })
      : new Response("{}", { status: 401 });
}) as typeof fetch;

await import("../index.js");
const { startJob } = await import("../jobs.js");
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

// Teammates may add a key but not replace or remove one.
const mate = { ...owner, Authorization: "Bearer t.e.a" };
{
  assert.equal((await call("/sites/s/secrets", { headers: mate })).status, 200);
  assert.equal((await call("/sites/s/secrets", { method: "POST", headers: mate, body: JSON.stringify({ name: "API_KEY", value: "evil" }) })).status, 403);
  assert.equal((await call("/sites/s/secrets/API_KEY", { method: "DELETE", headers: mate })).status, 403);
  assert.equal((await call("/sites/s/secrets", { method: "POST", headers: mate, body: JSON.stringify({ name: "MATE_KEY", value: "m" }) })).status, 200);
  assert.equal(JSON.parse(readFileSync(join(dir, "agent-keyboard/sites/s/settings.json"), "utf8")).env.API_KEY, VALUE);
}

// Out is tied to the requester of the running turn (none → 409), never to the site's latest message.
assert.equal((await call("/sites/s/secrets/out?name=TOKEN", { method: "POST", headers: internal, body: VALUE })).status, 409);
let release = () => {};
const hold = (sender: string) => startJob({ siteId: "s", prompt: "x", page: "/", sender, makeGen: async function* () { await new Promise<void>((r) => (release = r)); } });
// The bug this guards: B's message arrives (queued) while A's turn runs; A's piped value must still be A's.
const jobA = await hold("owner@example.com"), jobB = await hold("mate@example.com");
const until = async (f: () => boolean) => { for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 20)); };
await until(() => jobA.status === "running");
assert.equal(jobB.status, "queued");
assert.equal((await call("/sites/s/secrets/out?name=TOKEN&for=mate@example.com", { method: "POST", headers: internal, body: VALUE })).status, 409, "a queued sender can't be picked");
// Out: only the agent stores; the value is fetched on demand, no-store; forget works.
assert.equal((await call("/sites/s/secrets/out?name=TOKEN", { method: "POST", headers: { Authorization: owner.Authorization }, body: "x" })).status, 403);
r = await call("/sites/s/secrets/out?name=TOKEN", { method: "POST", headers: internal, body: VALUE + "\n" });
assert.equal(r.status, 200);
assert.notEqual((await call("/sites/s/secrets/out/TOKEN", { headers: mate })).status, 200, "B (queued, latest sender) can't reveal A's value");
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

// Telegram: a secret block becomes a button to the page, which saves only with data Telegram signed for this bot.
{
  const { notify } = await import("../telegram.js");
  await notify("s", "mate@example.com", "Paste it\n\n```secret\nTG_KEY\nFrom <the> dashboard\n```\n\nThen wait", "/p");
  const m = tgSent.at(-1)!.body;
  const btn = m.reply_markup.inline_keyboard[0][0];
  assert.equal(btn.text, "Enter TG_KEY");
  const u = new URL(btn.web_app.url);
  assert.deepEqual([u.origin + u.pathname, ...["site", "page", "name", "hint"].map((k) => u.searchParams.get(k))], ["https://ak.example.com/telegram/secret", "s", "/p", "TG_KEY", "From <the> dashboard"]);
  assert.ok(!m.text.includes("TG_KEY") && m.text.includes("Then wait"));
  assert.equal((await call("/telegram/secret")).status, 200);

  // A sign-in block opens our page, which hands the link to the real browser; a very long link stays a plain URL button.
  const signIn = async (url: string) => (await notify("s", "mate@example.com", `Go\n\n\`\`\`signin\n${url}\nSign in to figma\n\`\`\``, "/p"), tgSent.at(-1)!.body.reply_markup.inline_keyboard[0][0]);
  const link = "https://www.figma.com/oauth?a=1&redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fcallback";
  const s = new URL((await signIn(link)).web_app.url);
  assert.deepEqual([s.pathname, s.searchParams.get("url")], ["/telegram/signin", link]);
  assert.equal((await call("/telegram/signin")).status, 200);
  const long = `${link}&s=${"x".repeat(2048)}`;
  assert.deepEqual(await signIn(long), { text: "Sign in to figma", url: long });

  const data = (id: number, bot = 42, at = Date.now() / 1000) => {
    const p: Record<string, string> = { auth_date: String(Math.floor(at)), query_id: "q", user: JSON.stringify({ id, first_name: "A&B" }) };
    const text = `${bot}:WebAppData\n${Object.keys(p).sort().map((k) => `${k}=${p[k]}`).join("\n")}`;
    return new URLSearchParams({ ...p, hash: "h", signature: sign(null, Buffer.from(text), tgKey.privateKey).toString("base64url") }).toString();
  };
  const save = async (initData: unknown, name = "TG_KEY", site = "s", value = "tg-value") =>
    (await call("/telegram/secret", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ initData, site, page: "/p", name, value }) })).status;
  const env = () => JSON.parse(readFileSync(join(dir, "agent-keyboard/sites/s/settings.json"), "utf8")).env;
  assert.equal(await save(undefined), 401);
  assert.equal(await save("user=%7B%22id%22%3A7%7D"), 401, "unsigned");
  assert.equal(await save(data(7).replace("A%26B", "C")), 401, "tampered");
  assert.equal(await save(data(7, 41)), 401, "signed for another bot");
  assert.equal(await save(data(7, 42, Date.now() / 1000 - 7200)), 401, "old");
  assert.equal(await save(data(99)), 401, "nobody's Telegram");
  assert.equal(await save(data(8)), 403, "no longer a member");
  assert.equal(await save(data(7), "TG_KEY", "g"), 403, "a guest site's keys are the owner's");
  assert.equal(await save(data(7), "TG_KEY", "nope"), 404);
  assert.equal(await save(data(7), "bad-name"), 400);
  assert.equal(env().TG_KEY, undefined);
  assert.equal(await save(data(7)), 200);
  assert.equal(env().TG_KEY, "tg-value");
  assert.deepEqual([tgSent.at(-1)!.body.chat_id, tgSent.at(-1)!.body.text], [7, "→ TG_KEY saved"]);
  assert.equal(await save(data(7), "TG_KEY", "s", "evil"), 403, "a teammate can't replace a key");
  assert.equal(await save(data(9)), 401, "a member's own bot: signed for ours, not theirs");
  assert.equal(await save(data(9, 43), "TG_KEY", "s", "new"), 200);
  assert.equal(env().TG_KEY, "new");
}

// Nothing but settings.json (in) and the sealed store (out) holds the value.
const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
for (const f of walk(dir)) assert.ok(!readFileSync(f).toString("latin1").includes(VALUE), `value leaked into ${f}`);

rmSync(dir, { recursive: true, force: true });
console.log("secrets-check: ok");
process.exit(0);
