// Telegram notifications (Notes spec 41). A member links their Telegram chat once (the settings menu's "Connect
// Telegram" → t.me/<bot>?start=<code>), turns it on per site, and then gets one message per turn of theirs (done,
// failed, shipped), when a sandbox they made is published, and for each mention emailed to them. Replying to one
// (or a plain message, which goes to the page of the last one) is sent to that page as them, like typing in the bar.
// Photos and files sent in come attached (staged like bar uploads); images a turn shows go out under its message.
// Two ways: this server's own bot (TELEGRAM_BOT_TOKEN, self-hosted; links in telegram.json), or on a hosted Sprite
// (AK_FEEDBACK_KEY, spec 42) each member's own bot: Connect asks the control plane's master bot for a link, which makes
// them a bot (Telegram's managed bots), keeps its token in a Sprites connector only this Sprite may use, points its
// webhook at our POST /telegram/managed, and hands us { api: the connector's gateway URL, bot, owner, secret }
// (telegramSetBot). Messages then go straight between Telegram and this Sprite. Neither: hidden.
// Sends are best-effort and never hold up a turn.

import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { checkoutPath, readDataFile, writeDataFile } from "./checkouts.js";
import { siteMembers } from "./auth.js";
import { closedReason, getSandbox, joinLink, liveOrigin, parentId } from "./sandboxes.js";
import { getSite } from "./sites.js";
import { stageFileUpload, stageUpload } from "./photos.js";
import { SECRET_NAME } from "./secrets.js";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? "";
const CLOUD_KEY = process.env.AK_FEEDBACK_KEY ?? "";
const CLOUD = new URL(process.env.AK_FEEDBACK_URL || "https://agent-keyboard-cloud.fly.dev/cloud/feedback").origin;
export const telegramMode: "bot" | "cloud" | null = TOKEN ? "bot" : CLOUD_KEY ? "cloud" : null;
/** The webhook's secret_token, derived from the bot token so there's nothing else to configure. */
export const webhookSecret = TOKEN ? createHash("sha256").update(`ak-telegram:${TOKEN}`).digest("hex").slice(0, 48) : "";
const MAX = 4096; // Telegram's limit for one message
const MAX_FILE = 15 * 1024 * 1024; // like the bar's uploads (Telegram itself hands bots at most 20 MB)
const WAIT_MS = 120_000; // a watched turn waits this long for the sender's next message before notifying

const isEmail = (s?: string | null): s is string => !!s && /^[^@\s]+@[^@\s]+$/.test(s);
const member = async (siteId: string, email: string) =>
  (await siteMembers(parentId(siteId))).some((e) => e.toLowerCase() === email.toLowerCase());
const retry = <T>(f: () => Promise<T>): Promise<T> => f().catch(async () => (await new Promise((r) => setTimeout(r, 3000)), f()));

export interface Status {
  available: boolean;
  linked: boolean;
  on: boolean;
  bot?: string; // spec 42: their own bot's username
}

// ─── transports ───────────────────────────────────────────────────────────

/** A Bot API call: our own bot, or `base` (a member's bot, through its Sprites connector, which adds the token). A
 *  FormData body goes as multipart (file uploads). */
async function bot<T = unknown>(method: string, body: Record<string, unknown> | FormData, base = `https://api.telegram.org/bot${TOKEN}`): Promise<T> {
  const form = body instanceof FormData;
  const r = await fetch(`${base}/${method}`, {
    method: "POST",
    headers: form ? {} : { "Content-Type": "application/json" },
    body: form ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(form ? 60_000 : 15_000),
  });
  const j = (await r.json().catch(() => null)) as { ok?: boolean; result?: T; description?: string } | null;
  if (!j?.ok) throw new Error(`telegram ${method}: ${j?.description ?? r.status}`); // never the URL: it holds the token
  return j.result as T;
}

/** The control plane (hosted Sprites): authed by this Sprite's key, plus the user's own session where it acts for them. */
async function cloud<T>(path: string, body: Record<string, unknown>, auth?: string): Promise<T> {
  const r = await fetch(`${CLOUD}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-ak-feedback": CLOUD_KEY, ...(auth ? { Authorization: auth } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const j = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw Object.assign(new Error(j.error ?? `Agent Keyboard answered ${r.status}`), { status: r.status });
  return j;
}

// ─── own-bot state ────────────────────────────────────────────────────────

interface Target {
  site: string; // may be a sandbox
  page: string;
}
interface Bot {
  api: string; // the connector's gateway URL
  files?: string; // a second connector's, for file downloads (bots handed over before photos and files lack it)
  bot: string; // its username
  owner: number; // the member's Telegram id (= their private chat with it)
  secret: string; // its webhook's secret_token
  paused?: boolean; // /stop in the bot, or turned off in the menu
}
interface State {
  bots?: Record<string, Bot>; // spec 42: lowercased email → their own bot for this site
  links: Record<string, { chat: number; sites: string[] }>; // lowercased email → their chat and the live sites that are on
  msgs: Record<string, Target>; // "<chat>:<message_id>" of a notification → where a reply to it goes
  last: Record<string, Target>; // chat → the last notification's target (plain messages go there)
}
const FILE = "agent-keyboard/telegram.json";
let loading: Promise<State> | null = null;
const load = () =>
  (loading ??= readDataFile(FILE).then((raw) => {
    try {
      return JSON.parse(raw ?? "") as State;
    } catch {
      return { links: {}, msgs: {}, last: {} };
    }
  }));
const save = async () => writeDataFile(FILE, JSON.stringify(await load()));
const codes = new Map<string, { email: string; site: string; exp: number }>(); // single-use /start codes, 10 min

let publicUrl = (process.env.AK_PUBLIC_URL ?? "").replace(/\/$/, ""); // where the "Enter NAME" page opens
let botName: Promise<string> | null = null;
/** The bot's username, and its webhook pointed here (once per process). */
function ensureBot(origin: string): Promise<string> {
  botName ??= (async () => {
    const me = await bot<{ username: string }>("getMe", {});
    publicUrl ||= origin.replace(/\/$/, "");
    await bot("setWebhook", { url: `${publicUrl}/telegram/webhook`, secret_token: webhookSecret, allowed_updates: ["message", "callback_query"] });
    return me.username;
  })().catch((e) => {
    botName = null;
    throw e;
  });
  return botName;
}
if (TOKEN && process.env.AK_PUBLIC_URL) ensureBot("").catch((e) => console.error(`[telegram] webhook: ${e.message}`)); // (re)point it at boot

// ─── the settings menu ────────────────────────────────────────────────────

export async function telegramStatus(siteId: string, email: string): Promise<Status> {
  const b = (await load()).bots?.[email.toLowerCase()];
  if (b) return { available: true, linked: true, on: !b.paused, bot: b.bot };
  if (telegramMode === "cloud") return { available: true, linked: false, on: false }; // no bot of their own yet
  if (!telegramMode) return { available: false, linked: false, on: false };
  const l = (await load()).links[email.toLowerCase()];
  return { available: true, linked: !!l, on: !!l?.sites.includes(parentId(siteId)) };
}

/** A single-use deep link that connects the tapper's Telegram to `email` and turns this site on. */
export async function telegramLink(siteId: string, email: string, auth: string | undefined, origin: string): Promise<{ url: string }> {
  if (telegramMode === "cloud") return cloud("/cloud/telegram/link", { managed: true }, auth); // spec 42: their own bot
  const name = await ensureBot(origin);
  const now = Date.now();
  for (const [c, v] of codes) if (v.exp < now) codes.delete(c);
  const code = randomBytes(12).toString("base64url");
  codes.set(code, { email: email.toLowerCase(), site: parentId(siteId), exp: now + 10 * 60_000 });
  return { url: `https://t.me/${name}?start=${code}` };
}

export async function telegramSet(siteId: string, email: string, on: boolean): Promise<Status> {
  const b = (await load()).bots?.[email.toLowerCase()];
  if (b) return (b.paused = !on), await save(), telegramStatus(siteId, email);
  const l = (await load()).links[email.toLowerCase()];
  if (l) {
    const site = parentId(siteId);
    l.sites = l.sites.filter((s) => s !== site).concat(on ? [site] : []);
    await save();
  }
  return telegramStatus(siteId, email);
}

export async function telegramDisconnect(email: string, auth?: string): Promise<void> {
  const s = await load();
  const b = s.bots?.[email.toLowerCase()];
  if (b) {
    // The webhook goes while the connector still works; then the control plane removes the connector (it keeps the
    // bot's id, so a reconnect reuses the bot).
    await bot("sendMessage", { chat_id: b.owner, text: "Disconnected from Agent Keyboard. Connect again from the bar's settings menu." }, b.api).catch(() => {});
    await bot("deleteWebhook", {}, b.api).catch((e) => console.error(`[telegram] deleteWebhook: ${(e as Error).message}`));
    delete s.bots![email.toLowerCase()];
    await save();
    return void (await cloud("/cloud/telegram/unbot", {}, auth));
  }
  const l = s.links[email.toLowerCase()];
  if (!l) return;
  delete s.links[email.toLowerCase()];
  delete s.last[l.chat];
  await save();
  await bot("sendMessage", { chat_id: l.chat, text: "Disconnected from Agent Keyboard. You won't get any more messages here." }).catch(() => {});
}

// ─── out ──────────────────────────────────────────────────────────────────

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** Our replies' Markdown as Telegram HTML (bold, code, links, headings, bullets). Every tag is emitted in pairs, so it always parses. */
export const tgHtml = (md: string) =>
  md
    .split(/(```[\s\S]*?```)/)
    .map((part, i) => {
      if (i % 2) return `<pre>${esc(part.replace(/^```[^\n]*\n?/, "").replace(/\n?```$/, ""))}</pre>`;
      // inline code out as placeholders first, so bold around it (**`abc123` done**) still pairs up
      const code: string[] = [];
      return esc(part.replace(/\0/g, "").replace(/`([^`\n]+)`/g, (_, c: string) => `\0${code.push(c) - 1}\0`))
        .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
        .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>')
        .replace(/^#{1,6} +(.+)$/gm, "<b>$1</b>")
        .replace(/^(\s*)[-*] /gm, "$1• ")
        .replace(/\0(\d+)\0/g, (_, n: string) => `<code>${esc(code[+n]!)}</code>`);
    })
    .join("");
/** sendMessage as HTML, falling back to the plain text if Telegram can't parse it. A ```options block becomes tap buttons
 *  (each sends its line back, like the bar's); a ```secret block a button that opens SECRET_PAGE for `at`. */
const sendRich = (chat: number | string, text: string, at: Target, base?: string) => {
  const opts: string[] = [], links: { text: string; url?: string; web_app?: { url: string } }[] = [];
  // A sign-in block: a button (after the options, whose taps are looked up by row index) to SIGNIN_PAGE, which opens the real
  // browser. A plain URL button opens Telegram's in-app one: no saved logins, and some sign-ins refuse it. It stays the fallback
  // without a public https address, or for a link so long that Telegram might reject the message.
  text = text.replace(/\n*```signin[^\n]*\n(https:\/\/\S+)(?:\n([^\n`]+))?\n?```/g, (_, url: string, label?: string) => {
    const page = `${publicUrl}/telegram/signin?${new URLSearchParams({ url })}`;
    return links.push({ text: (label?.trim() || "Sign in").slice(0, 200), ...(page.startsWith("https://") && page.length <= 2048 ? { web_app: { url: page } } : { url }) }), "";
  });
  if (publicUrl.startsWith("https://"))
    text = text.replace(/\n*```secret[^\n]*\n([^\n`]+)(?:\n([^`]*?))?\n?```/g, (block, n: string, hint?: string) => {
      const name = n.trim();
      if (!SECRET_NAME.test(name)) return block;
      const q = new URLSearchParams({ ...at, name, hint: (hint ?? "").trim().slice(0, 300) });
      return links.push({ text: `Enter ${name}`, web_app: { url: `${publicUrl}/telegram/secret?${q}` } }), "";
    });
  text = text.replace(/\n*```options[^\n]*\n([\s\S]*?)\n?```/g, (_, b: string) => (opts.push(...b.split("\n").map((l) => l.trim()).filter(Boolean)), ""));
  const rows = [...opts.slice(0, 20).map((o, i) => [{ text: o.slice(0, 200), callback_data: `o${i}` }]), ...links.map((l) => [l])];
  const body = { chat_id: chat, link_preview_options: { is_disabled: true }, ...(rows.length && { reply_markup: { inline_keyboard: rows } }) };
  return bot<{ message_id: number }>("sendMessage", { ...body, text: tgHtml(text), parse_mode: "HTML" }, base).catch((e: Error) =>
    /can't parse/i.test(e.message) ? bot<{ message_id: number }>("sendMessage", { ...body, text }, base) : Promise.reject(e), // not after a timeout: it may have sent
  );
};

/** Fit `body` + `tail` into one message, cutting the body. */
const fit = (body: string, tail: string) => (body.length + tail.length <= MAX ? body + tail : body.slice(0, MAX - tail.length - 1) + "…" + tail);

/** Send `text` to `email` about `siteId` (a sandbox counts as its live site) if they're a member and turned it on there. Never throws. */
export async function notify(siteId: string, email: string | undefined, text: string, page = "/", files: string[] = []): Promise<void> {
  if (!telegramMode || !isEmail(email)) return;
  try {
    if (!(await member(siteId, email))) return;
    const s = await load();
    const b = s.bots?.[email.toLowerCase()];
    if (b?.paused) return;
    const chat = b ? b.owner : s.links[email.toLowerCase()]?.chat; // a Sprite has no links: only own bots
    if (!chat || (!b && !s.links[email.toLowerCase()]!.sites.includes(parentId(siteId)))) return;
    const m = await retry(() => sendRich(chat, text, { site: siteId, page }, b?.api));
    for (const f of files) {
      // The images the turn showed in the bar (.tmp/outputs/), each as a photo under the message (a GIF as a file, so it keeps moving).
      const gif = /\.gif$/i.test(f);
      const form = new FormData();
      form.set("chat_id", String(chat));
      form.set("reply_parameters", JSON.stringify({ message_id: m.message_id }));
      form.set(gif ? "document" : "photo", new Blob([await readFile(f)]), basename(f));
      await bot(gif ? "sendDocument" : "sendPhoto", form, b?.api).catch((e) => console.error(`[telegram] ${siteId}: image failed: ${(e as Error).message}`));
    }
    s.msgs[`${chat}:${m.message_id}`] = s.last[chat] = { site: siteId, page };
    const keys = Object.keys(s.msgs);
    for (const k of keys.slice(0, Math.max(0, keys.length - 500))) delete s.msgs[k];
    await save();
  } catch (e) {
    console.error(`[telegram] ${siteId}: notify failed: ${(e as Error).message}`);
  }
}

/** The host members know a site by: a hosted Sprite's custom domain (AK_LIVE_URL), not its own sprites.app address. */
const host = (id: string) => {
  const s = getSite(id);
  return !s ? id : s.sandboxOf ? s.domain : new URL(liveOrigin(undefined, s)).host;
};
const lastSent = new Map<string, number>(); // "<live site>\n<email>" → when they last sent a message there
/** The sender just sent a message on this site (a watched turn's notice is skipped if they answer in time). */
export function telegramTouch(siteId: string, email?: string): void {
  if (telegramMode && isEmail(email)) lastSent.set(`${parentId(siteId)}\n${email.toLowerCase()}`, Date.now());
}

let pending = 0; // watched turns whose notice is still waiting
/** Notices still waiting to go out: a hosted Sprite must stay awake for them. */
export const telegramPending = (): boolean => pending > 0;

/** A turn ended: tell its sender now if no tab is watching it, else in 2 min unless they've sent another message by then. */
export function notifyTurn(t: {
  siteId: string;
  page: string;
  sender?: string;
  ask: string;
  reply?: string;
  error?: string;
  shipped?: { subject: string; url?: string };
  files?: string[]; // absolute paths of the images the turn showed
  watching: boolean;
}): void {
  const site = getSite(t.siteId);
  if (!telegramMode || !site) return;
  // No person behind it (a cron run, a message from Agent Keyboard itself): tell every member with Telegram on for this
  // site, but only when it needs them: it failed, shipped, or its reply asks them to pick (an options block).
  if (t.sender === "cron@internal" || !isEmail(t.sender)) {
    if (!t.error && !t.shipped && !/^```options\b/m.test(t.reply ?? "")) return;
    const ask = `${t.sender === "cron@internal" ? "Scheduled run" : "From Agent Keyboard"}: ${t.ask.trim().slice(0, 200)}${t.ask.trim().length > 200 ? "…" : ""}`;
    void siteMembers(parentId(t.siteId)).then((ms) => ms.forEach((m) => notifyTurn({ ...t, sender: m, ask, watching: false })));
    return;
  }
  const sender = t.sender;
  const page = t.page.startsWith("/") ? t.page : "/";
  const ended = Date.now();
  const sb = site.sandboxOf ? getSandbox(t.siteId) : undefined;
  const parent = sb && getSite(parentId(t.siteId));
  const open = sb && parent ? joinLink(sb, parent, page) : `https://${host(t.siteId)}${page}`;
  const where = `${host(t.siteId)}${page === "/" ? "" : page}${site.sandboxOf ? ` (sandbox ${t.siteId.split("--sb-")[1]})` : ""}`;
  const body = `${t.error ? `⚠ Failed on ${where}` : `✓ ${where}`}\n\n${/^(Scheduled run|From Agent Keyboard): /.test(t.ask) ? "" : "You: "}${t.ask.trim()}\n\n${t.error ? `Error: ${t.error}` : (t.reply ?? "").trim() || "(no reply)"}`;
  const tail = `${t.shipped ? `\n\nShipped: ${t.shipped.subject}${t.shipped.url ? `\n${t.shipped.url}` : ""}` : ""}\n\nOpen: ${open}\nReply to this message to answer.`;
  const send = () => (lastSent.get(`${parentId(t.siteId)}\n${sender.toLowerCase()}`) ?? 0) <= ended && void notify(t.siteId, sender, fit(body, tail), page, t.files);
  // A hosted Sprite freezes soon after the turn, so the timer can fire only at the next wake: usually their own next
  // message, whose request is handled after overdue timers. Fired late, look again in 10 s, once that message has counted.
  // The watcher keeps it awake while one is pending (telegramPending, GET /wake), so the timer fires on time.
  const wait = (ms: number): void => {
    const due = Date.now() + ms;
    pending++;
    setTimeout(() => (pending--, Date.now() > due + 5_000 ? wait(10_000) : send()), ms).unref();
  };
  if (t.watching) wait(WAIT_MS);
  else send();
}

// ─── in ───────────────────────────────────────────────────────────────────

/** A Telegram message for `siteId`'s `page` from `email`: sent like the bar, if they're still a member. The status. */
export async function telegramInbound(siteId: string, email: string, text: string, page: string, attachmentIds: string[] = []): Promise<number> {
  if (!getSite(siteId)) return 404;
  if (!isEmail(email) || !(await member(siteId, email))) return 403;
  const r = await fetch(`http://127.0.0.1:${process.env.PORT ?? 8080}/sites/${siteId}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-ak-internal": process.env.AK_INTERNAL_SECRET ?? "" },
    body: JSON.stringify({ text, page, sender: email, attachmentIds }),
  });
  void r.body?.cancel(); // the response is the job's stream; the job runs on without it
  return r.status;
}

interface Message {
  message_id: number;
  chat: { id: number; type: string };
  from?: { id: number };
  text?: string;
  caption?: string;
  photo?: { file_id: string; file_size?: number }[];
  document?: { file_id: string; file_size?: number; file_name?: string; mime_type?: string };
  reply_to_message?: { message_id: number };
  reply_markup?: { inline_keyboard?: { text: string }[][] };
}
interface Update {
  message?: Message;
  callback_query?: { id: string; data?: string; from?: { id: number }; message?: Message };
}

/** Spec 42: the control plane hands over (or, with null, takes back) a member's own bot for this site. */
export async function telegramSetBot(siteId: string, email: string, b: Omit<Bot, "paused"> | null): Promise<void> {
  const s = await load();
  const key = email.toLowerCase();
  if (!b) delete s.bots?.[key];
  else {
    (s.bots ??= {})[key] = { api: b.api, files: b.files, bot: b.bot, owner: b.owner, secret: b.secret };
    s.last[b.owner] ??= { site: parentId(siteId), page: "/" }; // a plain message before any notification goes to the home page
  }
  await save();
}

/** Spec 42: an update from a member's own bot, found by its webhook's secret_token; false if none matches. */
export async function telegramManaged(secret: string, u: Update): Promise<boolean> {
  const got = Buffer.from(secret);
  const hit = Object.entries((await load()).bots ?? {}).find(([, b]) => b.secret.length === got.length && timingSafeEqual(Buffer.from(b.secret), got));
  if (!hit) return false;
  await telegramUpdate(u, { email: hit[0], bot: hit[1] });
  return true;
}

/** One update from our own bot's webhook (already checked against webhookSecret), or from a member's own bot (`own`). */
export async function telegramUpdate(u: Update, own?: { email: string; bot: Bot }): Promise<void> {
  const call = (method: string, body: Record<string, unknown>) => bot(method, body, own?.bot.api);
  const cq = u.callback_query;
  if (own && (cq?.from ?? u.message?.from)?.id !== own.bot.owner) return; // only its owner's words count
  const tap = cq?.message && /^o(\d+)$/.exec(cq.data ?? "");
  if (cq) await call("answerCallbackQuery", { callback_query_id: cq.id }).catch(() => {});
  // A tapped option button: its label, sent as a reply to the notification it's on.
  const m: Message | undefined = tap
    ? { ...cq.message!, text: cq.message!.reply_markup?.inline_keyboard?.[+tap[1]!]?.[0]?.text, reply_to_message: cq.message }
    : u.message;
  if (!m || m.chat?.type !== "private") return;
  const chat = m.chat.id;
  const text = (m.text ?? m.caption ?? "").trim();
  const file = m.document ?? m.photo?.at(-1); // a photo comes in several sizes, the largest last
  const say = (t: string) => call("sendMessage", { chat_id: chat, text: t, reply_parameters: { message_id: m.message_id } }).catch(() => {});
  const s = await load();
  const connect = "Open the Agent Keyboard bar on your site, then tap Connect Telegram in its settings menu.";
  const start = /^\/start(?:\s+(\S+))?$/.exec(text);
  if (own) {
    const home = (s.last[chat] ? host(s.last[chat]!.site) : "your site");
    if (start) return void ((own.bot.paused = false), await save(), say(`Connected to ${home} as ${own.email}. You'll get a message here when your requests there finish. Reply to one to answer it, or send a message to start a new request. /stop pauses.`));
    if (text === "/stop") return void ((own.bot.paused = true), await save(), say("Paused: no messages until you send /start."));
    if (own.bot.paused) return void say("Paused. Send /start to turn me back on.");
  } else if (start) {
    const c = codes.get(start[1] ?? "");
    codes.delete(start[1] ?? "");
    if (!c || c.exp < Date.now()) return void say(`That link has expired. ${connect}`);
    for (const [e, l] of Object.entries(s.links)) if (l.chat === chat && e !== c.email) delete s.links[e]; // one email per chat
    const l = (s.links[c.email] ??= { chat, sites: [] });
    l.chat = chat;
    if (!l.sites.includes(c.site)) l.sites.push(c.site);
    s.last[chat] = { site: c.site, page: "/" }; // a plain message before any notification goes to its home page
    await save();
    return void say(`Connected to ${host(c.site)} as ${c.email}. You'll get a message here when your requests there finish. Reply to one to answer it, or send a message to start a new request. /stop disconnects.`);
  }
  const email = own?.email ?? Object.keys(s.links).find((e) => s.links[e]!.chat === chat);
  if (!email) return void say(`This chat isn't connected. ${connect}`);
  if (text === "/stop") return void (await telegramDisconnect(email));
  if (!text && !file) return void say("Only text, photos and files for now: voice notes and videos aren't sent yet.");
  if ((file?.file_size ?? 0) > MAX_FILE) return void say("That file is too big (15 MB at most).");
  if (text.startsWith("/")) return void say(`Send a message to start a request, or reply to a notification to answer it. /stop ${own ? "pauses" : "disconnects"}.`);
  const replied = m.reply_to_message ? s.msgs[`${chat}:${m.reply_to_message.message_id}`] : undefined;
  let to = replied ?? s.last[chat];
  if (!to) return void say("Nothing to answer yet. Reply to a notification once you get one.");
  let msg = text;
  const closed = closedReason(getSandbox(to.site));
  if (closed) { // a closed sandbox's thread carries on with the live site's agent
    msg = `[Sent from Telegram in the thread of sandbox ${to.site.split("--sb-")[1]}, which ${closed}.]\n\n${text}`;
    to = { site: parentId(to.site), page: to.page };
  }
  const domain = `${host(to.site)}${to.page === "/" ? "" : to.page}`;
  if (!own && !s.links[email]!.sites.includes(parentId(to.site)))
    return void say(`Telegram is off for ${domain}, so nothing was sent. Turn it on from the bar's settings menu.`);
  let ids: string[] = [];
  if (file && existsSync(checkoutPath(to.site))) {
    // Downloaded and staged like the bar's uploads (.tmp/uploads/), then attached to the message.
    const files = own ? own.bot.files : `https://api.telegram.org/file/bot${TOKEN}`;
    if (!files) return void say("To send photos and files, reconnect: tap Connect Telegram in the bar's settings menu again.");
    try {
      const f = (await call("getFile", { file_id: file.file_id })) as { file_path?: string };
      if (!f.file_path) throw new Error("no file_path");
      const r = await fetch(`${files}/${f.file_path}`, { signal: AbortSignal.timeout(60_000) });
      if (!r.ok) throw new Error(`download ${r.status}`); // never the URL: it holds the token
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > MAX_FILE) return void say("That file is too big (15 MB at most).");
      ids = [(m.document ? await stageFileUpload(to.site, buf, m.document.file_name ?? "file", m.document.mime_type) : await stageUpload(to.site, buf)).id];
    } catch (e) {
      console.error(`[telegram] ${to.site}: attachment failed: ${(e as Error).message}`);
      return void say("Couldn't fetch that file from Telegram. Try again in a minute.");
    }
  }
  const code = await telegramInbound(to.site, email, msg, to.page, ids).catch(() => 502);
  if (code !== 200)
    return void say(code === 403 ? `You're no longer a member of ${domain}.` : code === 410 ? "That sandbox is closed. Open the live site to continue." : `Couldn't send it (${code}). Try again in a minute.`);
  if (tap) await Promise.all([call("editMessageReplyMarkup", { chat_id: chat, message_id: m.message_id }).catch(() => {}), say(`→ ${text}`)]);
  else if (replied && !closed) await call("setMessageReaction", { chat_id: chat, message_id: m.message_id, reaction: [{ type: "emoji", emoji: "👀" }] }).catch(() => say("Sent."));
  else await say(`→ ${domain}${closed ? ` (that sandbox ${closed})` : ""}`);
}

// ─── keys (spec 37's `secret NAME` card, as a Mini App) ───────────────────

/** Telegram's Ed25519 key for Mini App data (core.telegram.org/bots/webapps, "Third-Party Use"). Used instead of the
 *  bot-token HMAC because a hosted Sprite never has its bots' tokens. The override is for secrets-check. */
const WEBAPP_KEY = createPublicKey({
  key: Buffer.from("302a300506032b6570032100" + (process.env.TELEGRAM_WEBAPP_KEY || "e7bf03a2fa4602af4580703d88dda5bb59f32ed8b02a56c187fe7d34caed242d"), "hex"),
  format: "der",
  type: "spki",
});
const botIds = new Map<string, Promise<number>>(); // a member's own bot (gateway URL) → its id
function botId(b: Bot): Promise<number> {
  if (!botIds.has(b.api)) botIds.set(b.api, bot<{ id: number }>("getMe", {}, b.api).then((m) => m.id, (e) => (botIds.delete(b.api), Promise.reject(e))));
  return botIds.get(b.api)!;
}

/** Who opened SECRET_PAGE: the email linked to the Telegram user its signed `initData` names, for the bot it was opened from. */
export async function telegramWebAppUser(initData: string): Promise<{ email: string; say: (t: string) => Promise<unknown> } | null> {
  const p = new URLSearchParams(initData);
  let id: unknown;
  try {
    id = JSON.parse(p.get("user") ?? "").id;
  } catch {}
  const age = Date.now() / 1000 - Number(p.get("auth_date"));
  if (!Number.isSafeInteger(id) || !(age > -60 && age < 3600)) return null;
  const fields = [...p].filter(([k]) => k !== "hash" && k !== "signature").map(([k, v]) => `${k}=${v}`).sort().join("\n");
  const signedFor = (b: string | number) => verify(null, Buffer.from(`${b}:WebAppData\n${fields}`), WEBAPP_KEY, Buffer.from(p.get("signature") ?? "", "base64url"));
  const s = await load();
  const as = (email: string, api?: string) => ({ email, say: (text: string) => bot("sendMessage", { chat_id: id, text }, api).catch(() => {}) });
  for (const [email, b] of Object.entries(s.bots ?? {})) if (b.owner === id && signedFor(await botId(b))) return as(email, b.api);
  const email = Object.keys(s.links).find((e) => s.links[e]!.chat === id); // a private chat's id is the person's
  return TOKEN && email && signedFor(TOKEN.split(":")[0]!) ? as(email) : null;
}
export const telegramMember = member;

/** The top of both pages a button opens inside Telegram, in the user's Telegram colours. */
const webAppHead = (title: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><title>${title}</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>
  body{margin:0;padding:24px 20px;background:var(--tg-theme-bg-color,#0a0a0a);color:var(--tg-theme-text-color,#f5f1ea);font:16px/1.5 system-ui,sans-serif}
  label{display:block;font:600 16px ui-monospace,Menlo,monospace;overflow-wrap:anywhere}
  p{margin:6px 0 0;font-size:14px;overflow-wrap:anywhere}
  input{width:100%;box-sizing:border-box;margin-top:16px;padding:12px;font:inherit;color:inherit;background:transparent;border:1px solid currentColor;border-radius:8px}
  button{width:100%;min-height:48px;margin-top:12px;border:0;border-radius:8px;font:600 16px system-ui,sans-serif;background:var(--tg-theme-button-color,#ffb86b);color:var(--tg-theme-button-text-color,#141310)}
  button:disabled{opacity:.6}
</style></head>`;

/** What the "Enter NAME" button opens inside Telegram: a password field that posts to /telegram/secret, never the chat. */
export const SECRET_PAGE = `${webAppHead("Enter a key")}
<body><form id="f">
  <label for="v" id="n"></label><p id="h"></p>
  <input id="v" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="8192" aria-describedby="h" required autofocus>
  <button id="b">Save</button>
  <p id="m" role="status">Goes straight to your site's server, not into this chat.</p>
</form>
<script>
  const $ = (id) => document.getElementById(id), q = new URLSearchParams(location.search), tg = window.Telegram?.WebApp;
  $("n").textContent = q.get("name");
  $("h").textContent = q.get("hint");
  tg?.ready();
  if (!tg?.initData) { $("m").textContent = "Open this from the button in Telegram."; $("b").disabled = true; }
  $("f").onsubmit = async (e) => {
    e.preventDefault();
    $("b").disabled = true;
    $("m").textContent = "Saving…";
    try {
      const r = await fetch("/telegram/secret", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ initData: tg.initData, site: q.get("site"), page: q.get("page"), name: q.get("name"), value: $("v").value }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || "error " + r.status);
      $("v").value = "";
      $("m").textContent = j.sent ? "Saved." : "Saved, but the agent wasn't told. Send it a message.";
      if (j.sent) setTimeout(() => tg.close(), 800);
    } catch (err) {
      $("m").textContent = "Not saved: " + err.message;
      $("b").disabled = false;
    }
  };
</script></body></html>`;

/** What a sign-in button opens inside Telegram: one tap to the real browser (`openLink`, which Telegram honours only after a tap). */
export const SIGNIN_PAGE = `${webAppHead("Sign in")}
<body>
  <p id="m" role="status"></p>
  <button id="b">Open in browser</button>
<script>
  const $ = (id) => document.getElementById(id), tg = window.Telegram?.WebApp;
  let url;
  try { url = new URL(new URLSearchParams(location.search).get("url")); } catch {}
  tg?.ready();
  if (!tg?.initData || url?.protocol !== "https:") { $("m").textContent = "Open this from the button in Telegram."; $("b").disabled = true; }
  else $("m").textContent = "Sign in at " + url.host + " in your normal browser, then come back to this chat.";
  $("b").onclick = () => {
    tg.openLink(url.href);
    setTimeout(() => tg.close(), 1000);
  };
</script></body></html>`;
