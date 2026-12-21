#!/usr/bin/env sh
# LinkedIn-only Tailscale egress, started by the server at boot (src/index.ts).
#
# WHY: LinkedIn scores the Fly datacenter IP as bot traffic (redirect loops,
# reCAPTCHA on SSO, day-long 429s), and so does every proxy we tried. The fix is
# a real residential IP: an always-on iPad at the owner's office runs Tailscale
# as an exit node, and ONLY the LinkedIn browsers route through it.
#
# A dedicated USERSPACE tailscaled — no TUN device, so it cannot capture the
# box's other traffic (Claude API, git, Supabase, the ATS submitters all stay
# direct). The only way in is the SOCKS5 proxy on 127.0.0.1:1055 (HTTP proxy on
# 1056); a site's browser opts in by pointing Playwright at it.
#
# State lives on the volume, so the box joins the tailnet ONCE and is the same
# node forever — TS_AUTHKEY is only consulted on that first join. Idempotent:
# safe to re-run, exits fast when the daemon is already up.
#
# Env:  TS_AUTHKEY   Tailscale auth key (Fly secret, or a site's own key; spec 44).
#       TS_EXIT_NODE Tailscale IP of the exit node (fly.toml [env], or the site's
#                    settings env). IP, not name: names can't resolve during the
#                    daemon's first startup.
# Unset TS_AUTHKEY = this deployment doesn't use Tailscale; nothing starts.
# `sh tailscale-up.sh down` logs the node out and stops it ("turn off my home connection").
set -eu

PORT=1055
STATE=$HOME/tailscale-linkedin
SOCK=$STATE/tailscaled.sock
LOG=$STATE/tailscaled.log
TSV=1.106.6

# A hosted Sprite has no tailscale package: fetch the pinned static build once, onto the volume.
if ! command -v tailscaled >/dev/null 2>&1; then
  BIN=$STATE/bin
  if [ ! -x "$BIN/tailscaled" ] && [ "${1:-}" != down ]; then
    mkdir -p "$BIN"
    case $(uname -m) in aarch64|arm64) ARCH=arm64 ;; *) ARCH=amd64 ;; esac
    curl -fsSL "https://pkgs.tailscale.com/stable/tailscale_${TSV}_${ARCH}.tgz" | tar -xz -C "$BIN" --strip-components=1 "tailscale_${TSV}_${ARCH}/tailscale" "tailscale_${TSV}_${ARCH}/tailscaled"
  fi
  PATH=$BIN:$PATH
fi
TS="tailscale --socket=$SOCK"
stop() { for pid in $(pidof tailscaled 2>/dev/null); do kill "$pid" 2>/dev/null || true; done; }

if [ "${1:-}" = down ]; then
  $TS logout 2>/dev/null || true
  stop
  rm -rf "$STATE"
  echo "tailscale: home connection off (logged out, state removed)"
  exit 0
fi

if [ -z "${TS_AUTHKEY:-}" ] && [ ! -f "$STATE/tailscaled.state" ]; then
  echo "tailscale: TS_AUTHKEY unset and no saved state — not starting"
  exit 0
fi
if [ -z "${TS_EXIT_NODE:-}" ]; then
  echo "tailscale: TS_EXIT_NODE unset — refusing to start without an exit node" >&2
  exit 1
fi

mkdir -p "$STATE"
# Fail closed: a daemon that isn't logged in, or whose `up` failed, still answers
# on :1055 and sends traffic out direct. Any failure below stops it.
trap '[ $? -eq 0 ] || stop' EXIT

if ! { [ -S "$SOCK" ] && $TS status >/dev/null 2>&1; }; then
  # A daemon we can't talk to still holds :1055 — replace it, don't race it.
  stop
  sleep 1
  rm -f "$SOCK"
  echo "tailscale: starting userspace daemon (socks5 127.0.0.1:$PORT)"
  tailscaled \
    --tun=userspace-networking \
    --socks5-server="127.0.0.1:$PORT" \
    --outbound-http-proxy-listen="127.0.0.1:$((PORT + 1))" \
    --statedir="$STATE" \
    --socket="$SOCK" \
    >>"$LOG" 2>&1 &
  i=0
  while [ ! -S "$SOCK" ] && [ $i -lt 30 ]; do i=$((i + 1)); sleep 1; done
  [ -S "$SOCK" ] || { echo "tailscale: daemon failed to start — see $LOG" >&2; exit 1; }
fi

# `up` is idempotent: after the first join the auth key is ignored and this just
# (re)pins the exit node. --reset drops any prefs a previous version set.
$TS up --reset \
  ${TS_AUTHKEY:+--authkey="$TS_AUTHKEY"} \
  --exit-node="$TS_EXIT_NODE" \
  --exit-node-allow-lan-access=false \
  --hostname=agent-keyboard-linkedin \
  --timeout=60s

# Prove the tunnel gives a different IP than the box before anyone trusts it.
DIRECT=$(curl -s --max-time 10 https://api.ipify.org || echo "?")
VIA=$(curl -s --max-time 30 --socks5-hostname "127.0.0.1:$PORT" https://api.ipify.org || echo "")
echo "tailscale: joined as agent-keyboard-linkedin, exit node $TS_EXIT_NODE: direct=$DIRECT via=$VIA"
# Not through the exit node → the trap stops the proxy, so opted-in browsers fail
# rather than leave from this box's own IP. Re-run to retry.
[ -n "$VIA" ] && [ "$VIA" != "$DIRECT" ] || { echo "tailscale: egress NOT going through the exit node — proxy stopped" >&2; exit 1; }
