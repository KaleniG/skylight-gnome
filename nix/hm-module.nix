# Home Manager module: install Skylight, turn it on, and set its options.
{ config, lib, pkgs, ... }:

let
  cfg = config.programs.skylight;
  inherit (lib) mkOption types;

  dirs = [ "left" "right" "up" "down" ];
  keyNames = [ "toggle-canvas" "zoom-in" "zoom-out" "peek" "go-home" "toggle-free-mode" ] ++ map (d: "focus-${d}") dirs ++ map (d: "pan-${d}") dirs;
  opt = type: description: mkOption { type = types.nullOr type; default = null; inherit description; };
in
{
  options.programs.skylight = {
    enable = lib.mkEnableOption "Skylight, GNOME as an infinite canvas";

    package = mkOption {
      type = types.package;
      default = pkgs.callPackage ../package.nix { };
      defaultText = lib.literalExpression "pkgs.callPackage ./package.nix { }";
      description = "The Skylight package (the extension plus the `skylight` command).";
    };

    keybindings = mkOption {
      type = types.attrsOf (types.listOf types.str);
      default = { };
      example = {
        toggle-canvas = [ "<Super>grave" ];
        pan-left = [ ];
      };
      description = ''
        Shortcuts to change, by name: ${lib.concatStringsSep ", " keyNames}.
        [ ] turns one off. Defaults: Super+C, Super+plus/minus (zoom-in, zoom-out), Super+\ (peek, held), Super+Ctrl+arrows (focus-*),
        Super+Ctrl+Shift+arrows (pan-*), Super+Ctrl+Home (go-home), Super+F (toggle-free-mode).
        Unset ones keep the default and can be changed in the extension's preferences.
      '';
    };

    panStep = opt types.float "How far one pan step moves, as a fraction of the screen. Default 0.5.";
    centerFocused = opt types.bool "Center the window you jump to; false pans only as far as needed. Default true.";
    followFocus = opt types.bool "Pan to a mostly hidden window when it is activated (Alt+Tab, dock). Default true.";
    animationDuration = opt types.ints.unsigned "Pan and zoom animation length in milliseconds. Default 380.";
    showGrid = opt types.bool "Dot grid on the zoomed-out canvas. Default true.";
    peekZoom = opt types.float "How far peek zooms out, 0.05 to 1 (1 is 100 %). Default 0.5.";
    peekPanSpeed = opt types.float "How fast dragging pans while peeking, as a multiple of the mouse movement (1 to 20). Default 3.";
    arrangeOnOpen = opt types.bool "Spread out overlapping windows the first time the canvas shows them; the window in use stays put. Default true.";
    windowGap = opt types.ints.unsigned "Space kept between windows Skylight moves apart, in pixels (0 to 400). Default 32.";
    freeMode = opt types.bool "Start in free mode: drag empty desktop to pan, nothing snaps to a window (toggle-free-mode switches it). Default false.";
    freeModeOverlap = opt types.bool "Let windows overlap in free mode; false makes a window you open, move or resize push the ones it covers aside. Default true.";
  };

  config = lib.mkIf cfg.enable {
    assertions = [{
      assertion = lib.all (n: lib.elem n keyNames) (lib.attrNames cfg.keybindings);
      message = "programs.skylight.keybindings: unknown name(s) ${
        lib.concatStringsSep ", " (lib.filter (n: !lib.elem n keyNames) (lib.attrNames cfg.keybindings))
      }; valid: ${lib.concatStringsSep ", " keyNames}";
    }];

    home.packages = [ cfg.package ];

    dconf.settings = {
      # Lists from several modules are concatenated, so this adds to the others.
      "org/gnome/shell".enabled-extensions = [ cfg.package.extensionUuid ];

      "org/gnome/shell/extensions/skylight" = cfg.keybindings // lib.filterAttrs (_: v: v != null) {
        pan-step = cfg.panStep;
        center-focused = cfg.centerFocused;
        follow-focus = cfg.followFocus;
        animation-duration = cfg.animationDuration;
        show-grid = cfg.showGrid;
        peek-zoom = cfg.peekZoom;
        peek-pan-speed = cfg.peekPanSpeed;
        arrange-on-open = cfg.arrangeOnOpen;
        window-gap = cfg.windowGap;
        free-mode = cfg.freeMode;
        free-mode-overlap = cfg.freeModeOverlap;
      };
    };
  };
}
