# shellcheck shell=bash
# shellcheck disable=SC2154 # exts, uuid, out: set by headless.sh
# Scenario for headless.sh: windows spreading out when the canvas first opens,
# free mode (drag and scroll the desktop, peek staying put), no-overlap free
# mode pushing windows aside, and the preferences window.
#
#   SKYLIGHT_PKG=... tests/headless.sh OUTDIR tests/arrange.sh

EXT='Main.extensionManager.lookup("skylight@kalenig.github.io").stateObj'
gset() {
  GSETTINGS_SCHEMA_DIR="$exts/$uuid/schemas" gsettings set org.gnome.shell.extensions.skylight "$@"
}
# Number of overlapping pairs among the live tiles on the canvas.
overlaps() {
  ev "const cv = $EXT._canvas, t = cv.liveTiles(global.workspace_manager.get_active_workspace());
let n = 0;
for (let i = 0; i < t.length; i++) for (let j = i + 1; j < t.length; j++) if (cv.overlap(t[i], t[j])) n++;
n"
}
cam() { # prints x,y
  local r
  r=$(ev "const c = $EXT._canvas.cam(global.workspace_manager.get_active_workspace()); c.x + ',' + c.y")
  r=${r//[\"\'()]/}
  echo "${r#true, }"
}
# delta "x1,y1" "x2,y2" -> dx,dy
delta() { local IFS=,; read -r ax ay <<<"$1"; read -r bx by <<<"$2"; echo "$((bx - ax)),$((by - ay))"; }
check() { # check LABEL ACTUAL EXPECTED
  if [[ $2 == *"$3"* ]]; then echo "PASS $1"; else echo "FAIL $1: got $2, wanted $3"; fi
}

win Alpha '#c0392b' 900 600
win Bravo '#27ae60' 560 380
win Charlie '#2980b9' 720 480
win Delta '#d68910' 480 420
wait_windows 4
ev "Main.overview.hide()" >/dev/null
sleep 1

# Everything piled up in the middle, Alpha maximized on top and focused (like
# a fullscreen Files window).
ev '
for (const a of global.get_window_actors()) {
  const w = a.meta_window;
  if (w.get_window_type() === 0) w.move_frame(true, 400, 200);
}
const alpha = global.get_window_actors().map(a => a.meta_window).find(w => w.get_title() === "Alpha");
alpha.maximize();
Main.activateWindow(alpha);' >/dev/null
sleep 0.8
shot a01-piled
check "piled up at start" "$(overlaps)" "'6'"

keys Super_L c
sleep 0.15
shot a02-spreading
sleep 0.8
shot a03-spread
state a03-spread
check "no overlaps after first canvas open" "$(overlaps)" "'0'"
check "maximized Alpha stayed put" \
  "$(ev "JSON.stringify($EXT._canvas.world(global.get_window_actors().map(a => a.meta_window).find(w => w.get_title() === 'Alpha')))")" \
  'x\\":0,\\"y\\":32'

keys Escape
sleep 0.9
shot a04-landed
state a04-landed

# A window dragged onto another in the canvas stays there next time: only
# windows the canvas hasn't seen are moved.
ev "const cv = $EXT._canvas; const ws = global.workspace_manager.get_active_workspace();
const [b, c] = ['Bravo', 'Charlie'].map(t => cv.tiles(ws).find(w => w.get_title() === t));
const r = cv.world(c); cv.setWorld(b, r.x + 20, r.y + 20);" >/dev/null
keys Super_L c
sleep 0.9
check "hand-placed overlap kept" "$(overlaps)" "'1'"
# T tidies everything.
keys t
sleep 0.6
shot a05-tidied
check "T tidies" "$(overlaps)" "'0'"
keys Escape
sleep 0.9

# ---- free mode -------------------------------------------------------------
ev 'global.get_window_actors().map(a => a.meta_window).find(w => w.get_title() === "Alpha").unmaximize()' >/dev/null
sleep 0.5
skylight free
sleep 0.4
shot a06-free-osd
check "free mode on" "$(skylight state)" '"free":true'

# Go somewhere empty and drag the desktop.
skylight pan 0 4
sleep 0.8
before=$(cam)
move 900 500; press
move 800 500; move 700 450; move 600 400
sleep 0.1
shot a07-dragging
release
sleep 0.3
after=$(cam)
echo "drag: $before -> $after"
check "drag on desktop pans" "$(delta "$before" "$after")" "300,100"
check "back to idle after drag" "$(skylight state)" '"mode":"idle"'

# Touchpad scroll on the desktop pans too, and settles.
before=$(cam)
move 800 500
scroll 0 20
scroll 30 0
sleep 0.6
after=$(cam)
echo "scroll: $before -> $after"
check "scroll on desktop pans right and down" "$(delta "$before" "$after" | awk -F, '{ print ($1 > 0 && $2 > 0) ? "yes" : "no: " $0 }')" "yes"
check "back to idle after scroll" "$(skylight state)" '"mode":"idle"'

# Peek in free mode lands where you let go, not on a window.
skylight home
sleep 0.8
before=$(cam)
kdown Super_L; kdown backslash
sleep 0.5
drag 800 600 750 600 5
sleep 0.2
kup backslash; kup Super_L
sleep 0.9
after=$(cam)
echo "peek: $before -> $after"
check "free peek stays where it was dragged" "$(delta "$before" "$after")" "300,0"

# ---- no overlap ------------------------------------------------------------
gset free-mode-overlap false
sleep 0.8
check "turning overlap off tidies" "$(overlaps)" "'0'"
skylight home
sleep 0.8
win Echo '#8e44ad' 800 500
wait_windows 5
sleep 1.5
shot a08-echo-opened
state a08-echo-opened
check "a new window pushes the others aside" "$(overlaps)" "'0'"

# Moving a window onto another pushes that one aside too.
ev "const w = global.get_window_actors().map(a => a.meta_window).find(w => w.get_title() === 'Echo');
const o = global.get_window_actors().map(a => a.meta_window).find(w => w.get_title() !== 'Echo' && w.get_window_type() === 0 && !w.minimized);
const f = o ? o.get_frame_rect() : null; if (f) w.move_frame(true, Math.max(f.x, 0) + 10, Math.max(f.y, 32) + 10); !!o"
sleep 1
shot a09-moved
check "a moved window pushes the others aside" "$(overlaps)" "'0'"
check "the moved window stays in view" "$(ev "$EXT._canvas.isParked(global.get_window_actors().map(a => a.meta_window).find(w => w.get_title() === 'Echo'))")" "'false'"

# ---- preferences -----------------------------------------------------------
WAYLAND_DISPLAY=skytest-0 gnome-extensions prefs "$uuid" >>"$out/windows.log" 2>&1 &
for ((i = 0 ; i < 50 ; i++)); do
  ev 'global.get_window_actors().some(a => a.meta_window.get_title() === "Skylight")' | grep -q true && break
  sleep 0.2
done
sleep 1
shot a10-prefs
ev 'global.get_window_actors().map(a => a.meta_window.get_title()).join(", ")'
