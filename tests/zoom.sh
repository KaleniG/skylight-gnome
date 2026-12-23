# shellcheck shell=bash
# shellcheck disable=SC2154 # exts, uuid, out: set by headless.sh
# Scenario for headless.sh: the mouse wheel never pans, Super+scroll and the
# zoom shortcuts zoom out and back in from anywhere.
#
#   SKYLIGHT_PKG=... tests/headless.sh OUTDIR tests/zoom.sh

EXT='Main.extensionManager.lookup("skylight@kalenig.github.io").stateObj'
gset() {
  GSETTINGS_SCHEMA_DIR="$exts/$uuid/schemas" gsettings set org.gnome.shell.extensions.skylight "$@"
}
js() { # js EXPR → its value, unquoted
  local r
  r=$(ev "$1")
  r=${r//[\"\'()]/}
  echo "${r#true, }"
}
cam() { js "const c = $EXT._canvas.cam(global.workspace_manager.get_active_workspace()); c.x + ',' + c.y"; }
mode() { js "$EXT._mode ?? 'idle'"; }
zoom() { js "($EXT._scene?.view.z ?? 1).toFixed(2)"; }
check() { # check LABEL ACTUAL EXPECTED
  if [[ $2 == "$3" ]]; then echo "PASS $1"; else echo "FAIL $1: got $2, wanted $3"; fi
}

win Alpha '#c0392b' 700 450
wait_windows 1
ev "Main.overview.hide()" >/dev/null
sleep 1
ev 'global.get_window_actors()[0].meta_window.move_frame(true, 450, 200);' >/dev/null
gset free-mode true
sleep 0.5
start=$(cam)

# ---- the wheel doesn't pan ---------------------------------------------------
move 100 700
scroll 0 30 wheel
sleep 0.1
check "wheel on the desktop does nothing" "$(mode)" idle
kdown Shift_L; scroll 0 30 wheel; scroll 30 0 wheel; kup Shift_L
sleep 0.4
check "Shift+wheel on the desktop does nothing" "$(mode) $(cam)" "idle $start"

# ---- Super+wheel --------------------------------------------------------------
for spot in "800 400 window" "100 700 desktop"; do
  read -r x y what <<<"$spot"
  move "$x" "$y"
  kdown Super_L
  scroll 0 10 wheel; scroll 0 10 wheel; scroll 0 10 wheel
  sleep 0.5
  check "Super+wheel down over the $what zooms out one step per notch" "$(mode) $(zoom)" "canvas 0.51"
  shot "z-out-$what"
  scroll 0 -10 wheel; scroll 0 -10 wheel; scroll 0 -10 wheel
  sleep 0.7
  check "Super+wheel up lands back in the same spot" "$(mode) $(cam)" "idle $start"
  scroll 0 -10 wheel
  sleep 0.3
  check "Super+wheel up at 100 % does nothing" "$(mode)" idle
  kup Super_L
  sleep 0.5
  check "letting go of Super doesn't open the overview" "$(js 'Main.overview.visible')" false
done

# Zoomed out, the plain and Shift wheel zoom around the pointer, never pan.
move 800 450 # the middle: zooming there keeps the view's center
keys Super_L c
sleep 0.7
center=$(js "const v = $EXT._scene.view; Math.round(v.x) + ',' + Math.round(v.y)")
z=$(zoom)
scroll 0 10 wheel
kdown Shift_L; scroll 0 10 wheel; scroll 30 0 wheel; kup Shift_L
sleep 0.4
check "wheel on the canvas only zooms" \
  "$(js "const v = $EXT._scene.view; Math.round(v.x) + ',' + Math.round(v.y)") $(js "$EXT._scene.view.z < $z - 0.05")" "$center true"
keys Escape
sleep 0.7

# ---- shortcuts ----------------------------------------------------------------
keys Super_L minus; sleep 0.4
check "Super+minus zooms out" "$(mode) $(zoom)" "canvas 0.71"
keys Super_L minus; sleep 0.4
check "Super+minus again zooms further" "$(mode) $(zoom)" "canvas 0.51"
keys Super_L plus; sleep 0.4
check "Super+plus zooms in" "$(mode) $(zoom)" "canvas 0.71"
keys Super_L plus; sleep 0.7
check "Super+plus to 100 % lands" "$(mode) $(cam)" "idle $start"
gset zoom-out "['<Super><Control>Page_Down']"
sleep 0.3
keys Super_L Control_L Page_Down; sleep 0.4
check "a custom shortcut works" "$(mode) $(zoom)" "canvas 0.71"
gset zoom-out "['<Super>minus']"
skylight zoom-in; sleep 0.7
check "skylight zoom-in lands" "$(mode) $(cam)" "idle $start"

# ---- a maximized window comes back after zooming at another spot --------------
ev 'global.get_window_actors()[0].meta_window.maximize()' >/dev/null
sleep 0.8
kdown Super_L
move 700 400; scroll 0 10 wheel; scroll 0 10 wheel; sleep 0.3
move 760 430; scroll 0 -10 wheel; scroll 0 -10 wheel; sleep 0.7
kup Super_L
check "a maximized window is lined up again" "$(mode) $(js 'global.get_window_actors()[0].meta_window.minimized')" "idle false"
shot z-maximized
