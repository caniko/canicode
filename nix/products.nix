{
  pkgs,
  craneLib,
  desktopCraneLib,
  rust,
  androidEnv,
  version,
}: let
  inherit (pkgs) lib;
  inherit (pkgs.stdenv.hostPlatform) isLinux isAarch64 system;
  cargoArgs = {
    inherit version;
    APP_VERSION = version;
    src = lib.fileset.toSource {
      root = ../.;
      fileset = lib.fileset.unions [
        ../Cargo.toml
        ../Cargo.lock
        ../deny.toml
        ../vendor
        ../crates
        ../native/canicode-native
        ../apps/desktop/src-tauri
      ];
    };
    cargoArtifacts = null;
    strictDeps = true;
    doCheck = false;
    nativeBuildInputs = with pkgs; [cmake pkg-config protobuf];
  };
  binary = buildBinary craneLib;
  upstreamTools = binary "canicode-upstream-watch" "canicode-upstream-watch" {
    cargoExtraArgs = "--locked -p canicode-upstream-watch --bins";
  };
  buildBinary = builder: pname: mainProgram: extra:
    builder.buildPackage (cargoArgs
      // {
        inherit pname;
        cargoExtraArgs = "--locked -p ${pname} --bin ${mainProgram}";
        meta.mainProgram = mainProgram;
      }
      // extra);
  native = binary "canicode-native" "canicode-native" {
    cargoExtraArgs = "--locked -p canicode-native --bin canicode-native --features policy-openai,wire-guard";
  };
  tools = binary "canicode-tools" "canicode-tools" {};
  evals = binary "canicode-evals" "canicode-evals" {
    nativeBuildInputs = cargoArgs.nativeBuildInputs ++ [pkgs.makeWrapper];
    postInstall = ''
      wrapProgram "$out/bin/canicode-evals" --set-default CANICODE_EVALS_FIXTURES ${../crates/canicode-evals/fixtures}
    '';
  };
  wasm = rust.mkToolchain {
    inherit pkgs;
    toolchainProfile = "stable";
    targets = ["wasm32-unknown-unknown"];
  };
  # The wasm-bindgen wire format requires the CLI and the library to match exactly.
  bindgen = craneLib.buildPackage {
    pname = "wasm-bindgen-cli";
    version = "0.2.131";
    src = pkgs.fetchurl {
      url = "https://static.crates.io/crates/wasm-bindgen-cli/wasm-bindgen-cli-0.2.131.crate";
      name = "wasm-bindgen-cli-0.2.131.tar.gz";
      sha256 = "cc6df67c66b7f5a9a0194f1568fae92b9f74c6e405e2da12c083616d4f13a6fc";
    };
    cargoVendorDir = craneLib.vendorCargoDeps {cargoLock = ./wasm-bindgen-cli.lock;};
    cargoArtifacts = null;
    cargoExtraArgs = "--locked --bin wasm-bindgen";
    doCheck = false;
  };
  # wasm-opt needs neither the Node-based wasm2js suite nor emulated C++ tests.
  wasmOpt = pkgs.binaryen.overrideAttrs {
    doCheck = false;
    nativeCheckInputs = [];
  };
  web = wasm.craneLib.buildPackage (cargoArgs
    // {
      pname = "canicode-web";
      cargoExtraArgs = "--locked -p canicode-web --target wasm32-unknown-unknown --lib";
      nativeBuildInputs = [bindgen wasmOpt pkgs.brotli pkgs.python3];
      postPatch = ''
        mkdir -p assets
        # copytree preserves directory modes; Crane needs a writable notices directory during fixup.
        cp -R --no-preserve=mode ${../assets/notices} assets/notices
      '';
      installPhaseCommand = ''
        python3 crates/canicode-web/tests/package.py \
          "''${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/release/canicode_web.wasm" "$out"
      '';
    });
  serverBin = binary "canicode-server" "canicode" {};
  server =
    pkgs.runCommand "canicode-server-${version}" {
      inherit version;
      nativeBuildInputs = [pkgs.makeWrapper];
      meta.mainProgram = "canicode";
    } ''
      makeWrapper ${lib.getExe serverBin} "$out/bin/canicode" \
        --set-default CANICODE_STATIC_DIR ${web} \
        --set-default CANICODE_NATIVE_BIN ${lib.getExe native} \
        --prefix PATH : ${lib.makeBinPath [pkgs.gitMinimal pkgs.openssh]}
      ln -s canicode "$out/bin/c2"
    '';
  desktopLibraries = with pkgs; [libxkbcommon libX11 libxcb vulkan-loader wayland fontconfig gtk3 libayatana-appindicator];
  desktop = buildBinary desktopCraneLib "canicode-gpui" "canicode-gpui" {
    pname = "canicode-desktop";
    meta.mainProgram = "canicode-desktop";
    cargoVendorDir = desktopCraneLib.vendorCargoDeps {
      inherit (cargoArgs) src;
      # Apple's shader bindings need the workspace-patched GPUI sources. Offline
      # cargo metadata from the registry crate cannot see the workspace patch.
      overrideVendorCargoPackage = package: drv:
        if pkgs.stdenv.hostPlatform.isDarwin && package.name == "gpui_platform_apple"
        then
          drv.overrideAttrs {
            postPatch = ''
              substituteInPlace build.rs \
                --replace-fail 'manifest_dir.join("../gpui")' 'manifest_dir.join("${../vendor/gpui}")'
            '';
          }
        else drv;
    };
    nativeBuildInputs = cargoArgs.nativeBuildInputs ++ [pkgs.makeWrapper] ++ lib.optional isLinux pkgs.copyDesktopItems;
    buildInputs = lib.optionals isLinux (desktopLibraries ++ [pkgs.openssl pkgs.dbus pkgs.alsa-lib]);
    desktopItems = lib.optional isLinux (import ./desktop-item.nix {
      inherit pkgs;
      executable = "canicode-desktop";
    });
    postInstall =
      ''
        mv "$out/bin/canicode-gpui" "$out/bin/canicode-desktop"
        ln -s ${lib.getExe server} "$out/bin/canicode-server"
        ln -s ${lib.getExe native} "$out/bin/canicode-native"
        mkdir -p "$out/share/canicode-desktop" "$out/share/doc/canicode-desktop"
        printf '%s\n' ${lib.escapeShellArg version} > "$out/share/canicode-desktop/version"
        cp -r ${../assets/notices}/. "$out/share/doc/canicode-desktop/"
        wrapProgram "$out/bin/canicode-desktop" \
          --set-default CANICODE_SERVER_BIN ${lib.getExe server} \
          --set-default CANICODE_NATIVE_BIN ${lib.getExe native} \
          ${lib.optionalString isLinux "--prefix LD_LIBRARY_PATH : ${lib.makeLibraryPath desktopLibraries}"}
      ''
      + lib.optionalString isLinux (lib.concatMapStringsSep "\n" (size: ''
        install -Dm644 ${../assets/brand/generated + "/icon-${size}.png"} \
          "$out/share/icons/hicolor/${size}x${size}/apps/canicode-desktop.png"
      '') ["32" "128" "256" "512"]);
  };
  bundle =
    pkgs.runCommand "canicode-release-bundle-${version}" {
      inherit version;
      nativeBuildInputs = [tools];
    } ''
      mkdir -p "$out"
      canicode-tools cli-archive --version ${version} --platform ${
        if isLinux
        then "linux"
        else "darwin"
      } \
        --arch ${
        if isAarch64
        then "arm64"
        else "x64"
      } --bin ${lib.getExe serverBin} --out-dir "$out"
      canicode-tools cli-smoke --archive "$out"/*.tar.gz --arg=--version --expect-stdout "canicode ${version}"
      cd "$out"
      tar --sort=name --mtime=@1 --owner=0 --group=0 -czf canicode-native-${version}-${system}.tar.gz -C ${native}/bin canicode-native
      sha256sum *.tar.gz > SHA256SUMS
    '';
in {
  inherit cargoArgs;
  products =
    {
      canicode-native = native;
      canicode-server = server;
      canicode-cli = pkgs.symlinkJoin {
        name = "canicode-cli-${version}";
        inherit version;
        paths = [server];
        meta.mainProgram = "canicode";
      };
      canicode-desktop = desktop;
      canicode-web = web;
      canicode-evals = evals;
      canicode-tools = tools;
      canicode-upstream-watch = pkgs.runCommandLocal "canicode-upstream-watch-${version}" {nativeBuildInputs = [pkgs.makeWrapper];} ''
        for cmd in canicode-upstream-watch canicode-upstream-review canicode-wave-preflight; do
          makeWrapper "${upstreamTools}/bin/$cmd" "$out/bin/$cmd" \
            --prefix PATH : ${lib.makeBinPath [pkgs.gh pkgs.gitMinimal pkgs.unzip pkgs.gnupg]} \
            --set-default CANICODE_PINNED_POLICY ${../docs/internals/upstream-watch.json}
        done
      '';
      release-bundle = bundle;
    }
    // lib.optionalAttrs (androidEnv != {}) {
      canicode-android-apk = import ./android.nix {inherit pkgs rust cargoArgs androidEnv;};
    };
}
