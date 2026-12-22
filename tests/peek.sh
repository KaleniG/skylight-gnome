# shellcheck shell=bash
# Peek scenario for headless.sh: hold Super+\, drag to pan fast, let go of
# Super to land on the window nearest the middle; Escape cancels; a quick tap
# lands too; clicking a window lands on it.
#
#   tests/headless.sh OUTDIR tests/peek.sh

win Alpha '#c0392b' 640 420
win Bravo '#27ae60' 560 380
win Charlie '#2980b9' 720 480
win Delta '#d68910' 480 420
wait_windows 4
ev "Main.overview.hide()" >/dev/null
sleep 1

ev '
const at = {Alpha: [60, 80], Bravo: [760, 120], Charlie: [380, 430], Delta: [1300, 420]};
for (const a of global.get_window_actors()) {
  const w = a.meta_window, p = at[w.get_title()];
  if (p) w.move_frame(true, p[0], p[1]);
}
Main.activateWindow(global.get_window_actors().find(a => a.meta_window.get_title() === "Alpha").meta_window);' >/dev/null
sleep 0.5
state p01-start

# Hold Super+\ : zoomed out a little, Super still held.
kdown Super_L
kdown backslash
kup backslash
sleep 0.6
shot p02-peek
state p02-peek

# Drag 150 px left: at 50 % zoom and 3x speed the view moves 900 canvas px right.
drag 800 450 650 450 10
sleep 0.2
shot p03-panned
state p03-panned

# Let go of Super: land on the outlined window.
kup Super_L
sleep 0.15
shot p04-landing
sleep 0.8
shot p05-landed
state p05-landed

# Escape while peeking goes back where it was.
kdown Super_L
kdown backslash
kup backslash
sleep 0.5
drag 800 450 800 250 10
sleep 0.2
keys Escape
sleep 0.8
kup Super_L
sleep 0.3
state p06-cancelled

# A quick tap: zooms out and straight back onto the window at the middle.
skylight pan -1 0
sleep 0.8
state p07-away
keys Super_L backslash
sleep 1
state p08-tapped
echo "overview after tap: $(ev 'Main.overview.visible')"

# Clicking a window while peeking lands on it.
kdown Super_L
kdown backslash
kup backslash
sleep 0.6
read -r bx by < <(ev '
const ext = Main.extensionManager.lookup("skylight@kalenig.github.io").stateObj;
const w = global.get_window_actors().map(a => a.meta_window).find(w => w.get_title() === "Bravo");
const r = ext._canvas.world(w);
ext._scene._toScreen(r.x + r.width / 2, r.y + r.height / 2).map(Math.round).join(" ")' | tr -d "()',\"" | sed 's/^true //')
move "$bx" "$by"
press
release
sleep 0.15
kup Super_L
sleep 0.8
shot p09-clicked-bravo
state p09-clicked-bravo
