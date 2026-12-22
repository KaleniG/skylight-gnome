# skylight-gnome

Skylight is a GNOME Shell extension (GNOME 49–51) that turns the desktop into an infinite
canvas. Windows sit on one endless plane, and the screen is a camera you move
across it.

| Shortcut | What it does |
| --- | --- |
| <kbd>Super</kbd>+<kbd>C</kbd> | Zoom out to the whole canvas, or land back in |
| hold <kbd>Super</kbd>+<kbd>\\</kbd> | Peek: zoom out a little, drag to pan fast, let go of <kbd>Super</kbd> to land on the highlighted window |
| <kbd>Super</kbd>+<kbd>Ctrl</kbd>+arrows | Pan to the nearest window in that direction and focus it |
| <kbd>Super</kbd>+<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+arrows | Pan the view by half a screen |
| <kbd>Super</kbd>+<kbd>Ctrl</kbd>+<kbd>Home</kbd> | Pan back to where the canvas started |

When you're zoomed out:

- drag empty space (or two-finger scroll) to pan
- mouse wheel, <kbd>Ctrl</kbd>+scroll or pinch to zoom; <kbd>+</kbd> <kbd>−</kbd>
  zoom, <kbd>0</kbd> fits every window, arrow keys pan
- drag a window to move it on the canvas
- click a window to fly to it
- <kbd>Esc</kbd>, <kbd>Enter</kbd> or <kbd>Super</kbd>+<kbd>C</kbd> land on the
  spot in the outlined frame

While peeking, the window nearest the middle of the screen is outlined;
that's the one you land on and focus when you let go of <kbd>Super</kbd>.
Dragging with the left button anywhere pans the canvas, several times faster
than the mouse moves (`peekPanSpeed`), so a short flick crosses a lot of
canvas. Clicking a window lands on it right away; <kbd>Esc</kbd> goes back to
where you were.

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
};
```

Options: `keybindings.<name>` (`toggle-canvas`, `peek`, `go-home`, `focus-{left,right,up,down}`,
`pan-{left,right,up,down}`), `panStep`, `centerFocused`, `followFocus`,
`animationDuration`, `showGrid`, `peekZoom`, `peekPanSpeed`. Anything left unset keeps the default from
the GSettings schema.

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

## License

MIT
