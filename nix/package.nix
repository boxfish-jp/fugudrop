{
  lib,
  buildNpmPackage,
  nodejs_22,
  makeWrapper,
}:

buildNpmPackage rec {
  pname = "fugudrop";
  version = "1.0.0";

  src = ../.;

  nodejs = nodejs_22;

  npmDepsHash = "sha256-MjAlCw0c31c0PsOtTj/HAfI8a0Sr0LdQf7ui4cXePmo=";

  npmBuildScript = "build";

  nativeBuildInputs = [ makeWrapper ];

  installPhase = ''
    runHook preInstall

    mkdir -p $out/lib/fugudrop $out/bin
    cp -r dist public package.json $out/lib/fugudrop/

    npm prune --omit=dev --offline
    cp -r node_modules $out/lib/fugudrop/

    makeWrapper ${nodejs_22}/bin/node $out/bin/fugudrop \
      --add-flags "$out/lib/fugudrop/dist/server.js"

    runHook postInstall
  '';

  meta = {
    description = "A one-room, account-free chat for sharing text and files between devices";
    mainProgram = "fugudrop";
    platforms = lib.platforms.linux;
  };
}
