// Skylight's preferences: every shortcut and option in the GSettings schema.
// Anything set from Home Manager (programs.skylight) is written back on the
// next rebuild; everything else stays as you set it here.

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const DIRS = ['left', 'right', 'up', 'down'];

const SHORTCUT_GROUPS = [
    ['Canvas', ['toggle-canvas', 'zoom-in', 'zoom-out', 'peek', 'go-home', 'toggle-free-mode']],
    ['Jump to a window', DIRS.map(d => `focus-${d}`)],
    ['Pan the view', DIRS.map(d => `pan-${d}`)],
];

// [title, [[key, kind, spin range [min, max, step, digits]]]]
const OPTION_GROUPS = [
    ['Canvas', [
        ['arrange-on-open', 'switch'],
        ['window-gap', 'spin', [0, 400, 4, 0]],
        ['show-grid', 'switch'],
        ['animation-duration', 'spin', [0, 2000, 20, 0]],
    ]],
    ['Free mode', [
        ['free-mode', 'switch'],
        ['free-mode-overlap', 'switch'],
    ]],
    ['Peek', [
        ['peek-zoom', 'spin', [0.05, 1, 0.05, 2]],
        ['peek-pan-speed', 'spin', [1, 20, 0.5, 1]],
    ]],
    ['Moving between windows', [
        ['center-focused', 'switch'],
        ['follow-focus', 'switch'],
        ['pan-step', 'spin', [0.05, 1, 0.05, 2]],
    ]],
];

// Modifiers a shortcut may use. Super sometimes arrives with Meta/Hyper set
// too, which GNOME's own shortcuts never include.
const MODS = Gdk.ModifierType.SHIFT_MASK | Gdk.ModifierType.CONTROL_MASK |
    Gdk.ModifierType.ALT_MASK | Gdk.ModifierType.SUPER_MASK;
const NON_SHIFT = MODS & ~Gdk.ModifierType.SHIFT_MASK;

export default class SkylightPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings; // keep it alive with the window
        const handlers = [];
        const watch = (key, fn) => handlers.push(settings.connect(`changed::${key}`, fn));
        window.connect('close-request', () => {
            for (const id of handlers)
                settings.disconnect(id);
            return false;
        });
        const schema = settings.settings_schema;
        const summary = key => schema.get_key(key).get_summary();
        const description = key => schema.get_key(key).get_description() ?? '';

        // ---- shortcuts ----
        const keysPage = new Adw.PreferencesPage({
            title: 'Shortcuts',
            icon_name: 'preferences-desktop-keyboard-shortcuts-symbolic',
        });
        for (const [title, keys] of SHORTCUT_GROUPS) {
            const group = new Adw.PreferencesGroup({title});
            if (title === 'Canvas') {
                group.description = 'Click a shortcut to change it. ' +
                    'Shortcuts set in your Nix config come back on every rebuild.';
            }
            for (const key of keys)
                group.add(shortcutRow(settings, key, summary(key), window, watch));
            keysPage.add(group);
        }
        window.add(keysPage);

        // ---- options ----
        const optionsPage = new Adw.PreferencesPage({
            title: 'Behavior',
            icon_name: 'preferences-system-symbolic',
        });
        for (const [title, keys] of OPTION_GROUPS) {
            const group = new Adw.PreferencesGroup({title});
            for (const [key, kind, range] of keys) {
                let row;
                if (kind === 'switch') {
                    row = new Adw.SwitchRow({title: summary(key), subtitle: description(key)});
                    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
                } else {
                    const [min, max, step, digits] = range;
                    row = Adw.SpinRow.new_with_range(min, max, step);
                    row.set({title: summary(key), subtitle: description(key), digits});
                    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
                }
                if (key === 'free-mode-overlap')
                    settings.bind('free-mode', row, 'sensitive', Gio.SettingsBindFlags.GET);
                group.add(row);
            }
            optionsPage.add(group);
        }
        window.add(optionsPage);
    }
}

// A row showing a shortcut: click it to record a new one, the arrow resets
// it to the default.
function shortcutRow(settings, key, title, window, watch) {
    const row = new Adw.ActionRow({title, activatable: true});
    const label = new Gtk.ShortcutLabel({disabled_text: 'Disabled', valign: Gtk.Align.CENTER});
    const reset = new Gtk.Button({
        icon_name: 'edit-undo-symbolic',
        tooltip_text: 'Back to the default',
        valign: Gtk.Align.CENTER,
        css_classes: ['flat'],
    });
    row.add_suffix(label);
    row.add_suffix(reset);

    const sync = () => {
        label.accelerator = settings.get_strv(key).join(' ');
        reset.visible = settings.get_user_value(key) !== null;
    };
    watch(key, sync);
    sync();

    reset.connect('clicked', () => settings.reset(key));
    row.connect('activated', () => recordShortcut(window, title, accel =>
        settings.set_strv(key, accel ? [accel] : [])));
    return row;
}

// A dialog that waits for a key combination. Esc cancels, Backspace turns
// the shortcut off.
function recordShortcut(parent, title, onDone) {
    const status = new Adw.StatusPage({
        icon_name: 'preferences-desktop-keyboard-shortcuts-symbolic',
        title: 'Press the new shortcut',
        description: `${title}\n\nEsc to cancel · Backspace to turn it off`,
    });
    const view = new Adw.ToolbarView({content: status});
    view.add_top_bar(new Adw.HeaderBar({show_title: false}));
    const dialog = new Adw.Dialog({child: view, content_width: 460, content_height: 300});

    const keys = new Gtk.EventControllerKey({propagation_phase: Gtk.PropagationPhase.CAPTURE});
    keys.connect('key-pressed', (_controller, keyval, _keycode, state) => {
        const mask = state & MODS;
        const key = Gdk.keyval_to_lower(keyval);
        if (!mask && key === Gdk.KEY_Escape) {
            dialog.close();
        } else if (!mask && key === Gdk.KEY_BackSpace) {
            onDone(null);
            dialog.close();
        } else if ((mask & NON_SHIFT) && Gtk.accelerator_valid(key, mask)) {
            // Needs Super, Ctrl or Alt, so it can't swallow normal typing.
            onDone(Gtk.accelerator_name(key, mask));
            dialog.close();
        }
        return Gdk.EVENT_STOP;
    });
    dialog.add_controller(keys);
    dialog.present(parent);
}
