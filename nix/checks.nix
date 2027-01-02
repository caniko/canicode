{
  pkgs,
  core,
  src,
  home-manager,
  canicodeModule,
  products,
  legacy,
  craneLib,
  cargoArgs,
}: let
  inherit (pkgs) lib;
  scripts = "${src}/scripts/guardrails";
  inherit (products) canicode-web canicode-server canicode-evals;
  check = name: kind: inputs: script:
    core.mkGuardrailCheck {
      inherit pkgs src kind script;
      name = "canicode-${name}";
      nativeBuildInputs = [pkgs.bash] ++ inputs;
    };
  artifactPaths = map toString (builtins.attrValues products);
  requiredProducts =
    [
      "canicode-native"
      "canicode-server"
      "canicode-cli"
      "canicode-desktop"
      "canicode-web"
      "canicode-evals"
      "canicode-tools"
      "canicode-upstream-watch"
      "release-bundle"
    ]
    ++ lib.optional (pkgs.stdenv.hostPlatform.system == "x86_64-linux") "canicode-android-apk";
  missing = lib.subtractLists (builtins.attrNames products) requiredProducts;
  rustCheck = pname: {
    inherit pname;
    doInstallCargoArtifacts = false;
  };
in
  assert lib.assertMsg (missing == []) "Missing Canicode products: ${lib.concatStringsSep ", " missing}";
    {
      home-manager-settings = import ./check-settings.nix {inherit pkgs home-manager canicodeModule;};
      banned-endpoints = check "banned-endpoints" "static" (with pkgs; [ripgrep unzip gnutar gzip bzip2 xz zstd]) ''
        cd "${src}"
        bash "${scripts}/check-banned-endpoints.sh" --root "$PWD"
        bash "${scripts}/check-banned-endpoints.sh" --root "$PWD" -- crates/*/src apps/mobile-android/app/src/main
        bash "${scripts}/check-banned-endpoints.sh" --root "${src}" --artifact -- ${lib.escapeShellArgs artifactPaths}
      '';
      cargo-deny = craneLib.cargoDeny (cargoArgs
        // rustCheck "canicode-policy"
        // {
          cargoDenyExtraArgs = "--locked --offline";
        });
      mobile-contract = craneLib.cargoTest (cargoArgs
        // rustCheck "canicode-mobile-contract"
        // {
          doCheck = true;
          cargoExtraArgs = "--locked --offline -p canicode-mobile-ffi --test mobile_contract";
        });
      piying-features = craneLib.mkCargoDerivation (cargoArgs
        // rustCheck "canicode-piying-features"
        // {
          nativeBuildInputs = [pkgs.python3];
          buildPhaseCargoCommand = ''
            bash "${scripts}/check-piying-features.sh" --root "$PWD" --require-manifests
          '';
        });
      wasm-ui-check = pkgs.runCommand "canicode-wasm-ui-check" {} ''
        test -s ${canicode-web}/index.html
        test -s ${canicode-web}/assets/app.*.wasm.br
        for notice in Ghostty-LICENSE Ghostty-VERSION THIRD_PARTY_NOTICES.md; do
          cmp ${../assets/notices}/"$notice" ${canicode-web}/notices/"$notice"
        done
        sha256sum ${canicode-web}/assets/*.wasm > "$out"
      '';
      evals-offline = pkgs.runCommand "canicode-evals-offline" {} ''
        HOME="$TMPDIR" ${lib.getExe canicode-evals} check --offline --json > "$out"
      '';
      zero-bloat = check "zero-bloat" "static" [pkgs.ripgrep] ''
        bash "${scripts}/check-zero-bloat.sh" --root "${src}"
      '';
    }
    // import ./zero-node.nix {inherit pkgs src products legacy;}
    // lib.optionalAttrs (pkgs.stdenv.hostPlatform.system == "x86_64-linux") {
      zero-egress = import ./zero-egress.nix {
        inherit pkgs;
        server = canicode-server;
        web = canicode-web;
      };
    }
