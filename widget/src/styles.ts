// One scoped stylesheet for the shadow root. `:host{all:initial}` wipes inherited
// host-page styles; every class is ak-prefixed. Tokens + orb/pill/ticker ported
// from halo/site/agent-keyboard-flight-prototype.html and halo/CLAUDE.md.

export const STYLES = `
:host{ all: initial; }
*,*::before,*::after{ box-sizing: border-box; }
button{
  -webkit-appearance:none; appearance:none;
  -webkit-tap-highlight-color:transparent;
  outline:none; font:inherit;
}
button:focus, button:focus-visible{ outline:none; }
button::-moz-focus-inner{ border:0; }

:host{
  --ak-bg:#0a0a0a; --ak-bg2:#111110; --ak-ink:#f5f1ea; --ak-ink2:#b8b2a7; --ak-ink3:#6f6a61;
  --ak-rule:#211f1c; --ak-line:#3d372e; --ak-accent:#fff; /* neutral; index.ts swaps in the host site's accent (config.ts resolveTheme) */
  --ak-violet:#b794f6; --ak-ok:#6dd396; --ak-err:#f97066;
  --ak-mono:'JetBrains Mono',ui-monospace,SFMono-Regular,Menlo,monospace;
  --ak-serif:'Instrument Serif',Georgia,'Times New Roman',serif;
  --ak-sans:-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,Roboto,sans-serif;
  --ak-kb:0px;
  --ak-fs-input:16px; /* anything smaller and iOS zooms the page on focus */
  --panel-open-dur:400ms; --panel-close-dur:350ms; --panel-ease:cubic-bezier(.22,1,.36,1);
  --panel-translate-y:100px; --panel-blur:2px;
}
/* Light surface on dark host pages (index.ts adds .ak-light), so the bar stands out. */
:host(.ak-light){
  --ak-bg:#f7f5f0; --ak-bg2:#edeae3; --ak-ink:#151412; --ak-ink2:#4d4943; --ak-ink3:#857f75;
  --ak-rule:#e2ded6; --ak-line:#cbc5ba; --ak-accent:#151412;
  --ak-violet:#6d3fd1; --ak-ok:#1d7f46; --ak-err:#c33a2f;
}

/* ---- bottom zone (keyboard-avoiding) ---- */
.ak-zone, .ak-overlay{ font-family:var(--ak-mono); }
.ak-zone{
  position:relative;
  width:100%;
  display:block;
  padding:0 calc(14px + var(--ak-aside,0px)) calc(10px + env(safe-area-inset-bottom,0px) + var(--ak-below,0px)) 14px;
  transition:padding-right var(--panel-open-dur) var(--panel-ease); /* --ak-aside: another bar's docked panel (agentbar:dock); --ak-below: earlier bars' pills (agentbar:pill) */
  font-family:var(--ak-mono);
  color:var(--ak-ink);
  touch-action:pan-y; /* no pinch-zoom / double-tap-zoom from the bar */
}
.ak-zone{ pointer-events:none; }
:host(.ak-yield) :is(.ak-mini, .ak-bar, .ak-browser-corner){ display:none !important; } /* agentbar.md rule 1: another bar's full-screen sheet is up */
.ak-pill, .ak-composer, .ak-overlay, .ak-lightbox, .ak-mini,
.ak-browser-indicator, .ak-screen-lightbox{ pointer-events:auto; }
/* The corner box: whichever of the rectangle / streaming pill is showing, parked
   bottom-right. Nothing focusable lives down here any more — the composer and the
   auth forms are both in the transcript footer — so the zone never needs lifting
   above the keyboard; .ak-ov-foot does that with --ak-kb. */
.ak-bar{ display:flex; justify-content:flex-end; }
.ak-stash{ display:none; }

/* ---- the resting rectangle: the typewriter mark + one line of status, parked bottom-right ---- */
.ak-mini{
  display:flex; align-items:center; gap:9px;
  margin-left:auto; margin-right:0;
  width:auto; max-width:206px; height:44px; padding:0 15px 0 17px;
  border-radius:999px; border:1px solid color-mix(in srgb,var(--ak-ink) 13%,transparent);
  background:color-mix(in srgb,var(--ak-bg) 92%,transparent); /* Menu++ sticky nav: bg-zinc-950/80 */
  box-shadow:0 7px 24px rgba(0,0,0,.28);
  backdrop-filter:blur(24px); /* Menu++ sticky nav: backdrop-blur-xl */
  -webkit-backdrop-filter:blur(24px);
  color:var(--ak-accent); cursor:pointer;
  animation:ak-pop .3s cubic-bezier(.2,.7,.2,1);
  transition:transform .16s ease, border-color .2s ease, color .2s ease;
}
.ak-mini:hover{ transform:scale(1.03); }
.ak-mini:active{ transform:scale(.98); }
.ak-mini.done{ color:var(--ak-ok); border-color:rgba(109,211,150,.4); }
.ak-mini.error{ color:var(--ak-err); border-color:rgba(249,112,102,.4); }
.ak-mini.browser-live{ max-width:274px; padding-right:78px; }
.ak-mini.browser-live .ak-mini-arrow{ display:none; }
/* the muted typewriter (site/typewriter-mark.png at 78x42, 3x for crisp phones, 64 colours, inlined so the bundle stays self-contained) */
.ak-mini-glyph{
  flex:none; width:26px; height:14px;
  position:relative; top:-1px; /* optical: the typewriter's wide base reads low when centred */
  background:url(data:image/png;base64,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) center/contain no-repeat;
  filter:drop-shadow(0 0 6px color-mix(in srgb,var(--ak-accent) 50%,transparent));
  animation:ak-breathe 3.4s ease-in-out infinite;
}
@keyframes ak-breathe{ 0%,100%{ transform:scale(1); } 50%{ transform:scale(1.09); } }
.ak-mini-copy{
  flex:1; min-width:0; text-align:left;
  overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
  font-family:var(--ak-mono); font-size:11.5px; line-height:1; letter-spacing:.015em;
  position:relative; top:-.5px; /* optical: lowercase sits low in a centred line box */
}
.ak-mini-arrow{ flex:none; color:var(--ak-accent); opacity:.75; }

/* ---- pill: the same corner box, swapped in while a job streams ---- */
.ak-pill{
  width:206px; height:44px; padding:0 15px; margin:0;
  border-radius:999px;
  display:flex; align-items:center;
  background:color-mix(in srgb,var(--ak-bg) 96%,transparent);
  border:1px solid var(--ak-line);
  box-shadow:0 7px 24px rgba(0,0,0,.36);
  backdrop-filter:blur(14px) saturate(140%);
  -webkit-backdrop-filter:blur(14px) saturate(140%);
  overflow:hidden; position:relative; cursor:pointer;
  animation:ak-pop .3s cubic-bezier(.2,.7,.2,1);
}
@keyframes ak-pop{ from{ opacity:0; transform:translateY(6px); } to{ opacity:1; transform:none; } }
.ak-pill.thinking{ border-color:rgba(183,148,246,.5); box-shadow:0 8px 30px rgba(149,113,233,.18); }
.ak-pill.browser-live{ width:274px; padding-right:78px; }

/* ---- live browser indicator: inset into the corner surface + transcript top ---- */
.ak-browser-indicator{
  height:24px; padding:0 8px; border:0; border-radius:999px; background:color-mix(in srgb,var(--ak-bg) 72%,transparent);
  color:var(--ak-ink3); cursor:pointer; display:flex; align-items:center; gap:6px;
  font-family:var(--ak-mono); font-size:9.5px; line-height:1; letter-spacing:.035em;
  transition:color .16s ease, background .16s ease;
}
.ak-browser-indicator:hover{ color:var(--ak-ink2); background:color-mix(in srgb,var(--ak-accent) 8%,transparent); }
.ak-browser-indicator:focus-visible{ outline:1px solid color-mix(in srgb,var(--ak-accent) 72%,transparent); outline-offset:2px; }
.ak-browser-dot{
  flex:none; width:6px; height:6px; border-radius:50%; background:var(--ak-accent);
  box-shadow:0 0 8px color-mix(in srgb,var(--ak-accent) 70%,transparent); animation:ak-browser-pulse 1.6s ease-in-out infinite;
}
@keyframes ak-browser-pulse{ 0%,100%{ opacity:1; transform:scale(1); } 50%{ opacity:.45; transform:scale(.78); } }
.ak-browser-label{ white-space:nowrap; }
.ak-browser-corner{
  position:absolute; z-index:2;
  right:calc(21px + var(--ak-aside,0px)); bottom:calc(20px + env(safe-area-inset-bottom,0px) + var(--ak-below,0px));
}
.ak-browser-header{
  position:absolute; z-index:3; left:50%; transform:translateX(-50%);
  top:calc(13px + env(safe-area-inset-top,0px) + var(--ak-vvt,0px));
  border:1px solid var(--ak-rule); background:color-mix(in srgb,var(--ak-bg) 78%,transparent);
  -webkit-backdrop-filter:blur(8px); backdrop-filter:blur(8px);
}

/* shimmer sweep on the streaming pill */
.ak-shimmer{
  position:absolute; inset:0; pointer-events:none;
  transform:translateX(-100%);
  background:linear-gradient(90deg, transparent, color-mix(in srgb,var(--ak-ink) 5%,transparent), transparent);
  animation:ak-shimmer 1.6s infinite;
}
@keyframes ak-shimmer{ 100%{ transform:translateX(100%); } }

/* ---- streaming row ---- */
.ak-stream{ display:flex; align-items:center; gap:8px; width:100%; min-width:0; }
.ak-spin{
  flex:none; width:16px; height:16px; border-radius:50%;
  border:2px solid var(--ak-ink3); border-top-color:var(--ak-accent);
  animation:ak-spin .7s linear infinite;
}
@keyframes ak-spin{ to{ transform:rotate(360deg); } }
.ak-timer{ flex:none; font-family:var(--ak-mono); font-size:10.5px; color:var(--ak-ink3); font-variant-numeric:tabular-nums; }
.ak-qbadge{ flex:none; font-family:var(--ak-mono); font-size:10.5px; color:var(--ak-ink3); }

/* ---- ticker (ported) ---- */
.ak-ticker{ position:relative; flex:1; min-width:0; height:16px; overflow:hidden; display:flex; align-items:center; }
.ak-line{
  position:absolute; left:0; right:0; height:100%;
  display:block; overflow-x:auto; overflow-y:hidden; white-space:nowrap;
  font-family:var(--ak-mono); font-size:10.5px; letter-spacing:.015em; line-height:16px;
  transform:translateY(0); opacity:1;
  transition:transform .6s cubic-bezier(.32,.08,.22,1), opacity .45s ease;
  scrollbar-width:none; -ms-overflow-style:none;
}
.ak-line::-webkit-scrollbar{ display:none; }
.ak-line.entering{ transform:translateY(115%); opacity:0; }
.ak-line.exiting{ transform:translateY(-115%); opacity:0; }
.ak-line.dim{ color:var(--ak-ink3); }
.ak-line.thinking{ color:var(--ak-violet); font-style:italic; }
.ak-line.tool{ color:var(--ak-accent); }
.ak-line.assistant{ color:var(--ak-accent); }
/* data-accent="rainbow": accent text drifts a rainbow left to right (icons, rings and borders cycle --ak-accent through the same colours; registered in index.ts) */
:host(.ak-rainbow){ --ak-rainbow:linear-gradient(90deg,#ff4f7f,#ff7a33,#22b45e,#3d93ff,#a36bff,#ff4f7f); }
:host(.ak-rainbow.ak-light){ --ak-rainbow:linear-gradient(90deg,#d6245a,#c04a08,#13803f,#1f6fd6,#7a3fd9,#d6245a); }
:host(.ak-rainbow) .ak-mini:not(.done):not(.error) .ak-mini-copy, :host(.ak-rainbow) .ak-line.tool, :host(.ak-rainbow) .ak-line.assistant,
:host(.ak-rainbow) .ak-t.asst .ak-t-mark:not(.ak-t-star), :host(.ak-rainbow) .ak-t.live .ak-t-body{
  background:var(--ak-rainbow) 0 0 / 200% 100%; -webkit-background-clip:text; background-clip:text;
  -webkit-text-fill-color:transparent; animation:ak-rainbow 8s linear infinite;
}
/* the option you picked: rainbow text over its accent tint (two layers, so the tint survives background-clip:text) */
:host(.ak-rainbow) .ak-opt.selected:disabled{
  background:var(--ak-rainbow) 0 0 / 200% 100%, color-mix(in srgb,var(--ak-accent) 13%,transparent);
  -webkit-background-clip:text,padding-box; background-clip:text,padding-box;
  -webkit-text-fill-color:transparent; animation:ak-rainbow 8s linear infinite;
  position:relative; border-color:transparent;
}
/* ...and a rainbow border drifting with it (a masked ring, since border-image ignores border-radius) */
:host(.ak-rainbow) .ak-opt.selected:disabled::before{
  content:""; position:absolute; inset:-1px; padding:1px; border-radius:inherit; pointer-events:none;
  background:var(--ak-rainbow) 0 0 / 200% 100%; animation:ak-rainbow 8s linear infinite;
  -webkit-mask:linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0); -webkit-mask-composite:xor;
  mask:linear-gradient(#000 0 0) content-box exclude, linear-gradient(#000 0 0);
}
/* hovering an option gets the same rainbow text and ring (only where hover is real, see .ak-opt:hover) */
@media (hover:hover){
  :host(.ak-rainbow) .ak-opt:hover:not(:disabled){
    background:var(--ak-rainbow) 0 0 / 200% 100%, color-mix(in srgb,var(--ak-accent) 12%,transparent);
    -webkit-background-clip:text,padding-box; background-clip:text,padding-box;
    -webkit-text-fill-color:transparent; animation:ak-rainbow 8s linear infinite;
    position:relative; border-color:transparent;
  }
  :host(.ak-rainbow) .ak-opt:hover:not(:disabled)::before{
    content:""; position:absolute; inset:-1px; padding:1px; border-radius:inherit; pointer-events:none;
    background:var(--ak-rainbow) 0 0 / 200% 100%; animation:ak-rainbow 8s linear infinite;
    -webkit-mask:linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0); -webkit-mask-composite:xor;
    mask:linear-gradient(#000 0 0) content-box exclude, linear-gradient(#000 0 0);
  }
}
@keyframes ak-rainbow{ to{ background-position:-200% 0; } }
:host(.ak-rainbow){ animation:ak-accent-cycle 8s linear infinite; }
:host(.ak-rainbow.ak-light){ animation-name:ak-accent-cycle-light; }
@keyframes ak-accent-cycle{ 0%,100%{ --ak-accent:#ff4f7f; } 20%{ --ak-accent:#ff7a33; } 30%{ --ak-accent:#e6b422; } 40%{ --ak-accent:#22b45e; } 60%{ --ak-accent:#3d93ff; } 80%{ --ak-accent:#a36bff; } }
@keyframes ak-accent-cycle-light{ 0%,100%{ --ak-accent:#d6245a; } 20%{ --ak-accent:#c04a08; } 30%{ --ak-accent:#a07a00; } 40%{ --ak-accent:#13803f; } 60%{ --ak-accent:#1f6fd6; } 80%{ --ak-accent:#7a3fd9; } }
@media (prefers-reduced-motion: reduce){ :host(.ak-rainbow), :host(.ak-rainbow) .ak-mini-copy, :host(.ak-rainbow) .ak-line, :host(.ak-rainbow) .ak-t-mark, :host(.ak-rainbow) .ak-t-body, :host(.ak-rainbow) .ak-opt, :host(.ak-rainbow) .ak-opt::before{ animation:none; } }

/* ---- login (Claude Code prompt sequence: "> email" / "> password") ---- */
.ak-login{ display:flex; flex-direction:column; width:100%; }
.ak-login.shake{ animation:ak-shake .4s; }
@keyframes ak-shake{ 0%,100%{ transform:translateX(0);} 20%,60%{ transform:translateX(-5px);} 40%,80%{ transform:translateX(5px);} }
.ak-lg-row{ display:flex; align-items:center; gap:8px; }
.ak-lg-mark{
  flex:none; width:13px; text-align:center; user-select:none;
  color:var(--ak-ink3); font-size:13px;
  transition:color .2s ease;
}
.ak-lg-row:focus-within .ak-lg-mark{ color:var(--ak-accent); }
.ak-login.error .ak-lg-mark{ color:var(--ak-err); }
.ak-lg-rule{ height:1px; background:var(--ak-rule); }
.ak-lg-forgot{
  align-self:flex-end; margin-top:2px; padding:2px 0; border:none; background:none; cursor:pointer;
  font-family:var(--ak-mono); font-size:11px; color:var(--ak-ink3);
}
.ak-lg-forgot:hover, .ak-lg-forgot:focus-visible{ color:var(--ak-accent); }
.ak-lg-forgot:disabled{ cursor:default; color:var(--ak-ink2); }
.ak-setpw-label{ font-family:var(--ak-mono); font-size:11.5px; line-height:1.4; color:var(--ak-ink2); padding:4px 0; }
.ak-login.error .ak-setpw-label{ color:var(--ak-err); }
.ak-login input{
  flex:1; min-width:0; border:none; outline:none; background:transparent;
  color:var(--ak-ink); font-family:var(--ak-mono); font-size:var(--ak-fs-input); line-height:20px;
  padding:8px 0; caret-color:var(--ak-accent);
}
.ak-login input::placeholder{ color:var(--ak-ink3); }
.ak-login.error input::placeholder{ color:var(--ak-err); } /* the failure message sits here */
.ak-login input:-webkit-autofill{
  -webkit-text-fill-color:var(--ak-ink);
  -webkit-box-shadow:0 0 0 1000px var(--ak-bg) inset;
  caret-color:var(--ak-accent);
}
.ak-lg-go{ flex:none; width:36px; height:36px; }
/* Signed out, this wrapper takes the composer's slot in the transcript footer, so
   it wears the composer's card chrome. */
.ak-auth-footer{
  width:100%; box-sizing:border-box;
  background:color-mix(in srgb,var(--ak-bg) 96%,transparent);
  border:1px solid var(--ak-line); border-radius:8px; padding:4px 10px;
}
.ak-owner-foot{ display:flex; justify-content:flex-end; }
.ak-managed-foot{ display:flex; flex-direction:column; align-items:center; gap:6px; padding:8px 0; text-align:center; }
.ak-managed-go{
  padding:9px 16px; border-radius:999px; text-decoration:none; transition:color .2s ease, border-color .2s ease;
  font-family:var(--ak-mono); font-size:13px; color:var(--ak-ink); border:1px solid var(--ak-line);
}
.ak-managed-go:hover, .ak-managed-go:focus-visible{ color:var(--ak-accent); border-color:var(--ak-accent); }
.ak-ov-foot > .ak-auth-footer{ box-shadow:none; background:transparent; }

/* ---- composer (Claude Code terminal input box) ---- */
.ak-composer{
  background:color-mix(in srgb,var(--ak-bg) 96%,transparent);
  border:1px solid var(--ak-line);
  border-radius:8px; padding:4px 6px;
  display:flex; flex-direction:column; gap:4px;
  backdrop-filter:blur(14px) saturate(140%);
  -webkit-backdrop-filter:blur(14px) saturate(140%);
  box-shadow:0 6px 22px rgba(0,0,0,.5);
}
.ak-ov-foot > .ak-composer{ box-shadow:none; background:transparent; }
.ak-input-row{ display:flex; align-items:flex-end; gap:2px; }
.ak-ta-wrap{ position:relative; flex:1; min-width:0; display:flex; }
.ak-ta-wrap .ak-ta{ width:100%; padding-left:8px; }
.ak-ta{
  flex:1; min-width:0; border:none; outline:none; resize:none; background:transparent;
  display:block; box-sizing:border-box; height:36px; min-height:36px;
  color:var(--ak-ink); font-family:var(--ak-mono); font-size:var(--ak-fs-input); line-height:20px;
  max-height:88px; padding:8px 4px; overflow-y:auto;
}
.ak-mention{
  position:absolute; left:0; bottom:calc(100% + 6px); z-index:3; min-width:min(100%, 280px); max-width:340px;
  max-height:220px; overflow-y:auto; padding:4px;
  background:var(--ak-bg2); border:1px solid var(--ak-line); border-radius:8px;
  box-shadow:0 6px 22px rgba(0,0,0,.5);
  font-family:var(--ak-mono); font-size:13px;
}
.ak-mention-opt{ padding:6px 8px; border-radius:6px; color:var(--ak-ink2); cursor:pointer; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.ak-mention-opt[aria-selected="true"]{ background:var(--ak-rule); color:var(--ak-accent); }
.ak-mention-empty{ padding:6px 8px; color:var(--ak-ink3); }
.ak-t-to{ color:var(--ak-ink3); font-size:.85em; margin-top:2px; }
.ak-ta::placeholder{ color:var(--ak-ink3); }
.ak-ta.ak-confirm::placeholder{ color:var(--ak-accent); opacity:1; } /* brief sign-in confirmation */
.ak-ta:disabled{ opacity:.6; }
.ak-icon-btn{
  flex:none; width:36px; height:36px; border-radius:50%; border:none; background:transparent;
  color:var(--ak-ink2); line-height:0; cursor:pointer; position:relative;
  display:flex; align-items:center; justify-content:center;
  transition:color .2s ease, background .2s ease;
}
.ak-icon-btn:hover{ color:var(--ak-accent); }
.ak-icon-btn:disabled{ opacity:.4; cursor:default; }
.ak-send{ color:var(--ak-accent); border-radius:8px; }
.ak-send:hover{ background:color-mix(in srgb,var(--ak-accent) 10%,transparent); }
.ak-send:disabled{ background:transparent; color:var(--ak-ink3); }

.ak-opt:focus-visible, .ak-menu-item:focus-visible{
  outline:1px solid color-mix(in srgb,var(--ak-accent) 72%,transparent); outline-offset:2px;
}

/* mic states */
.ak-mic.connecting{ color:var(--ak-accent); }
.ak-mic.live{ color:var(--ak-accent); }
.ak-mic.live::after{
  content:""; position:absolute; inset:4px; border-radius:50%;
  background:color-mix(in srgb,var(--ak-accent) 35%,transparent); animation:ak-ping 1.3s cubic-bezier(0,0,.2,1) infinite; z-index:-1;
}
.ak-mic .ak-spin{ width:15px; height:15px; }
@keyframes ak-ping{ 0%{ transform:scale(.7); opacity:.7; } 80%,100%{ transform:scale(1.9); opacity:0; } }
.ak-notify{
  align-self:flex-start; display:inline-flex; align-items:center; gap:5px; margin:0 4px 2px;
  font:inherit; font-size:11px; color:var(--ak-ink3); background:transparent;
  border:1px solid var(--ak-line); border-radius:999px; padding:3px 9px; cursor:pointer;
}
.ak-notify:hover{ color:var(--ak-ink2); }
.ak-notify[aria-pressed="true"]{ color:var(--ak-accent); border-color:color-mix(in srgb,var(--ak-accent) 55%,transparent); background:color-mix(in srgb,var(--ak-accent) 8%,transparent); }
.ak-notify:focus-visible{ outline:2px solid var(--ak-accent); outline-offset:2px; }
.ak-note{ font-family:var(--ak-mono); font-size:10px; color:var(--ak-ink3); padding:0 6px 2px; }
.ak-note.err{ color:var(--ak-err); }
.ak-fly{ font-size:12px; line-height:1.5; color:var(--ak-ink2); padding:6px 6px 4px; }
.ak-fly a{ display:inline-block; padding:4px 0; color:var(--ak-ink); text-decoration:underline; }

/* ---- attachment chips ---- */
.ak-chips{ display:none; flex-wrap:wrap; gap:6px; padding:2px 4px 0; }
.ak-file{ display:none; }
.ak-chip{
  position:relative; width:44px; height:44px; border-radius:10px; overflow:hidden;
  border:1px solid var(--ak-rule); background:var(--ak-bg2); cursor:default;
}
.ak-chip.error{ border-color:var(--ak-err); cursor:pointer; }
.ak-chip.done{ border-color:rgba(109,211,150,.6); }
.ak-chip:has(.ak-chip-img){ cursor:zoom-in; }
.ak-chip.error{ cursor:pointer; }
.ak-chip-img{ width:100%; height:100%; object-fit:cover; display:block; }
.ak-chip-file{
  position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:center;
  gap:2px; padding:5px 4px; color:var(--ak-ink2);
}
.ak-chip-file svg{ color:var(--ak-accent); flex:0 0 auto; }
.ak-chip-ext{
  max-width:34px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
  font-family:var(--ak-mono); font-size:9px; line-height:1; color:var(--ak-ink3);
}
.ak-chip-ring{
  position:absolute; inset:0; background:conic-gradient(color-mix(in srgb,var(--ak-accent) 90%,transparent) calc(var(--p,0)*1%), rgba(0,0,0,.45) 0);
  mask:radial-gradient(circle 22px at center, transparent 12px, #000 13px);
  -webkit-mask:radial-gradient(circle 22px at center, transparent 12px, #000 13px);
}
.ak-chip-ok{ position:absolute; right:2px; bottom:2px; width:15px; height:15px; border-radius:50%; background:var(--ak-ok); color:#04140b; font-size:10px; display:flex; align-items:center; justify-content:center; }
.ak-chip-retry{ position:absolute; inset:0; display:flex; align-items:center; justify-content:center; color:var(--ak-err); font-size:16px; background:rgba(0,0,0,.35); }
.ak-chip-x{
  position:absolute; top:1px; right:1px; width:16px; height:16px; border-radius:50%; border:none;
  background:rgba(0,0,0,.65); color:#fff; font-size:9px; line-height:1; cursor:pointer;
  display:flex; align-items:center; justify-content:center;
}

/* ---- chat overlay (Claude Code terminal transcript) ---- */
/* Opening is now the only way in, so it gets a real transition: the panel slides
   up, unblurs and settles. --ak-dismiss-* are written by the pull-down gesture and
   ride the same two properties, so the drag and the animation never fight. */
.ak-overlay{
  position:fixed; inset:0; z-index:1; background:var(--ak-bg); color:var(--ak-ink);
  display:flex; flex-direction:column; height:100vh; height:100dvh;
  transform:translateY(var(--panel-translate-y)); opacity:0; filter:blur(var(--panel-blur));
  pointer-events:none; will-change:transform,opacity;
  transition:
    transform var(--panel-close-dur) var(--panel-ease),
    opacity var(--panel-close-dur) ease,
    filter var(--panel-close-dur) ease;
}
/* drop zone: the whole bar accepts a dragged file */
:host(.ak-dropping) .ak-mini, :host(.ak-dropping) .ak-pill{ outline:2px dashed var(--ak-accent); outline-offset:3px; }
:host(.ak-dropping) .ak-overlay[data-open="true"]::after{
  content:'Drop to attach'; position:absolute; inset:10px; z-index:5; pointer-events:none;
  display:flex; align-items:center; justify-content:center;
  border:2px dashed var(--ak-accent); border-radius:12px; background:color-mix(in srgb,var(--ak-accent) 6%,transparent);
  color:var(--ak-accent); font:500 14px/1 var(--ak-mono); letter-spacing:.04em;
}
.ak-overlay[data-open="true"]{
  transform:translateY(var(--ak-dismiss-y,0px)); opacity:var(--ak-dismiss-opacity,1); filter:blur(0);
  pointer-events:auto;
  transition:
    transform var(--panel-open-dur) var(--panel-ease),
    opacity var(--panel-open-dur) ease,
    filter var(--panel-open-dur) ease;
}
/* Wide screens: docked to the right, page reflowed beside it (chat.ts applyDock
   sizes the <html> margin off this width). */
:host(.ak-docked) .ak-overlay{ left:auto; width:clamp(380px, 34vw, 480px); border-left:1px solid var(--ak-rule); }
/* …and it comes and goes sideways, from the edge it lives on: no rise, no blur. */
:host(.ak-docked){ --panel-blur:0px; }
:host(.ak-docked) .ak-overlay:not([data-open="true"]){ transform:translateX(100%); }
:host(.ak-docked) .ak-ov-scroll{ padding-top:52px; } /* clear the corner controls in the narrow column */
.ak-overlay.ak-dragging{ transition:none !important; } /* track the finger, don't chase it */
.ak-ov-close, .ak-ov-settings{
  /* pinned to the VISIBLE top corners: --ak-vvt tracks how far iOS scrolled the
     visual viewport down when the keyboard opened. A semi-translucent dark disc
     keeps them legible over any transcript content underneath. */
  position:absolute; top:calc(8px + env(safe-area-inset-top,0px) + var(--ak-vvt, 0px)); z-index:2;
  width:34px; height:34px; border-radius:50%; border:1px solid color-mix(in srgb,var(--ak-ink) 9%,transparent);
  background:color-mix(in srgb,var(--ak-bg) 55%,transparent);
  -webkit-backdrop-filter:blur(8px); backdrop-filter:blur(8px);
  box-shadow:0 2px 10px rgba(0,0,0,.4);
  color:var(--ak-ink2); line-height:0; cursor:pointer;
  display:flex; align-items:center; justify-content:center;
}
.ak-ov-close{ right:10px; }
/* docked, the panel leaves to the right — the chevron says so */
:host(.ak-docked) .ak-ov-close svg{ transform:rotate(-90deg); }
.ak-ov-settings{ left:10px; }
.ak-ov-close:hover, .ak-ov-settings:hover, .ak-ov-settings.on{ color:var(--ak-accent); background:color-mix(in srgb,var(--ak-bg) 72%,transparent); }
.ak-ov-settings.on{ z-index:5; } /* above the sheet, so it still closes it */

/* settings dropdown (top-left) */
.ak-menu{
  position:absolute; z-index:4;
  top:calc(48px + env(safe-area-inset-top,0px) + var(--ak-vvt, 0px)); left:10px;
  min-width:160px; padding:5px;
  background:color-mix(in srgb,var(--ak-bg) 98%,transparent); border:1px solid var(--ak-rule); border-radius:11px;
  box-shadow:0 10px 34px rgba(0,0,0,.55);
  -webkit-backdrop-filter:blur(14px); backdrop-filter:blur(14px);
  display:flex; flex-direction:column; gap:1px;
  animation:ak-pop .16s cubic-bezier(.2,.7,.2,1);
}
/* a full-panel sheet that scrolls, so a long Keys list stays reachable (as anymcp.chat's bar does) */
.ak-menu{
  top:0; left:0; right:0; bottom:0;
  padding:calc(52px + env(safe-area-inset-top,0px) + var(--ak-vvt, 0px)) max(10px, calc((100% - 600px) / 2)) calc(10px + env(safe-area-inset-bottom,0px));
  border:none; border-radius:0; box-shadow:none; background:var(--ak-bg);
  overflow-y:auto; overflow-x:hidden; overscroll-behavior:contain;
}
.ak-menu > *{ flex-shrink:0; }
.ak-menu-id{
  font-family:var(--ak-mono); font-size:10.5px; color:var(--ak-ink3);
  padding:7px 11px 8px; margin-bottom:3px; border-bottom:1px solid var(--ak-rule);
  max-width:220px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
}
.ak-menu-item{
  position:relative; display:flex; align-items:center; gap:11px; width:100%;
  padding:9px 11px; border-radius:7px; border:none; background:none; cursor:pointer;
  font-family:var(--ak-mono); font-size:13px; color:var(--ak-ink2); text-align:left;
}
.ak-menu-item svg{ width:16px; height:16px; color:var(--ak-ink3); flex:none; }
.ak-menu-item:hover{ background:color-mix(in srgb,var(--ak-ink) 5%,transparent); color:var(--ak-ink); }
.ak-menu-item:hover svg{ color:var(--ak-accent); }
.ak-menu-item[aria-expanded=false] svg{ transform:rotate(-90deg); }
.ak-sb-list{ padding-left:18px; }
.ak-menu-item[data-tip]::after{
  content:attr(data-tip); position:absolute; left:calc(100% + 8px); top:50%;
  width:max-content; max-width:238px; padding:7px 9px; border-radius:7px;
  border:1px solid color-mix(in srgb,var(--ak-ink) 9%,transparent); background:color-mix(in srgb,var(--ak-bg) 98%,transparent);
  color:var(--ak-ink2); box-shadow:0 8px 26px rgba(0,0,0,.46);
  font-size:11px; line-height:1.35; white-space:normal; text-align:left;
  opacity:0; transform:translate(-4px,-50%); pointer-events:none;
  transition:opacity .14s ease, transform .14s ease; z-index:5;
}
.ak-menu-item[data-tip]::before{
  content:''; position:absolute; left:calc(100% + 3px); top:50%;
  width:8px; height:8px; background:color-mix(in srgb,var(--ak-bg) 98%,transparent);
  border-left:1px solid color-mix(in srgb,var(--ak-ink) 9%,transparent); border-bottom:1px solid color-mix(in srgb,var(--ak-ink) 9%,transparent);
  opacity:0; transform:translate(-4px,-50%) rotate(45deg); pointer-events:none;
  transition:opacity .14s ease, transform .14s ease; z-index:6;
}
.ak-menu-item[data-tip]:hover::after,
.ak-menu-item[data-tip]:focus-visible::after{ opacity:1; transform:translate(0,-50%); }
.ak-menu-item[data-tip]:hover::before,
.ak-menu-item[data-tip]:focus-visible::before{ opacity:1; transform:translate(0,-50%) rotate(45deg); }
.ak-menu .ak-menu-id{ max-width:none; }
/* tips drop below the item (no room to the right in a full sheet); touch has no hover, so none there */
.ak-menu-item[data-tip]::before{ display:none; }
.ak-menu-item[data-tip]::after{ left:38px; top:calc(100% - 4px); transform:translateY(-4px); }
.ak-menu-item[data-tip]:hover::after, .ak-menu-item[data-tip]:focus-visible::after{ transform:none; }
@media (hover:none){ .ak-menu-item[data-tip]::after{ display:none; } }
.ak-menu-item:disabled{ cursor:default; color:color-mix(in srgb,var(--ak-ink2) 38%,transparent); }
.ak-menu-item:disabled svg{ color:color-mix(in srgb,var(--ak-ink3) 38%,transparent); }
.ak-menu-item:disabled:hover{ background:none; color:color-mix(in srgb,var(--ak-ink2) 38%,transparent); }
.ak-menu-item:disabled:hover svg{ color:color-mix(in srgb,var(--ak-ink3) 38%,transparent); }
.ak-menu-spin{ width:16px; height:16px; border-width:2px; }
.ak-ov-scroll{
  flex:1; overflow-y:auto; -webkit-overflow-scrolling:touch;
  padding:calc(20px + env(safe-area-inset-top,0px)) 18px 10px;
  scrollbar-width:none; -ms-overflow-style:none;
  touch-action:pan-y; overscroll-behavior:contain; /* never chain scroll to the page behind */
}
.ak-ov-scroll::-webkit-scrollbar{ display:none; width:0; height:0; }
.ak-overlay{ touch-action:pan-y; }
.ak-ov-list{ max-width:860px; margin:0 auto; }
.ak-ov-sentinel{ height:1px; }
/* a move's dry run (#ak_export, index.ts exportCard) */
.ak-export{ border-top:1px solid var(--ak-line); padding-top:12px; margin-top:8px; }
.ak-export-dry{ white-space:pre-wrap; margin:0 0 10px; font:12.5px/1.6 var(--ak-mono); color:var(--ak-ink); }
.ak-export-opt{ display:flex; gap:8px; align-items:baseline; font:12.5px/1.5 var(--ak-mono); color:var(--ak-ink2); margin:0 0 8px; cursor:pointer; }
.ak-export-opt input{ flex-shrink:0; accent-color:var(--ak-accent); }
.ak-export .ak-opts{ margin-top:12px; }
.ak-export-go{ border-color:var(--ak-accent); color:var(--ak-accent); }
.ak-ov-foot{ padding:6px 14px; padding-bottom:calc(10px + max(env(safe-area-inset-bottom,0px), var(--ak-kb))); max-width:888px; box-sizing:border-box; width:100%; margin:0 auto; }

/* transcript lines: marker column + body, no bubbles */
.ak-t{ display:flex; gap:9px; font-size:13px; line-height:1.6; margin:0 0 10px; word-wrap:break-word; overflow-wrap:anywhere; }
.ak-t-mark{ flex:none; width:13px; text-align:center; user-select:none; }
.ak-t-body{ flex:1; min-width:0; white-space:pre-wrap; }
.ak-t.user{ color:var(--ak-ink2); margin-top:18px; }
.ak-t.user .ak-t-mark{ color:var(--ak-ink3); }
.ak-t-who{ font-size:10.5px; letter-spacing:.02em; margin-right:8px; opacity:.9; }
.ak-t.asst{ color:var(--ak-ink); }
.ak-t.asst .ak-t-mark{ color:var(--ak-accent); }
.ak-t.asst .ak-t-body{ white-space:normal; }
.ak-t.error{ color:var(--ak-err); }
.ak-t.error .ak-t-mark{ color:var(--ak-err); }
.ak-t.tool{ color:var(--ak-ink2); margin-bottom:4px; }
.ak-t.tool .ak-t-mark{ color:var(--ak-ok); }
.ak-tool-summary{
  list-style:none; cursor:pointer; color:var(--ak-ink3) !important;
}
.ak-tool-summary::-webkit-details-marker{ display:none; }
.ak-tool-summary .ak-t-mark{ color:var(--ak-ink3); }
.ak-tool-summary:focus-visible{ outline:1px solid color-mix(in srgb,var(--ak-accent) 72%,transparent); outline-offset:2px; }
.ak-tool-chevron{ display:flex; align-items:center; justify-content:center; }
.ak-tool-chevron svg{ transform:rotate(-90deg); transition:transform .16s ease; }
.ak-tool-group:not([open]) > .ak-tool-detail{ display:none; }
.ak-tool-group[open] .ak-tool-chevron svg{ transform:none; }
.ak-t.live{ color:var(--ak-accent); }
.ak-t.live .ak-t-body{ color:var(--ak-accent); }
.ak-t-star{ color:var(--ak-accent); animation:ak-star 1.2s ease-in-out infinite; }
@keyframes ak-star{ 0%,100%{ opacity:1; } 50%{ opacity:.35; } }
.ak-t .ak-t-body p{ margin:0 0 8px; }
.ak-t .ak-t-body p:last-child{ margin-bottom:0; }
.ak-t .ak-t-body ul, .ak-t .ak-t-body ol{ margin:0 0 8px; padding-left:18px; }
.ak-t .ak-t-body h1, .ak-t .ak-t-body h2, .ak-t .ak-t-body h3,
.ak-t .ak-t-body h4, .ak-t .ak-t-body h5, .ak-t .ak-t-body h6{
  font-weight:600; margin:12px 0 6px; line-height:1.35;
}
.ak-t .ak-t-body h1{ font-size:15px; }
.ak-t .ak-t-body h2{ font-size:14px; }
.ak-t .ak-t-body h3{ font-size:13.5px; }
.ak-t .ak-t-body h4, .ak-t .ak-t-body h5, .ak-t .ak-t-body h6{ font-size:13px; }
.ak-t .ak-t-body h1:first-child, .ak-t .ak-t-body h2:first-child, .ak-t .ak-t-body h3:first-child,
.ak-t .ak-t-body h4:first-child, .ak-t .ak-t-body h5:first-child, .ak-t .ak-t-body h6:first-child{ margin-top:0; }
.ak-t .ak-t-body blockquote{ margin:0 0 8px; padding-left:10px; border-left:2px solid var(--ak-rule); color:var(--ak-ink2); }
.ak-t .ak-t-body hr{ border:0; border-top:1px solid var(--ak-rule); margin:10px 0; }
.ak-t .ak-t-body code{ font-size:12px; background:var(--ak-bg2); padding:1px 5px; border-radius:4px; }
.ak-t .ak-t-body pre{ background:var(--ak-bg2); border:1px solid var(--ak-rule); border-radius:6px; margin:0 0 8px; }
.ak-t .ak-t-body pre code{ display:block; background:none; padding:10px 12px; overflow-x:auto; }
/* The copy button sits beside the code, never over the code's own scroller: an iPhone user reported taps there were lost. */
.ak-t .ak-t-body pre{ display:flex; flex-direction:row-reverse; align-items:center; }
.ak-t .ak-t-body pre code{ flex:1; min-width:0; }
.ak-copy-code{ flex:none; align-self:flex-start; display:grid; place-items:center; width:44px; height:44px; padding:0; border:0; background:none; color:var(--ak-ink3); cursor:pointer; }
.ak-copy-code svg{ box-sizing:border-box; width:26px; height:26px; padding:5px; border:1px solid var(--ak-rule); border-radius:5px; pointer-events:none; } /* the icon swaps to a check and back; a tap must not land on it */
.ak-copy-code:focus-visible{ color:var(--ak-ink); }
@media (hover:hover){ .ak-copy-code:hover{ color:var(--ak-ink); } }
.ak-t .ak-t-body a{ color:var(--ak-accent); text-decoration:underline; text-underline-offset:2px; overflow-wrap:anywhere; }
.ak-t .ak-t-body a:hover{ color:var(--ak-accent); }
.ak-t .ak-t-body a.ak-signin{ display:inline-block; text-decoration:none; }
.ak-t .ak-t-body a.ak-signin:not(:hover){ color:var(--ak-ink); }
/* @handle mention: the agent's identity color as text, tint + hairline from the same hex */
.ak-at{ padding:0 5px 1px; border-radius:6px; border:1px solid; white-space:nowrap; font-size:.95em; }
.ak-t .ak-t-body a.ak-at{ color:inherit; text-decoration:none; cursor:pointer; }
.ak-t.queued{ opacity:.5; }
.ak-t-thumbs{ display:flex; flex-wrap:wrap; gap:6px; margin:2px 0 8px; }
.ak-t-thumbs img{ width:56px; height:56px; object-fit:cover; border-radius:6px; border:1px solid var(--ak-rule); display:block; cursor:zoom-in; }
.ak-lightbox{
  position:fixed; inset:0; z-index:5; background:rgba(0,0,0,.9);
  display:flex; align-items:center; justify-content:center; cursor:zoom-out;
  animation:ak-fade .15s ease;
  touch-action:none; overscroll-behavior:contain; /* the viewer handles every gesture itself (chat.ts) */
}
.ak-lightbox img{ max-width:94vw; max-height:90vh; border-radius:8px; display:block; user-select:none; -webkit-user-drag:none; }
.ak-screen-lightbox{
  position:fixed; inset:0; z-index:7; background:color-mix(in srgb,var(--ak-bg) 88%,transparent); color:var(--ak-ink);
  display:flex; align-items:center; justify-content:center;
  touch-action:none; overscroll-behavior:contain; animation:ak-fade .15s ease;
}
.ak-screen-card{ display:flex; flex-direction:column; align-items:center; max-width:90vw; }
.ak-screen-image{
  display:block; max-width:90vw; max-height:80vh; width:auto; height:auto; object-fit:contain;
  border:1px solid var(--ak-rule); border-radius:8px; background:var(--ak-bg2);
  box-shadow:0 18px 70px rgba(0,0,0,.65); pointer-events:none; user-select:none;
  -webkit-user-drag:none;
}
.ak-screen-meta, .ak-screen-wait{
  max-width:90vw; margin-top:10px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
  font-family:var(--ak-mono); font-size:10.5px; line-height:1.4; color:var(--ak-ink3);
}
.ak-screen-wait{ margin-top:0; color:var(--ak-ink2); }
.ak-screen-close{
  position:absolute; top:calc(12px + env(safe-area-inset-top,0px) + var(--ak-vvt,0px)); right:14px;
  width:36px; height:36px; border:1px solid var(--ak-rule); border-radius:50%;
  background:color-mix(in srgb,var(--ak-bg) 72%,transparent); color:var(--ak-ink2); cursor:pointer;
  display:flex; align-items:center; justify-content:center; line-height:0;
}
.ak-screen-close:hover{ color:var(--ak-accent); }
.ak-screen-close:focus-visible{ outline:1px solid color-mix(in srgb,var(--ak-accent) 72%,transparent); outline-offset:2px; }
.ak-t-attach{ display:flex; align-items:center; gap:5px; color:var(--ak-ink3); font-size:11px; margin:1px 0 5px; }
.ak-divider{ color:var(--ak-ink3); font-size:11px; letter-spacing:.06em; margin:16px 0 16px 22px; }
.ak-empty{
  min-height:55vh;
  display:flex; align-items:center; justify-content:center;
  color:color-mix(in srgb,var(--ak-ink3) 42%,transparent);
}
.ak-empty-mark{ width:28px; height:auto; display:block; }

/* history-loading ghost: dim bars with the shared .ak-shimmer sweep */
.ak-skel-row{
  position:relative; height:13px; margin:0 0 14px; border-radius:5px;
  background:var(--ak-bg2); overflow:hidden;
}
.ak-skel-row:first-child{ margin-top:4px; }

/* ---- live task checklist (agent TodoWrite) ---- */
.ak-todos{ display:flex; flex-direction:column; gap:3px; margin:0 0 10px 22px; }
.ak-todo{ display:flex; gap:8px; font-size:12.5px; line-height:1.5; }
.ak-todo-box{ flex:none; width:12px; text-align:center; user-select:none; }
.ak-todo-txt{ flex:1; min-width:0; }
.ak-todo.pending{ color:var(--ak-ink3); }
.ak-todo.pending .ak-todo-box{ color:var(--ak-ink3); }
.ak-todo.active{ color:var(--ak-ink); }
.ak-todo.active .ak-todo-box{ color:var(--ak-accent); }
.ak-todo.done{ color:var(--ak-ink2); }
.ak-todo.done .ak-todo-box{ color:var(--ak-ok); }

/* ---- running sub-agents (Agent tool): sticky "teammate alive" lines ---- */
.ak-agents{ display:flex; flex-direction:column; gap:3px; margin:0 0 8px 22px; }
.ak-agent{ display:flex; align-items:baseline; gap:8px; font-size:12.5px; line-height:1.5; }
.ak-agent-mark{ flex:none; width:12px; text-align:center; color:var(--ak-violet); animation:ak-star 1.2s ease-in-out infinite; }
.ak-agent-desc{ flex:1; min-width:0; color:var(--ak-ink); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ak-agent-time{ flex:none; font-size:10.5px; color:var(--ak-ink3); font-variant-numeric:tabular-nums; }

/* ---- tappable option buttons (\`\`\`options block in a reply) ---- */
.ak-opts{ display:flex; flex-wrap:wrap; gap:7px; margin:4px 0 8px; }
.ak-opt{
  font-family:var(--ak-mono); font-size:12.5px; line-height:1.2; color:var(--ak-ink);
  background:color-mix(in srgb,var(--ak-accent) 6%,transparent); border:1px solid var(--ak-line); border-radius:8px;
  padding:7px 12px; cursor:pointer;
  transition:color .16s ease, background .16s ease, border-color .16s ease;
}
@media (hover:hover){ .ak-opt:hover:not(:disabled){ color:var(--ak-accent); border-color:var(--ak-accent); background:color-mix(in srgb,var(--ak-accent) 12%,transparent); } }
.ak-opt:active:not(:disabled){ transform:translateY(1px); }
/* An answered turn's options are spent: the one you took stays lit, the rest fade.
   Tapping any of them again in scrollback must not re-send. */
.ak-opt:disabled{ cursor:default; opacity:.42; }
.ak-opt.selected:disabled{
  opacity:1; color:var(--ak-accent);
  border-color:color-mix(in srgb,var(--ak-accent) 68%,transparent); background:color-mix(in srgb,var(--ak-accent) 13%,transparent);
}

/* ---- key cards (\`\`\`secret / \`\`\`reveal, spec 37) ---- */
.ak-key{ display:flex; flex-wrap:wrap; align-items:center; gap:7px; margin:4px 0 8px; }
.ak-key .ak-icon-btn{ width:32px; height:32px; }
.ak-key .ak-icon-btn[data-armed]{ color:#f97066; border-color:#f97066; }
.ak-key b{ flex-basis:100%; font-family:var(--ak-mono); font-size:12px; color:var(--ak-ink2); }
.ak-key input, .ak-key code{ flex:1 1 160px; min-width:0; font:12.5px var(--ak-mono); color:var(--ak-ink); background:transparent; border:1px solid var(--ak-line); border-radius:8px; padding:7px 10px; overflow-wrap:anywhere; }
.ak-key input{ font-size:var(--ak-fs-input); -webkit-text-security:disc; } /* under 16px iOS zooms on focus */

@media (pointer:coarse){
  .ak-opt{ min-height:44px; padding:10px 12px; }
  .ak-menu-item{ min-height:44px; }
  .ak-tool-summary{ min-height:44px; align-items:center; }
}

/* ---- reduced motion ---- */
@media (prefers-reduced-motion: reduce){
  .ak-shimmer, .ak-mic.live::after, .ak-mini-glyph, .ak-browser-dot{ animation:none !important; }
  .ak-line{ transition:opacity .2s ease !important; }
  .ak-tool-chevron svg{ transition:none; }
  /* Zero durations make the panel cut instead of slide, and setPanelOpen reads
     --panel-close-dur back, so it also stops deferring the display:none. */
  :host{ --panel-open-dur:0ms; --panel-close-dur:0ms; --panel-translate-y:0px; --panel-blur:0px; }
}
`
