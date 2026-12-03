#!/usr/bin/env bash
set -euo pipefail

dmg=${1:?pass the path to the generated DMG}
scratch=$(mktemp -d)
mount="$scratch/mount"
app="$scratch/install/Perpetua.app"
log="$scratch/desktop.log"
pid=
mounted=
cleanup() {
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; fi
  if [[ -n "$mounted" ]]; then hdiutil detach "$mount" >/dev/null || true; fi
  rm -rf "$scratch"
}
trap cleanup EXIT
mkdir -p "$mount" "$scratch/install"
hdiutil attach -nobrowse -readonly -mountpoint "$mount" "$dmg" >/dev/null
mounted=1
ditto "$mount/Perpetua.app" "$app"
hdiutil detach "$mount" >/dev/null
mounted=

lipo -verify_arch arm64 x86_64 "$app/Contents/MacOS/perpetua-desktop"
lipo -verify_arch arm64 x86_64 "$app/Contents/Resources/daemon/node"

# Launch from the copied app with no Node or pnpm on PATH and no external daemon credentials.
for launch in 1 2; do
  env -u PERPETUA_CONTROL_PORT -u PERPETUA_CONTROL_TOKEN \
    PATH=/usr/bin:/bin:/usr/sbin:/sbin PERPETUA_EMPLOYEE_DB="$scratch/state/employee.sqlite" PERPETUA_NOTIFY=0 \
    "$app/Contents/MacOS/perpetua-desktop" >"$log" 2>&1 &
  pid=$!
  connected=
  for attempt in {1..120}; do
    if grep -Fxq 'Perpetua Employee workbench connected' "$log"; then
      connected=1
      break
    fi
    if ! kill -0 "$pid" 2>/dev/null; then break; fi
    sleep 0.25
  done
  cat "$log"
  test -n "$connected"
  test -f "$scratch/state/employee.sqlite"
  kill -TERM "$pid"
  status=0
  wait "$pid" || status=$?
  pid=
  test "$status" -eq 0 || test "$status" -eq 143
  # The parent pipe closes immediately. The daemon takes a moment to shut down and release the state lock.
  sleep 1
done
