# skylight-gnome

Skylight is a GNOME Shell extension (GNOME 49–51) that turns the desktop into an infinite
canvas. Windows sit on one endless plane, and the screen is a camera you move
across it.

| Shortcut | What it does |
| --- | --- |
| <kbd>Super</kbd>+<kbd>C</kbd> | Zoom out to the whole canvas, or land back in |
| <kbd>Super</kbd>+scroll, <kbd>Super</kbd>+<kbd>+</kbd> / <kbd>−</kbd> | Zoom out and in from anywhere; zooming in to 100 % lands |
| hold <kbd>Super</kbd>+<kbd>\\</kbd> | Peek: zoom out a little, drag to pan fast, let go of <kbd>Super</kbd> to land on the highlighted window |
| <kbd>Super</kbd>+<kbd>Ctrl</kbd>+arrows | Pan to the nearest window in that direction and focus it |
| <kbd>Super</kbd>+<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+arrows | Pan the view by half a screen |
| <kbd>Super</kbd>+<kbd>Ctrl</kbd>+<kbd>Home</kbd> | Pan back to where the canvas started |
| <kbd>Super</kbd>+<kbd>F</kbd> | Free mode on or off (see below) |

Every shortcut can be changed in Skylight's preferences (Extensions → Skylight → Settings): click one
and press the new keys, <kbd>Backspace</kbd> turns it off, the arrow puts the default back. The
other options are on the Behavior page. They can also be set from Nix (see below).

When you're zoomed out:

- drag empty space (or scroll with two fingers on a touchpad) to pan
- mouse wheel (with or without <kbd>Super</kbd>), <kbd>Ctrl</kbd>+scroll or pinch to
  zoom; <kbd>+</kbd> <kbd>−</kbd> zoom, <kbd>0</kbd> fits every window, arrow keys pan
- zoom all the way in to land there
- drag a window to move it on the canvas
- click a window to fly to it
- <kbd>T</kbd> tidies up: spreads every window out so none overlap, keeping the one
  you were using where it is
- <kbd>Esc</kbd>, <kbd>Enter</kbd> or <kbd>Super</kbd>+<kbd>C</kbd> land on the
  spot in the outlined frame

The first time the canvas shows a window, it is moved to the nearest spot
where it overlaps nothing, so a pile of windows (say, everything behind a
fullscreen Files window) spreads out around the one you were using, which
stays put. Windows you place by hand on the canvas are left where you put
them; only windows opened since are moved (`arrange-on-open`, `window-gap`).

While peeking, the window nearest the middle of the screen is outlined;
that's the one you land on and focus when you let go of <kbd>Super</kbd>.
Dragging with the left button anywhere pans the canvas, several times faster
than the mouse moves (`peekPanSpeed`), so a short flick crosses a lot of
canvas. Clicking a window lands on it right away; <kbd>Esc</kbd> goes back to
where you were.

## Free mode

Free mode (<kbd>Super</kbd>+<kbd>F</kbd>, or `free-mode`) treats the canvas as one
big desktop instead of a row of windows to jump between:

- drag empty desktop with the left button, or scroll on it with two fingers on
  a touchpad, to pan; the windows stay usable wherever they are (a mouse wheel
  never pans)
- jumping to a window (keyboard, Alt+Tab, the dock) pans only as far as
  needed and never centers it
- peeking lands where you let go instead of on the nearest window

With `free-mode-overlap` off, windows never overlap in free mode: a window you
open, move or resize stays where it is and pushes the windows it covers to
the nearest free spots. Turning it off spreads out what is there already.

Alt+Tab, the dock and app activation still work: picking a window that is
somewhere else on the canvas pans over to it.

## How it works

Every top-level window has a position on the canvas; each workspace has its
own camera. Moving the camera moves the real windows. Mutter always keeps part
of a window on screen, so windows that are (almost) out of view are *parked*:
minimized without animation, and restored as soon as the view reaches them.
That means the Activities overview and the dock show them as minimized. Windows
you minimize yourself stay minimized. Dialogs move with their window, and
windows on all workspaces stay where they are.

Maximized and fullscreen windows can't be moved, so they show only when the
view is exactly where they were maximized. Jumping to one lines the view up.

## Scripting

The `skylight` command drives the same actions over D-Bus, so you can bind
them anywhere:

```
skylight toggle | open | close
skylight zoom-in | zoom-out
skylight left | right | up | down
skylight pan 0.5 0          # in screens
skylight home
skylight state              # JSON dump of the canvas
```

## NixOS / Home Manager

```nix
inputs.skylight-gnome = {
  url = "github:KaleniG/skylight-gnome";
  inputs.nixpkgs.follows = "nixpkgs";
};

# Home Manager
imports = [ inputs.skylight-gnome.homeManagerModules.default ];
programs.skylight = {
  enable = true;                                       # installs and enables the extension
  keybindings.toggle-canvas = [ "<Super>grave" ];      # optional
  centerFocused = false;                               # optional
  freeMode = true;                                     # optional
  freeModeOverlap = false;                             # optional
};
```

Options: `keybindings.<name>` (`toggle-canvas`, `zoom-in`, `zoom-out`, `peek`, `go-home`, `toggle-free-mode`, `focus-{left,right,up,down}`,
`pan-{left,right,up,down}`), `panStep`, `centerFocused`, `followFocus`,
`animationDuration`, `showGrid`, `peekZoom`, `peekPanSpeed`, `arrangeOnOpen`, `windowGap`, `freeMode`,
`freeModeOverlap`. Anything left unset keeps the default from the GSettings schema and can be
changed in the preferences; anything set here is written again on every rebuild.

Without Nix, copy `extension/` to
`~/.local/share/gnome-shell/extensions/skylight@kalenig.github.io`, run
`glib-compile-schemas` on its `schemas/` folder, log out and back in, and
enable it in Extensions.

## Testing

`tests/headless.sh` starts a private headless GNOME Shell (its own D-Bus,
dconf and Wayland socket), opens test windows and plays `tests/scenario.sh`,
saving screenshots and state dumps:

```
SKYLIGHT_PKG=$(nix build .#default --print-out-paths) \
  nix develop -c tests/headless.sh /tmp/skylight-run
```

`tests/arrange.sh` is a second scenario that checks spreading out, free mode
and no-overlap (it prints PASS/FAIL lines), and opens the preferences:
`tests/headless.sh /tmp/skylight-arrange tests/arrange.sh`.

`tests/zoom.sh` checks Super+scroll, the zoom shortcuts, and that a mouse wheel
never pans.

## License

MIT
