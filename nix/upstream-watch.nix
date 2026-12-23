{
  lib,
  runCommandLocal,
  makeWrapper,
  nodejs,
  nodeArgs,
  stdenv,
  unzip,
  git,
  gh,
  gnupg,
  toolbelt ? null,
  environment ? {},
}: let
  scripts = stdenv.mkDerivation (nodeArgs
    // {
      pname = "canicode-upstream-scripts";
      nativeBuildInputs = nodeArgs.nativeBuildInputs ++ [gnupg unzip];
      buildPhase = ''
        runHook preBuild
        scripts/node_modules/.bin/esbuild scripts/upstream/{watch,review,wave-preflight}.ts \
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
        runHook postCheck
      '';
      installPhase = ''
        runHook preInstall
        install -Dm644 -t "$out" dist/*.mjs
        runHook postInstall
      '';
    });
in
  runCommandLocal "canicode-upstream-watch" {
    nativeBuildInputs = [makeWrapper];
    meta.mainProgram = "canicode-upstream-watch";
  } ''
    makeWrapper ${lib.getExe nodejs} "$out/bin/canicode-upstream-watch" \
      --add-flags "${scripts}/watch.mjs" \
      --prefix PATH : ${lib.makeBinPath ([gh git gnupg unzip] ++ lib.optional (toolbelt != null) toolbelt)} \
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
