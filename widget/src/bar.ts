// The floating bar: appearance = f(ui, job). TWO surfaces, ever — a small status
// rectangle parked in the bottom-right corner, and the full-screen transcript you
// get by clicking it. done / error / signing-out are lines of text inside the
// rectangle; login and the invite form are footer swaps inside the transcript.
// Owns the rectangle, the streaming pill that replaces it in place, and the single
// reparentable composer / auth nodes. Reconciles the DOM on every store change.

import { api, HttpError } from './api'
import { getPendingInvite, getToken, login, requestRecovery, setPasswordWithToken } from './auth'
import { CONFIG, RECOVER_URL, lsKey, resolveTheme } from './config'
import { isGuestDemo } from './guest-demo'
import { clear as clearNode, el, icon, on, show } from './dom'
import { getQueued, start } from './jobstore'
import { attachMentions } from './mentions'
import { makePhotos, type Photos } from './photos'
import { getState, patchUi, subscribe } from './state'
import * as stopPhrase from './stopphrase'
import { makeTicker, thinkingWord, type Ticker } from './ticker'
import { makeVoice, type VoiceController } from './voice'
import { trackKeyboard } from './viewport'
import { mountChat, type Chat } from './chat'

function mmss(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}:${r < 10 ? '0' : ''}${r}`
}

type View = 'mini' | 'stream' | 'expanded'

// `stream` is not a third surface: it's the same corner box as `mini`, swapped for
// the pill so the ticker, timer and +N badge get their own row. Everything else
// that used to be a view is now text inside the rectangle.
function computeView(): View {
  const { ui, job } = getState()
  if (ui.mode === 'expanded') return 'expanded'
  // An explicit minimize wins, even mid-job — the rectangle still carries the
  // streamed line, and the job keeps running. A re-attached job on reload surfaces
  // the pill by setting mode=collapsed in bootRehydrate, not by overriding mini.
  if (ui.mode === 'mini') return 'mini'
  // An idle streaming session (open between turns, awaiting a follow-up) rests as
  // the plain rectangle — no spinner/timer pill. Active work still shows the pill.
  if ((job.phase === 'streaming' && !job.idle) || job.phase === 'sending') return 'stream'
  return 'mini'
}

// -- composer ------------------------------------------------------------------
interface Composer {
  el: HTMLElement
  focus: () => void
  hasContent: () => boolean
  setDisabled: (d: boolean) => void
  setNote: (text: string, isError?: boolean) => void
  openNotes: (note?: string) => void
  flashConfirm: (text: string) => void
  reset: () => void
  addFiles: (files: File[]) => void
}

/** Files carried by a paste or a drop. Empty during dragover — the browser hides
 *  the bytes until the drop lands (protected mode); use `dragHasFiles` there. */
function filesFromTransfer(dt: DataTransfer | null): File[] {
  if (!dt) return []
  const files: File[] = []
  for (const item of Array.from(dt.items || [])) {
    if (item.kind === 'file') {
      const f = item.getAsFile()
      if (f) files.push(f)
    }
  }
  if (!files.length) files.push(...Array.from(dt.files || []))
  return files
}

// The notes editor is its own bundle (Milkdown, ~240 KB gzip) — fetched from the
// server the first time Notes opens, never on page load.
type NotesApi = { open: (o: { api: string; site: string; getToken: typeof getToken; onClose?: () => void; note?: string; accent?: string }) => Promise<void> }

let notesBundle: Promise<NotesApi> | null = null
function loadNotes(): Promise<NotesApi> {
  return (notesBundle ??= new Promise<NotesApi>((resolve, reject) => {
    const s = document.createElement('script')
    s.src = `${CONFIG.api}/notes.js`
    s.onload = () => resolve((window as unknown as { AgentKeyboardNotes: NotesApi }).AgentKeyboardNotes)
    s.onerror = () => {
      notesBundle = null
      s.remove()
      reject(new Error("Couldn't load the notes editor"))
    }
    document.head.appendChild(s)
  }))
}

const dragHasFiles = (dt: DataTransfer | null): boolean => Array.from(dt?.types ?? []).includes('Files')

function makeComposer(onTeamNote: () => void): Composer {
  const root = el('div', 'ak-composer')
  const photos: Photos = makePhotos(() => syncSend())
  const note = el('div', 'ak-note')
  // Shown while the draft @mentions someone: off = a note in the chat only
  // (the default), on = also email them. Resets after every send.
  let notify = false
  let canEmail = false // the server can send email (it has a sender key); learned with the teammate list
  const notifyBtn = el('button', 'ak-notify', (n) => {
    n.type = 'button'
    n.append(icon('mail', 13), 'Email them')
    n.setAttribute('aria-pressed', 'false')
  })

  const row = el('div', 'ak-input-row')
  const cam = el('button', 'ak-icon-btn', (n) => {
    n.type = 'button'
    n.appendChild(icon('camera'))
    n.setAttribute('aria-label', 'Add photo')
  })
  const attach = el('button', 'ak-icon-btn', (n) => {
    n.type = 'button'
    n.appendChild(icon('paperclip'))
    n.setAttribute('aria-label', 'Attach file')
  })
  const taWrap = el('div', 'ak-ta-wrap')
  const ta = el('textarea', 'ak-ta', (n) => {
    n.rows = 1
    n.placeholder = ''
    n.setAttribute('enterkeyhint', 'send')
    n.setAttribute('aria-label', 'Message')
  })
  const mic = el('button', 'ak-icon-btn ak-mic', (n) => {
    n.type = 'button'
    n.appendChild(icon('mic'))
    n.setAttribute('aria-label', 'Dictate')
  })
  const sendBtn = el('button', 'ak-icon-btn ak-send', (n) => {
    n.type = 'button'
    n.appendChild(icon('arrow-up'))
    n.setAttribute('aria-label', 'Send')
  })
  taWrap.append(ta)
  row.append(taWrap, cam, attach, mic, sendBtn)
  const mentions = attachMentions(ta, taWrap, () => api.listNotes(CONFIG.site).then((l) => [...new Set(l.flatMap((n) => (n.folder ? [n.name, n.folder] : [n.name])))]))
  const people = attachMentions(ta, taWrap, () => api.teammates(CONFIG.site).then((l) => {
    canEmail = l.some((t) => t.canEmail)
    syncSend()
    return l.map((t) => t.handle)
  }), '@', 'teammates')
  const flyNote = el('div', 'ak-note ak-fly', (n) => {
    n.setAttribute('role', 'status')
    n.append('Keep this open while I work. The Fly sign-in expired, so the site can pause once you leave. ')
    n.appendChild(el('a', '', (a) => {
      a.href = 'https://agentkeyboard.com/start?reconnect=fly'
      a.target = '_blank'
      a.rel = 'noopener'
      a.textContent = 'Reconnect Fly'
    }))
  })
  const syncFly = () => show(flyNote, !!getState().ui.flyExpired)
  syncFly()
  subscribe(syncFly)
  root.append(flyNote, photos.el, row, notifyBtn, note)
  show(note, false)
  show(notifyBtn, false)

  // -- voice / dictation --
  let baseText = ''
  let partial = ''
  const joinText = (a: string, b: string) => (a.trim() ? a.trim() + ' ' + b.trim() : b.trim())
  // "…over and out" ends dictation and auto-sends, mirroring the iOS app's
  // SpeechStopPhrase. One-shot per recording — reset when a new one starts.
  let hasTriggeredStopPhrase = false
  const maybeTriggerStopPhrase = (combined: string): boolean => {
    if (hasTriggeredStopPhrase || !stopPhrase.contains(combined)) return false
    hasTriggeredStopPhrase = true
    baseText = stopPhrase.cleaned(combined)
    partial = ''
    ta.value = baseText
    autogrow()
    voice.teardown() // hard stop: we already have the text we need, no transcript wait
    void doSend()
    return true
  }
  let micAsked = false
  const voice: VoiceController = makeVoice({
    getState: () => getState().ui.voice,
    onState: (s, err) => {
      // Guard against redundant writes: teardown fires onState('idle') and an
      // unconditional patchUi here would re-emit → re-render → re-teardown → loop.
      const cur = getState().ui
      if (cur.voice !== s || cur.voiceError !== err) patchUi({ voice: s, voiceError: err })
      if (s === 'connecting') hasTriggeredStopPhrase = false // new recording session
      renderMic()
      // No "Listening…" note — the mic button's live state already says it.
      if (s === 'error' && err) setNote(err, true)
      else if (s === 'live') setNote(micAsked ? micHint() : '')
      else if (s === 'idle' && !micAsked) setNote('') // the hint stays until the message is sent
    },
    onPartial: (delta, replace) => {
      partial = replace ? delta : joinText(partial, delta)
      const combined = joinText(baseText, partial)
      if (maybeTriggerStopPhrase(combined)) return
      ta.value = combined
      autogrow()
      pinToEnd() // dictation past the height cap: keep the last spoken word in view
    },
    onFinal: (transcript) => {
      const combined = joinText(baseText, transcript)
      if (maybeTriggerStopPhrase(combined)) return
      baseText = combined
      partial = ''
      ta.value = baseText
      autogrow()
      pinToEnd()
      saveDraft()
      syncSend()
    },
  })

  const renderMic = () => {
    const s = getState().ui.voice
    mic.className = 'ak-icon-btn ak-mic' + (s === 'connecting' ? ' connecting' : s === 'live' ? ' live' : '')
    clearNode(mic)
    if (s === 'connecting') mic.appendChild(el('div', 'ak-spin'))
    else mic.appendChild(icon(s === 'live' ? 'stop' : 'mic'))
  }

  const autogrow = () => {
    ta.style.height = 'auto'
    // scrollHeight is 0 while hidden/mid-reparent — don't persist a 0px height.
    if (ta.scrollHeight > 0) ta.style.height = Math.min(ta.scrollHeight, 88) + 'px'
    else ta.style.height = ''
  }

  const pinToEnd = () => {
    ta.scrollTop = ta.scrollHeight
  }

  const saveDraft = () => {
    try {
      if (ta.value) localStorage.setItem(lsKey('draft'), ta.value)
      else localStorage.removeItem(lsKey('draft'))
    } catch {
      /* ignore */
    }
  }

  const syncSend = () => {
    sendBtn.disabled = false
    const hasMention = /(?:^|\s)@[\w.+-]/.test(ta.value) && !photos.hasAttachments()
    if (!hasMention || !canEmail) notify = false
    show(notifyBtn, hasMention && canEmail)
    notifyBtn.setAttribute('aria-pressed', String(notify))
  }
  on(notifyBtn, 'click', () => {
    notify = !notify
    syncSend()
  })

  // Where each browser keeps "always allow the mic for this site".
  const micHint = () => {
    const ua = navigator.userAgent
    if (/iPhone|iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1))
      return /CriOS|FxiOS|EdgiOS/.test(ua) ? "Asked every time? Allow the mic for this site in your browser's settings" : 'Asked every time? aA → Website Settings → Microphone → Allow'
    if (/Safari/.test(ua) && !/Chrome|Chromium|Edg/.test(ua)) return 'Asked every time? Safari → Settings for this website → Microphone → Allow'
    if (/Chrome|Edg/.test(ua)) return 'Asked every time? Pick "Allow while visiting the site"'
    return "Asked every time? Allow the mic for this site in your browser's settings"
  }
  const setNote = (text: string, isError = false) => {
    note.textContent = text
    note.className = 'ak-note' + (isError ? ' err' : '')
    show(note, !!text)
  }

  const stopVoiceKeepingPrompt = () => {
    voice.teardown()
    baseText = ta.value
    partial = ''
    saveDraft()
    syncSend()
  }

  let sending = false
  const doSend = async () => {
    if (sending) return
    if (photos.isUploading()) {
      // Don't silently drop an in-flight attachment from the send payload.
      setNote('Attachment still uploading…', true)
      return
    }
    sending = true
    try {
      // If dictation is live, commit + fold its transcript in FIRST — hitting send
      // without tapping the mic off must not drop what was just spoken. No-op when
      // not dictating.
      await voice.flush()
      const text = ta.value.trim()
      if (!text && !photos.hasAttachments()) return
      // @teammate → a note to them (saved in the chat, emailed if toggled), not an agent turn.
      // The server decides who's a teammate; 400 = nobody, so it's a normal prompt.
      if (/(?:^|\s)@[\w.+-]/.test(text) && !photos.hasAttachments()) {
        try {
          if (notify) setNote('Emailing…')
          await api.teamNote(CONFIG.site, text, notify)
          notify = false
          reset()
          onTeamNote()
          return
        } catch (e) {
          if (!(e instanceof HttpError && e.status === 400)) {
            setNote(e instanceof HttpError && e.status === 502 ? "Couldn't email that note — try again" : "Couldn't send that note — try again", true)
            return
          }
        }
      }
      const attachmentIds = photos.getAttachmentIds()
      const previews = photos.takePreviews() // transfers thumbnail ownership for transcript display
      start({ text, attachmentIds, page: location.pathname, thumbs: previews.thumbs, files: previews.files })
      reset()
      // No "Queued" note — the queue is already visible (dim lines + the +N badge).
      // Stay in the expanded chat if that's where the message was sent from;
      // otherwise let the bar fall back to its streaming pill.
      if (getState().ui.mode !== 'expanded') patchUi({ mode: 'collapsed' })
    } finally {
      sending = false
    }
  }

  const reset = () => {
    ta.value = ''
    baseText = ''
    partial = ''
    autogrow()
    photos.clear()
    setNote('')
    try {
      localStorage.removeItem(lsKey('draft'))
    } catch {
      /* ignore */
    }
    syncSend()
  }

  // load any saved draft
  try {
    ta.value = localStorage.getItem(lsKey('draft')) || ''
  } catch {
    /* ignore */
  }

  const blurButton = (button: HTMLButtonElement) => {
    button.blur()
  }
  on(cam, 'click', () => {
    blurButton(cam)
    photos.openPicker()
  })
  const openNotes = (note?: string) => {
    // Full-screen focus mode: the bar steps aside (it sits in the top layer, so it
    // would otherwise cover the editor) and comes back when the note closes.
    const host = (root.getRootNode() as ShadowRoot).host as HTMLElement
    loadNotes()
      .then((notes) => {
        host.style.visibility = 'hidden'
        return notes.open({
          api: CONFIG.api,
          site: CONFIG.site,
          getToken,
          note,
          // Notes is always dark, so resolve the accent for a dark surface ('' = the bar's neutral white).
          accent: CONFIG.accent === 'rainbow' ? 'rainbow' : resolveTheme(true).accent || '#fff',
          onClose: () => {
            host.style.visibility = ''
            // Not on phones: a programmatic focus there pops the keyboard (or half-focuses
            // on iOS, scrolling the viewport out from under the bar's buttons).
            if (matchMedia('(pointer:fine)').matches) ta.focus()
          },
        })
      })
      .catch((e: Error) => {
        host.style.visibility = ''
        setNote(e.message, true)
      })
  }
  on(attach, 'click', () => {
    blurButton(attach)
    photos.openFilePicker()
  })
  on(mic, 'click', () => {
    blurButton(mic)
    // Still on "Ask" for this site: the browser is about to prompt (again), so say how to make it stick.
    if (getState().ui.voice === 'idle') {
      micAsked = false
      navigator.permissions?.query({ name: 'microphone' as PermissionName })
        .then((p) => void (micAsked = p.state === 'prompt'), () => {}) // Firefox can't query the mic
    }
    voice.toggle()
  })
  // Keep the textarea focused on press: blurring it drops the iOS keyboard lift
  // (--ak-kb) before the click fires, the button jumps away and the tap misses.
  for (const b of [cam, attach, mic, sendBtn]) on(b, 'mousedown', (e) => e.preventDefault())
  on(sendBtn, 'click', () => {
    blurButton(sendBtn)
    doSend()
  })
  on(root, 'keydown', (e) => {
    const ke = e as KeyboardEvent
    if (ke.key !== 'Enter' || ke.shiftKey || ke.metaKey || ke.ctrlKey || ke.altKey || ke.isComposing) return
    const target = ke.target as HTMLElement | null
    if (target === ta || !target?.closest('button')) return
    e.preventDefault()
    e.stopPropagation()
    doSend()
  }, true)

  on(document, 'keydown', (e) => {
    const voiceState = getState().ui.voice
    if (voiceState !== 'connecting' && voiceState !== 'live') return
    const ke = e as KeyboardEvent
    if (ke.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      stopVoiceKeepingPrompt()
      return
    }
    if (ke.key !== 'Enter' || ke.shiftKey || ke.metaKey || ke.ctrlKey || ke.altKey || ke.isComposing) return
    e.preventDefault()
    e.stopPropagation()
    if (voiceState === 'connecting') stopVoiceKeepingPrompt()
    doSend()
  }, true)
  on(ta, 'input', () => {
    // user typing re-anchors the dictation base
    baseText = ta.value
    partial = ''
    autogrow()
    saveDraft()
    syncSend()
  })
  on(ta, 'keydown', (e) => {
    const ke = e as KeyboardEvent
    if (mentions.handleKey(ke) || people.handleKey(ke)) return
    if (ke.key === 'Enter' && !ke.shiftKey) {
      e.preventDefault()
      doSend()
    }
  })

  // Paste attachments straight into the composer. Text pastes fall through
  // untouched — we only swallow the event when it carries files.
  on(ta, 'paste', (e) => {
    const files = filesFromTransfer((e as ClipboardEvent).clipboardData)
    if (!files.length) return
    e.preventDefault()
    photos.addFiles(files)
  })
  // keyboard avoidance while the composer has focus
  let detachKb: (() => void) | null = null
  on(ta, 'focus', () => {
    detachKb?.()
    detachKb = trackKeyboard()
  })
  on(ta, 'blur', () => {
    detachKb?.()
    detachKb = null
  })

  autogrow()
  syncSend()
  renderMic()

  // Camera + mic fire on click without the textarea focus that gates the rest of
  // the composer (focusing the textarea is what opens the login form), so they'd
  // leak while signed out. Disable both until authed — a disabled button neither
  // clicks nor focuses, and the .ak-icon-btn:disabled style dims it.
  const applyAuthLock = () => {
    const locked = getState().auth !== 'authed'
    cam.disabled = locked
    attach.disabled = locked
    mic.disabled = locked
  }
  applyAuthLock()
  subscribe(applyAuthLock)

  return {
    el: root,
    focus: () => ta.focus(),
    hasContent: () => ta.value.trim().length > 0 || photos.hasAttachments(),
    addFiles: (files) => {
      photos.addFiles(files)
    },
    setDisabled: (d) => {
      ta.disabled = d
      cam.disabled = d
      attach.disabled = d
      mic.disabled = d
      syncSend()
    },
    setNote,
    openNotes,
    // Flash a brief amber confirmation as the composer's placeholder, then clear it.
    flashConfirm: (text) => {
      ta.placeholder = text
      ta.classList.add('ak-confirm')
      setTimeout(() => {
        ta.classList.remove('ak-confirm')
        ta.placeholder = ''
      }, 1200)
    },
    reset,
  }
}

// -- bar -----------------------------------------------------------------------
export function mountBar(shadow: ShadowRoot): void {
  const zone = el('div', 'ak-zone')
  const bar = el('div', 'ak-bar')
  const stash = el('div', 'ak-stash')

  // The resting surface: a small rectangle parked bottom-right carrying one line of
  // status — "Log in" signed out, "Whatsup?" idle, the job's own summary or
  // error once it finishes. Click (or the tilde shortcut) opens the transcript. The
  // glyph is the muted typewriter brand mark (an inline image in styles.ts).
  const miniBtn = el('button', 'ak-mini', (n) => {
    n.type = 'button'
    n.setAttribute('aria-label', 'Open Agent Keyboard')
  })
  const miniGlyph = el('span', 'ak-mini-glyph', (n) => n.setAttribute('aria-hidden', 'true'))
  const miniCopy = el('span', 'ak-mini-copy')
  const miniArrow = icon('arrow-right', 15)
  miniArrow.classList.add('ak-mini-arrow')
  miniBtn.append(miniGlyph, miniCopy, miniArrow)

  // pill: the same corner box as the rectangle, swapped in while a job streams so
  // the ticker/timer/+N badge get a row of their own. Rows are kept alive so the
  // ticker animation survives updates. Clicking anywhere on it opens the transcript.
  const pill = el('button', 'ak-pill', (n) => {
    n.type = 'button'
    n.setAttribute('aria-label', 'Open Agent Keyboard')
  })
  const shimmer = el('div', 'ak-shimmer')
  const streamRow = el('div', 'ak-stream')
  const spin = el('div', 'ak-spin')
  const tickerBox = el('div', 'ak-ticker')
  const timer = el('div', 'ak-timer')
  const queueBadge = el('div', 'ak-qbadge') // "+N" queued sends
  streamRow.append(spin, tickerBox, timer, queueBadge)

  // Login styled as a Claude Code prompt sequence: "> email" / "> password",
  // chromeless mono inputs, dim marks that go amber on focus, hairline between.
  const loginRow = el('form', 'ak-login')
  const emailInput = el('input', undefined, (n) => {
    n.type = 'email'
    n.placeholder = 'email'
    n.autocomplete = 'username'
    n.setAttribute('enterkeyhint', 'next')
  })
  const pwInput = el('input', undefined, (n) => {
    n.type = 'password'
    n.placeholder = 'password'
    n.autocomplete = 'current-password'
    n.setAttribute('enterkeyhint', 'go')
  })
  const goBtn = el('button', 'ak-icon-btn ak-send ak-lg-go', (n) => {
    n.type = 'submit'
    n.appendChild(icon('arrow-right', 15))
    n.setAttribute('aria-label', 'Sign in')
  })
  const lgMark = () => el('span', 'ak-lg-mark', (n) => (n.textContent = '>'))
  loginRow.append(
    el('div', 'ak-lg-row', (n) => n.append(lgMark(), emailInput)),
    el('div', 'ak-lg-rule'),
    el('div', 'ak-lg-row', (n) => n.append(lgMark(), pwInput, goBtn)),
  )
  const forgotBtn = el('button', 'ak-lg-forgot', (n) => {
    n.type = 'button'
    n.textContent = 'forgot password?'
  })
  loginRow.append(forgotBtn)

  // Invite / recovery landing: finish setting a password right here (the link
  // redirected to this page with a fresh token — see auth.consumeInviteToken).
  const setpwRow = el('form', 'ak-login')
  const setpwLabel = el('div', 'ak-setpw-label')
  const setpwInput = el('input', undefined, (n) => {
    n.type = 'password'
    n.placeholder = 'choose a password'
    n.autocomplete = 'new-password'
    n.minLength = 8
    n.setAttribute('enterkeyhint', 'go')
  })
  const setpwGo = el('button', 'ak-icon-btn ak-send ak-lg-go', (n) => {
    n.type = 'submit'
    n.appendChild(icon('arrow-right', 15))
    n.setAttribute('aria-label', 'Set password')
  })
  setpwRow.append(
    el('div', 'ak-lg-row', (n) => n.append(setpwLabel)),
    el('div', 'ak-lg-rule'),
    el('div', 'ak-lg-row', (n) => n.append(lgMark(), setpwInput, setpwGo)),
  )

  // Signed-out auth lives in the transcript footer, not in the corner box — the
  // scripted tour reads above it and the form stays put instead of being a surface
  // you have to find. The wrappers give each form the same card chrome the composer
  // has in that slot.
  const loginFooter = el('div', 'ak-auth-footer', (n) => n.appendChild(loginRow))
  const setpwFooter = el('div', 'ak-auth-footer', (n) => n.appendChild(setpwRow))
  // On a tour bar (agentkeyboard.com) visitors can't sign in, so the form hides
  // behind this link; the owner taps it to get the form.
  let ownerLogin = false
  const ownerFooter = el('div', 'ak-owner-foot', (n) =>
    n.appendChild(
      el('button', 'ak-lg-forgot', (b) => {
        b.type = 'button'
        b.textContent = 'Owner sign-in'
        b.onclick = () => {
          ownerLogin = true
          render()
          emailInput.focus()
        }
      }),
    ),
  )

  // Managed (hosted) instances: owners sign in from the dashboard's Your sites and
  // teammates from its Shared with you (both open the site signed in), so no form.
  const managedFooter = el('div', 'ak-managed-foot', (n) =>
    n.append(
      el('div', 'ak-setpw-label', (d) => (d.textContent = 'Sign in to Agent Keyboard and open this site from there.')),
      el('a', 'ak-managed-go', (a) => {
        a.href = RECOVER_URL
        a.target = '_blank'
        a.rel = 'noopener'
        a.textContent = 'Go to Agent Keyboard'
      }),
    ),
  )

  pill.append(shimmer, streamRow)
  bar.append(pill)
  zone.append(miniBtn, bar, stash)
  shadow.appendChild(zone)

  const composer = makeComposer(() => chat.refresh())
  stash.append(composer.el, loginFooter, setpwFooter, ownerFooter, managedFooter)

  // Back to the corner. A hidden-but-focused composer keeps :host(.ak-kbd) on after
  // the transcript closes, which strands the rectangle mid-screen — release focus
  // first. `collapsed` (rather than `mini`) lets a running job keep the pill.
  const collapseToCorner = () => {
    ;(shadow.activeElement as HTMLElement | null)?.blur?.()
    const { phase } = getState().job
    patchUi({ mode: phase === 'streaming' || phase === 'sending' ? 'collapsed' : 'mini' })
  }

  // A shared note link (?ak-note=Name) opens that note once signed in; a signed-out
  // visitor gets the transcript's login form first. The notes API is owner-only.
  const sharedNote = new URLSearchParams(location.search).get('ak-note')
  if (sharedNote) {
    const openShared = () => getState().auth === 'authed' && (composer.openNotes(sharedNote), true)
    if (!openShared()) {
      patchUi({ mode: 'expanded' })
      const stop = subscribe(() => openShared() && stop())
    }
  }

  const chat: Chat = mountChat(shadow, { composerEl: composer.el, collapse: collapseToCorner, openNotes: composer.openNotes })

  const ticker: Ticker = makeTicker(tickerBox)

  // -- login --
  // Enter on the email line advances to the password line (prompt-sequence feel)
  // instead of submitting a half-filled form.
  on(emailInput, 'keydown', (e) => {
    if ((e as KeyboardEvent).key === 'Enter') {
      e.preventDefault()
      pwInput.focus()
    }
  })
  on(loginRow, 'input', () => {
    loginRow.classList.remove('error')
    pwInput.placeholder = 'password' // clear a failure message left in its place
  })
  let loggingIn = false

  // Keyboard avoidance for the login fields — same trackKeyboard() the composer
  // uses (viewport.ts lifts the whole .ak-zone via --ak-kb), delegated on the
  // form so tabbing between email/password doesn't detach/reattach.
  let detachLoginKb: (() => void) | null = null
  on(loginRow, 'focusin', () => {
    if (!detachLoginKb) detachLoginKb = trackKeyboard()
  })
  on(loginRow, 'focusout', () => {
    setTimeout(() => {
      if (!loginRow.contains(shadow.activeElement)) {
        detachLoginKb?.()
        detachLoginKb = null
      }
    }, 0)
  })

  on(loginRow, 'submit', async (e) => {
    e.preventDefault()
    if (loggingIn) return
    loggingIn = true
    goBtn.disabled = true
    clearNode(goBtn)
    goBtn.appendChild(el('div', 'ak-spin')) // signing-in spinner (was just a silent disable)
    try {
      await login(emailInput.value.trim(), pwInput.value)
      // Safari/iOS offers "Save Password" when a filled login form leaves the page
      // after a JS sign-in — so detach it still filled, wipe it after.
      loginRow.remove()
      setTimeout(() => {
        pwInput.value = ''
        loginFooter.appendChild(loginRow)
      }, 500)
      chat.resetConversation() // drop stale/empty history so it reloads authed — no manual refresh
      // Still expanded: render() swaps the footer from this form to the composer.
      composer.flashConfirm('Logged in ✓') // brief amber confirmation in the prompt placeholder
    } catch (err) {
      // Say what actually went wrong. "Invalid login credentials" and "Email not
      // confirmed" are different problems and a bare shake told you neither — the
      // password is cleared anyway on a failed attempt, so its placeholder is free.
      pwInput.value = ''
      pwInput.placeholder = err instanceof Error ? err.message : 'could not sign in'
      loginRow.classList.remove('shake')
      void loginRow.offsetWidth
      loginRow.classList.add('shake', 'error')
    } finally {
      loggingIn = false
      goBtn.disabled = false
      clearNode(goBtn)
      goBtn.appendChild(icon('arrow-right', 15)) // restore the arrow
    }
  })

  // Forgot password: the configured recovery page (managed: the dashboard, which
  // signs you back in through GitHub), else a Supabase reset email to this page.
  on(forgotBtn, 'click', async () => {
    if (RECOVER_URL) return void window.open(RECOVER_URL, '_blank', 'noopener')
    const email = emailInput.value.trim()
    if (!email) {
      emailInput.placeholder = 'enter your email first'
      emailInput.focus()
      return
    }
    forgotBtn.disabled = true
    try {
      await requestRecovery(email)
      forgotBtn.textContent = 'check your email for a reset link'
    } catch (err) {
      forgotBtn.textContent = err instanceof Error ? err.message : 'could not send the email'
      forgotBtn.disabled = false
    }
  })

  // -- invite / recovery: set a password, then land signed-in --
  let settingPw = false
  on(setpwRow, 'input', () => setpwRow.classList.remove('error'))
  on(setpwRow, 'submit', async (e) => {
    e.preventDefault()
    if (settingPw) return
    if (setpwInput.value.length < 8) {
      setpwRow.classList.remove('shake')
      void setpwRow.offsetWidth
      setpwRow.classList.add('shake', 'error')
      setpwLabel.textContent = 'Use at least 8 characters'
      return
    }
    settingPw = true
    setpwGo.disabled = true
    try {
      await setPasswordWithToken(setpwInput.value)
      setpwInput.value = ''
      // Authed now — render() swaps the footer from this form to the composer.
    } catch (err) {
      setpwRow.classList.remove('shake')
      void setpwRow.offsetWidth
      setpwRow.classList.add('shake', 'error')
      setpwLabel.textContent = err instanceof Error ? err.message : 'Could not set the password'
    } finally {
      settingPw = false
      setpwGo.disabled = false
    }
  })

  // -- expand / collapse --
  // Both corner surfaces do the same single thing: open the transcript.
  const enterExpanded = () => patchUi({ mode: 'expanded' })

  // Drop a file anywhere on the bar — corner box, pill or transcript. dragover
  // must preventDefault to accept the drop, and at that point the browser only
  // exposes `types` (the bytes come with the drop), so decide from that.
  const host = shadow.host as HTMLElement
  let dragDepth = 0
  const setDropping = (o: boolean) => host.classList.toggle('ak-dropping', o)
  const dragEvt = (e: Event) => (e as DragEvent).dataTransfer
  shadow.addEventListener('dragenter', (e) => {
    if (!dragHasFiles(dragEvt(e))) return
    e.preventDefault()
    dragDepth++
    setDropping(true)
  })
  shadow.addEventListener('dragover', (e) => {
    const dt = dragEvt(e)
    if (!dragHasFiles(dt)) return
    e.preventDefault()
    if (dt) dt.dropEffect = 'copy'
  })
  shadow.addEventListener('dragleave', (e) => {
    if (!dragHasFiles(dragEvt(e))) return
    if (--dragDepth <= 0) {
      dragDepth = 0
      setDropping(false)
    }
  })
  shadow.addEventListener('drop', (e) => {
    const dt = dragEvt(e)
    const files = filesFromTransfer(dt)
    if (!files.length && !dragHasFiles(dt)) return
    e.preventDefault()
    dragDepth = 0
    setDropping(false)
    if (getState().auth !== 'authed' || !files.length) return
    if (getState().ui.mode !== 'expanded') enterExpanded()
    composer.addFiles(files)
    composer.focus()
  })
  on(pill, 'click', enterExpanded)

  // -- streaming timer --
  let timerId: ReturnType<typeof setInterval> | null = null
  const stopTimer = () => {
    if (timerId != null) {
      clearInterval(timerId)
      timerId = null
    }
  }
  const runTimer = () => {
    const j = getState().job
    if (j.phase !== 'streaming' && j.phase !== 'sending') return
    timer.textContent = mmss(Date.now() - j.startedAt)
    // Turn the filler word over on the same beat, while the agent has yet to say
    // anything of its own. render() only runs on state changes, so it can't.
    if (j.phase === 'streaming' && !j.line && !j.disconnected) ticker.set(thinkingWord(j.startedAt), 'thinking')
  }

  // -- footer placement (single owner, focus-preserving) --
  // Exactly one control occupies the transcript footer; the other two stay alive in
  // the hidden stash so autofill, a half-typed draft and iOS focus all survive the
  // swap. Signed out you get the login form (or the invite form on an invite
  // landing); signed in, the composer.
  const footerControl = (): HTMLElement => {
    if (getState().auth === 'authed') return composer.el
    if (getPendingInvite()) return setpwFooter
    if (RECOVER_URL) return managedFooter
    return isGuestDemo() && !ownerLogin ? ownerFooter : loginFooter
  }
  const placeFooter = (view: View) => {
    const active = view === 'expanded' ? footerControl() : null
    for (const node of [composer.el, loginFooter, setpwFooter, ownerFooter, managedFooter]) {
      const target = node === active ? chat.footerEl : stash
      if (node.parentNode === target) continue
      const wasFocused = !!shadow.activeElement && node.contains(shadow.activeElement)
      target.appendChild(node)
      if (wasFocused && node === composer.el) composer.focus()
    }
  }

  // Tilde is the widget's ONLY summon shortcut and it lives in index.ts now: it
  // shows/hides the whole widget, never cycles mini ⇄ expanded (that fought
  // host-page toggles and surprise-expanded the transcript). Escape's peeling
  // (menu → lightbox → transcript → corner) lives in chat.ts. No other keys.

  on(miniBtn, 'click', enterExpanded)

  // Host pages can open the full experience without reaching into the Shadow
  // DOM. AgentKeyboard.com's hero uses this for its Interactive demo CTA.
  on(document, 'agent-keyboard:open', enterExpanded)

  // ponytail: no idle auto-collapse and no swipe-to-minimize any more. With no
  // middle state left, the only thing either could fold away is a transcript you
  // are reading. The transcript has its own collapse button and drag-to-dismiss.

  let lastView: View | null = null

  // The one line of text the corner rectangle carries. Resting copy tells you what
  // the bar is for; a job in flight, a finished job, an error or a sign-out all
  // borrow the same line rather than earning a surface of their own.
  const miniLine = (): string => {
    const { ui, job } = getState()
    if (ui.signingOut) return ui.signingOut
    if (job.phase === 'sending') return 'Sending…'
    if (job.phase === 'streaming') return job.disconnected ? 'reconnecting…' : job.line || thinkingWord(job.startedAt)
    if (job.phase === 'done') return job.summary
    if (job.phase === 'error') return job.message
    if (ui.voice === 'live') return 'Listening…'
    if (ui.voice === 'connecting') return 'Connecting mic…'
    return getState().auth === 'authed' ? 'Whatsup?' : isGuestDemo() ? 'Try it' : 'Log in'
  }

  const render = () => {
    const view = computeView()
    const { job } = getState()

    // Two surfaces: the corner box (rectangle, or the pill while streaming) and the
    // transcript. `bar` holds the pill, so mini/stream is which of the two shows.
    show(miniBtn, view === 'mini')
    show(bar, view === 'stream')
    show(pill, view === 'stream')

    const line = miniLine()
    miniCopy.textContent = line.replace(/\s+/g, ' ').trim()
    miniBtn.title = miniCopy.textContent
    // The agent-state colours still carry meaning at a glance, per the design system.
    miniBtn.classList.toggle('done', job.phase === 'done')
    miniBtn.classList.toggle('error', job.phase === 'error')
    // The box hugs its label (capped by max-width, where the copy ellipsizes).

    // pill state class
    pill.className = 'ak-pill'
    if (view === 'stream' && job.phase === 'streaming' && job.lineState === 'thinking') pill.classList.add('thinking')

    show(shimmer, view === 'stream')

    // stream row content
    if (view === 'stream') {
      if (lastView !== 'stream') ticker.clear()
      if (job.phase === 'sending') {
        ticker.set('Sending…', 'dim')
        runTimer() // the timer counts from the send tap, not the first frame
      } else if (job.phase === 'streaming') {
        const line = job.disconnected ? 'reconnecting…' : job.line || thinkingWord(job.startedAt)
        ticker.set(line, job.disconnected ? 'dim' : job.line ? job.lineState : 'thinking')
        runTimer()
      }
      const q = getQueued().length
      queueBadge.textContent = q ? `+${q}` : ''
      show(queueBadge, q > 0)
      if (timerId == null) timerId = setInterval(runTimer, 1000)
    } else {
      stopTimer()
    }

    if (view === 'expanded' && lastView !== 'expanded' && getPendingInvite()) {
      const inv = getPendingInvite()
      setpwLabel.textContent = inv?.email ? `Welcome — set a password for ${inv.email}` : 'Welcome — set a password'
    }

    // Bars on one page take turns: announce opening, and minimize when another bar opens (listener below).
    if (view === 'expanded' && lastView !== 'expanded') setYield(null)
    if (view === 'expanded' && lastView !== 'expanded') window.dispatchEvent(new CustomEvent('agentbar:open', { detail: { id: 'agentkeyboard' } }))
    if (view !== 'expanded' && lastView === 'expanded') window.dispatchEvent(new CustomEvent('agentbar:close', { detail: { id: 'agentkeyboard' } }))

    placeFooter(view)
    // Leaving the transcript does NOT stop the mic: the owner minimizes to browse the
    // site while still talking; "over and out" sends, or re-open and tap stop. The
    // rectangle says "Listening…" meanwhile (miniLine) so it never records invisibly.

    lastView = view
  }

  // agentbar.md rule 1: another bar opening a full-screen sheet (not docked) hides our
  // corner box until that bar's pill is back, it docks, or it fires agentbar:close. 0 = not yielding.
  let yieldTo: string | null = null
  const setYield = (id: string | null) => {
    if (yieldTo === id) return
    yieldTo = id
    host.classList.toggle('ak-yield', id != null)
    firePill()
  }
  window.addEventListener('agentbar:open', (e) => {
    const id = (e as CustomEvent).detail?.id
    if (!id || id === 'agentkeyboard') return
    if (getState().ui.mode === 'expanded') collapseToCorner()
    if (!((docks.get(id) ?? 0) > 0)) setYield(id)
  })
  // Other bars' docked panels: park the corner box beside the widest (chat.ts fires ours).
  const docks = new Map<string, number>()
  window.addEventListener('agentbar:dock', (e) => {
    const d = (e as CustomEvent).detail
    if (!d?.id || d.id === 'agentkeyboard') return
    const w = Math.max(0, Number(d.width) || 0)
    docks.set(d.id, w)
    host.style.setProperty('--ak-aside', `${Math.max(0, ...docks.values())}px`)
    if (w > 0 && d.id === yieldTo) setYield(null)
  })
  // A bar whose sheet closed stops covering us even if its pill stays hidden (e.g. anymcp's "Don't show again").
  window.addEventListener('agentbar:close', (e) => {
    if ((e as CustomEvent).detail?.id === yieldTo) setYield(null)
  })
  // agentbar.md rule 4: corner boxes stack in load order. Bars that answer our hello
  // loaded earlier and we rise above each one's showing box; bars whose hello comes
  // later stack above us. 0 = our box is hidden (transcript open, summon, signed out).
  const earlier = new Map<string, number>()
  const later = new Set<string>()
  const boxHeight = () => Math.round(Math.max(miniBtn.getBoundingClientRect().height, bar.getBoundingClientRect().height))
  let sentHeight = -1
  const firePill = () => {
    sentHeight = boxHeight()
    window.dispatchEvent(new CustomEvent('agentbar:pill', { detail: { id: 'agentkeyboard', height: sentHeight } }))
  }
  window.addEventListener('agentbar:hello', (e) => {
    const id = (e as CustomEvent).detail?.id
    if (!id || id === 'agentkeyboard') return
    if (!earlier.has(id)) later.add(id)
    firePill()
    // rule 4: while open as a full-screen sheet, a later bar must also hear our open (rule 1).
    if (!chat.announceDock() && getState().ui.mode === 'expanded') window.dispatchEvent(new CustomEvent('agentbar:open', { detail: { id: 'agentkeyboard' } }))
  })
  window.addEventListener('agentbar:pill', (e) => {
    const d = (e as CustomEvent).detail
    if (!d?.id || d.id === 'agentkeyboard') return
    if (d.id === yieldTo && Number(d.height) > 0) setYield(null)
    if (later.has(d.id)) return
    earlier.set(d.id, Math.max(0, Number(d.height) || 0))
    const below = [...earlier.values()].reduce((sum, h) => (h > 0 ? sum + h + 12 : sum), 0)
    host.style.setProperty('--ak-below', `${below}px`)
  })
  const ro = new ResizeObserver(() => {
    if (boxHeight() !== sentHeight) firePill()
  })
  ro.observe(miniBtn)
  ro.observe(bar)
  window.dispatchEvent(new CustomEvent('agentbar:hello', { detail: { id: 'agentkeyboard' } }))

  const unsub = subscribe(render)
  void unsub // retained for the lifetime of the page

  // Remember an open transcript across reloads: sessionStorage survives a
  // refresh of this tab but not a new tab, so only reloads reopen it.
  try {
    if (sessionStorage.getItem(lsKey('expanded')) === '1') patchUi({ mode: 'expanded' })
  } catch {
    /* storage blocked */
  }
  window.addEventListener('pagehide', () => {
    try {
      if (getState().ui.mode === 'expanded') sessionStorage.setItem(lsKey('expanded'), '1')
      else sessionStorage.removeItem(lsKey('expanded'))
    } catch {
      /* storage blocked */
    }
  })

  render()
}
