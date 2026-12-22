{
  lib,
  stdenvNoCC,
  glib,
  makeWrapper,
  bash,
}:

let
  uuid = "skylight@kalenig.github.io";
in
stdenvNoCC.mkDerivation {
  pname = "skylight-gnome";
  version = "1";

  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./extension
      ./bin
    ];
  };

  nativeBuildInputs = [
    glib
    makeWrapper
  ];
  buildInputs = [ bash ]; # for patchShebangs

  installPhase = ''
    runHook preInstall
    dir=$out/share/gnome-shell/extensions/${uuid}
    mkdir -p $dir
    cp -r extension/. $dir/
    glib-compile-schemas --strict $dir/schemas
    install -Dm755 bin/skylight $out/bin/skylight
    wrapProgram $out/bin/skylight --prefix PATH : ${lib.makeBinPath [ glib ]}
    runHook postInstall
  '';

  passthru.extensionUuid = uuid;

  meta = {
    description = "GNOME Shell extension that turns the desktop into an infinite canvas you can zoom out of and pan across";
    homepage = "https://github.com/KaleniG/skylight-gnome";
    license = lib.licenses.mit;
    mainProgram = "skylight";
    platforms = lib.platforms.linux;
  };
}
