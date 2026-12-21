{
  buildNpmPackage,
  command,
  name,
  nodejs_22,
  npmDeps,
  nativeBuildInputs ? [ ],
}:

buildNpmPackage {
  pname = "fugudrop-check-${name}";
  version = "1.0.0";

  src = ../.;

  nodejs = nodejs_22;

  inherit nativeBuildInputs npmDeps;

  buildPhase = command;

  installPhase = ''
    runHook preInstall

    mkdir -p $out/bin
    printf '#!/usr/bin/env bash\nset -euo pipefail\necho "${name}: ok"\n' > $out/bin/${name}
    chmod +x $out/bin/${name}

    runHook postInstall
  '';
}
