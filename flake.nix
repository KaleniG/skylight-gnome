{
  description = "skylight-gnome: GNOME as an infinite canvas you can zoom out of and pan across";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAll (pkgs: rec {
        skylight-gnome = pkgs.callPackage ./package.nix { };
        default = skylight-gnome;
      });

      overlays.default = final: _prev: {
        skylight-gnome = final.callPackage ./package.nix { };
      };

      # programs.skylight.enable = true;  → installed, enabled, shortcuts set
      homeManagerModules.default = import ./nix/hm-module.nix;

      checks = forAll (pkgs: {
        shellcheck = pkgs.runCommand "skylight-gnome-shellcheck" { nativeBuildInputs = [ pkgs.shellcheck ]; } ''
          shellcheck -S warning ${./bin}/* ${./tests}/*.sh
          touch $out
        '';
        build = self.packages.${pkgs.stdenv.hostPlatform.system}.default;
      });

      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          packages = with pkgs; [ glib shellcheck gjs gtk4 ];
        };
      });
    };
}
