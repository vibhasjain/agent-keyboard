#!/usr/bin/env bash
# Model-check every spec here with TLC. Fetches Java 21 + tla2tools.jar into .tmp/tla/dl once.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
dl="$here/../../.tmp/tla/dl"
mkdir -p "$dl"
[ -f "$dl/tla2tools.jar" ] || curl -fsSL -o "$dl/tla2tools.jar" \
  https://github.com/tlaplus/tlaplus/releases/latest/download/tla2tools.jar
java=$(command -v java || ls "$dl"/jdk-*/bin/java 2>/dev/null | head -1 || true)
if [ -z "$java" ]; then
  arch=$(uname -m); [ "$arch" = x86_64 ] && arch=x64; [ "$arch" = arm64 ] && arch=aarch64
  curl -fsSL "https://api.adoptium.net/v3/binary/latest/21/ga/linux/$arch/jre/hotspot/normal/eclipse" | tar -xz -C "$dl"
  java=$(ls "$dl"/jdk-*/bin/java | head -1)
fi
cd "$here"
specs=("$@"); [ ${#specs[@]} -gt 0 ] || specs=($(ls *.tla | sed 's/\.tla$//'))
for s in "${specs[@]}"; do
  echo "== $s"
  "$java" -XX:+UseParallelGC -cp "$dl/tla2tools.jar" tlc2.TLC -deadlock -metadir "$dl/../states" "$s" | grep -E 'Error|violated|states found|No error' || { echo "TLC failed on $s"; exit 1; }
done
