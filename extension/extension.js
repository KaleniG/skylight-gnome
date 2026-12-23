// Skylight: GNOME as an infinite canvas.
//
//   Super+C                   zoom out to the whole canvas / land back in
//   Super+scroll, Super+plus/minus
//                             zoom out and in; back at 100 % you land
//   hold Super+\              peek: zoom out a little, drag to pan fast, let
//                             go of Super to land on the highlighted window
//   Super+Ctrl+arrows         pan to the next window in that direction
//   Super+Ctrl+Shift+arrows   pan the view by half a screen
//   Super+Ctrl+Home           pan back to where the canvas started
//   Super+F                   free mode on/off: drag empty desktop to pan,
//                             nothing snaps to a window
//
// Every shortcut and option is in the extension's preferences (and GSettings).
// The same actions are on D-Bus (see bin/skylight) for scripts and custom
// shortcuts.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Canvas, DIRECTIONS} from './canvas.js';
import {Scene, KEY_ZOOM_MS, KEY_ZOOM_STEP, WHEEL_ZOOM_MS, isWheel, scrollZoomFactor} from './scene.js';

const DBUS_PATH = '/io/github/kalenig/Skylight';
const DBUS_IFACE = `
<node>
  <interface name="io.github.kalenig.Skylight">
    <method name="Toggle"/>
    <method name="Open"/>
    <method name="Close"/>
    <method name="ZoomIn"/>
    <method name="ZoomOut"/>
    <method name="Focus">
      <arg type="s" direction="in" name="direction"/>
    </method>
    <method name="Pan">
      <arg type="d" direction="in" name="dx"/>
      <arg type="d" direction="in" name="dy"/>
    </method>
    <method name="Home"/>
    <method name="ToggleFree"/>
    <method name="Tidy"/>
    <method name="State">
      <arg type="s" direction="out" name="json"/>
    </method>
  </interface>
</node>`;

// Follow focus to a window only when less than this much of it is in view,
// so closing a window doesn't slide the canvas to the next one.
const FOLLOW_BELOW_SHARE = 0.6;
// How long landing takes after zooming all the way in.
const ZOOM_LAND_MS = 250;
// Free mode: how long scrolling must stop before the view settles there.
const SCROLL_SETTLE_MS = 220;
// No-overlap: wait this long after a window changes before making room, so a
// window that is still opening or resizing settles first.
const MAKE_ROOM_DELAY_MS = 250;
// How long windows take to slide out of the way.
const MAKE_ROOM_MS = 260;

// The highest modifier bit of a shortcut, like GNOME's own Alt+Tab: the one
// whose release ends a held shortcut.
function primaryModifier(mask) {
    if (!mask)
        return 0;
    let primary = 1;
    while (mask > 1) {
        mask >>= 1;
        primary <<= 1;
    }
    return primary;
}

const BUTTON_MASK = Clutter.ModifierType.BUTTON1_MASK |
    Clutter.ModifierType.BUTTON2_MASK | Clutter.ModifierType.BUTTON3_MASK;

export default class SkylightExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._canvas = new Canvas();
        this._canvas.onReveal = (win, wasParked) => this._reveal(win, wasParked);
        this._canvas.onChanged = win => this._windowChanged(win);
        this._canvas.enable();

        this._scene = null;
        this._mode = null; // null | 'pan' | 'canvas' | 'peek' | 'landing' | 'drag'
        this._peekMask = 0;
        this._grab = null;
        this._targetCam = null;
        this._keybindings = [];
        this._grabbing = false; // a window is being moved or resized by hand
        this._pendingRoom = new Set();
        this._roomTimer = 0;
        this._settleTimer = 0;

        const everywhere = Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.POPUP;
        this._bind('toggle-canvas', everywhere, () => this.toggle());
        const desktop = Shell.ActionMode.NORMAL | Shell.ActionMode.POPUP;
        this._bind('zoom-in', desktop, () => this.zoom(KEY_ZOOM_STEP));
        this._bind('zoom-out', desktop, () => this.zoom(1 / KEY_ZOOM_STEP));
        this._bind('peek', Shell.ActionMode.NORMAL, (...args) =>
            this.peek(args.find(a => a instanceof Meta.KeyBinding) ?? null));
        for (const dir of Object.keys(DIRECTIONS)) {
            this._bind(`focus-${dir}`, Shell.ActionMode.NORMAL, () => this.focus(dir));
            this._bind(`pan-${dir}`, Shell.ActionMode.NORMAL, () => {
                const step = this._settings.get_double('pan-step');
                const [dx, dy] = DIRECTIONS[dir];
                this.pan(dx * step, dy * step);
            });
        }
        this._bind('go-home', Shell.ActionMode.NORMAL, () => this.home());
        this._bind('toggle-free-mode', Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => this.toggleFree());

        this._settings.connectObject(
            'changed::free-mode', () => this._freeModeChanged(),
            'changed::free-mode-overlap', () => this._freeModeChanged(),
            this);
        Main.overview.connectObject('showing', () => this._closeScene(), this);
        Main.layoutManager.connectObject('monitors-changed', () => this._closeScene(), this);
        Main.sessionMode.connectObject('updated', () => {
            if (Main.sessionMode.isLocked)
                this._closeScene();
        }, this);
        global.workspace_manager.connectObject('active-workspace-changed',
            () => this._closeScene(), this);
        global.display.connectObject(
            'notify::focus-window', () => this._followFocus(),
            'grab-op-begin', () => {
                this._grabbing = true;
            },
            'grab-op-end', (_display, win) => {
                this._grabbing = false;
                if (win)
                    this._windowChanged(win);
            },
            this);
        global.stage.connectObject('captured-event',
            (_stage, event) => this._onStageEvent(event), this);

        this._dbus = Gio.DBusExportedObject.wrapJSObject(DBUS_IFACE, {
            Toggle: () => this.toggle(),
            Open: () => this.open(),
            Close: () => this.close(),
            ZoomIn: () => this.zoom(KEY_ZOOM_STEP),
            ZoomOut: () => this.zoom(1 / KEY_ZOOM_STEP),
            Focus: dir => {
                if (!(dir in DIRECTIONS))
                    throw new Error(`Unknown direction "${dir}" (left, right, up or down)`);
                this.focus(dir);
            },
            Pan: (dx, dy) => this.pan(dx, dy),
            Home: () => this.home(),
            ToggleFree: () => this.toggleFree(),
            Tidy: () => this.tidy(),
            State: () => JSON.stringify(this._state()),
        });
        this._dbus.export(Gio.DBus.session, DBUS_PATH);
    }

    disable() {
        this._dbus.unexport();
        this._dbus = null;
        for (const name of this._keybindings)
            Main.wm.removeKeybinding(name);
        this._keybindings = [];
        this._clearTimers();

        this._closeScene();
        this._settings.disconnectObject(this);
        Main.overview.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        Main.sessionMode.disconnectObject(this);
        global.workspace_manager.disconnectObject(this);
        global.display.disconnectObject(this);
        global.stage.disconnectObject(this);

        this._canvas.disable();
        this._canvas = null;
        this._settings = null;
    }

    _clearTimers() {
        if (this._roomTimer)
            GLib.source_remove(this._roomTimer);
        if (this._settleTimer)
            GLib.source_remove(this._settleTimer);
        this._roomTimer = this._settleTimer = 0;
        this._pendingRoom.clear();
    }

    _bind(name, modes, handler) {
        Main.wm.addKeybinding(name, this._settings, Meta.KeyBindingFlags.NONE, modes, handler);
        this._keybindings.push(name);
    }

    get _ws() {
        return global.workspace_manager.get_active_workspace();
    }

    get _duration() {
        return this._settings.get_int('animation-duration');
    }

    get _gap() {
        return this._settings.get_int('window-gap');
    }

    get _free() {
        return this._settings.get_boolean('free-mode');
    }

    // Free mode with overlapping turned off.
    get _noOverlap() {
        return this._free && !this._settings.get_boolean('free-mode-overlap');
    }

    // Whether jumping to a window centers it. Free mode never snaps to a
    // window: it pans only as far as needed to show it.
    get _center() {
        return !this._free && this._settings.get_boolean('center-focused');
    }

    // Zoomed out, or on the way in: the camera belongs to the scene.
    get _zoomed() {
        return this._mode === 'canvas' || this._mode === 'peek' || this._mode === 'landing';
    }

    // ---- canvas mode (zoomed out) -----------------------------------------

    toggle() {
        if (this._mode === 'canvas')
            this.close();
        else if (this._mode !== 'landing')
            this.open();
    }

    // `startZoom` (scene, glide) picks where the zoom goes first; without it,
    // far enough out to see every window.
    open(startZoom = null) {
        if (this._mode === 'canvas' || this._mode === 'landing')
            return;
        if (Main.overview.visible) {
            const id = Main.overview.connect('hidden', () => {
                Main.overview.disconnect(id);
                this.open(startZoom);
            });
            Main.overview.hide();
            return;
        }
        if (Main.sessionMode.isLocked)
            return;

        this._closeScene();
        const ws = this._ws;
        // Windows the canvas hasn't seen yet move out of each other's way;
        // the scene then slides them there while it zooms out.
        const glide = this._settings.get_boolean('arrange-on-open') ? this._arrange(ws) : null;
        const scene = new Scene(this._canvas, ws, this._canvas.cam(ws), {
            interactive: true,
            showGrid: this._settings.get_boolean('show-grid'),
        });
        scene.onActivate = win => this._landOn(win);
        scene.onExit = () => this.close();
        scene.onZoomedIn = view =>
            this._land(this._alignLocked(view), null, Math.min(this._duration, ZOOM_LAND_MS));
        scene.onTidy = () => this.tidy();
        scene.onWindowMoved = win => {
            if (this._noOverlap)
                this._makeRoom(ws, win);
        };
        if (!this._showScene(scene, Shell.ActionMode.POPUP))
            return;
        scene.grab_key_focus();
        this._mode = 'canvas';
        if (startZoom)
            startZoom(scene, glide);
        else
            scene.animateTo(scene.overviewView(), this._duration, null, glide);
    }

    // Zoom by a factor around a point on screen (the middle by default).
    // Zooming out from 100 % opens the canvas; zooming back in to 100 % lands.
    zoom(factor, sx = global.stage.width / 2, sy = global.stage.height / 2, duration = KEY_ZOOM_MS) {
        if (this._mode === 'canvas') {
            this._scene.zoomBy(factor, sx, sy, duration);
            return;
        }
        if (factor >= 1 || this._zoomed || this._mode === 'drag' || Main.overview.visible ||
            (!this._mode && Main.modalCount > 0))
            return;
        this.open((scene, glide) => scene.zoomBy(factor, sx, sy, duration, glide));
    }

    // Maximized and fullscreen windows show only with the view exactly on
    // them: when one is mostly in view, line up with it.
    _alignLocked(view) {
        const ws = this._ws;
        const cam = this._scene.camOf(view);
        const share = w => this._canvas.visibleShare(w, cam, ws);
        const win = this._stacked(ws).find(w => this._canvas.isLocked(w) && share(w) >= 0.5);
        return win ? this._scene.viewOf(this._canvas.camFor(win, ws)) : view;
    }

    // Land at the spot in the middle of the canvas view.
    close() {
        if (this._mode !== 'canvas')
            return;
        const view = {...this._scene.view, z: 1};
        this._land(view, null);
    }

    // ---- peek (held shortcut) ----------------------------------------------

    peek(binding = null) {
        if (this._zoomed || Main.overview.visible || Main.sessionMode.isLocked)
            return;

        this._closeScene();
        const ws = this._ws;
        const startCam = this._canvas.cam(ws);
        const scene = new Scene(this._canvas, ws, startCam, {
            interactive: true,
            peek: true,
            pickNearest: !this._free,
            showGrid: this._settings.get_boolean('show-grid'),
            panGain: this._settings.get_double('peek-pan-speed'),
        });
        scene.onActivate = win => this._landOn(win);
        scene.onExit = () => this._endPeek();
        scene.onCancel = () => this._land(scene.viewOf(startCam), null);
        scene.onKeyRelease = () => this._checkPeekHeld();
        if (!this._showScene(scene, Shell.ActionMode.POPUP))
            return;
        scene.grab_key_focus();
        this._mode = 'peek';
        this._peekMask = binding ? primaryModifier(binding.get_mask()) : 0;
        scene.animateTo({...scene.view, z: this._settings.get_double('peek-zoom')}, this._duration);
        // The shortcut may have been let go before the grab started.
        this._checkPeekHeld();
    }

    _checkPeekHeld() {
        if (this._mode !== 'peek' || !this._peekMask)
            return;
        const [, , mods] = global.get_pointer();
        if (!(mods & this._peekMask))
            this._endPeek();
    }

    // Land on the window nearest the middle, or in free mode right where the
    // view is.
    _endPeek() {
        if (this._mode !== 'peek')
            return;
        const win = this._free ? null : this._scene.nearestTile();
        if (win)
            this._landOn(win);
        else
            this._land({...this._scene.view, z: 1}, null);
    }

    _landOn(win) {
        const ws = this._ws;
        // Center on it, even if centering is off for keyboard jumps: you
        // picked it from far away.
        const view = this._scene.viewOf(this._canvas.camFor(win, ws, true));
        this._land(view, win);
    }

    _land(view, win, duration = this._duration) {
        const scene = this._scene;
        scene.freeze();
        this._mode = 'landing';
        // Real windows go to their final places now, under the scene; it then
        // zooms in to the same picture and steps aside.
        this._canvas.setCam(this._ws, scene.camOf(view));
        if (win)
            Main.activateWindow(win);
        scene.animateTo(view, duration, () => this._closeScene());
    }

    // ---- panning (at 100 %) -----------------------------------------------

    pan(fx, fy) {
        if (this._zoomed)
            return;
        const ws = this._ws;
        const base = this._mode === 'pan' ? this._targetCam : this._canvas.cam(ws);
        const a = this._canvas.primaryArea(ws);
        this.panTo({x: base.x + fx * a.width, y: base.y + fy * a.height});
    }

    focus(dir) {
        if (this._zoomed)
            return;
        const ws = this._ws;
        const focused = global.display.focus_window;
        const from = focused && this._canvas.isTile(this._canvas.rootOf(focused))
            ? this._canvas.rootOf(focused) : null;
        const target = this._canvas.neighbor(ws, dir, from);
        if (!target)
            return;
        const cur = this._mode === 'pan' ? this._targetCam : this._canvas.cam(ws);
        this.panTo(this._canvas.camFor(target, ws, this._center, cur), target);
    }

    home() {
        this.panTo({x: 0, y: 0});
    }

    panTo(cam, win = null) {
        if (this._zoomed || Main.sessionMode.isLocked)
            return;
        if (Main.overview.visible)
            Main.overview.hide();
        if (this._mode === 'drag')
            this._closeScene();
        const ws = this._ws;
        const from = this._scene ? this._scene.camOf() : this._canvas.cam(ws);
        cam = {x: Math.round(cam.x), y: Math.round(cam.y)};
        this._targetCam = cam;

        if (!this._scene) {
            if (cam.x === from.x && cam.y === from.y) {
                if (win)
                    Main.activateWindow(win);
                return;
            }
            const scene = new Scene(this._canvas, ws, from);
            if (!this._showScene(scene, Shell.ActionMode.NORMAL))
                return;
            this._mode = 'pan';
        }

        this._canvas.setCam(ws, cam);
        if (win)
            Main.activateWindow(win);
        this._scene.animateTo(this._scene.viewOf(cam), this._duration, () => this._closeScene());
    }

    // ---- free mode ---------------------------------------------------------

    toggleFree() {
        const on = !this._free;
        this._settings.set_boolean('free-mode', on);
        const icon = Gio.ThemedIcon.new(on ? 'view-fullscreen-symbolic' : 'view-restore-symbolic');
        const label = on ? 'Free mode on' : 'Free mode off';
        if (Main.osdWindowManager.showAll)
            Main.osdWindowManager.showAll(icon, label, null, null);
        else
            Main.osdWindowManager.show(-1, icon, label, null, null);
    }

    // Free mode (or its overlap setting) changed: with overlapping off,
    // spread out what's there now.
    _freeModeChanged() {
        if (this._noOverlap && !this._zoomed)
            this.tidy();
    }

    // Super+scroll zooms, wherever the pointer is. Free mode: a press or a
    // touchpad scroll on empty desktop pans the canvas; a mouse wheel doesn't.
    _onStageEvent(event) {
        const type = event.type();
        if (type !== Clutter.EventType.BUTTON_PRESS && type !== Clutter.EventType.SCROLL)
            return Clutter.EVENT_PROPAGATE;
        if (this._mode || Main.overview.visible || Main.sessionMode.isLocked || Main.modalCount > 0)
            return Clutter.EVENT_PROPAGATE;
        if (type === Clutter.EventType.SCROLL) {
            if (event.get_state() & Clutter.ModifierType.MOD4_MASK) {
                const [sx, sy] = event.get_coords();
                this.zoom(scrollZoomFactor(event), sx, sy, WHEEL_ZOOM_MS);
                return Clutter.EVENT_STOP;
            }
            if (isWheel(event))
                return Clutter.EVENT_PROPAGATE;
        }
        if (!this._free)
            return Clutter.EVENT_PROPAGATE;
        if (type === Clutter.EventType.BUTTON_PRESS && event.get_button() !== 1)
            return Clutter.EVENT_PROPAGATE;
        if (!this._onDesktop(global.stage.get_event_actor(event)))
            return Clutter.EVENT_PROPAGATE;

        const ws = this._ws;
        const start = this._canvas.cam(ws);
        const scene = new Scene(this._canvas, ws, start, {dragOnly: true});
        scene.onExit = () => {
            if (this._scene === scene)
                this._closeScene(); // stays where the view is
        };
        scene.onCancel = () => {
            if (this._scene !== scene)
                return;
            scene.view = scene.viewOf(start);
            this._closeScene();
        };
        scene.onPanned = () => this._settleLater(scene);
        if (!this._showScene(scene, Shell.ActionMode.POPUP))
            return Clutter.EVENT_PROPAGATE;
        scene.grab_key_focus();
        this._mode = 'drag';
        if (type === Clutter.EventType.BUTTON_PRESS) {
            const [sx, sy] = event.get_coords();
            scene.beginDrag(sx, sy);
        } else {
            scene.scrollPan(event);
        }
        return Clutter.EVENT_STOP;
    }

    // The empty desktop: the wallpaper, not a window or any of the Shell.
    _onDesktop(actor) {
        const bg = Main.layoutManager._backgroundGroup;
        for (let a = actor; a; a = a.get_parent()) {
            if (a === bg)
                return true;
            if (a === global.window_group || a === global.stage)
                return a === actor;
        }
        return false;
    }

    // Scrolling has no end event: settle once it stops for a moment.
    _settleLater(scene) {
        if (this._settleTimer)
            GLib.source_remove(this._settleTimer);
        this._settleTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SCROLL_SETTLE_MS, () => {
            this._settleTimer = 0;
            if (this._scene === scene && !scene._drag)
                this._closeScene();
            return GLib.SOURCE_REMOVE;
        });
    }

    // ---- keeping windows apart ---------------------------------------------

    // Before the canvas opens: give every window it hasn't seen yet a spot
    // clear of the others. The window in use stays put; windows already on
    // the canvas stay put too, unless the window in use is new and covers
    // them. Returns how far each moved window has to slide.
    _arrange(ws) {
        const tiles = this._stacked(ws);
        const focus = this._focusedTile(ws);
        const fresh = w => !this._canvas.isArranged(w);
        const anchors = [], movers = [];
        if (focus)
            anchors.push(focus);
        for (const w of tiles) {
            if (w === focus)
                continue;
            const stays = !fresh(w) && !(focus && fresh(focus) && this._canvas.overlap(w, focus));
            (stays ? anchors : movers).push(w);
        }
        const moved = this._canvas.spread(anchors, movers, this._gap);
        this._canvas.markArranged(tiles);
        return moved;
    }

    // Spread out every window on the workspace, keeping the one in use put.
    tidy() {
        if (this._mode && this._mode !== 'canvas')
            return;
        const ws = this._ws;
        const tiles = this._stacked(ws);
        const focus = this._focusedTile(ws);
        const anchors = focus ? [focus] : [];
        const moved = this._canvas.spread(anchors, tiles.filter(w => w !== focus), this._gap);
        this._canvas.markArranged(tiles);
        this._slide(ws, moved);
    }

    // `win` was opened, moved or resized: push the windows it covers out of
    // its way (no-overlap free mode).
    _makeRoom(ws, win) {
        if (!this._canvas.isTile(win) || win.get_workspace() !== ws)
            return;
        const tiles = this._stacked(ws);
        if (!tiles.includes(win))
            return;
        const gap = this._gap;
        const movers = tiles.filter(w => w !== win && this._canvas.overlap(w, win, gap));
        if (!movers.length)
            return;
        const anchors = tiles.filter(w => !movers.includes(w));
        const moved = this._canvas.spread(anchors, movers, gap);
        this._canvas.markArranged(tiles);
        this._slide(ws, moved);
    }

    // Show windows that got new canvas spots going there.
    _slide(ws, moved) {
        if (!moved.size)
            return;
        const duration = Math.min(this._duration, MAKE_ROOM_MS);
        if (this._mode === 'canvas') {
            this._scene.animateTo(this._scene.view, duration, null, moved);
            return;
        }
        if (this._scene || ws !== this._ws) {
            if (!this._zoomed)
                this._canvas.setCam(ws, this._canvas.cam(ws));
            return; // a zoomed-out scene picks the new spots up itself
        }
        const cam = this._canvas.cam(ws);
        const scene = new Scene(this._canvas, ws, cam);
        if (!this._showScene(scene, Shell.ActionMode.NORMAL))
            return;
        this._mode = 'pan';
        this._targetCam = cam;
        this._canvas.setCam(ws, cam);
        scene.animateTo(scene.viewOf(cam), duration, () => this._closeScene(), moved);
    }

    // A visible window was opened, moved or resized (not by Skylight).
    _windowChanged(win) {
        if (!this._noOverlap)
            return;
        win = this._canvas.rootOf(win);
        if (!this._canvas.isTile(win))
            return;
        this._pendingRoom.add(win);
        if (this._roomTimer)
            GLib.source_remove(this._roomTimer);
        this._roomTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, MAKE_ROOM_DELAY_MS, () => {
            // Still being dragged, or Skylight is busy: look again shortly.
            if (this._grabbing || this._mode || this._canvas.busy)
                return GLib.SOURCE_CONTINUE;
            this._roomTimer = 0;
            const wins = [...this._pendingRoom];
            this._pendingRoom.clear();
            const ws = this._ws;
            if (this._noOverlap) {
                for (const w of wins) {
                    if (!w.minimized && w.get_workspace() === ws)
                        this._makeRoom(ws, w);
                }
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // Live tiles, the top of the stack first.
    _stacked(ws) {
        return global.display.sort_windows_by_stacking(this._canvas.liveTiles(ws)).reverse();
    }

    _focusedTile(ws) {
        const focused = global.display.focus_window;
        if (!focused)
            return null;
        const root = this._canvas.rootOf(focused);
        return this._canvas.liveTiles(ws).includes(root) ? root : null;
    }

    // ---- windows coming back from elsewhere ------------------------------

    // A window was unminimized by someone else: Alt+Tab, the dock, the app.
    _reveal(win, wasParked) {
        const ws = win.get_workspace();
        if (ws !== this._ws) {
            // Activation is switching workspaces; finish once it has.
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                if (win.get_workspace() === this._ws && !win.minimized)
                    this._reveal(win, false);
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        if (this._zoomed)
            return;
        if (this._mode === 'drag')
            this._closeScene();

        const cam = this._mode === 'pan' ? this._targetCam : this._canvas.cam(ws);
        if (this._canvas.fits(win, cam, ws)) {
            this._canvas.setCam(ws, cam); // puts it back on its canvas spot
            return;
        }
        if (wasParked) {
            const actor = win.get_compositor_private();
            if (actor)
                Main.wm.skipNextEffect(actor);
        }
        this.panTo(this._canvas.camFor(win, ws, this._center, cam), win);
    }

    // Keyboard focus moved to a window mostly out of view: bring it in.
    _followFocus() {
        if (this._mode || this._canvas.busy || !this._settings.get_boolean('follow-focus'))
            return;
        if (GLib.get_monotonic_time() - this._canvas.lastCommit < 400 * 1000)
            return;
        const [, , mods] = global.get_pointer();
        if (mods & BUTTON_MASK)
            return; // clicked: don't slide things away under the pointer

        const focused = global.display.focus_window;
        if (!focused)
            return;
        const win = this._canvas.rootOf(focused);
        const ws = this._ws;
        if (!this._canvas.isTile(win) || win.minimized || win.get_workspace() !== ws ||
            this._canvas.isLocked(win))
            return;
        const cam = this._canvas.cam(ws);
        if (this._canvas.visibleShare(win, cam, ws) >= FOLLOW_BELOW_SHARE)
            return;
        this.panTo(this._canvas.camFor(win, ws, this._center, cam));
    }

    // ---- the overlay -------------------------------------------------------

    _showScene(scene, actionMode) {
        Main.layoutManager.uiGroup.insert_child_above(scene, global.window_group);
        this._grab = Main.pushModal(scene, {actionMode});
        this._scene = scene;
        global.compositor.disable_unredirect();
        return true;
    }

    _closeScene() {
        const scene = this._scene;
        if (!scene)
            return;
        // Leaving the zoomed-out canvas some other way (overview, lock,
        // workspace switch), or letting go of a free-mode drag: stay where
        // it was looking.
        if (this._mode === 'canvas' || this._mode === 'drag')
            this._canvas.setCam(scene._ws, scene.camOf());
        this._scene = null;
        this._mode = null;
        this._peekMask = 0;
        this._targetCam = null;
        if (this._settleTimer) {
            GLib.source_remove(this._settleTimer);
            this._settleTimer = 0;
        }
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        global.compositor.enable_unredirect();
        scene.destroy();
    }

    _state() {
        const ws = this._ws;
        const focused = global.display.focus_window;
        return {
            mode: this._mode ?? 'idle',
            free: this._free,
            workspace: ws.index(),
            camera: this._canvas.cam(ws),
            view: this._scene ? this._scene.view : null,
            windows: this._canvas.tiles(ws).map(w => ({
                title: w.get_title(),
                app: w.get_wm_class(),
                world: this._canvas.world(w),
                frame: (({x, y, width, height}) => ({x, y, width, height}))(w.get_frame_rect()),
                parked: this._canvas.isParked(w),
                minimized: w.minimized,
                focused: focused !== null && this._canvas.rootOf(focused) === w,
            })),
        };
    }
}
