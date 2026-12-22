#!/usr/bin/env bash
# Run Skylight inside a private, headless GNOME Shell (its own D-Bus, dconf
# and Wayland socket; nothing touches your session) and play a scenario,
# saving screenshots and state dumps.
#
#   SKYLIGHT_PKG=$(nix build .#default --print-out-paths) tests/headless.sh OUTDIR [SCENARIO]
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
out=$(realpath -m "${1:?usage: headless.sh OUTDIR [SCENARIO]}")
scenario=$(realpath "${2:-$here/scenario.sh}")
pkg=${SKYLIGHT_PKG:?set SKYLIGHT_PKG to the built package}
uuid=skylight@kalenig.github.io

if [[ -z ${SKYLIGHT_INNER:-} ]]; then
  tmp=$(mktemp -d)
  export HOME=$tmp/home XDG_CONFIG_HOME=$tmp/config XDG_DATA_HOME=$tmp/data
  export XDG_CACHE_HOME=$tmp/cache XDG_RUNTIME_DIR=$tmp/run
  mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$out"
  mkdir -m700 "$XDG_RUNTIME_DIR"
  export SKYLIGHT_INNER=1
  status=0
  dbus-run-session -- "$0" "$@" || status=$?
  rm -rf "$tmp"
  exit "$status"
fi

exts=$XDG_DATA_HOME/gnome-shell/extensions
mkdir -p "$exts"
cp -r "$pkg/share/gnome-shell/extensions/$uuid" "$exts/"
cp -r "$here/helper" "$exts/skylight-test-helper@kalenig.github.io"
chmod -R u+w "$exts"

gsettings set org.gnome.shell disable-user-extensions false
gsettings set org.gnome.shell enabled-extensions "['$uuid', 'skylight-test-helper@kalenig.github.io']"
gsettings set org.gnome.shell welcome-dialog-last-shown-version '999'

unset WAYLAND_DISPLAY DISPLAY
export XDG_SESSION_TYPE=wayland
gnome-shell --headless --no-x11 --virtual-monitor 1600x900 \
  --wayland-display skytest-0 --force-animations >"$out/shell.log" 2>&1 &
trap 'kill $(jobs -p) 2>/dev/null || true; wait 2>/dev/null || true' EXIT

# --- helpers for scenarios ---------------------------------------------------

# Evaluate JS in the shell; prints the result.
ev() {
  local r
  r=$(gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \
    --method org.gnome.Shell.Eval "$1")
  [[ $r == "(true,"* ]] || { echo "Eval failed: $r" >&2; return 1; }
  printf '%s\n' "$r"
}

shot() {
  gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell/Screenshot \
    --method org.gnome.Shell.Screenshot.Screenshot false false "$out/$1.png" >/dev/null
  echo "shot $1"
}

state() {
  "$pkg/bin/skylight" state >"$out/$1.json"
  echo "state $1: $(cat "$out/$1.json")"
}

# Open a test window: win TITLE COLOR WIDTH HEIGHT
win() {
  WAYLAND_DISPLAY=skytest-0 GDK_BACKEND=wayland GSK_RENDERER=cairo \
    gjs -m "$here/window.js" "$@" >>"$out/windows.log" 2>&1 &
}

# Virtual input, created once inside the shell.
INPUT_JS='
const {Clutter, GLib} = imports.gi;
const seat = global.stage.context.get_backend().get_default_seat();
globalThis._skyKb ??= seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
globalThis._skyPtr ??= seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
const t = () => GLib.get_monotonic_time();
const kb = globalThis._skyKb, ptr = globalThis._skyPtr;
'
# keys Super_L c   → press all in order, release in reverse
keys() {
  local js="$INPUT_JS" k
  for k in "$@"; do js+="kb.notify_keyval(t(), Clutter.KEY_$k, Clutter.KeyState.PRESSED);"; done
  for ((i = $# ; i > 0 ; i--)); do js+="kb.notify_keyval(t(), Clutter.KEY_${!i}, Clutter.KeyState.RELEASED);"; done
  ev "$js" >/dev/null
}
# kdown KEY / kup KEY → press or release one key, for holding shortcuts
kdown() { ev "$INPUT_JS kb.notify_keyval(t(), Clutter.KEY_$1, Clutter.KeyState.PRESSED);" >/dev/null; }
kup() { ev "$INPUT_JS kb.notify_keyval(t(), Clutter.KEY_$1, Clutter.KeyState.RELEASED);" >/dev/null; }
move() { ev "$INPUT_JS ptr.notify_absolute_motion(t(), $1, $2);" >/dev/null; }
press() { ev "$INPUT_JS ptr.notify_button(t(), ${1:-1}, Clutter.ButtonState.PRESSED);" >/dev/null; }
release() { ev "$INPUT_JS ptr.notify_button(t(), ${1:-1}, Clutter.ButtonState.RELEASED);" >/dev/null; }
# drag X1 Y1 X2 Y2 [STEPS]
drag() {
  local steps=${5:-10} i
  move "$1" "$2"; press
  for ((i = 1 ; i <= steps ; i++)); do
    move $(($1 + ($3 - $1) * i / steps)) $(($2 + ($4 - $2) * i / steps))
  done
  release
}
# scroll DX DY (smooth, from a wheel when 3rd arg is "wheel")
scroll() {
  local src=FINGER
  [[ ${3:-} == wheel ]] && src=WHEEL
  ev "$INPUT_JS ptr.notify_scroll_continuous(t(), $1, $2, Clutter.ScrollSource.$src, Clutter.ScrollFinishFlags.NONE);" >/dev/null
}
skylight() { "$pkg/bin/skylight" "$@"; }

wait_windows() {
  local n=$1 i
  for ((i = 0 ; i < 100 ; i++)); do
    [[ $(ev 'global.get_window_actors().filter(a => a.meta_window.get_window_type() === 0 && a.meta_window.get_frame_rect().width > 0).length') == "(true, '$n')" ]] && return 0
    sleep 0.2
  done
  echo "timed out waiting for $n windows" >&2
  return 1
}

for ((i = 0 ; i < 150 ; i++)); do
  ev 'Main.layoutManager._startingUp === false' 2>/dev/null | grep -q true && break
  sleep 0.2
done
ev 'Main.extensionManager.lookup("'"$uuid"'")?.state' || true
# The virtual pointer's first absolute moves can land at y = 0: move it until
# it really is where it was sent.
for ((i = 0 ; i < 20 ; i++)); do
  move 5 5
  sleep 0.05
  [[ $(ev 'global.get_pointer().slice(0, 2).join(" ")') == "(true, '5 5')" ]] && break
done

# shellcheck source=/dev/null
source "$scenario"
