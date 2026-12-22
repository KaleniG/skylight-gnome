// A plain coloured test window: gjs -m window.js TITLE COLOR WIDTH HEIGHT
import Gtk from 'gi://Gtk?version=4.0';
import Gdk from 'gi://Gdk?version=4.0';
import {programArgs} from 'system';

const [title, color, width, height] = programArgs;
Gtk.init();
const css = new Gtk.CssProvider();
css.load_from_string(`window { background: ${color}; } label { font-size: 64px; color: white; font-weight: bold; }`);
Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), css, 800);

const loop = new (await import('gi://GLib')).default.MainLoop(null, false);
const win = new Gtk.Window({title, default_width: Number(width), default_height: Number(height)});
win.set_child(new Gtk.Label({label: title}));
win.connect('close-request', () => loop.quit());
win.present();
loop.run();
