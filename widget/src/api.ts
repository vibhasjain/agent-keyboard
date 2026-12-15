// Typed client for the Agent Keyboard server. Auth header via hand-rolled getToken.
// Reads the SSE stream directly off fetch (no EventSource — we need POST + headers).

import { forceRefresh, getToken, hasStoredSession } from './auth'
import { CONFIG } from './config'

export type SseFrameHandler = (name: string, data: Record<string, unknown>) => void

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

function url(path: string): string {
  return `${CONFIG.api}${path}`
}

async function authHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
  const token = await getToken()
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(extra || {}),
  }
}

export const SIGNED_OUT = 'Signed out. Sign in again.'

/** A 401/403 while signed in can mean the session was revoked elsewhere (sign-out
 *  everywhere, password change, an admin) though the token hasn't expired. Force one
 *  refresh: true ⇒ retry once with the new token. A rejected refresh signs out
 *  (doRefresh) and throws SIGNED_OUT; a network/5xx refresh failure returns false
 *  so the caller's usual transient handling applies. */
async function reauth(status: number): Promise<boolean> {
  if ((status !== 401 && status !== 403) || !hasStoredSession()) return false
  if (await forceRefresh()) return true
  if (!hasStoredSession()) throw new HttpError(status, SIGNED_OUT)
  return false
}

/** fetch with the bearer token, retried once after a forced refresh (see reauth). */
async function authedFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const go = async () => fetch(url(path), { ...init, headers: await authHeaders(init.headers as Record<string, string> | undefined) })
  const res = await go()
  return (await reauth(res.status)) ? go() : res
}

/** Pull the server's own explanation out of an error body, if it sent one. */
function readError(body: string): string {
  try {
    const { error } = JSON.parse(body) as { error?: unknown }
    return typeof error === 'string' ? error : ''
  } catch {
    return ''
  }
}

/** The one canonical SSE-over-fetch reader (EventSource can't carry the auth header).
 *  Delivers every frame to onFrame; keepalive comment lines (":") are ignored.
 *  Resolves when the stream closes; an onFrame that throws cancels the reader. */
export async function readSse(path: string, init: RequestInit, onFrame: SseFrameHandler): Promise<void> {
  const res = await authedFetch(path, init)
  if (!res.ok || !res.body) {
    // The server explains itself in {error} on every rejection, not just 404s —
    // reading it only there turned "site not in the allow-list" into "/path -> 500".
    // Body is JSON on a reject (the stream only starts on success), so this can't
    // eat a live stream.
    const detail = res.ok ? '' : await res.text().then(readError).catch(() => '')
    throw new HttpError(res.status, detail || `${path} -> ${res.status}`)
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''

  const handleFrame = (frame: string) => {
    let name = ''
    const dataLines: string[] = []
    for (const raw of frame.split('\n')) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (line.startsWith(':')) continue // keepalive / comment
      if (line.startsWith('event:')) name = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
    }
    if (!name) return
    let data: Record<string, unknown> = {}
    try {
      data = dataLines.length ? JSON.parse(dataLines.join('\n')) : {}
    } catch {
      /* malformed frame data; deliver the event with an empty payload */
    }
    onFrame(name, data)
  }

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let idx = buf.indexOf('\n\n')
      while (idx >= 0) {
        handleFrame(buf.slice(0, idx))
        buf = buf.slice(idx + 2)
        idx = buf.indexOf('\n\n')
      }
    }
    if (buf.trim()) handleFrame(buf)
  } catch (e) {
    reader.cancel().catch(() => {})
    throw e
  }
}

async function jsonFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await authedFetch(path, { ...init, headers: { 'Content-Type': 'application/json', ...(init?.headers as Record<string, string>) } })
  if (!res.ok) throw new HttpError(res.status, `${path} -> ${res.status}`)
  return (await res.json()) as T
}

// -- Protocol types -----------------------------------------------------------
export type JobStatus = 'queued' | 'running' | 'done' | 'error' | 'interrupted'

export interface JobRow {
  job_id: string
  site_id: string
  priority?: number
  status: JobStatus
  status_line?: Record<string, unknown> | string | null
  result?: unknown
  error?: string
  created_at?: string
  updated_at?: string
}

export interface GitInfo {
  changed?: boolean
  pushed?: boolean
  headSha?: string
  branch?: string
  dirty?: boolean
  files?: string[] // paths the turn's commits touched
}

export type ConversationPart = { type: 'text'; text: string } | { type: 'tools'; tools: string[] }

export interface ConversationMessage {
  id: string
  // 'system' + kind:'compact' marks an auto-compaction point (the Claude session
  // compacts over time); rendered as a divider, not a bubble.
  role: 'user' | 'assistant' | 'system'
  kind?: 'compact'
  text: string
  tools?: unknown
  /** Ordered assistant content; absent on older servers and client-only demo turns. */
  parts?: ConversationPart[]
  attachments?: number
  photos?: number
  // Who typed a user turn (email). Absent on turns from before sender tagging
  // shipped — those render without a name tag.
  sender?: string
  /** A teammate note (never seen by the agent): who it's for. */
  to?: string[]
  // Client-only demo messages may carry visible attachment previews. The real
  // conversation API does not need to return these fields.
  thumbs?: string[]
  files?: string[]
  images?: string[]
  // Which of this turn's options was tapped, when the answer that follows doesn't
  // say so on its own (the scripted tour rewrites the label into a real prompt).
  chosenOption?: string
  ts?: number | string
}

export interface UploadResult {
  id: string
  path: string
  kind?: 'photo' | 'file'
  name?: string
  mime?: string
  size?: number
}

export interface RealtimeToken {
  value: string
  expires_at?: number
  session_type?: string
  model?: string
}

// -- Endpoints ----------------------------------------------------------------
/** The user's time zone, so the agent knows their local time (server/src/claude.ts buildPrompt). */
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;

export const api = {
  /** POST a new message; the response IS the SSE stream (fetch-reader). */
  sendMessage: (
    siteId: string,
    body: { text: string; page: string; idemKey: string; attachmentIds?: string[] },
    onFrame: SseFrameHandler,
    signal?: AbortSignal,
  ): Promise<void> =>
    readSse(
      `/sites/${encodeURIComponent(siteId)}/messages`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, tz }), signal },
      onFrame,
    ),

  /** Re-attach to a running/known job: replays state, then live frames. 404 ⇒ throws HttpError(404). */
  jobStream: (jobId: string, onFrame: SseFrameHandler): Promise<void> =>
    readSse(`/jobs/${encodeURIComponent(jobId)}/stream`, { method: 'GET' }, onFrame),

  /** The site's notes, flat in sidebar order (for [[mention]] autocomplete). */
  listNotes: (siteId: string): Promise<{ name: string; folder?: string }[]> =>
    jsonFetch(`/sites/${encodeURIComponent(siteId)}/notes`),

  /** Everyone with access to this site (you included), for @mention autocomplete. `canEmail`: the server can email them. */
  teammates: (siteId: string): Promise<{ email: string; handle: string; canEmail: boolean }[]> =>
    jsonFetch(`/sites/${encodeURIComponent(siteId)}/teammates`),

  /** Leave a note for the @mentioned teammates: saved to the chat (and emailed if `notify`), no agent turn. */
  teamNote: (siteId: string, text: string, notify = false): Promise<ConversationMessage> =>
    jsonFetch(`/sites/${encodeURIComponent(siteId)}/teamnotes`, {
      method: 'POST',
      body: JSON.stringify({ text, page: location.pathname, notify }),
    }),

  listJobs: (siteId: string): Promise<{ jobs: JobRow[] }> =>
    jsonFetch(`/jobs?siteId=${encodeURIComponent(siteId)}&page=${encodeURIComponent(location.pathname)}`),

  /** The live site's open sandboxes (the menu's switcher). */
  listSandboxes: (siteId: string): Promise<{ sandboxes: { name: string; url: string; createdBy: string | null; lastActivity: string }[]; current?: { name: string; liveUrl: string } }> =>
    jsonFetch(`/sites/${encodeURIComponent(siteId)}/sandboxes`),

  /** A single-use sign-in token to carry this session to a sandbox preview. */
  handoff: (): Promise<{ token_hash: string }> => jsonFetch('/auth/handoff', { method: 'POST' }),

  /** Forcefully stop a running job. The job's stream then delivers a terminal error. */
  cancelJob: (jobId: string): Promise<{ stopped: boolean }> =>
    jsonFetch(`/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }),

  /** Inject a follow-up message into a running streaming session (409 if it's not open). */
  appendMessage: (siteId: string, jobId: string, text: string, attachmentIds?: string[], idemKey?: string): Promise<{ ok: boolean }> =>
    jsonFetch(`/sites/${encodeURIComponent(siteId)}/jobs/${encodeURIComponent(jobId)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text, attachmentIds, tz, idemKey }),
    }),

  /** Clean slate: stop active work, reset checkout to origin, and clear conversation context.
   *  Sends the page so a page-scoped site restarts only this page's conversation. */
  restartSite: (siteId: string): Promise<{ ok: boolean; cleared?: boolean; reset?: unknown }> =>
    jsonFetch(`/sites/${encodeURIComponent(siteId)}/restart`, { method: 'POST', body: JSON.stringify({ page: location.pathname }) }),

  /** On-demand compaction of the site's Claude session (settings-menu "Compact"). */
  compact: (siteId: string): Promise<{ compacted: boolean }> =>
    jsonFetch(`/sites/${encodeURIComponent(siteId)}/compact`, { method: 'POST', body: JSON.stringify({ page: location.pathname }) }),

  conversation: (siteId: string, opts: { limit?: number; before?: string } = {}): Promise<{ messages: ConversationMessage[]; cursor: string | null }> => {
    const q = new URLSearchParams()
    q.set('limit', String(opts.limit ?? 40))
    q.set('page', location.pathname)
    if (opts.before) q.set('before', opts.before)
    return jsonFetch(`/sites/${encodeURIComponent(siteId)}/conversation?${q.toString()}`)
  },

  /** Upload one photo (multipart, field 'photo', <=15MB). onProgress in 0..1. */
  uploadPhoto: (siteId: string, file: Blob, filename: string, onProgress?: (p: number) => void): Promise<UploadResult> =>
    xhrUpload(url(`/sites/${encodeURIComponent(siteId)}/uploads`), 'photo', file, filename, onProgress),

  /** Upload one arbitrary file (multipart, field 'file', <=15MB). onProgress in 0..1. */
  uploadFile: (siteId: string, file: Blob, filename: string, onProgress?: (p: number) => void): Promise<UploadResult> =>
    xhrUpload(url(`/sites/${encodeURIComponent(siteId)}/uploads`), 'file', file, filename, onProgress),

  /** Spec 37: key names (never values) in the site's env, and the agent's reveal-able values. */
  secrets: (siteId: string): Promise<{ env: string[]; out: { name: string; last4: string }[] }> =>
    jsonFetch(`/sites/${encodeURIComponent(siteId)}/secrets`),
  saveSecret: (siteId: string, name: string, value: string): Promise<unknown> =>
    jsonFetch(`/sites/${encodeURIComponent(siteId)}/secrets`, { method: 'POST', body: JSON.stringify({ name, value }) }),
  /** DELETE a saved key, or (out) forget a revealed value; GET (out) reveals one. */
  secret: (siteId: string, name: string, out: boolean, method = 'GET'): Promise<{ value: string }> =>
    jsonFetch(`/sites/${encodeURIComponent(siteId)}/secrets/${out ? 'out/' : ''}${name}`, { method }),

  /** Spec 41: Telegram notifications for the signed-in user on this site. */
  telegram: (siteId: string, method = 'GET', body?: { on: boolean }): Promise<{ available: boolean; linked: boolean; on: boolean; bot?: string }> =>
    jsonFetch(`/sites/${encodeURIComponent(siteId)}/telegram`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }),
  telegramLink: (siteId: string): Promise<{ url: string }> =>
    jsonFetch(`/sites/${encodeURIComponent(siteId)}/telegram/link`, { method: 'POST' }),

  realtimeToken: (): Promise<RealtimeToken> => jsonFetch(`/realtime/token`, { method: 'POST' }),
}

/** Authenticated view-only browser stream. Abort tears down the server viewer. */
export const screenStream = (
  siteId: string,
  onFrame: SseFrameHandler,
  signal: AbortSignal,
): Promise<void> =>
  readSse(`/sites/${encodeURIComponent(siteId)}/screen`, { method: 'GET', signal }, onFrame)

// XHR (not fetch) so we get upload progress events for the chip's progress ring.
async function xhrUpload(...args: Parameters<typeof xhrUploadOnce>): Promise<UploadResult> {
  try {
    return await xhrUploadOnce(...args)
  } catch (e) {
    if (e instanceof HttpError && (await reauth(e.status))) return xhrUploadOnce(...args)
    throw e
  }
}

async function xhrUploadOnce(
  fullUrl: string,
  field: 'photo' | 'file',
  file: Blob,
  filename: string,
  onProgress?: (p: number) => void,
): Promise<UploadResult> {
  const token = await getToken()
  const form = new FormData()
  form.append(field, file, filename)
  return new Promise<UploadResult>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', fullUrl)
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`)
    xhr.upload.onprogress = (e) => {
      if (onProgress && e.lengthComputable) onProgress(e.loaded / e.total)
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as UploadResult)
        } catch {
          reject(new Error('bad upload response'))
        }
      } else {
        reject(new HttpError(xhr.status, `upload -> ${xhr.status}`))
      }
    }
    xhr.onerror = () => reject(new Error('upload failed'))
    xhr.send(form)
  })
}
