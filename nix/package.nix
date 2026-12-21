{
  lib,
  buildNpmPackage,
  nodejs_22,
  makeWrapper,
}:

buildNpmPackage rec {
  pname = "share-chat";
  version = "1.0.0";

  src = ../.;

  nodejs = nodejs_22;

  npmDepsHash = "sha256-AcEW2ODsLfZU5XG1oIcIp0Iq9OW1vD1cEmni15UTlMM=";

  npmBuildScript = "build";

  nativeBuildInputs = [ makeWrapper ];

  installPhase = ''
    runHook preInstall

    mkdir -p $out/lib/share-chat $out/bin
    cp -r dist public package.json $out/lib/share-chat/

    npm prune --omit=dev --offline
    cp -r node_modules $out/lib/share-chat/

    makeWrapper ${nodejs_22}/bin/node $out/bin/share-chat \
      --add-flags "$out/lib/share-chat/dist/server.js"

    runHook postInstall
  '';

  meta = {
    description = "A one-room, account-free chat for sharing text and files between devices";
    mainProgram = "share-chat";
    platforms = lib.platforms.linux;
  };
}
