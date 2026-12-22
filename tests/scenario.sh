# shellcheck shell=bash
# Default scenario for headless.sh: four windows, pans, the zoomed-out canvas,
# dragging, zooming, landing on a window, and a parked window coming back.

win Alpha '#c0392b' 640 420
win Bravo '#27ae60' 560 380
win Charlie '#2980b9' 720 480
win Delta '#d68910' 480 420
wait_windows 4
ev "Main.overview.hide()" >/dev/null
sleep 1

# Spread them out a bit past the screen edges.
ev '
const at = {Alpha: [60, 80], Bravo: [760, 120], Charlie: [380, 430], Delta: [1300, 420]};
for (const a of global.get_window_actors()) {
  const w = a.meta_window, p = at[w.get_title()];
  if (p) w.move_frame(true, p[0], p[1]);
}' >/dev/null
sleep 0.5
shot 01-start
state 01-start

skylight pan 1 0
sleep 0.15
shot 02-panning
sleep 0.6
shot 03-panned
state 03-panned

skylight home
sleep 0.8
shot 04-home
state 04-home

ev 'Main.activateWindow(global.get_window_actors().find(a => a.meta_window.get_title() === "Alpha").meta_window)' >/dev/null
sleep 0.3
skylight right
sleep 0.8
shot 05-focus-right
state 05-focus-right

keys Super_L c
sleep 0.15
shot 06-opening
sleep 0.8
shot 07-canvas
state 07-canvas

# hover the middle of the screen
move 800 450
sleep 0.2
shot 08-hover

# pan the canvas by dragging empty space (top-left corner area)
drag 120 860 420 760
sleep 0.2
shot 09-dragged

# zoom out with the wheel
move 800 450
scroll 0 3 wheel
sleep 0.2
shot 10-zoomed
state 10-zoomed

# zoom back with keyboard fit-all
keys 0
sleep 0.6
shot 11-fit

# click whatever window is under the middle of the screen, or Escape if none
keys Escape
sleep 0.9
shot 12-landed
state 12-landed

# A parked window activated from elsewhere (like Alt+Tab) pans into view.
skylight pan 0 1.5
sleep 0.8
state 13-away
ev 'Main.activateWindow(global.get_window_actors().find(a => a.meta_window.get_title() === "Charlie").meta_window)' >/dev/null
sleep 0.15
shot 14-revealing
sleep 0.8
shot 15-revealed
state 15-revealed

# Back in the canvas: click a window to land on it.
keys Super_L c
sleep 0.8
shot 16-canvas-again
state 16-canvas-again

# Screen point of a window's middle on the open canvas: tile_xy TITLE
tile_xy() {
  local r
  r=$(ev '
const ext = Main.extensionManager.lookup("skylight@kalenig.github.io").stateObj;
const sc = ext._scene, cv = ext._canvas;
const w = global.get_window_actors().map(a => a.meta_window).find(w => w.get_title() === "'"$1"'");
const r = cv.world(w);
sc._toScreen(r.x + r.width / 2, r.y + r.height / 2).map(Math.round).join(" ")')
  r=${r#*\'}
  r=${r%\'*}
  r=${r//\"/}
  echo "$r"
}

# Drag Delta somewhere else on the canvas.
read -r dx dy < <(tile_xy Delta)
drag "$dx" "$dy" $((dx + 150)) $((dy + 200)) 12
sleep 0.2
shot 17-moved-delta
state 17-moved-delta

# Click Alpha to land on it.
read -r ax ay < <(tile_xy Alpha)
move "$ax" "$ay"
sleep 0.1
press
release
sleep 0.15
shot 18-flying
sleep 0.8
shot 19-landed-on-alpha
state 19-landed-on-alpha

# Delta should now live where it was dropped.
skylight down
sleep 0.8
shot 20-down-from-alpha
state 20-down-from-alpha

# A maximized window parks when the view moves off it and returns intact.
ev 'global.get_window_actors().find(a => a.meta_window.get_title() === "Charlie").meta_window.maximize()' >/dev/null
sleep 0.6
shot 21-maximized
skylight pan 0.5 0
sleep 0.8
state 22-maximized-away
skylight pan -0.5 0
sleep 0.8
shot 23-maximized-back
state 23-maximized-back

# Turning Skylight off brings every parked window back on screen.
skylight pan 3 3
sleep 0.8
state 24-far-away
ev 'Main.extensionManager.disableExtension("skylight@kalenig.github.io")' >/dev/null
sleep 0.6
shot 25-disabled
ev 'JSON.stringify(global.get_window_actors().map(a => a.meta_window).filter(w => w.get_window_type() === 0).map(w => [w.get_title(), w.minimized, w.get_frame_rect().x, w.get_frame_rect().y]))'
