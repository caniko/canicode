{
  pkgs,
  desktopPkgs,
  system,
  self,
  harbor,
  craneLib,
  extraTauriLibraries,
  gstPluginPath,
  gstDmabufFormats,
  androidEnv,
  androidSdk,
  androidSdkArgs,
  nodejs,
  pnpm,
}: let
  inherit (pkgs) lib;
  inherit (harbor.lib) android rust;
  inherit (harbor.lib.javascript) node;
  inherit (pkgs.stdenv.hostPlatform) isLinux;
  xdgWrapperArgs = lib.optionalString isLinux "--suffix PATH : ${lib.makeBinPath [pkgs.xdg-utils]}";
  root = ../.;
  product = import ./products.nix {
    inherit pkgs craneLib rust androidEnv version;
    desktopCraneLib = craneLib.overrideToolchain (harbor.inputs.rust-overlay.lib.mkRustBin {} pkgs).stable."1.100.1".minimal;
  };
  inherit (product) products cargoArgs;
  readJson = file: builtins.fromJSON (builtins.readFile (root + "/${file}"));
  serverManifest = readJson "apps/server/package.json";
  version = lib.removeSuffix "\n" (builtins.readFile ../VERSION);
  unavailable = name: mainProgram: reason:
    pkgs.runCommand "${name}-${version}-unavailable" {
      inherit version;
      meta = {inherit mainProgram;};
    } ''
      echo ${lib.escapeShellArg "${name}: ${reason}"} >&2
      exit 1
    '';
  src = lib.cleanSourceWith {
    src = self.outPath;
    filter = path: _: let
      name = baseNameOf path;
    in
      !(builtins.elem name [".git" ".repos" ".work" ".direnv" "node_modules" "result" "target"]);
  };
  # Keep the bridge as the ordinary install until both fleet trials qualify its replacement.
  bridgeCargoArgs = {
    inherit src version;
    strictDeps = true;
    doCheck = false;
    nativeBuildInputs = [pkgs.cmake pkgs.protobuf];
  };
  isWindowsBuilder = system == "x86_64-linux";
  windowsTargets = lib.optionals isWindowsBuilder ["windows" "windows-aarch64"];
  bridgeNative = rust.mkCrossPackages {
    inherit pkgs;
    cross = rust.mkCross {
      inherit pkgs system;
      macosSdkStorePath = harbor.lib.pins.macosSdk.storePath;
    };
    craneLib =
      if isWindowsBuilder
      then
        (rust.mkToolchain {
          inherit pkgs;
          toolchainProfile = "stable";
          targets = ["x86_64-pc-windows-gnu"];
        }).craneLib
      else craneLib;
    pname = "canicode-native";
    targets = ["native"] ++ windowsTargets;
    toolchainArgs.toolchainProfile = "stable";
    commonArgs =
      bridgeCargoArgs
      // {
        nativeBuildInputs = bridgeCargoArgs.nativeBuildInputs ++ [pkgs.pkg-config];
        cargoExtraArgs = "--locked --package canicode-native --bin canicode-native --features policy-openai,wire-guard";
        meta.mainProgram = "canicode-native";
        installPhaseCommand = ''
          targetDir="''${CARGO_TARGET_DIR:-target}/''${CARGO_BUILD_TARGET:+$CARGO_BUILD_TARGET/}release"
          install -Dm755 "$targetDir/canicode-native" "$out/bin/canicode-native"
        '';
      };
    targetArgs = lib.genAttrs windowsTargets (_: {
      installPhaseCommand = ''
        install -Dm755 "''${CARGO_TARGET_DIR:-target}/$CARGO_BUILD_TARGET/release/canicode-native.exe" "$out/bin/canicode-native.exe"
      '';
    });
  };
  inherit (bridgeNative) canicode-native;
  nativeArchive = tag: format: package:
    rust.mkReleaseArchive {
      inherit pkgs version format package;
      pname = "canicode-native";
      name = "canicode-native-${version}-${tag}.${format}";
      entries.${
        if format == "zip"
        then "canicode-native.exe"
        else "canicode-native"
      } = {
        source =
          if format == "zip"
          then "bin/canicode-native.exe"
          else "bin/canicode-native";
        mode = "0755";
      };
    };
  release-bundle = rust.mkReleaseBundle {
    inherit pkgs version;
    pname = "canicode";
    artifacts =
      {native = nativeArchive system "tar.gz" canicode-native;}
      // lib.optionalAttrs isWindowsBuilder {
        windows-x64 = nativeArchive "x86_64-windows" "zip" bridgeNative.canicode-native-windows;
        windows-arm64 = nativeArchive "aarch64-windows" "zip" bridgeNative.canicode-native-windows-aarch64;
      };
  };
  pnpmDeps = node.mkPnpmDeps {
    inherit pkgs src pnpm;
    pname = "canicode";
    hashesFile = ./pnpm-deps.json;
    fetcherVersion = 4;
  };
  nodeBuildInputs = [pnpm pkgs.pnpmConfigHook pkgs.git pkgs.python3];
  nodeArgs = {
    inherit src pnpmDeps version;
    strictDeps = true;
    nativeBuildInputs = [nodejs] ++ nodeBuildInputs;
    APP_VERSION = version;
  };
  webBuild = ''pnpm exec vp run --filter './apps/web' build'';
  legacy-web = pkgs.stdenv.mkDerivation (nodeArgs
    // {
      pname = "canicode-web";
      buildPhase = ''
        runHook preBuild
        ${webBuild}
        runHook postBuild
      '';
      installPhase = ''
        runHook preInstall
        test -s apps/web/dist/index.html
        cp -r apps/web/dist "$out"
        runHook postInstall
      '';
    });
  mkServer = {fragpipe ? null}:
    pkgs.stdenv.mkDerivation (nodeArgs
      // {
        pname = "canicode-server";
        nativeBuildInputs = nodeArgs.nativeBuildInputs ++ [pkgs.makeWrapper];
        buildPhase = ''
          runHook preBuild
          ${webBuild}
          pnpm exec vp run --filter './apps/server' build:bundle
          mkdir -p apps/server/dist/client
          cp -r apps/web/dist/. apps/server/dist/client/
          pnpm --filter './apps/server' --config.minimum-release-age=0 --config.trust-policy=off deploy --offline --prod "$TMPDIR/runtime"
          test -f "$TMPDIR/runtime/dist/client/index.html"
          runHook postBuild
        '';
        installPhase = ''
          runHook preInstall
          mkdir -p "$out/libexec/canicode"
          cp -r "$TMPDIR/runtime/." "$out/libexec/canicode/"
          makeWrapper ${lib.getExe nodejs} "$out/bin/canicode" \
            --add-flags "$out/libexec/canicode/${serverManifest.bin.canicode}" \
            --prefix PATH : ${lib.makeBinPath [pkgs.git nodejs]} ${xdgWrapperArgs} \
            --suffix PATH : ${lib.makeBinPath [pkgs.curl pkgs.openssh]} \
            ${lib.optionalString (isLinux && fragpipe != null) "--set CANICODE_FRAGPIPE_BIN ${lib.getExe' fragpipe "fragpipe"}"} \
            --set-default CANICODE_NATIVE_BIN ${lib.getExe canicode-native} --set-default DO_NOT_TRACK 1
          ln -s canicode "$out/bin/c2"
          test -f "$out/libexec/canicode/dist/inventory-revision.mjs"
          makeWrapper ${lib.getExe nodejs} "$out/bin/canicode-inventory" \
            --add-flags "$out/libexec/canicode/dist/inventory-revision.mjs"
          runHook postInstall
        '';
        meta.mainProgram = "canicode";
        meta.platforms = [system];
      });
  legacy-server = lib.makeOverridable mkServer {};
  legacy-desktop =
    (rust.mkTauriPackage {
      pkgs = desktopPkgs;
      inherit craneLib version src;
      pname = "canicode-desktop";
      cargoExtraArgs = "--locked --package canicode-desktop --features custom-protocol";
      commonArgs = bridgeCargoArgs;
      nativeBuildInputs = lib.optional (!isLinux) pkgs.pkg-config;
      extraLibraries = extraTauriLibraries;
      preBuild = webBuild;
      extraArgs = {
        inherit (nodeArgs) APP_VERSION pnpmDeps;
        desktopItems = lib.optionals isLinux [
          (import ./desktop-item.nix {
            inherit pkgs;
            executable = "canicode-desktop";
          })
        ];
        postInstall =
          ''
            wrapProgram "$out/bin/canicode-desktop" \
              --set-default CANICODE_SERVER_BIN ${lib.getExe legacy-server} ${xdgWrapperArgs} \
              ${lib.optionalString isLinux "--set-default CANICODE_PREVIEW_BROWSER_BIN ${lib.getExe desktopPkgs.ungoogled-chromium}"} \
              ${lib.optionalString isLinux "--set-default WEBKIT_GST_DMABUF_FORMATS ${gstDmabufFormats}"} \
              ${lib.optionalString isLinux "--prefix GST_PLUGIN_SYSTEM_PATH_1_0 : ${gstPluginPath}"}
          ''
          + lib.optionalString isLinux ''
            for size in 32 128 256 512; do
              install -Dm644 "apps/desktop/src-tauri/icons/''${size}x$size.png" \
                "$out/share/icons/hicolor/''${size}x$size/apps/canicode-desktop.png"
            done
          '';
        meta.mainProgram = "canicode-desktop";
      };
    }).overrideAttrs (old: {
      nativeBuildInputs = old.nativeBuildInputs ++ nodeArgs.nativeBuildInputs ++ [pkgs.makeWrapper] ++ lib.optional isLinux pkgs.copyDesktopItems;
    });
  legacy-cli = pkgs.symlinkJoin {
    name = "canicode-cli-${version}";
    paths = [legacy-server];
    inherit version;
    meta.mainProgram = "canicode";
  };
  # The native Android lock covers Compose, not the bridge's Expo dependencies.
  gradleDepsFile = root + "/nix/android-gradle-mitm-deps.json";
  legacy-apk =
    if androidEnv == {} || !builtins.pathExists gradleDepsFile
    then unavailable "canicode-android-apk" "canicode-android-apk" "an x86_64 Linux Android SDK and a pinned nixpkgs Gradle MITM lockfile (nix/android-gradle-mitm-deps.json with \"!version\": 1) are required"
    else
      android.mkExpoAndroidApk (androidSdkArgs
        // {
          inherit pkgs version src androidSdk gradleDepsFile nodejs;
          pname = "canicode-android-apk";
          androidDir = "apps/mobile/android";
          gradleTask = ":app:assembleRelease";
          apkFileName = "canicode.apk";
          extraNativeBuildInputs = nodeBuildInputs ++ [pkgs.unzip];
          extraEnv = {
            inherit (nodeArgs) APP_VERSION;
            pnpmDeps = "${pnpmDeps}";
          };
          preBuild = ''
            (
              cd apps/mobile
              EXPO_NO_GIT_STATUS=1 pnpm exec expo prebuild --no-install --platform android
            )
          '';
        });
  legacy-watch = pkgs.callPackage ./upstream-watch.nix {inherit nodejs nodeArgs;};
  legacy = {
    legacy-canicode-server = legacy-server;
    legacy-canicode-desktop = legacy-desktop;
  };
in {
  inherit products cargoArgs legacy;
  packages =
    lib.mapAttrs' (name: drv: lib.nameValuePair "candidate-${name}" drv) products
    // legacy
    // {
      inherit canicode-native release-bundle;
      canicode-web = legacy-web;
      canicode-upstream-watch = legacy-watch;
      canicode-android-apk = legacy-apk;
      pnpm-deps = pnpmDeps;
      canicode-server = legacy-server;
      canicode-desktop = legacy-desktop;
      canicode-cli = legacy-cli;
      default = legacy-cli;
    }
    // lib.optionalAttrs (androidEnv != {}) {
      candidate-update-android-deps = pkgs.writeShellScriptBin "update-android-deps" ''
        exec ${products.canicode-android-apk.updateScript} "$@"
      '';
    };
}
