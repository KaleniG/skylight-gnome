// The picture of the canvas: wallpaper, then every window on the workspace as
// a live clone placed by its canvas position, seen through a camera that can
// pan and zoom. Used two ways:
//  - pan mode (not interactive): a short slide at 100 % while the camera
//    moves, so windows glide instead of jumping;
//  - canvas mode (interactive): zoomed out, with drag-to-pan, zoom, window
//    dragging and click-to-open;
//  - peek (interactive, `peek: true`): zoomed out a little while a shortcut is
//    held; dragging anywhere pans fast, and the window nearest the middle of
//    the screen is the one you land on when you let go (in free mode, you
//    stay where you let go: `pickNearest: false`);
//  - free-mode drag (`dragOnly: true`): at 100 %, no chrome, the view
//    follows a drag or touchpad scroll on empty desktop until it's let go.

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Background from 'resource:///org/gnome/shell/ui/background.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const MIN_ZOOM = 0.04;
const MAX_ZOOM = 1;
const OPEN_MAX_ZOOM = 0.5; // never open more zoomed in than this
const ZOOM_STEP = 1.25; // per mouse-wheel notch
export const KEY_ZOOM_STEP = 1.4;
export const KEY_ZOOM_MS = 160;
export const WHEEL_ZOOM_MS = 120;
const SCROLL_SPEED = 18; // screen px per touchpad scroll unit
const DRAG_THRESHOLD = 6;
const GRID = 96; // world px between grid dots

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
const mod = (a, n) => ((a % n) + n) % n;

// A mouse wheel, as opposed to two fingers on a touchpad.
export function isWheel(event) {
    return event.get_scroll_direction() !== Clutter.ScrollDirection.SMOOTH ||
        event.get_scroll_source() === Clutter.ScrollSource.WHEEL;
}

// How much a scroll event zooms: above 1 is in (scrolling up), 1 is nothing.
export function scrollZoomFactor(event) {
    if (event.get_flags() & Clutter.EventFlags.FLAG_POINTER_EMULATED)
        return 1;
    switch (event.get_scroll_direction()) {
    case Clutter.ScrollDirection.SMOOTH:
        return Math.pow(ZOOM_STEP, -event.get_scroll_delta()[1]);
    case Clutter.ScrollDirection.UP:
        return ZOOM_STEP;
    case Clutter.ScrollDirection.DOWN:
        return 1 / ZOOM_STEP;
    }
    return 1;
}

const BUTTON_MASK = Clutter.ModifierType.BUTTON1_MASK |
    Clutter.ModifierType.BUTTON2_MASK | Clutter.ModifierType.BUTTON3_MASK;

export const Scene = GObject.registerClass({
    Properties: {
        'progress': GObject.ParamSpec.double(
            'progress', null, null,
            GObject.ParamFlags.READWRITE,
            0, 1, 0),
    },
}, class SkylightScene extends St.Widget {
    constructor(canvas, workspace, cam, {
        interactive = false, showGrid = true, peek = false, panGain = 1,
        pickNearest = true, dragOnly = false,
    } = {}) {
        const {width, height} = global.stage;
        super({
            style_class: 'skylight-scene',
            reactive: interactive || dragOnly,
            width,
            height,
            clip_to_allocation: true,
        });

        this._canvas = canvas;
        this._ws = workspace;
        this._interactive = interactive || dragOnly; // takes input
        this._chrome = interactive; // shade, grid, landing frame
        this._peek = peek;
        this._pickNearest = peek && pickNearest;
        this._dragOnly = dragOnly;
        this._glide = null; // root -> {dx, dy}: offsets that shrink to 0 as an animation runs
        this._panGain = panGain; // screen px the view moves per px dragged
        this._center = {x: width / 2, y: height / 2};
        this.view = {x: cam.x + width / 2, y: cam.y + height / 2, z: 1};
        this._progress = 0;
        this._from = null;
        this._to = null;
        this._drag = null;
        this._pointer = null;
        this._pinchZoom = null;
        this.onActivate = null; // (rootWindow) a window was clicked
        this.onExit = null; // Escape / Enter
        this.onCancel = null; // Escape, when set
        this.onKeyRelease = null; // (event)
        this.onPanned = null; // the view moved by a scroll (dragOnly)
        this.onZoomedIn = null; // (view) zooming in reached 100 %
        this.onTidy = null; // T: spread windows out
        this.onWindowMoved = null; // (rootWindow) dropped after a drag

        this._bgGroup = new Meta.BackgroundGroup();
        this.add_child(this._bgGroup);
        this._bgManagers = Main.layoutManager.monitors.map(m =>
            new Background.BackgroundManager({
                container: this._bgGroup,
                monitorIndex: m.index,
                vignette: false,
            }));

        this._shade = new St.Widget({style_class: 'skylight-shade', width, height, opacity: 0});
        this.add_child(this._shade);

        this._grid = new St.DrawingArea({width, height, opacity: 0, visible: interactive && showGrid});
        this._grid.connect('repaint', area => this._drawGrid(area));
        this.add_child(this._grid);

        this._plane = new Clutter.Actor();
        this.add_child(this._plane);

        this._fixedLayer = new Clutter.Actor();
        this.add_child(this._fixedLayer);

        this._viewport = new St.Widget({style_class: 'skylight-viewport', visible: false});
        this.add_child(this._viewport);

        this._hover = new St.Widget({style_class: 'skylight-hover', visible: false});
        this.add_child(this._hover);

        this._label = new St.Label({style_class: 'skylight-label', visible: false});
        this.add_child(this._label);

        if (interactive) {
            this._hint = new St.Label({
                style_class: 'skylight-hint',
                text: peek && pickNearest
                    ? 'Drag to pan  ·  Let go of the shortcut to go to the highlighted window  ·  Esc to cancel'
                    : peek
                        ? 'Drag to pan  ·  Let go of the shortcut to stay here  ·  Esc to cancel'
                        : 'Drag to pan  ·  Scroll or pinch to zoom  ·  Drag a window to move it  ·  ' +
                          'Click a window to go there  ·  T to tidy up  ·  Esc to land here',
                opacity: 0,
                x_expand: true,
                y_expand: true,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.END,
            });
            const m = Main.layoutManager.primaryMonitor;
            this.add_child(new St.Bin({
                x: m.x,
                y: m.y,
                width: m.width,
                height: m.height,
                child: this._hint,
            }));
        }

        this._records = [];
        this._buildClones();
        if (!interactive)
            this._buildFixed();

        global.display.connectObject('restacked', () => this._restack(), this);
        if (this._interactive)
            this.connect('event', (_actor, event) => this._onEvent(event));
        this.connect('destroy', () => this._onDestroy());

        this._update();
    }

    get progress() {
        return this._progress;
    }

    set progress(p) {
        this._progress = p;
        if (this._from && this._to) {
            const {_from: a, _to: b} = this;
            this.view = {
                x: a.x + (b.x - a.x) * p,
                y: a.y + (b.y - a.y) * p,
                z: Math.exp(Math.log(a.z) + (Math.log(b.z) - Math.log(a.z)) * p),
            };
            this._update();
        }
        this.notify('progress');
    }

    // The camera (screen top-left on the plane at 100 %) for a view.
    camOf(view = this.view) {
        return {x: view.x - this._center.x, y: view.y - this._center.y};
    }

    viewOf(cam, z = 1) {
        return {x: cam.x + this._center.x, y: cam.y + this._center.y, z};
    }

    get animating() {
        return this.get_transition('progress') !== null;
    }

    // `glide` (root window -> {dx, dy}) draws those windows offset by that
    // much at the start, sliding them to their canvas spots on the way.
    animateTo(target, duration, onDone = null, glide = null) {
        this.remove_transition('progress');
        this._from = {...this.view};
        this._to = {...target};
        this._glide = glide?.size ? glide : null;
        const done = () => {
            this._glide = null;
            this._update();
            onDone?.();
        };
        if (duration <= 0) {
            this.view = {...target};
            done();
            return;
        }
        this.progress = 0;
        this.ease_property('progress', 1, {
            duration,
            mode: Clutter.AnimationMode.EASE_OUT_QUINT,
            onComplete: done,
        });
    }

    stopAnimation() {
        this.remove_transition('progress');
        this._from = this._to = null;
        if (this._glide) {
            this._glide = null;
            this._update();
        }
    }

    // Zoomed out around the current spot, far enough to see every window.
    overviewView() {
        const {x, y} = this.view;
        const {width: W, height: H} = this;
        let halfW = W / 2, halfH = H / 2;
        for (const rec of this._records) {
            const r = this._frameWorld(rec);
            halfW = Math.max(halfW, Math.abs(r.x - x), Math.abs(r.x + r.width - x));
            halfH = Math.max(halfH, Math.abs(r.y - y), Math.abs(r.y + r.height - y));
        }
        const z = clamp(Math.min(W / 2 * 0.9 / halfW, H / 2 * 0.8 / halfH), MIN_ZOOM, OPEN_MAX_ZOOM);
        return {x, y, z};
    }

    // Centered on all windows, zoomed to fit them.
    fitAllView() {
        if (!this._records.length)
            return {...this.view, z: OPEN_MAX_ZOOM};
        let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
        for (const rec of this._records) {
            const r = this._frameWorld(rec);
            x1 = Math.min(x1, r.x);
            y1 = Math.min(y1, r.y);
            x2 = Math.max(x2, r.x + r.width);
            y2 = Math.max(y2, r.y + r.height);
        }
        const z = clamp(Math.min(this.width * 0.9 / (x2 - x1), this.height * 0.8 / (y2 - y1)),
            MIN_ZOOM, OPEN_MAX_ZOOM);
        return {x: (x1 + x2) / 2, y: (y1 + y2) / 2, z};
    }

    // ---- window clones -----------------------------------------------------

    _wanted(win) {
        if (win.is_override_redirect())
            return false;
        const root = this._canvas.rootOf(win);
        if (!this._canvas.isTile(root))
            return false;
        const parked = this._canvas.isParked(root);
        if (root.minimized && !parked)
            return false; // minimized by the user
        return win === root || parked || win.showing_on_its_workspace();
    }

    _buildClones() {
        const wins = global.display.sort_windows_by_stacking(
            this._ws.list_windows().filter(w => this._wanted(w)));
        for (const win of wins) {
            const actor = win.get_compositor_private();
            if (!actor)
                continue;
            const clone = new Clutter.Clone({source: actor});
            this._plane.add_child(clone);
            const rec = {win, root: this._canvas.rootOf(win), clone};
            this._records.push(rec);
            actor.connectObject('destroy', () => {
                clone.destroy();
                this._records.splice(this._records.indexOf(rec), 1);
                if (this._drag?.rec === rec)
                    this._drag = null;
                this._updateHover();
            }, this);
        }
    }

    // Windows that aren't on the canvas (on all workspaces, skip-taskbar, ...)
    // stay put on screen during a pan, so they are drawn above it, unmoved.
    _buildFixed() {
        for (const actor of global.get_window_actors()) {
            const win = actor.meta_window;
            if (!win.showing_on_its_workspace() || win.is_override_redirect() ||
                win.get_window_type() === Meta.WindowType.DESKTOP ||
                !(win.is_on_all_workspaces() || win.located_on_workspace(this._ws)))
                continue;
            if (this._canvas.isTile(this._canvas.rootOf(win)))
                continue;
            const clone = new Clutter.Clone({source: actor, x: actor.x, y: actor.y});
            this._fixedLayer.add_child(clone);
            actor.connectObject('destroy', () => clone.destroy(), this);
        }
    }

    // Frame rect of a record's window on the plane: its tile's world position
    // plus where it sits relative to that tile.
    _frameWorld(rec) {
        const rw = this._canvas.world(rec.root);
        const rf = rec.root.get_frame_rect();
        const f = rec.win.get_frame_rect();
        return {x: rw.x + f.x - rf.x, y: rw.y + f.y - rf.y, width: f.width, height: f.height};
    }

    _bufferWorld(rec) {
        const rw = this._canvas.world(rec.root);
        const rf = rec.root.get_frame_rect();
        const b = rec.win.get_buffer_rect();
        return {x: rw.x + b.x - rf.x, y: rw.y + b.y - rf.y};
    }

    _restack() {
        const order = new Map(global.display.sort_windows_by_stacking(
            this._records.map(r => r.win)).map((w, i) => [w, i]));
        this._records.sort((a, b) => order.get(a.win) - order.get(b.win));
        for (const rec of this._records)
            this._plane.set_child_above_sibling(rec.clone, null);
    }

    _raise(root) {
        const mine = this._records.filter(r => r.root === root);
        this._records = this._records.filter(r => r.root !== root).concat(mine);
        for (const rec of mine)
            this._plane.set_child_above_sibling(rec.clone, null);
    }

    // ---- drawing ------------------------------------------------------------

    _toScreen(wx, wy) {
        const {x, y, z} = this.view;
        return [this._center.x + (wx - x) * z, this._center.y + (wy - y) * z];
    }

    _toWorld(sx, sy) {
        const {x, y, z} = this.view;
        return [x + (sx - this._center.x) / z, y + (sy - this._center.y) / z];
    }

    _update() {
        const {x, y, z} = this.view;
        this._plane.set_scale(z, z);
        this._plane.set_position(this._center.x - x * z, this._center.y - y * z);
        const k = 1 - this._progress;
        for (const rec of this._records) {
            const p = this._bufferWorld(rec);
            const g = this._glide?.get(rec.root);
            rec.clone.set_position(g ? p.x + g.dx * k : p.x, g ? p.y + g.dy * k : p.y);
        }

        if (!this._chrome)
            return;

        // How far out we are: 0 at 100 %, 1 from 50 % down.
        const out = clamp((1 - z) / 0.5, 0, 1);
        const alpha = Math.round(255 * out);
        this._shade.opacity = alpha;
        this._grid.opacity = alpha;
        if (this._grid.visible)
            this._grid.queue_repaint();
        if (this._hint)
            this._hint.opacity = this._interactive ? alpha : 0;

        // Where the screen will be when you land.
        const {width: W, height: H} = this;
        this._viewport.visible = this._interactive && !this._peek && z < 0.98;
        this._viewport.opacity = alpha;
        this._viewport.set_position(Math.round(this._center.x - W / 2 * z),
            Math.round(this._center.y - H / 2 * z));
        this._viewport.set_size(Math.round(W * z), Math.round(H * z));

        this._updateHover();
    }

    _drawGrid(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const {x, y, z} = this.view;
        let step = GRID * z;
        while (step < 20)
            step *= 4;
        const ox = mod(this._center.x - x * z, step);
        const oy = mod(this._center.y - y * z, step);
        const r = clamp(step / 36, 1.2, 2.4);
        cr.setSourceRGBA(1, 1, 1, 0.16);
        for (let px = ox; px < w; px += step) {
            for (let py = oy; py < h; py += step)
                cr.rectangle(px - r / 2, py - r / 2, r, r);
        }
        cr.fill();
        cr.$dispose();
    }

    _pick(sx, sy) {
        const [wx, wy] = this._toWorld(sx, sy);
        for (let i = this._records.length - 1; i >= 0; i--) {
            const r = this._frameWorld(this._records[i]);
            if (wx >= r.x && wx < r.x + r.width && wy >= r.y && wy < r.y + r.height)
                return this._records[i];
        }
        return null;
    }

    // Peek: the tile nearest the middle of the screen. One the middle is
    // inside wins outright (the topmost, if several); otherwise the one whose
    // edge is closest.
    nearestTile() {
        const {x, y} = this.view;
        let best = null, bestDist = Infinity;
        for (let i = this._records.length - 1; i >= 0; i--) {
            const rec = this._records[i];
            if (rec.win !== rec.root)
                continue;
            const r = this._frameWorld(rec);
            const dx = Math.max(r.x - x, 0, x - (r.x + r.width));
            const dy = Math.max(r.y - y, 0, y - (r.y + r.height));
            const dist = Math.hypot(dx, dy);
            if (dist < bestDist) {
                best = rec;
                bestDist = dist;
            }
        }
        return best?.root ?? null;
    }

    _updateHover() {
        // (Not before it's on the stage: the label can't be measured yet.)
        if (!this._interactive || this._dragOnly || !this.get_stage())
            return;
        const panning = this._drag?.moved && !this._drag.rec;
        let rec;
        if (this._pickNearest) {
            const root = this.nearestTile();
            rec = root ? this._records.find(r => r.win === root) : null;
        } else if (this._peek) {
            rec = this._pointer && !panning && !this.animating ? this._pick(this._pointer.x, this._pointer.y) : null;
        } else {
            rec = this._drag?.rec ??
                (this._pointer && !panning && !this.animating ? this._pick(this._pointer.x, this._pointer.y) : null);
        }

        if (this._drag?.moved)
            this.set_cursor_type(Clutter.CursorType.GRABBING);
        else
            this.set_cursor_type(rec && !this._peek ? Clutter.CursorType.POINTER : Clutter.CursorType.DEFAULT);

        if (!rec) {
            this._hover.hide();
            this._label.hide();
            return;
        }

        const root = this._records.find(r => r.win === rec.root) ?? rec;
        const r = this._frameWorld(root);
        const [x1, y1] = this._toScreen(r.x, r.y);
        const [x2, y2] = this._toScreen(r.x + r.width, r.y + r.height);
        this._hover.set_position(Math.round(x1 - 4), Math.round(y1 - 4));
        this._hover.set_size(Math.round(x2 - x1 + 8), Math.round(y2 - y1 + 8));
        this._hover.show();

        this._label.text = rec.root.get_title() ?? '';
        const [, lw] = this._label.get_preferred_width(-1);
        const [, lh] = this._label.get_preferred_height(-1);
        let ly = y1 - lh - 12;
        if (ly < Main.panel.height + 4)
            ly = y1 + 12;
        this._label.set_position(Math.round((x1 + x2 - lw) / 2), Math.round(ly));
        this._label.show();
    }

    // ---- input -------------------------------------------------------------

    _onEvent(event) {
        if (!this._interactive)
            return Clutter.EVENT_STOP;
        if (this._dragOnly)
            return this._onDragOnlyEvent(event);
        switch (event.type()) {
        case Clutter.EventType.BUTTON_PRESS:
            return this._onPress(event);
        case Clutter.EventType.MOTION:
            return this._onMotion(event);
        case Clutter.EventType.BUTTON_RELEASE:
            return this._onRelease(event);
        case Clutter.EventType.SCROLL:
            return this._onScroll(event);
        case Clutter.EventType.TOUCHPAD_PINCH:
            return this._onPinch(event);
        case Clutter.EventType.KEY_PRESS:
            return this._onKey(event);
        case Clutter.EventType.KEY_RELEASE:
            this.onKeyRelease?.(event);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    // Free-mode drag: the view follows the pointer (or scrolling) at 100 %;
    // letting go, or Escape, hands back to the extension.
    _onDragOnlyEvent(event) {
        switch (event.type()) {
        case Clutter.EventType.BUTTON_PRESS: {
            const [sx, sy] = event.get_coords();
            if (event.get_button() === 1)
                this.beginDrag(sx, sy);
            break;
        }
        case Clutter.EventType.MOTION: {
            const d = this._drag;
            if (!d)
                break;
            if (!(event.get_state() & BUTTON_MASK)) {
                this._drag = null;
                this.onExit?.();
                break;
            }
            const [sx, sy] = event.get_coords();
            this.view.x = d.view.x - (sx - d.sx);
            this.view.y = d.view.y - (sy - d.sy);
            this._update();
            break;
        }
        case Clutter.EventType.BUTTON_RELEASE:
            if (this._drag) {
                this._drag = null;
                this.set_cursor_type(Clutter.CursorType.DEFAULT);
                this.onExit?.();
            }
            break;
        case Clutter.EventType.SCROLL:
            this.scrollPan(event);
            break;
        case Clutter.EventType.KEY_PRESS:
            if (event.get_key_symbol() === Clutter.KEY_Escape)
                (this.onCancel ?? this.onExit)?.();
            break;
        }
        return Clutter.EVENT_STOP;
    }

    beginDrag(sx, sy) {
        this.stopAnimation();
        this._drag = {button: 1, sx, sy, view: {...this.view}, hit: null, rec: null, moved: true};
        this.set_cursor_type(Clutter.CursorType.GRABBING);
    }

    // Pan by a touchpad scroll. A mouse wheel never pans.
    scrollPan(event) {
        if (isWheel(event))
            return;
        const [dx, dy] = event.get_scroll_delta();
        this.view.x += dx * SCROLL_SPEED / this.view.z;
        this.view.y += dy * SCROLL_SPEED / this.view.z;
        this._update();
        this.onPanned?.();
    }

    _onPress(event) {
        const button = event.get_button();
        if (button !== 1 && button !== 2)
            return Clutter.EVENT_STOP;
        this.stopAnimation();
        const [sx, sy] = event.get_coords();
        const hit = button === 1 ? this._pick(sx, sy) : null;
        // Peek never moves windows: any drag pans.
        const rec = this._peek ? null : hit;
        const start = rec ? this._canvas.world(rec.root) : null;
        this._drag = {button, sx, sy, view: {...this.view}, hit, rec, start, moved: false};
        if (rec)
            this._raise(rec.root);
        return Clutter.EVENT_STOP;
    }

    _onMotion(event) {
        const [sx, sy] = event.get_coords();
        this._pointer = {x: sx, y: sy};
        const d = this._drag;
        if (d && !(event.get_state() & BUTTON_MASK)) {
            this._drag = null; // release happened outside our grab
        } else if (d) {
            const dx = sx - d.sx, dy = sy - d.sy;
            if (!d.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD)
                return Clutter.EVENT_STOP;
            d.moved = true;
            const z = this.view.z;
            if (d.rec) {
                this._canvas.setWorld(d.rec.root, d.start.x + dx / z, d.start.y + dy / z);
            } else {
                this.view.x = d.view.x - dx * this._panGain / z;
                this.view.y = d.view.y - dy * this._panGain / z;
            }
            this._update();
            return Clutter.EVENT_STOP;
        }
        this._updateHover();
        return Clutter.EVENT_STOP;
    }

    _onRelease(event) {
        const d = this._drag;
        this._drag = null;
        if (d && !d.moved && d.hit && event.get_button() === 1)
            this.onActivate?.(d.hit.root);
        else if (d?.moved && d.rec)
            this.onWindowMoved?.(d.rec.root);
        this._updateHover();
        return Clutter.EVENT_STOP;
    }

    _onScroll(event) {
        const wheel = isWheel(event);
        const zoomMods = Clutter.ModifierType.CONTROL_MASK | Clutter.ModifierType.MOD4_MASK;
        if (wheel || event.get_state() & zoomMods) {
            const [sx, sy] = event.get_coords();
            this.zoomBy(scrollZoomFactor(event), sx, sy, wheel ? WHEEL_ZOOM_MS : 0);
        } else {
            this.stopAnimation();
            this.scrollPan(event);
        }
        return Clutter.EVENT_STOP;
    }

    _onPinch(event) {
        const [sx, sy] = event.get_coords();
        switch (event.get_gesture_phase()) {
        case Clutter.TouchpadGesturePhase.BEGIN:
            this.stopAnimation();
            this._pinchZoom = this.view.z;
            break;
        case Clutter.TouchpadGesturePhase.UPDATE: {
            if (this._pinchZoom === null)
                break;
            const [dx, dy] = event.get_gesture_motion_delta();
            this.view.x -= dx / this.view.z;
            this.view.y -= dy / this.view.z;
            this._zoomAt(sx, sy, this._pinchZoom * event.get_gesture_pinch_scale());
            break;
        }
        default:
            this._pinchZoom = null;
        }
        return Clutter.EVENT_STOP;
    }

    _onKey(event) {
        const sym = event.get_key_symbol();
        const shift = (event.get_state() & Clutter.ModifierType.SHIFT_MASK) !== 0;
        const {x, y, z} = this.view;
        const stepX = this.width * (shift ? 0.5 : 0.2) / z;
        const stepY = this.height * (shift ? 0.5 : 0.2) / z;
        const quick = KEY_ZOOM_MS;

        switch (sym) {
        case Clutter.KEY_Escape:
            (this.onCancel ?? this.onExit)?.();
            break;
        case Clutter.KEY_Return:
        case Clutter.KEY_KP_Enter:
        case Clutter.KEY_space:
            this.onExit?.();
            break;
        case Clutter.KEY_Left:
            this.animateTo({x: x - stepX, y, z}, quick);
            break;
        case Clutter.KEY_Right:
            this.animateTo({x: x + stepX, y, z}, quick);
            break;
        case Clutter.KEY_Up:
            this.animateTo({x, y: y - stepY, z}, quick);
            break;
        case Clutter.KEY_Down:
            this.animateTo({x, y: y + stepY, z}, quick);
            break;
        case Clutter.KEY_plus:
        case Clutter.KEY_equal:
        case Clutter.KEY_KP_Add:
            this.zoomBy(KEY_ZOOM_STEP, this._center.x, this._center.y, quick);
            break;
        case Clutter.KEY_minus:
        case Clutter.KEY_KP_Subtract:
            this.zoomBy(1 / KEY_ZOOM_STEP, this._center.x, this._center.y, quick);
            break;
        case Clutter.KEY_0:
        case Clutter.KEY_KP_0:
            this.animateTo(this.fitAllView(), 300);
            break;
        case Clutter.KEY_t:
        case Clutter.KEY_T:
            if (!this._peek)
                this.onTidy?.();
            break;
        }
        return Clutter.EVENT_STOP;
    }

    // Zoom by a factor around (sx, sy). Steps add up while one is still
    // animating. Zooming in to 100 % calls onZoomedIn, when set.
    zoomBy(factor, sx, sy, duration, glide = this._glideLeft()) {
        if (factor === 1)
            return;
        const from = this.animating ? this._to : this.view;
        let z = clamp(from.z * factor, MIN_ZOOM, MAX_ZOOM);
        if (factor > 1 && z > MAX_ZOOM * 0.995)
            z = MAX_ZOOM; // steps out and back in don't multiply to exactly 1
        const shift = 1 / from.z - 1 / z;
        const target = {
            x: from.x + (sx - this._center.x) * shift,
            y: from.y + (sy - this._center.y) * shift,
            z,
        };
        if (factor > 1 && z === MAX_ZOOM && this.onZoomedIn) {
            this.onZoomedIn(target);
            return;
        }
        if (glide?.size)
            duration = Math.max(duration, WHEEL_ZOOM_MS);
        this.animateTo(target, duration, null, glide);
    }

    // What's left of a running glide, to carry it over to the next animation.
    _glideLeft() {
        if (!this._glide)
            return null;
        const left = 1 - this._progress;
        return new Map([...this._glide].map(([w, d]) => [w, {dx: d.dx * left, dy: d.dy * left}]));
    }

    // Zoom keeping the plane point under (sx, sy) where it is.
    _zoomAt(sx, sy, z) {
        z = clamp(z, MIN_ZOOM, MAX_ZOOM);
        const [wx, wy] = this._toWorld(sx, sy);
        this.view = {
            x: wx - (sx - this._center.x) / z,
            y: wy - (sy - this._center.y) / z,
            z,
        };
        this._update();
    }

    // Stop taking input (while flying back in).
    freeze() {
        this._interactive = false;
        this._drag = null;
        this._hover.hide();
        this._label.hide();
        this.set_cursor_type(Clutter.CursorType.DEFAULT);
        this._viewport.hide();
        if (this._hint)
            this._hint.opacity = 0;
    }

    _onDestroy() {
        this.remove_transition('progress');
        for (const m of this._bgManagers)
            m.destroy();
        this._bgManagers = [];
    }
});
