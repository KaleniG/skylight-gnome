// The canvas model: where each window sits on one infinite plane, where the
// screen is looking at that plane (the camera, one per workspace), and the job
// of putting real windows where the camera says they are.
//
// Coordinates: a window's "world" position is its frame's top-left on the
// plane. The camera is the plane point shown at the screen's top-left, so a
// window is drawn at world - camera.
//
// Mutter always keeps 10-75 px of a window on screen, so a window that is
// (nearly) out of view can't simply be moved there. Skylight "parks" it
// instead: minimizes it without animation and remembers that it did. Parked
// windows come back as soon as the camera reaches them, and activating one
// from Alt+Tab or the dock pans the camera over to it.

import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// How much of a window must be in view to stay out. Above Mutter's 75 px floor,
// so a window that stays out is never pushed back by Mutter's constraints.
const MIN_VISIBLE = 80;
// Gap kept around a window when the camera pans just enough to show it.
const MARGIN = 24;

export const DIRECTIONS = {
    left: [-1, 0],
    right: [1, 0],
    up: [0, -1],
    down: [0, 1],
};

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

function skipEffect(win) {
    const actor = win.get_compositor_private();
    if (actor)
        Main.wm.skipNextEffect(actor);
}

export class Canvas {
    constructor() {
        this._tracked = new Set();
        this._worlds = new Map(); // root window -> {x, y}
        this._parked = new Set(); // root windows Skylight minimized
        this._cams = new Map(); // workspace -> {x, y}
        this._arranged = new Set(); // root windows already given a clear spot
        this._busy = 0;
        this.lastCommit = 0;
        // (window, wasParked) when a window comes back from being minimized
        // by someone else (Alt+Tab, the dock, the app itself).
        this.onReveal = null;
        // (window) a visible tile moved or changed size, not by Skylight.
        this.onChanged = null;
    }

    enable() {
        global.display.connectObject('window-created',
            (_display, win) => this._track(win), this);
        for (const actor of global.get_window_actors())
            this._track(actor.meta_window);
    }

    disable() {
        global.display.disconnectObject(this);

        // Bring back everything that was parked, as near its spot as fits.
        this._busy++;
        try {
            const active = global.workspace_manager.get_active_workspace();
            for (const win of this._parked) {
                const ws = win.get_workspace();
                if (!ws)
                    continue;
                if (!this.isLocked(win)) {
                    const s = this.screenRect(win, this.cam(ws));
                    const a = this.area(ws);
                    this._place(win,
                        clamp(s.x, a.x, a.x + Math.max(0, a.width - s.width)),
                        clamp(s.y, a.y, a.y + Math.max(0, a.height - s.height)));
                }
                if (ws === active)
                    skipEffect(win);
                win.unminimize();
            }
        } finally {
            this._busy--;
        }

        for (const win of this._tracked)
            win.disconnectObject(this);
        this._tracked.clear();
        this._worlds.clear();
        this._parked.clear();
        this._cams.clear();
        this._arranged.clear();
    }

    get busy() {
        return this._busy > 0;
    }

    // ---- which windows live on the canvas -------------------------------

    // A "tile" is a top-level app window. Dialogs and other transient windows
    // ride along with the tile they belong to; sticky and special windows stay
    // where they are, outside the canvas.
    isTile(win) {
        return !win.is_override_redirect() &&
            win.get_window_type() === Meta.WindowType.NORMAL &&
            !win.get_transient_for() &&
            !win.is_on_all_workspaces() &&
            !win.is_skip_taskbar() &&
            win.get_workspace() !== null;
    }

    rootOf(win) {
        let root = win;
        for (let p = root.get_transient_for(); p; p = p.get_transient_for())
            root = p;
        return root;
    }

    tiles(ws) {
        return ws.list_windows().filter(w => this.isTile(w));
    }

    // Tiles that belong on the canvas right now: everything but windows the
    // user minimized themselves.
    liveTiles(ws) {
        return this.tiles(ws).filter(w => !w.minimized || this._parked.has(w));
    }

    isParked(win) {
        return this._parked.has(win);
    }

    // Maximized, tiled and fullscreen windows can't be moved freely. They are
    // shown only when the camera is exactly where they were made that size.
    isLocked(win) {
        return win.get_maximize_flags() !== 0 || win.is_fullscreen();
    }

    // ---- geometry --------------------------------------------------------

    cam(ws) {
        const c = this._cams.get(ws);
        return c ? {...c} : {x: 0, y: 0};
    }

    area(ws = null) {
        ws ??= global.workspace_manager.get_active_workspace();
        return ws.get_work_area_all_monitors();
    }

    primaryArea(ws = null) {
        ws ??= global.workspace_manager.get_active_workspace();
        return ws.get_work_area_for_monitor(global.display.get_primary_monitor());
    }

    world(win) {
        const f = win.get_frame_rect();
        const p = this._worlds.get(win) ?? {x: f.x, y: f.y};
        return {x: p.x, y: p.y, width: f.width, height: f.height};
    }

    setWorld(win, x, y) {
        this._worlds.set(win, {x: Math.round(x), y: Math.round(y)});
    }

    screenRect(win, cam) {
        const r = this.world(win);
        return {x: r.x - cam.x, y: r.y - cam.y, width: r.width, height: r.height};
    }

    // Whether the window can be shown, exactly where the canvas says, with the
    // camera at `cam`.
    fits(win, cam, ws) {
        const s = this.screenRect(win, cam);
        if (this.isLocked(win)) {
            const f = win.get_frame_rect();
            return Math.abs(s.x - f.x) <= 2 && Math.abs(s.y - f.y) <= 2;
        }
        const a = this.area(ws);
        const vx = Math.min(s.x + s.width, a.x + a.width) - Math.max(s.x, a.x);
        const vy = Math.min(s.y + s.height, a.y + a.height) - Math.max(s.y, a.y);
        return vx >= Math.min(MIN_VISIBLE, s.width) &&
            vy >= Math.min(MIN_VISIBLE, s.height);
    }

    // Share of the window's area that is in view with the camera at `cam`.
    visibleShare(win, cam, ws) {
        const s = this.screenRect(win, cam);
        const a = this.area(ws);
        const vx = Math.max(0, Math.min(s.x + s.width, a.x + a.width) - Math.max(s.x, a.x));
        const vy = Math.max(0, Math.min(s.y + s.height, a.y + a.height) - Math.max(s.y, a.y));
        return s.width * s.height > 0 ? (vx * vy) / (s.width * s.height) : 1;
    }

    // The camera that shows `win`: centered on it, or (center = false) moved
    // from `cur` only as far as needed to show all of it.
    camFor(win, ws, center = true, cur = this.cam(ws)) {
        const r = this.world(win);
        if (this.isLocked(win)) {
            const f = win.get_frame_rect();
            return {x: r.x - f.x, y: r.y - f.y};
        }
        const a = this.primaryArea(ws);
        return {
            x: axisCam(r.x, r.width, a.x, a.width, cur.x, center),
            y: axisCam(r.y, r.height, a.y, a.height, cur.y, center),
        };
    }

    // The nearest live tile from `from` (or from the middle of the screen) in
    // a direction.
    neighbor(ws, dir, from = null) {
        const [dx, dy] = DIRECTIONS[dir];
        let ox, oy;
        if (from) {
            const r = this.world(from);
            ox = r.x + r.width / 2;
            oy = r.y + r.height / 2;
        } else {
            const c = this.cam(ws);
            const a = this.primaryArea(ws);
            ox = c.x + a.x + a.width / 2;
            oy = c.y + a.y + a.height / 2;
        }

        let best = null, bestScore = Infinity;
        for (const win of this.liveTiles(ws)) {
            if (win === from)
                continue;
            const r = this.world(win);
            const cx = r.x + r.width / 2 - ox;
            const cy = r.y + r.height / 2 - oy;
            const along = cx * dx + cy * dy;
            if (along <= 1)
                continue;
            const across = Math.abs(cx * dy) + Math.abs(cy * dx);
            const score = along + 2 * across;
            if (score < bestScore) {
                best = win;
                bestScore = score;
            }
        }
        return best;
    }

    // ---- keeping windows apart -------------------------------------------

    // Whether two tiles overlap on the canvas, counting `gap` around them.
    overlap(a, b, gap = 0) {
        return rectsOverlap(this.world(a), this.world(b), gap);
    }

    isArranged(win) {
        return this._arranged.has(win);
    }

    markArranged(wins) {
        for (const win of wins)
            this._arranged.add(win);
    }

    // Leave `anchors` where they are and move each of `movers` (in order) to
    // the nearest spot that overlaps nothing placed so far. Returns the windows
    // that moved, each with how far: {dx, dy} from the new spot to the old.
    spread(anchors, movers, gap) {
        const placed = anchors.map(w => this.world(w));
        const moved = new Map();
        for (const win of movers) {
            const r = this.world(win);
            const p = freeSpot(r, placed, gap);
            placed.push({...r, x: p.x, y: p.y});
            if (p.x !== r.x || p.y !== r.y) {
                moved.set(win, {dx: r.x - p.x, dy: r.y - p.y});
                this.setWorld(win, p.x, p.y);
            }
        }
        return moved;
    }

    // ---- moving the camera -----------------------------------------------

    // Point the camera of `ws` at `cam` and, if it is the workspace on screen,
    // move, park and unpark real windows to match.
    setCam(ws, cam) {
        cam = {x: Math.round(cam.x), y: Math.round(cam.y)};
        this._cams.set(ws, cam);
        if (ws !== global.workspace_manager.get_active_workspace())
            return;

        this._busy++;
        try {
            for (const win of this.tiles(ws)) {
                const parked = this._parked.has(win);
                if (win.minimized && !parked)
                    continue; // minimized by the user: leave it alone

                if (this.fits(win, cam, ws)) {
                    if (!this.isLocked(win)) {
                        const s = this.screenRect(win, cam);
                        this._place(win, s.x, s.y);
                    }
                    if (parked) {
                        this._parked.delete(win);
                        skipEffect(win);
                        win.unminimize();
                    }
                } else if (!parked && win.can_minimize()) {
                    this._parked.add(win);
                    skipEffect(win);
                    win.minimize();
                }
            }
        } finally {
            this._busy--;
            this.lastCommit = GLib.get_monotonic_time();
        }
    }

    // Move a tile's frame to (x, y) on screen, and its loose dialogs with it.
    _place(win, x, y) {
        const f = win.get_frame_rect();
        const dx = x - f.x, dy = y - f.y;
        if (!dx && !dy)
            return;
        win.move_frame(true, x, y);
        for (const child of global.display.list_all_windows()) {
            if (child === win || child.is_override_redirect() ||
                child.is_attached_dialog() || this.rootOf(child) !== win)
                continue;
            const cf = child.get_frame_rect();
            child.move_frame(true, cf.x + dx, cf.y + dy);
        }
    }

    // ---- following real windows ------------------------------------------

    _track(win) {
        if (this._tracked.has(win) || win.is_override_redirect())
            return;
        this._tracked.add(win);
        win.connectObject(
            'position-changed', () => this._sync(win),
            'size-changed', () => this._changed(win),
            'workspace-changed', () => this._sync(win),
            'notify::minimized', () => this._onMinimized(win),
            'unmanaged', () => this._untrack(win),
            this);
        this._sync(win);
    }

    _untrack(win) {
        win.disconnectObject(this);
        this._tracked.delete(win);
        this._worlds.delete(win);
        this._parked.delete(win);
        this._arranged.delete(win);
    }

    // A visible window moved (by the user, the app, or Skylight): its world
    // position is where it is on screen plus the camera.
    _sync(win) {
        if (!this.isTile(win) || win.minimized || this._parked.has(win))
            return;
        const f = win.get_frame_rect();
        if (f.width === 0 || f.height === 0)
            return;
        const c = this.cam(win.get_workspace());
        this._worlds.set(win, {x: f.x + c.x, y: f.y + c.y});
        this._changed(win);
    }

    _changed(win) {
        if (this._busy || !this.isTile(win) || win.minimized || this._parked.has(win))
            return;
        this.onChanged?.(win);
    }

    _onMinimized(win) {
        if (this._busy || !this.isTile(win))
            return;
        if (win.minimized) {
            this._parked.delete(win);
            return;
        }
        // Unminimized by someone other than Skylight.
        const wasParked = this._parked.delete(win);
        this.onReveal?.(win, wasParked);
    }
}

// One axis of camFor().
function axisCam(pos, size, areaPos, areaSize, cur, center) {
    const margin = clamp((areaSize - size) / 2, 0, MARGIN);
    if (size + 2 * margin >= areaSize)
        return Math.round(pos - areaPos - margin);
    if (center)
        return Math.round(pos + size / 2 - (areaPos + areaSize / 2));
    const lo = pos - margin - areaPos; // window's start at the area's start
    const hi = pos + size + margin - (areaPos + areaSize); // its end at the area's end
    return Math.round(clamp(cur, hi, lo));
}

function rectsOverlap(a, b, gap) {
    return a.x < b.x + b.width + gap && b.x < a.x + a.width + gap &&
        a.y < b.y + b.height + gap && b.y < a.y + a.height + gap;
}

// The spot nearest to where `r` is that keeps it `gap` away from every
// rectangle in `placed`. The best spot always lines up with an edge of some
// placed rectangle (or keeps r's own x or y), so only those are tried; the
// one right of the rightmost rectangle is always free, so one is found.
function freeSpot(r, placed, gap) {
    if (!placed.some(p => rectsOverlap(r, p, gap)))
        return {x: r.x, y: r.y};
    const xs = [r.x], ys = [r.y];
    for (const p of placed) {
        xs.push(p.x + p.width + gap, p.x - r.width - gap);
        ys.push(p.y + p.height + gap, p.y - r.height - gap);
    }
    let best = null, bestDist = Infinity;
    for (const x of xs) {
        for (const y of ys) {
            const d = Math.hypot(x - r.x, y - r.y);
            if (d >= bestDist)
                continue;
            const c = {x, y, width: r.width, height: r.height};
            if (!placed.some(p => rectsOverlap(c, p, gap))) {
                best = {x, y};
                bestDist = d;
            }
        }
    }
    return best;
}
