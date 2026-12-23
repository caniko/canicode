{
  lib,
  runCommandLocal,
  makeWrapper,
  nodejs,
  nodeArgs,
  stdenv,
  unzip,
  util-linux,
  git,
  gh,
  gnupg,
  toolbelt ? null,
  environment ? {},
}: let
  scripts = stdenv.mkDerivation (nodeArgs
    // {
      pname = "canicode-upstream-scripts";
      nativeBuildInputs = nodeArgs.nativeBuildInputs ++ [gnupg unzip util-linux];
      buildPhase = ''
        runHook preBuild
        scripts/node_modules/.bin/esbuild \
          watch=scripts/upstream/watch.ts \
          review=scripts/upstream/review.ts \
          wave-preflight=scripts/upstream/wave-preflight.ts \
          feeder=scripts/upstream/feeder.ts \
          upstream-watch=scripts/upstream-watch.ts \
          --bundle --platform=node --format=esm --splitting --outdir=dist \
          --out-extension:.js=.mjs \
          --banner:js='import {createRequire as makeRequire} from "node:module"; const require = makeRequire(import.meta.url);'
        runHook postBuild
      '';
      doCheck = true;
      checkPhase = ''
        runHook preCheck
        node_modules/.bin/vp test run scripts/upstream/ --maxWorkers=2
        node dist/watch.mjs --help | grep -q -- --recover
        node dist/review.mjs --help | grep -q -- --routine
        node dist/wave-preflight.mjs --help | grep -q -- --base-tag
        node dist/feeder.mjs --help | grep -q -- --integrate
        runHook postCheck
      '';
      installPhase = ''
        runHook preInstall
        install -Dm644 -t "$out" dist/*.mjs
        install -Dm644 docs/internals/upstream-watch.json "$out/upstream-watch.json"
        runHook postInstall
      '';
    });
in
  runCommandLocal "canicode-upstream-watch" {
    nativeBuildInputs = [makeWrapper];
    meta.mainProgram = "canicode-upstream-watch";
  } ''
    makeWrapper ${lib.getExe nodejs} "$out/bin/canicode-upstream-watch" \
      --add-flags "${scripts}/feeder.mjs" \
      --prefix PATH : ${lib.makeBinPath ([gh git gnupg unzip util-linux] ++ lib.optional (toolbelt != null) toolbelt)} \
      --set CANICODE_PINNED_POLICY "${scripts}/upstream-watch.json" \
      --set CANICODE_WATCH_BIN "${scripts}/watch.mjs" \
      --set CANICODE_SCANNER_BIN "${scripts}/upstream-watch.mjs" \
      --set CANICODE_WAVE_PREFLIGHT_BIN "${scripts}/wave-preflight.mjs" \
      ${lib.concatStringsSep " " (lib.mapAttrsToList (key: value: let
      flag =
        if lib.hasPrefix "CANICODE_" key
        then "--set"
        else "--set-default";
    in "${flag} ${lib.escapeShellArg key} ${lib.escapeShellArg value}")
    environment)}
    makeWrapper ${lib.getExe nodejs} "$out/bin/canicode-upstream-review" \
      --add-flags "${scripts}/review.mjs"
    makeWrapper ${lib.getExe nodejs} "$out/bin/canicode-wave-preflight" \
      --add-flags "${scripts}/wave-preflight.mjs" \
      --prefix PATH : ${lib.makeBinPath [git]}
  ''
