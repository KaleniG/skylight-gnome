// Skylight: GNOME as an infinite canvas.
//
//   Super+C                   zoom out to the whole canvas / land back in
//   hold Super+\              peek: zoom out a little, drag to pan fast, let
//                             go of Super to land on the highlighted window
//   Super+Ctrl+arrows         pan to the next window in that direction
//   Super+Ctrl+Shift+arrows   pan the view by half a screen
//   Super+Ctrl+Home           pan back to where the canvas started
//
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
import {Scene} from './scene.js';

const DBUS_PATH = '/io/github/kalenig/Skylight';
const DBUS_IFACE = `
<node>
  <interface name="io.github.kalenig.Skylight">
    <method name="Toggle"/>
    <method name="Open"/>
    <method name="Close"/>
    <method name="Focus">
      <arg type="s" direction="in" name="direction"/>
    </method>
    <method name="Pan">
      <arg type="d" direction="in" name="dx"/>
      <arg type="d" direction="in" name="dy"/>
    </method>
    <method name="Home"/>
    <method name="State">
      <arg type="s" direction="out" name="json"/>
    </method>
  </interface>
</node>`;

// Follow focus to a window only when less than this much of it is in view,
// so closing a window doesn't slide the canvas to the next one.
const FOLLOW_BELOW_SHARE = 0.6;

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
        this._canvas.enable();

        this._scene = null;
        this._mode = null; // null | 'pan' | 'canvas' | 'peek' | 'landing'
        this._peekMask = 0;
        this._grab = null;
        this._targetCam = null;
        this._keybindings = [];

        const everywhere = Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.POPUP;
        this._bind('toggle-canvas', everywhere, () => this.toggle());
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

        Main.overview.connectObject('showing', () => this._closeScene(), this);
        Main.layoutManager.connectObject('monitors-changed', () => this._closeScene(), this);
        Main.sessionMode.connectObject('updated', () => {
            if (Main.sessionMode.isLocked)
                this._closeScene();
        }, this);
        global.workspace_manager.connectObject('active-workspace-changed',
            () => this._closeScene(), this);
        global.display.connectObject('notify::focus-window', () => this._followFocus(), this);

        this._dbus = Gio.DBusExportedObject.wrapJSObject(DBUS_IFACE, {
            Toggle: () => this.toggle(),
            Open: () => this.open(),
            Close: () => this.close(),
            Focus: dir => {
                if (!(dir in DIRECTIONS))
                    throw new Error(`Unknown direction "${dir}" (left, right, up or down)`);
                this.focus(dir);
            },
            Pan: (dx, dy) => this.pan(dx, dy),
            Home: () => this.home(),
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

        this._closeScene();
        Main.overview.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        Main.sessionMode.disconnectObject(this);
        global.workspace_manager.disconnectObject(this);
        global.display.disconnectObject(this);

        this._canvas.disable();
        this._canvas = null;
        this._settings = null;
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

    open() {
        if (this._mode === 'canvas' || this._mode === 'landing')
            return;
        if (Main.overview.visible) {
            const id = Main.overview.connect('hidden', () => {
                Main.overview.disconnect(id);
                this.open();
            });
            Main.overview.hide();
            return;
        }
        if (Main.sessionMode.isLocked)
            return;

        this._closeScene();
        const ws = this._ws;
        const scene = new Scene(this._canvas, ws, this._canvas.cam(ws), {
            interactive: true,
            showGrid: this._settings.get_boolean('show-grid'),
        });
        scene.onActivate = win => this._landOn(win);
        scene.onExit = () => this.close();
        if (!this._showScene(scene, Shell.ActionMode.POPUP))
            return;
        scene.grab_key_focus();
        this._mode = 'canvas';
        scene.animateTo(scene.overviewView(), this._duration);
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

    _endPeek() {
        if (this._mode !== 'peek')
            return;
        const win = this._scene.nearestTile();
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

    _land(view, win) {
        const scene = this._scene;
        scene.freeze();
        this._mode = 'landing';
        // Real windows go to their final places now, under the scene; it then
        // zooms in to the same picture and steps aside.
        this._canvas.setCam(this._ws, scene.camOf(view));
        if (win)
            Main.activateWindow(win);
        scene.animateTo(view, this._duration, () => this._closeScene());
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
        const center = this._settings.get_boolean('center-focused');
        const cur = this._mode === 'pan' ? this._targetCam : this._canvas.cam(ws);
        this.panTo(this._canvas.camFor(target, ws, center, cur), target);
    }

    home() {
        this.panTo({x: 0, y: 0});
    }

    panTo(cam, win = null) {
        if (this._zoomed || Main.sessionMode.isLocked)
            return;
        if (Main.overview.visible)
            Main.overview.hide();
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
        this.panTo(this._canvas.camFor(win, ws, this._settings.get_boolean('center-focused')), win);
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
        this.panTo(this._canvas.camFor(win, ws, this._settings.get_boolean('center-focused')));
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
        // workspace switch): land where it was looking.
        if (this._mode === 'canvas')
            this._canvas.setCam(scene._ws, scene.camOf());
        this._scene = null;
        this._mode = null;
        this._peekMask = 0;
        this._targetCam = null;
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
