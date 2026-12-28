// The expanded full-screen chat overlay. Header (site domain, serif italic) +
// scrollable history + footer that hosts the reparented composer. History is
// fetched on FIRST expand only; older pages load via a top IntersectionObserver.

import { api, type ConversationMessage } from './api'
import { getSessionEmail, logout } from './auth'
import { CONFIG } from './config'
import { clear as clearNode, el, icon, on, show } from './dom'
import { chooseGuestDemo, getGuestDemoMessages, getGuestDemoRevision, isGuestDemo, resetGuestDemo, subscribeGuestDemo } from './guest-demo'
import { beginRestart, clearAfterRestart, discoverJobs, endRestartAttempt, joinSandbox, getActiveFiles, getActivePrompt, getActiveThumbs, getClearEpoch, getLiveTurns, getUnseenTurnEpoch, getPendingFollowups, getQueued, getSendEpoch, isBusy, reconcileLiveTurns, start, stop } from './jobstore'
import { keyCard, renderMarkdown, renderUserText } from './markdown'
import { getState, patchUi, subscribe, type Subagent, type TodoItem } from './state'

export interface Chat {
  footerEl: HTMLElement
  /** Drop cached history so it refetches (with the authed token) on next expand — called after login. */
  resetConversation: () => void
  /** Refetch the history tail (e.g. after a teammate note that never became a job). */
  refresh: () => void
  /** Re-fire our agentbar:dock while docked (agentbar.md rule 4: reply to a later bar's hello). */
  announceDock: () => boolean
}

export interface ChatDeps {
  composerEl: HTMLElement
  collapse: () => void
  openNotes: () => void
}

function mmss(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${(s % 60 < 10 ? '0' : '') + (s % 60)}`
}

// Terminal transcript rendering — styled after Claude Code in the terminal:
// "> " prefixed dim user lines, "●" bullets for assistant text (U+25CF, not
// U+23FA ⏺ — that one is in the emoji set and iOS renders it as a blue emoji,
// ignoring our CSS color), green tool
// dots, no bubbles, no headers.
function lineEl(cls: string, marker: string, body: HTMLElement): HTMLElement {
  const m = el('div', 'ak-t ' + cls)
  m.appendChild(el('span', 'ak-t-mark', (n) => (n.textContent = marker)))
  body.classList.add('ak-t-body')
  m.appendChild(body)
  return m
}

// -- host body scroll lock ------------------------------------------------------
// While the chat overlay is open, the page underneath must not scroll (iOS
// chains touch scrolls to the body once the inner scroller hits an edge — or
// when the touch lands outside it entirely). position:fixed is the only
// reliable iOS lock; the scroll offset is restored on unlock.
let bodyLockTop: number | null = null
function lockBody(): void {
  if (bodyLockTop != null) return
  bodyLockTop = window.scrollY
  const s = document.body.style
  s.position = 'fixed'
  s.top = `-${bodyLockTop}px`
  s.left = '0'
  s.right = '0'
  s.width = '100%'
  s.overflow = 'hidden'
  // Pinned at the top, a drag on the composer or header reaches the page and pulls-to-refresh (mid-typing).
  document.documentElement.style.overscrollBehaviorY = 'none'
}
function unlockBody(): void {
  if (bodyLockTop == null) return
  const s = document.body.style
  s.position = ''
  s.top = ''
  s.left = ''
  s.right = ''
  s.width = ''
  s.overflow = ''
  document.documentElement.style.overscrollBehaviorY = ''
  window.scrollTo(0, bodyLockTop)
  bodyLockTop = null
}
// iOS scrolls the window to lift the composer over the keyboard, and with the body
// locked it can leave that scroll behind once the keyboard closes. The bar is then
// drawn in one place but takes taps in another (stuck until reload). While locked
// the window has nothing to scroll, so snap it back as soon as the keyboard is gone.
function snapBack(): void {
  const vv = window.visualViewport
  if (bodyLockTop == null || !vv || !window.scrollY) return
  if (vv.height >= window.innerHeight - 1) window.scrollTo(0, 0)
}
globalThis.visualViewport?.addEventListener('resize', snapBack)
globalThis.visualViewport?.addEventListener('scroll', snapBack)

// -- lightbox (tap a thumb → full-screen; pinch/wheel/double-tap zooms; swipe or ←/→ steps through every
// image in the transcript, across turns; tap, swipe up/down or Esc closes) -------------------
let lbHost: ShadowRoot | null = null
let lbEl: HTMLElement | null = null
let lbImg: HTMLImageElement | null = null
let lbS = 1
let lbX = 0
let lbY = 0
let lbList: HTMLImageElement[] = []
let lbIdx = 0
function lbZoom(s: number, x: number, y: number): void {
  lbS = s
  lbX = x
  lbY = y
  lbImg!.style.transform = s === 1 ? '' : `translate(${x}px,${y}px) scale(${s})`
}

export function isLightboxOpen(): boolean {
  return !!lbEl && lbEl.style.display !== 'none'
}

export function closeLightbox(): void {
  if (lbEl) show(lbEl, false)
}

/** Step to the previous (-1) or next (+1) transcript image; stops at either end. */
export function stepLightbox(d: number): void {
  const i = lbIdx + d
  if (!isLightboxOpen() || i < 0 || i >= lbList.length) return
  lbIdx = i
  lbImg!.src = lbList[i].src
  lbZoom(1, 0, 0)
}

/** A transcript thumb steps through every transcript image; any other image (a composer chip) opens alone. */
export function openLightbox(thumb: HTMLImageElement): void {
  if (!lbHost) return
  lbList = [...lbHost.querySelectorAll<HTMLImageElement>('.ak-t-thumbs img')]
  lbIdx = lbList.indexOf(thumb)
  if (lbIdx < 0) [lbList, lbIdx] = [[thumb], 0]
  if (!lbEl) {
    lbEl = el('div', 'ak-lightbox')
    lbImg = el('img')
    lbImg.alt = ''
    lbEl.appendChild(lbImg)
    lbImg.draggable = false
    // The page itself never zooms (index.ts), so the viewer zooms the image:
    // pinch or wheel to zoom, drag to pan, double-tap to toggle 2.5x. A single
    // tap on the unzoomed image or the backdrop closes it. Pointer events cover
    // touch and mouse; the preventDefaults below keep iOS's own gestures and
    // scroll fallthrough out.
    for (const ev of ['gesturestart', 'gesturechange', 'gestureend', 'touchmove', 'touchend']) {
      lbEl.addEventListener(ev, (e) => e.preventDefault(), { passive: false })
    }
    const pts = new Map<number, { x: number; y: number }>()
    let g = { s: 1, x: 0, y: 0, d: 0, mx: 0, my: 0 } // gesture start
    let moved = false
    let multi = false // a second finger joined: a pinch, never a swipe
    let axis = '' // a one-finger drag's direction, fixed once it moves: 'x' steps, 'y' (up or down) closes
    let lastTap = 0
    let tapTimer = 0
    const centre = () => ({ x: innerWidth / 2, y: innerHeight / 2 })
    const snapshot = () => {
      const [a, b] = [...pts.values()]
      const m = b ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : a
      g = { s: lbS, x: lbX, y: lbY, d: b ? Math.hypot(a.x - b.x, a.y - b.y) : 0, mx: m.x, my: m.y }
    }
    lbEl.addEventListener('pointerdown', (e) => {
      lbEl!.setPointerCapture(e.pointerId)
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY })
      if (pts.size === 1) (moved = multi = false), (axis = '')
      else multi = true
      snapshot()
    })
    lbEl.addEventListener('pointermove', (e) => {
      if (!pts.has(e.pointerId)) return
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY })
      const [a, b] = [...pts.values()]
      const m = b ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : a
      if (Math.hypot(m.x - g.mx, m.y - g.my) > 8 || b) moved = true
      if (b && g.d) {
        const c = centre()
        const s = Math.min(5, Math.max(1, (g.s * Math.hypot(a.x - b.x, a.y - b.y)) / g.d))
        lbZoom(s, m.x - c.x - (s / g.s) * (g.mx - c.x - g.x), m.y - c.y - (s / g.s) * (g.my - c.y - g.y))
      } else if (lbS > 1) lbZoom(lbS, g.x + m.x - g.mx, g.y + m.y - g.my)
      else if (!multi && moved) {
        // the swipe follows the finger; pulling up or down also fades the backdrop
        const dx = m.x - g.mx
        const dy = m.y - g.my
        axis ||= Math.abs(m.y - g.my) > Math.abs(dx) ? 'y' : 'x'
        lbImg!.style.transform = axis === 'x' ? `translateX(${dx}px)` : `translateY(${dy}px)`
        if (axis === 'y') lbEl!.style.background = `rgba(0,0,0,${0.9 * Math.max(0.2, 1 - Math.abs(dy) / 300)})`
      }
    })
    const up = (e: PointerEvent) => {
      if (!pts.delete(e.pointerId)) return
      if (pts.size) return snapshot()
      const swipe = !multi && lbS === 1 && e.type === 'pointerup' ? e.clientX - g.mx : 0
      if (lbS <= 1.05) lbZoom(1, 0, 0)
      lbEl!.style.background = ''
      if (!multi && axis === 'y' && e.type === 'pointerup' && Math.abs(e.clientY - g.my) > 80) return closeLightbox()
      if (Math.abs(swipe) > 50 && Math.abs(swipe) > Math.abs(e.clientY - g.my)) return stepLightbox(swipe < 0 ? 1 : -1)
      if (moved || e.type === 'pointercancel') return
      const now = Date.now()
      clearTimeout(tapTimer)
      if (now - lastTap < 300) {
        lastTap = 0
        if (lbS > 1) return lbZoom(1, 0, 0)
        const c = centre()
        return lbZoom(2.5, -1.5 * (e.clientX - c.x), -1.5 * (e.clientY - c.y))
      }
      lastTap = now
      const onImg = e.target === lbImg
      tapTimer = window.setTimeout(() => {
        if (lbS === 1 || !onImg) closeLightbox()
      }, 300)
    }
    lbEl.addEventListener('pointerup', up)
    lbEl.addEventListener('pointercancel', up)
    lbEl.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault()
        const c = centre()
        const s = Math.min(5, Math.max(1, lbS * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002))))
        if (s === 1) return lbZoom(1, 0, 0)
        const qx = e.clientX - c.x
        const qy = e.clientY - c.y
        lbZoom(s, qx - (s / lbS) * (qx - lbX), qy - (s / lbS) * (qy - lbY))
      },
      { passive: false },
    )
    lbHost.appendChild(lbEl)
  }
  lbImg!.src = thumb.src
  lbZoom(1, 0, 0)
  show(lbEl, true)
}

function thumbRow(urls: string[]): HTMLElement {
  const r = el('div', 'ak-t-thumbs')
  for (const u of urls) {
    const img = el('img')
    img.src = u
    img.alt = ''
    on(img, 'click', (e) => {
      e.stopPropagation()
      openLightbox(img)
    })
    r.appendChild(img)
  }
  return r
}

/** Dim "N photos" marker for older history turns (staged photos are deleted server-side). */
function photoMarker(count: number): HTMLElement {
  const m = el('div', 'ak-t-attach')
  m.appendChild(icon('camera', 11))
  m.appendChild(el('span', undefined, (n) => (n.textContent = count === 1 ? '1 photo' : `${count} photos`)))
  return m
}

function attachmentMarker(count: number, noun = 'attachment'): HTMLElement {
  const m = el('div', 'ak-t-attach')
  m.appendChild(icon('paperclip', 11))
  m.appendChild(el('span', undefined, (n) => (n.textContent = count === 1 ? `1 ${noun}` : `${count} ${noun}s`)))
  return m
}

// One stable color per sender so teammates sharing a site can tell turns apart:
// djb2 over the email → hue, fixed S/L so every hue reads on the dark ground.
export function senderColor(email: string): string {
  let h = 5381
  for (let i = 0; i < email.length; i++) h = (h * 33 + email.charCodeAt(i)) >>> 0
  return `hsl(${h % 360} 55% 72%)`
}

// Turns that originate on this device (live, queued, follow-ups) are always the
// signed-in user's; cross-device re-attach carries no prompt and renders from
// history, which brings its own sender. Guest demo has no session → no tag.
const localSender = (): string | undefined => getSessionEmail() ?? undefined

function msgEl(
  role: 'user' | 'assistant',
  text: string,
  extras?: { thumbs?: string[]; files?: string[]; attachments?: number; photos?: number; images?: string[]; sender?: string; to?: string[] },
): HTMLElement {
  if (role === 'user') {
    const body = el('div')
    if (extras?.thumbs?.length) body.appendChild(thumbRow(extras.thumbs))
    if (extras?.files?.length) body.appendChild(attachmentMarker(extras.files.length, 'file'))
    if (extras?.attachments && !extras?.files?.length) body.appendChild(attachmentMarker(extras.attachments))
    else if (extras?.photos && !extras?.thumbs?.length) body.appendChild(photoMarker(extras.photos))
    const line = el('div')
    if (extras?.sender) {
      // Name tag precedes the text inline: "alice@x.com  make the footer amber"
      const who = el('span', 'ak-t-who', (n) => (n.textContent = extras.sender!))
      who.style.color = senderColor(extras.sender)
      line.appendChild(who)
    }
    // Plain text (no markdown in user turns) — but @handle mentions still tag.
    line.appendChild(el('span', undefined, (n) => (n.innerHTML = renderUserText(text))))
    body.appendChild(line)
    if (extras?.to?.length) body.appendChild(el('div', 'ak-t-to', (n) => (n.textContent = `Note for ${extras.to!.join(', ')}`)))
    return lineEl('user', '>', body)
  }
  // Assistant: markdown text, plus any images the agent chose to show (same
  // thumbnail + lightbox treatment as the user's own attachments).
  if (!extras?.images?.length) {
    return lineEl('asst', '●', el('div', undefined, (n) => (n.innerHTML = renderMarkdown(text))))
  }
  const body = el('div')
  if (text) body.appendChild(el('div', undefined, (n) => (n.innerHTML = renderMarkdown(text))))
  body.appendChild(thumbRow(extras.images))
  return lineEl('asst', '●', body)
}

function errorEl(text: string): HTMLElement {
  return lineEl('error', '●', el('div', undefined, (n) => (n.textContent = text)))
}

// Live task checklist (agent TodoWrite): pending ○ dim → in-progress ◐ amber →
// done ● green. Geometric-shape glyphs only (never emoji codepoints — see the
// marker note above). Rebuilt in place from the latest list; hidden when empty.
function renderTodos(host: HTMLElement, todos: TodoItem[] | undefined): void {
  clearNode(host)
  if (!todos?.length) {
    show(host, false)
    return
  }
  show(host, true)
  for (const t of todos) {
    const state = t.status === 'completed' ? 'done' : t.status === 'in_progress' ? 'active' : 'pending'
    const box = state === 'done' ? '●' : state === 'active' ? '◐' : '○'
    const row = el('div', 'ak-todo ' + state)
    row.appendChild(el('span', 'ak-todo-box', (n) => (n.textContent = box)))
    row.appendChild(el('span', 'ak-todo-txt', (n) => (n.textContent = t.content)))
    host.appendChild(row)
  }
}

// Running sub-agents (the `Agent` tool): a sticky "▸ <what> · running m:ss" line
// with a live elapsed timer, so you know a teammate is alive, not crashed.
function renderSubagents(host: HTMLElement, subagents: Subagent[] | undefined): void {
  clearNode(host)
  if (!subagents?.length) {
    show(host, false)
    return
  }
  show(host, true)
  for (const s of subagents) {
    const row = el('div', 'ak-agent')
    row.appendChild(el('span', 'ak-agent-mark', (n) => (n.textContent = '▸')))
    row.appendChild(el('span', 'ak-agent-desc', (n) => (n.textContent = s.desc)))
    row.appendChild(el('span', 'ak-agent-time', (n) => (n.textContent = 'running ' + mmss(Date.now() - s.startedAt))))
    host.appendChild(row)
  }
}

function dividerEl(text: string): HTMLElement {
  return el('div', 'ak-divider', (n) => (n.textContent = `· ${(text || 'session compacted').toLowerCase()} ·`))
}

function emptyStateEl(): HTMLElement {
  const wrap = el('div', 'ak-empty')
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('class', 'ak-empty-mark')
  svg.setAttribute('viewBox', '0 0 11 8.5')
  svg.setAttribute('aria-hidden', 'true')
  const cells = [
    [2, 0], [8, 0], [1, 1], [2, 1], [3, 1], [7, 1], [8, 1], [9, 1], [2, 2], [8, 2],
    [3, 3], [4, 3], [5, 3], [6, 3], [7, 3], [2, 4], [3, 4], [5, 4], [7, 4], [8, 4],
    [2, 5], [3, 5], [4, 5], [5, 5], [6, 5], [7, 5], [8, 5], [3, 6], [4, 6], [5, 6],
    [6, 6], [7, 6], [1, 7], [3, 7], [7, 7], [9, 7],
  ]
  for (const [x, y] of cells) {
    const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
    r.setAttribute('x', String(x))
    r.setAttribute('y', String(y))
    r.setAttribute('width', '1.02')
    r.setAttribute('height', '1.02')
    r.setAttribute('fill', 'currentColor')
    svg.appendChild(r)
  }
  wrap.appendChild(svg)
  return wrap
}

// The answer to an assistant turn's options is simply the next user turn — true of
// the scripted tour (which pushes the chosen label as a user message) and of a real
// chat alike, so neither needs to record what was picked. Skips system dividers and
// error rows, which sit between the two without answering anything.
// Pure, and exported for dev/answered-options.check.mjs.
export function answerFor(turns: ReadonlyArray<{ role: string; text?: string }>, index: number): string | undefined {
  if (turns[index]?.role !== 'assistant') return undefined
  for (let i = index + 1; i < turns.length; i++) {
    const role = turns[i].role
    if (role === 'system' || role === 'error') continue
    return role === 'user' ? turns[i].text ?? '' : undefined
  }
  return undefined
}

const normOpt = (s: string): string => s.replace(/\s+/g, ' ').trim()

// Once a turn has been answered its options are spent: disable every one of them
// and light the one that was taken. Without this, tapping an old option in
// scrollback silently re-sends it — days later, in a different context.
function markAnsweredOptions(node: HTMLElement, answer: string | undefined): void {
  const picked = normOpt(answer ?? '')
  if (!picked) return
  for (const button of node.querySelectorAll<HTMLButtonElement>('.ak-opts .ak-opt')) {
    const selected = normOpt(button.dataset.send || button.textContent || '') === picked
    button.disabled = true
    button.classList.toggle('selected', selected)
    button.setAttribute('aria-pressed', selected ? 'true' : 'false')
  }
}

function toolLine(text: string, detail = false): HTMLElement {
  return lineEl(`tool${detail ? ' ak-tool-detail' : ''}`, '●', el('div', undefined, (n) => (n.textContent = text)))
}

function toolRun(raw: unknown[]): HTMLElement {
  const tools = raw.map(String).filter(Boolean)
  const wrap = el('div')
  if (tools.length < 3) {
    for (const tool of tools) wrap.appendChild(toolLine(tool))
    return wrap
  }

  const group = el('details', 'ak-tool-group')
  const summary = el('summary', 'ak-t tool ak-tool-summary')
  const chevron = el('span', 'ak-t-mark ak-tool-chevron')
  chevron.appendChild(icon('chevron-down', 11))
  const label = el('div', 'ak-t-body ak-tool-summary-label', (n) => {
    n.textContent = `ran ${tools.length} commands · last: ${tools[tools.length - 1]}`
  })
  summary.append(chevron, label)
  group.appendChild(summary)
  for (const tool of tools) group.appendChild(toolLine(tool, true))
  wrap.appendChild(group)
  return wrap
}

function nodeForMessage(m: ConversationMessage, answer?: string): HTMLElement {
  if (m.role === 'system') return dividerEl(m.text)
  const tools = Array.isArray(m.tools) ? (m.tools as unknown[]).map(String).filter(Boolean) : []
  // Server history carries shown images as asset paths on the API origin.
  const images = m.images?.map((u) => (u.startsWith('/') ? CONFIG.api + u : u))
  if (m.role === 'assistant' && m.parts?.length) {
    const wrap = el('div')
    for (const part of m.parts) {
      if (part.type === 'tools' && part.tools.length) wrap.appendChild(toolRun(part.tools))
      else if (part.type === 'text' && part.text) wrap.appendChild(msgEl('assistant', part.text))
    }
    if (images) wrap.lastElementChild?.lastElementChild?.appendChild(thumbRow(images))
    markAnsweredOptions(wrap, m.chosenOption ?? answer)
    return wrap
  }
  if (m.role === 'assistant' && tools.length) {
    const wrap = el('div')
    wrap.appendChild(toolRun(tools))
    if (m.text) wrap.appendChild(msgEl('assistant', m.text, { images }))
    markAnsweredOptions(wrap, m.chosenOption ?? answer)
    return wrap
  }
  const node = msgEl(m.role, m.text, {
    attachments: m.attachments,
    photos: m.photos,
    thumbs: m.thumbs?.map((u) => (u.startsWith('/') ? CONFIG.api + u : u)),
    files: m.files,
    images,
    sender: m.sender,
    to: m.to,
  })
  if (m.role === 'assistant') markAnsweredOptions(node, m.chosenOption ?? answer)
  return node
}

export function mountChat(shadow: ShadowRoot, deps: ChatDeps): Chat {
  const overlay = el('div', 'ak-overlay')
  // No header — just a dim collapse control floating top-right (terminal has no chrome).
  const close = el('button', 'ak-ov-close', (n) => {
    n.type = 'button'
    n.appendChild(icon('chevron-down', 18))
    n.setAttribute('aria-label', 'Collapse')
  })

  // Settings (top-left) → a small dropdown: stop, restart, refresh, log out.
  const settings = el('button', 'ak-ov-settings', (n) => {
    n.type = 'button'
    n.appendChild(icon('settings', 18))
    n.setAttribute('aria-label', 'Settings')
  })
  const menu = el('div', 'ak-menu')
  const menuItem = (iconName: string, label: string, tip?: string) => {
    const btn = el('button', 'ak-menu-item', (n) => {
      n.type = 'button'
      if (tip) {
        n.dataset.tip = tip
        n.setAttribute('aria-description', tip)
      }
      n.appendChild(icon(iconName, 16))
      n.appendChild(el('span', undefined, (s) => (s.textContent = label)))
    })
    return btn
  }
  const identity = el('div', 'ak-menu-id') // "Signed in as X" — non-interactive header
  const stopItem = menuItem('stop', 'Stop', 'Cancel the current agent run.')
  const restartItem = menuItem('restart', 'Restart', 'Clear context, discard local checkout changes, and pull latest.')
  const compactItem = menuItem('compact', 'Compact', 'Summarize the session to free up context.')
  const notesItem = menuItem('note', 'Notes', 'Write a longer request; reference it in a message as #name.')
  const refreshItem = menuItem('retry', 'Refresh', 'Reload the page and reconnect to any active run.')
  const logoutItem = menuItem('logout', 'Log out')
  const demoResetItem = menuItem('restart', 'Start tour over')
  const sandboxBox = el('div') // the live site's open sandboxes, filled on open
  const keysBox = el('div') // the site's key names (spec 37), filled on open
  const telegramBox = el('div') // Telegram notifications (spec 41), filled on open
  menu.append(identity, sandboxBox, keysBox, telegramBox, notesItem, stopItem, restartItem, compactItem, refreshItem, logoutItem, demoResetItem)
  show(menu, false)

  const scroll = el('div', 'ak-ov-scroll')
  const sentinel = el('div', 'ak-ov-sentinel')
  const listEl = el('div', 'ak-ov-list')
  scroll.append(sentinel, listEl)

  const footer = el('div', 'ak-ov-foot')
  overlay.append(close, settings, menu, scroll, footer)

  // -- settings menu open/close + actions --
  let menuOpen = false
  let busyAction: 'stop' | 'restart' | 'compact' | null = null
  const renderMenuItem = (btn: HTMLButtonElement, iconName: string, label: string, busy = false) => {
    clearNode(btn)
    btn.appendChild(busy ? el('div', 'ak-spin ak-menu-spin') : icon(iconName, 16))
    btn.appendChild(el('span', undefined, (s) => (s.textContent = label)))
  }
  const refreshBusyMenu = () => {
    renderMenuItem(stopItem as HTMLButtonElement, 'stop', busyAction === 'stop' ? 'Stopping…' : 'Stop', busyAction === 'stop')
    renderMenuItem(restartItem as HTMLButtonElement, 'restart', busyAction === 'restart' ? 'Restarting…' : 'Restart', busyAction === 'restart')
    renderMenuItem(compactItem as HTMLButtonElement, 'compact', busyAction === 'compact' ? 'Compacting…' : 'Compact', busyAction === 'compact')
    ;(stopItem as HTMLButtonElement).disabled = busyAction !== null || !isBusy()
    ;(restartItem as HTMLButtonElement).disabled = busyAction !== null
    ;(compactItem as HTMLButtonElement).disabled = busyAction !== null
    ;(refreshItem as HTMLButtonElement).disabled = busyAction !== null
    ;(notesItem as HTMLButtonElement).disabled = busyAction !== null
    ;(logoutItem as HTMLButtonElement).disabled = busyAction !== null
  }
  const setMenu = (open: boolean) => {
    if (busyAction && !open) return
    menuOpen = open
    show(menu, open)
    settings.classList.toggle('on', open)
    if (open) {
      const guest = isGuestDemo()
      const email = getSessionEmail() // refresh on open so it's current
      identity.textContent = guest ? 'Scripted tour · no AI used' : email ?? ''
      show(identity, guest || !!email)
      for (const item of [notesItem, stopItem, restartItem, compactItem, refreshItem, logoutItem]) show(item, !guest)
      show(demoResetItem, guest) // no Login item: the form is already in the footer
      refreshBusyMenu()
      clearNode(sandboxBox)
      clearNode(keysBox)
      clearNode(telegramBox)
      if (!guest && email) void fillSandboxes(), void fillKeys(), void fillTelegram()
    }
  }
  // Sandbox switcher: tap one to join it (signed in there via a handoff).
  const fillSandboxes = async () => {
    const { sandboxes, current } = await api.listSandboxes(CONFIG.site).catch(() => ({ sandboxes: [], current: undefined }))
    if (!menuOpen || (!sandboxes.length && !current)) return
    clearNode(sandboxBox)
    if (current) {
      sandboxBox.append(el('div', 'ak-menu-id', (n) => (n.textContent = `Sandbox: ${current.name}`)))
      const back = menuItem('chevron-left', 'Back to live', 'Leave this sandbox and return to the live site.')
      on(back, 'click', () => void joinSandbox(current.liveUrl + location.pathname + location.search))
      sandboxBox.append(back)
      return
    }
    // Collapsed by default so a long list doesn't swamp the menu; tap to expand.
    const list = el('div', 'ak-sb-list')
    show(list, false)
    const toggle = menuItem('chevron-down', `Sandboxes (${sandboxes.length})`)
    toggle.setAttribute('aria-expanded', 'false')
    on(toggle, 'click', () => {
      const open = toggle.getAttribute('aria-expanded') != 'true'
      toggle.setAttribute('aria-expanded', '' + open)
      show(list, open)
    })
    sandboxBox.append(toggle, list)
    for (const sb of sandboxes) {
      const mins = Math.max(0, Math.round((Date.now() - Date.parse(sb.lastActivity)) / 60_000))
      const ago = mins < 60 ? `${mins}m` : mins < 1440 ? `${Math.round(mins / 60)}h` : `${Math.round(mins / 1440)}d`
      const who = sb.createdBy ? sb.createdBy.split('@')[0] : 'someone'
      const item = menuItem('folder', `${sb.name} · ${who} · ${ago}`, `Join ${who}'s sandbox (last active ${ago} ago)`)
      on(item, 'click', () => void joinSandbox(sb.url))
      list.append(item)
    }
  }
  // Keys (spec 37): names only; paste to replace, or remove. Collapsed like the sandboxes.
  const fillKeys = async () => {
    const { env } = await api.secrets(CONFIG.site).catch(() => ({ env: [] as string[] }))
    if (!menuOpen || !env.length) return
    const list = el('div', 'ak-sb-list', (n) => (n.innerHTML = env.map((k) => keyCard(k, 'Paste to replace', true)).join('')))
    show(list, false)
    const toggle = menuItem('chevron-down', `Keys (${env.length})`, 'Keys saved for the agent. Values are never shown.')
    on(toggle, 'click', () => show(list, !!list.style.display))
    keysBox.replaceChildren(toggle, list)
  }
  // Telegram (spec 41): connect once, then on or off per site. Hidden where this server can't send.
  const fillTelegram = async () => {
    const t = await api.telegram(CONFIG.site).catch(() => null)
    if (!menuOpen || !t?.available) return
    if (!t.linked || !t.on) {
      const item = menuItem('bell', t.linked ? 'Telegram: off · Turn on' : 'Connect Telegram', 'Get a Telegram message when your requests on this site finish, and reply there.')
      on(item, 'click', () => void (t.linked ? setTelegram(true) : connectTelegram(item)))
      return void telegramBox.replaceChildren(item)
    }
    const list = el('div', 'ak-sb-list')
    show(list, false)
    const toggle = menuItem('bell', 'Telegram: on' + (t.bot ? ' · @' + t.bot : ''), 'You get a Telegram message when your requests on this site finish.')
    toggle.setAttribute('aria-expanded', 'false')
    on(toggle, 'click', () => {
      const open = toggle.getAttribute('aria-expanded') != 'true'
      toggle.setAttribute('aria-expanded', '' + open)
      show(list, open)
    })
    const off = menuItem('x', 'Turn off for this site')
    on(off, 'click', () => void setTelegram(false))
    const unlink = menuItem('logout', 'Disconnect Telegram', 'Stop every message and unlink your Telegram.')
    on(unlink, 'click', () => {
      // Spec 42: their own bot; the first tap only arms it
      if (t.bot && !unlink.dataset.armed) return void (unlink.dataset.armed = '1', renderMenuItem(unlink, 'logout', 'Tap again to disconnect'))
      void api.telegram(CONFIG.site, 'DELETE').catch(() => null).then(fillTelegram)
    })
    if (t.bot) list.append(unlink)
    else list.append(off, unlink)
    telegramBox.replaceChildren(toggle, list)
  }
  const setTelegram = (enable: boolean) => api.telegram(CONFIG.site, 'POST', { on: enable }).catch(() => null).then(fillTelegram)
  const connectTelegram = async (item: HTMLButtonElement) => {
    const tab = window.open('', '_blank') // opened within the tap so it isn't blocked; sent to Telegram once the link is ready
    renderMenuItem(item, 'bell', 'Opening Telegram…', true)
    try {
      const { url } = await api.telegramLink(CONFIG.site)
      if (tab) {
        // iOS hands t.me to the Telegram app and leaves this tab blank: close it when they come back to it
        const doc = tab.document
        doc.addEventListener('visibilitychange', () => doc.visibilityState === 'visible' && tab.close())
        tab.location.href = url
      } else location.href = url
    } catch {
      tab?.close()
      return renderMenuItem(item, 'bell', "Couldn't connect. Tap to retry")
    }
    renderMenuItem(item, 'bell', 'Tap Start in Telegram…', true)
    for (let i = 0; i < 40 && menuOpen; i++) {
      await new Promise((r) => setTimeout(r, 3000))
      if ((await api.telegram(CONFIG.site).catch(() => null))?.linked) break
    }
    if (menuOpen) void fillTelegram()
  }
  // A key card's form saves (in the transcript it then tells the agent), its buttons reveal or remove.
  const keyForm = (announce: boolean) => async (e: Event) => {
    const f = e.target as HTMLFormElement
    if (!f.matches?.('.ak-key')) return
    e.preventDefault()
    const input = f.querySelector('input')!
    const name = f.dataset.name!
    if (!input.value.trim()) return
    try {
      await api.saveSecret(CONFIG.site, name, input.value)
      input.value = ''
      input.placeholder = 'Saved'
      if (announce) start({ text: `${name} saved`, page: location.pathname })
    } catch (err) {
      const st = (err as { status?: number }).status
      input.placeholder = st === 403 ? 'Only an owner can replace it' : st === 410 ? 'Link expired' : `Not saved (${st ?? 'offline'})`
    }
  }
  const keyButton = async (b: HTMLButtonElement) => {
    const card = b.closest<HTMLElement>('.ak-key')!
    const name = card.dataset.name!
    const code = card.querySelector('code')
    const k = b.dataset.k
    // Removing a saved key can't be undone: the first tap only arms the button.
    if (k === 'remove' && !b.dataset.armed) {
      b.dataset.armed = '1'
      const say = (t: string) => (b.title = t, b.setAttribute('aria-label', t))
      say(`Tap again to remove ${name}`)
      setTimeout(() => (delete b.dataset.armed, say('Remove')), 3000)
      return
    }
    try {
      if (k === 'remove' || k === 'forget') {
        await api.secret(CONFIG.site, name, k === 'forget', 'DELETE')
        if (code) code.textContent = 'forgotten'
        card.querySelectorAll('button').forEach((x) => (x.disabled = true))
        if (k === 'remove') card.remove()
        return
      }
      if (k === 'view' && card.dataset.mask) {
        code!.textContent = card.dataset.mask
        delete card.dataset.mask
        return
      }
      const { value } = await api.secret(CONFIG.site, name, true)
      if (k === 'copy') {
        await navigator.clipboard.writeText(value)
        b.replaceChildren(icon('check', 16))
        setTimeout(() => b.replaceChildren(icon('copy', 16)), 1500)
      } else {
        card.dataset.mask = code!.textContent!
        code!.textContent = value
      }
    } catch (err) {
      if (code) code.textContent = 'expired'
      const input = card.querySelector('input')
      if (input) input.placeholder = (err as { status?: number }).status === 403 ? 'Only an owner can remove it' : 'Not removed (offline)'
    }
  }
  on(listEl, 'submit', keyForm(true))
  on(keysBox, 'submit', keyForm(false))
  on(keysBox, 'click', (e) => {
    const b = (e.target as HTMLElement).closest?.('button[data-k]') as HTMLButtonElement | null
    if (b) void keyButton(b)
  })
  // Fill the reveal cards' last 4 (or "expired") once they're on screen.
  const fillCards = () => {
    const cards = [...listEl.querySelectorAll<HTMLElement>('.ak-key code')]
    if (cards.length && !isGuestDemo())
      api.secrets(CONFIG.site).then(({ out }) => {
        for (const c of cards) {
          const o = out.find((x) => x.name === c.parentElement!.dataset.name)
          c.textContent = o ? '••••' + o.last4 : 'expired'
        }
      }, () => {})
  }
  on(settings, 'click', (e) => {
    e.stopPropagation()
    if (busyAction) return
    setMenu(!menuOpen)
  })
  // A click anywhere else in the overlay closes the menu.
  on(overlay, 'click', (e) => {
    const path = e.composedPath() // not e.target: a menu item that re-renders its label has detached it by now
    if (!busyAction && menuOpen && !path.includes(menu) && !path.includes(settings)) setMenu(false)
  })
  on(stopItem, 'click', async () => {
    if (busyAction || !isBusy()) return
    busyAction = 'stop'
    refreshBusyMenu()
    try {
      await stop()
    } finally {
      busyAction = null
      refreshBusyMenu()
      setMenu(false)
    }
  })
  on(restartItem, 'click', async () => {
    if (busyAction) return
    busyAction = 'restart'
    refreshBusyMenu()
    let restarted = false
    beginRestart()
    try {
      await api.restartSite(CONFIG.site)
      clearAfterRestart()
      history = []
      cursor = null
      loaded = false
      loading = false
      lastLoadTurnCount = -1
      renderedKey = ''
      restarted = true
    } catch {
      /* label updated after the busy state clears */
    } finally {
      busyAction = null
      if (!restarted) endRestartAttempt()
      refreshBusyMenu()
    }
    if (restarted) {
      setMenu(false)
      render()
    } else {
      renderMenuItem(restartItem as HTMLButtonElement, 'restart', 'Restart failed')
      setTimeout(() => {
        if (busyAction === null) refreshBusyMenu()
      }, 1600)
    }
  })
  on(compactItem, 'click', async () => {
    if (busyAction) return
    busyAction = 'compact'
    refreshBusyMenu()
    let ok = false
    try {
      const r = await api.compact(CONFIG.site)
      ok = !!r.compacted
    } catch {
      /* fall through to the label below */
    }
    busyAction = null
    refreshBusyMenu()
    renderMenuItem(compactItem as HTMLButtonElement, 'compact', ok ? 'Compacted' : 'Nothing to compact')
    setTimeout(() => {
      if (busyAction === null) refreshBusyMenu()
    }, 1500)
  })
  on(notesItem, 'click', () => {
    setMenu(false)
    deps.openNotes()
  })
  on(refreshItem, 'click', () => {
    if (busyAction) return
    // bar.ts reopens the expanded chat after the reload (pagehide → sessionStorage).
    location.reload()
  })
  on(logoutItem, 'click', () => {
    if (busyAction) return
    setMenu(false)
    deps.collapse() // back to the corner, where the status line is visible
    logout() // wipe the session immediately — logged out even if a job is mid-think
    patchUi({ signingOut: 'Logging out…' }) // takes over the corner line
    setTimeout(() => patchUi({ signingOut: 'Logged out' }), 750)
    setTimeout(() => location.reload(), 1200) // reload to a fresh, guaranteed logged-out state
  })
  on(demoResetItem, 'click', () => {
    if (!isGuestDemo()) return
    resetGuestDemo()
    setMenu(false)
    setTimeout(() => toBottom(), 0)
  })
  // No zoom inside the chat, ever: touch-action CSS covers modern engines;
  // iOS Safari's proprietary gesture events need explicit preventDefault.
  for (const ev of ['gesturestart', 'gesturechange', 'gestureend']) {
    overlay.addEventListener(ev, (e) => e.preventDefault())
  }
  let lastTouchEnd = 0
  overlay.addEventListener(
    'touchend',
    (e) => {
      const now = Date.now()
      const t = e.target as HTMLElement | null
      const interactive = !!t?.closest('button, textarea, input, a')
      if (now - lastTouchEnd < 350 && !interactive) e.preventDefault() // double-tap zoom
      lastTouchEnd = now
    },
    { passive: false },
  )
  // A sandbox preview link in a reply signs you in there too, like the redirect
  // (the handoff only goes to a host the server lists as one of this site's sandboxes).
  overlay.addEventListener('click', (e) => {
    const a = (e.target as HTMLElement | null)?.closest('a')
    if (!a?.hostname.startsWith('ak-')) return
    e.preventDefault()
    const go = () => void (location.href = a.href)
    const list = () => api.listSandboxes(CONFIG.site) // one retry, like the handoff
    void list().catch(list).then(({ sandboxes }) => (sandboxes.some((s) => new URL(s.url).host === a.host) ? joinSandbox(a.href) : go()), go)
  })
  shadow.appendChild(overlay)
  show(overlay, false)

  // -- open / close motion --
  // The panel slides and unblurs into place rather than cutting. display:none has
  // to wait for the close transition to actually end, so the duration is read back
  // off the stylesheet instead of being duplicated here — reduced motion sets both
  // durations to 0 and this collapses to the old instant behaviour on its own.
  let panelOpen = false
  let hideTimer: ReturnType<typeof setTimeout> | null = null

  // -- side by side on wide screens --
  // With room for both, the transcript docks to the right edge and the page
  // reflows into the space beside it (a margin on <html>, sized off the panel's
  // own CSS width), so you watch the site change while you talk to it. The page
  // stays live then — no scroll lock. Narrow screens keep the full-screen sheet.
  // ak-docked tracks the screen, not the open state, so a closing panel keeps its
  // column shape and slides out sideways instead of snapping back to full-screen.
  const wide = matchMedia('(min-width: 1024px)')
  const host = shadow.host as HTMLElement
  const root = document.documentElement.style
  let marginTimer: ReturnType<typeof setTimeout> | null = null
  // Full-screen app shells (a position:fixed root, no document scroll) lay out
  // against the viewport, which no margin narrows. A transform makes <html>
  // their containing block, so they squeeze too — the bar itself escapes that in
  // the top layer (index.ts). Scrolling pages keep the plain margin: there the
  // transform would unpin fixed headers and let them scroll away.
  const pageScrolls = () => {
    const se = document.scrollingElement ?? document.documentElement
    const hidden = (e: Element) => getComputedStyle(e).overflowY === 'hidden'
    return se.scrollHeight > se.clientHeight && !hidden(document.documentElement) && !hidden(document.body)
  }
  let dockMargin = ''
  // Another bar's docked panel (agentbar:dock, mirrored into --ak-aside by bar.ts) owns
  // the page margin now, even when its width equals ours, so undocking must not clear it.
  const otherDocked = () => parseFloat(host.style.getPropertyValue('--ak-aside')) > 0
  const applyDock = (animate = true) => {
    const expanded = getState().ui.mode === 'expanded'
    host.classList.toggle('ak-docked', wide.matches)
    const margin = expanded && wide.matches ? `${overlay.offsetWidth}px` : ''
    // agentbar.md rule 3: only touch <html> while we dock, and on undock clear only
    // the margin we set — another docked bar's margin is not ours to wipe.
    if (dockMargin !== margin) {
      // The page moves with the panel, on the panel's own clock. The transition
      // on <html> is borrowed for just that long, then handed back.
      const cs = getComputedStyle(overlay)
      const ms = animate ? parseFloat(cs.getPropertyValue(expanded ? '--panel-open-dur' : '--panel-close-dur')) || 0 : 0
      if (marginTimer != null) clearTimeout(marginTimer)
      root.transition = ms ? `margin-right ${ms}ms ${cs.getPropertyValue('--panel-ease')}` : ''
      if (margin && !dockMargin) {
        root.width = 'auto' // a page that pins html{width:100%} would just overflow the margin
        if (!pageScrolls()) {
          root.height = '100%'
          root.transform = 'translateX(0)'
        }
      }
      const mine = dockMargin
      if (margin) root.marginRight = margin
      // On a switch the other bar may announce its dock just after it opens,
      // so wait a tick before clearing what still looks like our margin.
      else setTimeout(() => { if (!dockMargin && !otherDocked() && root.marginRight === mine) root.marginRight = '' })
      dockMargin = margin
      window.dispatchEvent(new CustomEvent('agentbar:dock', { detail: { id: 'agentkeyboard', width: margin ? overlay.offsetWidth : 0 } }))
      // Undocking keeps the containment until the page has finished widening, so
      // a shell never jumps back to the viewport mid-slide.
      marginTimer = setTimeout(() => {
        root.transition = ''
        if (!dockMargin && !otherDocked()) root.width = root.height = root.transform = ''
      }, ms)
    }
    if (expanded && !wide.matches) lockBody()
    else unlockBody()
  }
  // Crossing the breakpoint, and the vw-based width inside it — tracked live, not eased.
  on(window, 'resize', () => applyDock(false))

  const setPanelOpen = (open: boolean) => {
    if (open === panelOpen) return
    panelOpen = open
    if (hideTimer != null) {
      clearTimeout(hideTimer)
      hideTimer = null
    }
    if (open) {
      show(overlay, true)
      void overlay.offsetHeight // flush, so the transition starts from the closed state
      overlay.dataset.open = 'true'
      return
    }
    overlay.dataset.open = 'false'
    const ms = parseFloat(getComputedStyle(overlay).getPropertyValue('--panel-close-dur')) || 0
    if (!ms) {
      show(overlay, false)
      return
    }
    hideTimer = setTimeout(() => {
      hideTimer = null
      if (!panelOpen) show(overlay, false)
    }, ms)
  }

  // -- pull down to dismiss (touch) --
  // Only from the very top of the transcript (a drag mid-scroll belongs to the
  // list), never starting on a control, and only once the gesture is decisively
  // downward. The pull is resisted so it reads as weight, not a free drag.
  const DISMISS_COMMIT_PX = 82
  const DISMISS_MAX_PX = 54
  let dragX = 0
  let dragY = 0
  let dragArmed = false
  let dragging = false
  const endDrag = () => {
    dragArmed = dragging = false
    overlay.classList.remove('ak-dragging')
    overlay.style.removeProperty('--ak-dismiss-y')
    overlay.style.removeProperty('--ak-dismiss-opacity')
  }
  on(
    overlay,
    'touchstart',
    (e) => {
      const t = (e as TouchEvent).touches[0]
      const from = e.target as HTMLElement | null
      dragArmed =
        !!t &&
        scroll.scrollTop <= 1 &&
        !isLightboxOpen() &&
        !menuOpen &&
        !from?.closest('button, input, textarea, a, .ak-menu, .ak-lightbox')
      dragging = false
      if (t) {
        dragX = t.clientX
        dragY = t.clientY
      }
    },
    { passive: true },
  )
  on(
    overlay,
    'touchmove',
    (e) => {
      if (!dragArmed) return
      const t = (e as TouchEvent).touches[0]
      if (!t) return
      const dy = t.clientY - dragY
      const dx = t.clientX - dragX
      if (!dragging) {
        if (dy < -8 || Math.abs(dx) > 14) return endDrag() // scrolling or swiping sideways
        if (dy < 10 || Math.abs(dy) < Math.abs(dx) * 1.5) return
        dragging = true
        overlay.classList.add('ak-dragging')
      }
      if (dy >= DISMISS_COMMIT_PX) {
        endDrag()
        ;(shadow.activeElement as HTMLElement | null)?.blur?.()
        deps.collapse()
        return
      }
      overlay.style.setProperty('--ak-dismiss-y', `${Math.min(DISMISS_MAX_PX, dy * 0.5)}px`)
      overlay.style.setProperty('--ak-dismiss-opacity', String(Math.max(0.6, 1 - dy / 320)))
    },
    { passive: true },
  )
  on(overlay, 'touchend', endDrag, { passive: true })
  on(overlay, 'touchcancel', endDrag, { passive: true })

  lbHost = shadow
  on(close, 'click', () => deps.collapse())
  // Escape peels one layer each press: menu → lightbox → transcript → corner.
  on(window, 'keydown', (e) => {
    const k = (e as KeyboardEvent).key
    if (isLightboxOpen() && (k === 'ArrowLeft' || k === 'ArrowRight')) return stepLightbox(k === 'ArrowLeft' ? -1 : 1)
    if (k !== 'Escape') return
    if (menuOpen) return setMenu(false) // Esc closes the settings menu first…
    if (isLightboxOpen()) return closeLightbox() // …then peels the lightbox…
    if (getState().ui.mode === 'expanded') deps.collapse() // …then the transcript itself.
  })

  // -- history state --
  let history: ConversationMessage[] = []
  let cursor: string | null = null
  let loaded = false
  let loading = false
  let loadingOlder = false
  let renderedKey = ''
  // liveTurns count at the last history fetch — when it differs on re-expand, a
  // turn completed since, so the tail is refetched and absorbed into canonical,
  // correctly-ordered history (idle re-opens stay fetch-free).
  let lastLoadTurnCount = -1
  let seenGuestRevision = -1

  // live bubble nodes (kept alive between tokens so scrolling stays smooth)
  let liveUser: HTMLElement | null = null
  let liveAsst: HTMLElement | null = null
  let liveDone: HTMLElement | null = null
  let liveDoneParts: unknown = null
  let liveDoneHeld = false
  let liveTimer: HTMLElement | null = null
  let liveTodos: HTMLElement | null = null
  let liveSubagents: HTMLElement | null = null
  let liveBody: HTMLElement | null = null
  let liveBlocks: string[] = [] // liveBody's blocks as last rendered
  const queuedBox = el('div')

  const staticKey = () =>
    `${history.length}|${history[0]?.id ?? ''}|${history[history.length - 1]?.id ?? ''}|${getLiveTurns().length}|${seenGuestRevision}`

  const rebuildStatic = () => {
    clearNode(listEl)
    liveUser = liveAsst = liveDone = liveTimer = liveBody = liveTodos = liveSubagents = null
    liveDoneParts = null
    const live = getLiveTurns()
    // One sequence for the look-ahead: a chip tapped in the last history message is
    // answered by a user turn that lands in `live`, so it has to cross the boundary.
    // Sends still waiting behind a running job count too, so a tapped chip lights at once.
    const waiting = [...getPendingFollowups(), ...getQueued()].map((q) => ({ role: 'user', text: q.text }))
    const turns = [...history, ...live, ...waiting]
    for (let i = 0; i < history.length; i++) listEl.appendChild(nodeForMessage(history[i], answerFor(turns, i)))
    for (let i = 0; i < live.length; i++) {
      const t = live[i]
      const node =
        t.role === 'error' ? errorEl(t.text) : msgEl(t.role, t.text, { thumbs: t.thumbs, files: t.files, images: t.images, sender: localSender() })
      if (t.role === 'assistant') markAnsweredOptions(node, answerFor(turns, history.length + i))
      listEl.appendChild(node)
    }
    if (!history.length && !live.length) {
      listEl.appendChild(emptyStateEl())
    }
  }

  const updateLive = () => {
    const job = getState().job
    // Idle streaming (between turns) renders as resting — drop the live working
    // block; completed turns already live in the static transcript.
    if ((job.phase === 'streaming' && !job.idle) || job.phase === 'sending') {
      const guest = isGuestDemo()
      const prompt = guest ? null : getActivePrompt()
      // The server persists the user turn as the job starts, so after a mid-turn
      // history fetch (a refresh / re-attach) the same prompt is already in
      // `history`. Don't also render the live bubble, or the prompt shows twice.
      const norm = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim()
      const lastUser = [...history].reverse().find((m) => m.role === 'user')
      const activeFiles = guest ? undefined : getActiveFiles()
      const activeThumbs = guest ? undefined : getActiveThumbs()
      const activeAttachmentOnly = !prompt && (!!activeThumbs?.length || !!activeFiles?.length)
      const dupOfHistory =
        !!lastUser &&
        ((!!prompt && norm(lastUser.text) === norm(prompt)) ||
          (activeAttachmentOnly && !norm(lastUser.text) && ((lastUser.attachments ?? lastUser.photos ?? 0) > 0 || !!lastUser.thumbs?.length)))
      if (!guest && !liveUser && !dupOfHistory) {
        // Prompt and attachment previews are fixed for the lifetime of a job — build once.
        liveUser = msgEl('user', prompt || '', { thumbs: activeThumbs, files: activeFiles, sender: localSender() })
        listEl.appendChild(liveUser)
      }
      if (liveUser) show(liveUser, !guest && (!!prompt || activeAttachmentOnly) && !dupOfHistory)
      if (!liveAsst) {
        // Claude Code's working line: "✻ Doing the thing… (0:24)"
        liveAsst = el('div')
        const h = el('div', 'ak-t live')
        h.appendChild(el('span', 'ak-t-mark ak-t-star', (n) => (n.textContent = '✻')))
        liveTimer = el('div', 'ak-t-body')
        h.appendChild(liveTimer)
        liveSubagents = el('div', 'ak-agents')
        liveTodos = el('div', 'ak-todos')
        liveBody = el('div')
        liveDone = el('div')
        liveAsst.append(liveDone, lineEl('asst', '●', liveBody), h, liveSubagents, liveTodos) // reply above the working line, like Claude Code
        listEl.appendChild(liveAsst)
      }
      const streaming = job.phase === 'streaming' ? job : null
      if (liveSubagents) renderSubagents(liveSubagents, streaming?.subagents)
      if (liveTodos) renderTodos(liveTodos, streaming?.todos)
      if (liveTimer) {
        // The streamed reply already renders in the ● body above; don't echo its tail here too.
        const line = streaming && streaming.lineState !== 'assistant' ? streaming.line : ''
        const detail = (line || (streaming ? 'Working…' : 'Sending…')).replace(/\s+/g, ' ')
        liveTimer.textContent = `${detail} (${mmss(Date.now() - job.startedAt)}${streaming?.disconnected ? ' · reconnecting…' : ''})`
      }
      const fullText = streaming?.fullText ?? ''
      // The newest tool is still running (shown in the working line) until text streams
      // after it, so hold its row back until then instead of showing it twice.
      if (liveDone && (streaming?.done !== liveDoneParts || !fullText !== liveDoneHeld)) {
        // This turn's earlier text blocks and tool rows, kept above the live block.
        liveDoneParts = streaming?.done
        liveDoneHeld = !fullText
        // Keep expanded command groups expanded across the rebuild (groups only append, so index is stable).
        const open = [...liveDone.querySelectorAll('details')].map((d) => d.open)
        clearNode(liveDone)
        const parts = streaming?.done ?? []
        parts.forEach((part, i) => {
          const tools = part.type === 'tools' && !fullText && i === parts.length - 1 ? part.tools.slice(0, -1) : part.type === 'tools' ? part.tools : null
          if (tools) { if (tools.length) liveDone!.appendChild(toolRun(tools)) }
          else if (part.type === 'text') liveDone!.appendChild(msgEl('assistant', part.text))
        })
        liveDone.querySelectorAll('details').forEach((d, i) => (d.open = !!open[i]))
      }
      if (liveBody) {
        // Replace only the blocks that changed: a full redraw under a finger loses the tap (the
        // copy button) and resets a code block's sideways scroll.
        const next = el('div', undefined, (n) => (n.innerHTML = fullText ? renderMarkdown(fullText) : ''))
        const blocks = [...next.children]
        const html = blocks.map((b) => b.outerHTML)
        const old = liveBody.childElementCount ? liveBlocks : []
        let same = 0
        while (same < html.length && html[same] === old[same]) same++
        while (liveBody.childElementCount > same) liveBody.lastElementChild!.remove()
        liveBody.append(...blocks.slice(same))
        liveBlocks = html
      }
      const asstLine = liveBody?.closest('.ak-t') as HTMLElement | null
      if (asstLine) show(asstLine, !!fullText)
    } else if (liveUser || liveAsst) {
      liveUser?.remove()
      liveAsst?.remove()
      liveUser = liveAsst = liveDone = liveTimer = liveBody = liveTodos = liveSubagents = null
    liveDoneParts = null
    }
    // queued sends + pending session follow-ups render dim after the live block
    const q = getQueued()
    const followups = getPendingFollowups()
    clearNode(queuedBox)
    for (const f of followups) {
      const line = msgEl('user', f.text, { thumbs: f.thumbs, files: f.files, sender: localSender() })
      line.classList.add('queued')
      queuedBox.appendChild(line)
    }
    for (const m of q) {
      const line = msgEl('user', m.text, { thumbs: m.thumbs, files: m.files, sender: localSender() })
      line.classList.add('queued')
      queuedBox.appendChild(line)
    }
    if (q.length || followups.length) listEl.appendChild(queuedBox) // appendChild moves it to the end
    else queuedBox.remove()
  }

  const isPinned = () => scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 48
  const toBottom = () => {
    scroll.scrollTop = scroll.scrollHeight
  }
  // The keyboard lifts the composer and shrinks the transcript from below; if you
  // were at the latest message, keep it in view instead of letting it slide under.
  let pinned = true
  on(scroll, 'scroll', () => (pinned = isPinned()))
  new ResizeObserver(() => pinned && toBottom()).observe(scroll)

  // Ghost skeleton while history fetches — reuses the streaming pill's .ak-shimmer
  // sweep (reduced-motion aware). Shown the moment a load kicks off, replaced by
  // rebuildStatic() when the fetch resolves.
  const renderSkeleton = () => {
    clearNode(listEl)
    liveUser = liveAsst = liveDone = liveTimer = liveBody = liveTodos = liveSubagents = null
    liveDoneParts = null
    for (const w of ['58%', '82%', '40%', '70%']) {
      const row = el('div', 'ak-skel-row', (n) => (n.style.width = w))
      row.appendChild(el('div', 'ak-shimmer'))
      listEl.appendChild(row)
    }
  }

  const loadHistory = async () => {
    if (isGuestDemo()) {
      history = [...getGuestDemoMessages()]
      cursor = null
      loaded = true
      loading = false
      seenGuestRevision = getGuestDemoRevision()
      renderedKey = ''
      render()
      toBottom()
      return
    }
    loading = true
    // -2 marks this fetch. A refetch forced while it's in flight (-1: a turn ended unseen, the tab
    // came back) must survive it, or this older read hides that turn's reply (TurnShown.tla).
    lastLoadTurnCount = -2
    // Cross-device: attach to a job another device started. First open only —
    // tail refreshes after local turns don't need a jobs probe.
    if (!loaded) void discoverJobs()
    try {
      const r = await api.conversation(CONFIG.site, { limit: 40 })
      history = r.messages || []
      cursor = r.cursor
      reconcileLiveTurns(history) // a turn in both history and liveTurns renders once
    } catch {
      /* leave empty */
    } finally {
      loaded = true
      loading = false
      if (lastLoadTurnCount === -2) lastLoadTurnCount = getLiveTurns().length
      renderedKey = ''
      render()
      toBottom()
    }
  }

  const loadOlder = async () => {
    if (isGuestDemo() || !cursor || loadingOlder || !loaded) return
    loadingOlder = true
    const prevH = scroll.scrollHeight
    try {
      const r = await api.conversation(CONFIG.site, { limit: 40, before: cursor })
      history = [...(r.messages || []), ...history]
      cursor = r.cursor
    } catch {
      /* ignore */
    } finally {
      loadingOlder = false
      renderedKey = ''
      render()
      scroll.scrollTop += scroll.scrollHeight - prevH // preserve anchor
    }
  }

  const io = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting)) void loadOlder()
    },
    { root: scroll },
  )
  io.observe(sentinel)

  // Tappable option buttons from a ```options block in a reply (see markdown.ts).
  // One delegated listener covers live, history, and every re-render. A tap sends
  // the option's text as the next message — start() queues it behind a running job.
  // Answered options are rebuilt disabled by rebuildStatic() and cannot re-send;
  // the tap marks them at once too, so the pick lights up before that rebuild.
  // Keep the composer focused on press, as bar.ts does for its buttons: the iOS
  // keyboard dropping mid-tap shifts the list and the click misses.
  on(listEl, 'mousedown', (e) => {
    if ((e.target as HTMLElement)?.closest?.('.ak-opt, .ak-copy-code')) e.preventDefault()
  })
  on(listEl, 'click', (e) => {
    const copy = (e.target as HTMLElement)?.closest?.('.ak-copy-code') as HTMLButtonElement | null
    if (copy) {
      const code = copy.parentElement?.querySelector('code')?.textContent ?? ''
      navigator.clipboard.writeText(code).then(
        () => {
          copy.replaceChildren(icon('check', 14))
          setTimeout(() => copy.replaceChildren(icon('copy', 14)), 1500)
        },
        () => copy.replaceChildren(icon('x', 14)),
      )
      return
    }
    // A ```signin link opens as a popup: a window a script opened may close itself after approval.
    const signin = (e.target as HTMLElement)?.closest?.('a.ak-signin') as HTMLAnchorElement | null
    if (signin) {
      e.preventDefault()
      window.open(signin.href, 'ak-signin', 'popup,noopener,width=480,height=640')
      return
    }
    const key = (e.target as HTMLElement)?.closest?.('.ak-key button[data-k]') as HTMLButtonElement | null
    if (key) return void keyButton(key)
    const btn = (e.target as HTMLElement)?.closest?.('.ak-opts .ak-opt') as HTMLButtonElement | null
    if (!btn || btn.disabled) return
    const text = (btn.dataset.send || btn.textContent || '').trim()
    if (!text) return
    // Light the pick now; the rebuild that confirms it can wait on a queued or slow send.
    const opts = btn.closest<HTMLElement>('.ak-opts')
    if (opts) markAnsweredOptions(opts, text)
    if (isGuestDemo()) chooseGuestDemo(text)
    else start({ text, page: location.pathname })
  })

  // Re-opening the chat always lands at the bottom (latest messages), even if
  // the user had scrolled up before collapsing — track the collapsed→expanded
  // transition and force it.
  let wasExpanded = false
  let seenClearEpoch = getClearEpoch()
  let seenSendEpoch = getSendEpoch()
  let seenUnseenTurnEpoch = getUnseenTurnEpoch()
  const render = () => {
    if (isGuestDemo() && getGuestDemoRevision() !== seenGuestRevision) {
      history = [...getGuestDemoMessages()]
      cursor = null
      loaded = true
      loading = false
      seenGuestRevision = getGuestDemoRevision()
      renderedKey = ''
    }
    // A "clear context" wiped the session — drop cached history and refetch the
    // now-empty conversation (liveTurns were already cleared in the store).
    if (getClearEpoch() !== seenClearEpoch) {
      seenClearEpoch = getClearEpoch()
      history = []
      cursor = null
      loaded = false
      renderedKey = ''
    }
    // A turn ended while the stream was away: refetch the tail (now, or on the next open).
    if (getUnseenTurnEpoch() !== seenUnseenTurnEpoch) {
      seenUnseenTurnEpoch = getUnseenTurnEpoch()
      lastLoadTurnCount = -1
    }
    // A signed-out visitor belongs here now: the tour (or an empty transcript)
    // reads above, and bar.ts keeps the login form in the footer the whole time.
    const expanded = getState().ui.mode === 'expanded'
    setPanelOpen(expanded)
    applyDock()
    if (!expanded) {
      if (menuOpen) setMenu(false)
      wasExpanded = false
      return
    }
    // The footer's occupant is bar.ts's call (placeFooter): composer when signed
    // in, the login or invite form when not. Don't fight it for the slot.
    if (!loaded && !loading) {
      void loadHistory()
      if (!getLiveTurns().length) {
        renderSkeleton() // paint the ghost state while the fetch is in flight
        return
      }
    }
    const justOpened = !wasExpanded
    wasExpanded = true
    // A live turn carries only the final reply; refresh the tail in the background
    // whenever one lands so history swaps in the full turn (intermediate text + tools).
    if (!loading && getLiveTurns().length !== lastLoadTurnCount) {
      void loadHistory()
    }
    const pinned = isPinned()
    const key = staticKey()
    if (key !== renderedKey) {
      rebuildStatic()
      renderedKey = key
      fillCards()
    }
    updateLive()
    // Force-scroll to a just-sent message even if the user had scrolled up
    // (covers voice / externally-triggered sends that aren't a manual submit).
    const justSent = getSendEpoch() !== seenSendEpoch
    seenSendEpoch = getSendEpoch()
    if (justOpened || pinned || justSent) toBottom()
  }

  // After login, drop any stale (anon/empty) history so it refetches with the
  // authed token — no manual page refresh. If expanded, render() reloads now
  // (with the skeleton); otherwise the next expand picks it up.
  const resetConversation = () => {
    history = []
    cursor = null
    loaded = false
    loading = false
    lastLoadTurnCount = -1
    renderedKey = ''
    render()
  }

  // Back from a locked phone / background tab: a turn may have finished (and its
  // session closed) unseen — the replayed close drops the live block, so refetch
  // the tail now (or on the next open) or that last round vanishes.
  on(document, 'visibilitychange', () => {
    if (document.hidden || isGuestDemo()) return
    lastLoadTurnCount = -1
    if (getState().ui.mode === 'expanded' && loaded && !loading) void loadHistory()
  })

  subscribe(render)
  subscribeGuestDemo(render)
  render()

  // The working-line timer must tick even when no tokens arrive, so drive it off
  // a 1s interval while the overlay is open and a job is streaming.
  setInterval(() => {
    const st = getState()
    if (st.ui.mode === 'expanded' && (st.job.phase === 'streaming' || st.job.phase === 'sending')) updateLive()
  }, 1000)

  const announceDock = () => {
    if (dockMargin) window.dispatchEvent(new CustomEvent('agentbar:dock', { detail: { id: 'agentkeyboard', width: parseFloat(dockMargin) } }))
    return !!dockMargin
  }
  return { footerEl: footer, resetConversation, refresh: () => void loadHistory(), announceDock }
}
