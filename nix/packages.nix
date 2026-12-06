{
  pkgs,
  system,
  self,
  harbor,
  craneLib,
  cross,
  nativeLibraries,
  androidEnv,
  nodejs,
  pnpm,
}: let
  inherit (pkgs) lib;
  inherit (harbor.lib) rust;
  inherit (pkgs.stdenv.hostPlatform) isLinux;
  root = ../.;
  exists = file: builtins.pathExists (root + "/${file}");
  readJson = file: builtins.fromJSON (builtins.readFile (root + "/${file}"));
  serverManifest = readJson "apps/server/package.json";
  cliManifest =
    if exists "packages/cli/package.json"
    then readJson "packages/cli/package.json"
    else serverManifest;
  version = cliManifest.version;
  unavailable = name: mainProgram: reason:
    pkgs.runCommand "${name}-${version}-unavailable" {
      inherit version;
      meta = {inherit mainProgram;};
    } ''
      echo ${lib.escapeShellArg "${name}: ${reason}"} >&2
      exit 1
    '';

  hasWorkspace = exists "Cargo.toml" && exists "Cargo.lock";
  hasNative = hasWorkspace && exists "native/canicode-native/Cargo.toml";
  hasDesktop = hasWorkspace && exists "apps/desktop/src-tauri/Cargo.toml";
  src = lib.cleanSourceWith {
    src = self.outPath;
    filter = path: _: let
      name = baseNameOf path;
    in
      !(builtins.elem name [".git" ".repos" ".work" ".direnv" "node_modules" "result" "target"]);
  };
  cargoArgs = {
    inherit src version;
    strictDeps = true;
    doCheck = false;
    nativeBuildInputs = [pkgs.cmake pkgs.pkg-config pkgs.protobuf];
  };
  isWindowsBuilder = system == "x86_64-linux";
  buildNative =
    if !hasNative
    then
      lib.genAttrs
      (["canicode-native"] ++ lib.optionals isWindowsBuilder ["canicode-native-windows" "canicode-native-windows-aarch64"])
      (name: unavailable name "canicode-native" "the root Cargo workspace and native/canicode-native/Cargo.toml are required")
    else let
      windowsToolchain = rust.mkToolchain {
        inherit pkgs;
        toolchainProfile = "stable";
        targets = ["x86_64-pc-windows-gnu"];
      };
    in
      rust.mkCrossPackages {
        inherit pkgs cross;
        craneLib =
          if isWindowsBuilder
          then windowsToolchain.craneLib
          else craneLib;
        pname = "canicode-native";
        targets = ["native"] ++ lib.optionals isWindowsBuilder ["windows" "windows-aarch64"];
        toolchainArgs.toolchainProfile = "stable";
        commonArgs =
          cargoArgs
          // {
            cargoExtraArgs = "--locked --package canicode-native --bin canicode-native";
            meta.mainProgram = "canicode-native";
            buildInputs = [pkgs.openssl];
            installPhaseCommand = ''
              targetDir="''${CARGO_TARGET_DIR:-target}/''${CARGO_BUILD_TARGET:+$CARGO_BUILD_TARGET/}release"
              install -Dm755 "$targetDir/canicode-native" "$out/bin/canicode-native"
            '';
          };
        targetArgs = lib.genAttrs ["windows" "windows-aarch64"] (target: {
          buildInputs = [
            (
              if target == "windows"
              then cross.mingwOpenssl
              else cross.windowsAarch64.pkgsCross.openssl
            )
          ];
          installPhaseCommand = ''
            install -Dm755 "''${CARGO_TARGET_DIR:-target}/$CARGO_BUILD_TARGET/release/canicode-native.exe" "$out/bin/canicode-native.exe"
          '';
        });
      };
  inherit (buildNative) canicode-native;

  # The hash binds the completed workspace lockfile, not the pre-integration upstream lockfile.
  pnpmHashes =
    if exists "nix/pnpm-deps.json"
    then readJson "nix/pnpm-deps.json"
    else {};
  pnpmBuilderPkgs =
    if system == "x86_64-darwin"
    then import harbor.inputs.nixpkgs {inherit system;}
    else pkgs;
  pnpmDeps = pnpmBuilderPkgs.fetchPnpmDeps {
    inherit src pnpm;
    pname = "canicode";
    hash = pnpmHashes.${system} or "";
    fetcherVersion = 4;
  };
  nodeArgs = {
    inherit src pnpmDeps version;
    strictDeps = true;
    nativeBuildInputs = [nodejs pnpm pnpmBuilderPkgs.pnpmConfigHook pkgs.git pkgs.python3];
    APP_VERSION = version;
  };
  webBuild = ''pnpm exec vp run --filter './apps/web' build'';
  canicode-server =
    if !(serverManifest.bin ? canicode)
    then unavailable "canicode-server" "canicode" "apps/server/package.json must expose the canicode executable"
    else
      pkgs.stdenv.mkDerivation (nodeArgs
        // {
          pname = "canicode-server";
          nativeBuildInputs = nodeArgs.nativeBuildInputs ++ [pkgs.makeWrapper];
          buildPhase = ''
            runHook preBuild
            pnpm exec vp run --filter './apps/server' build:bundle
            pnpm --filter './apps/server' deploy --legacy --offline --prod "$TMPDIR/runtime"
            runHook postBuild
          '';
          installPhase = ''
            runHook preInstall
            mkdir -p "$out/libexec/canicode"
            cp -r "$TMPDIR/runtime/." "$out/libexec/canicode/"
            makeWrapper ${lib.getExe nodejs} "$out/bin/canicode" \
              --add-flags "$out/libexec/canicode/${serverManifest.bin.canicode}" \
              --prefix PATH : ${lib.makeBinPath [pkgs.git nodejs]} \
              ${lib.optionalString hasNative "--set-default CANICODE_NATIVE_BIN ${lib.getExe canicode-native}"} --set-default DO_NOT_TRACK 1
            ln -s canicode "$out/bin/c2"
            runHook postInstall
          '';
          meta.mainProgram = "canicode";
          meta.platforms = [system];
        });
  # The npm launcher downloads a release; Nix installs the corresponding runtime directly.
  canicode-cli = pkgs.symlinkJoin {
    name = "canicode-cli-${version}";
    paths = [canicode-server];
    inherit version;
    meta.mainProgram = "canicode";
    meta.platforms = [system];
  };
  canicode-desktop =
    if !hasDesktop
    then unavailable "canicode-desktop" "canicode-desktop" "the root Cargo workspace and apps/desktop/src-tauri/Cargo.toml are required"
    else let
      args =
        cargoArgs
        // {
          pname = "canicode-desktop";
          cargoExtraArgs = "--locked --package canicode-desktop";
          buildInputs = nativeLibraries;
        };
    in
      craneLib.buildPackage (args
        // {
          cargoArtifacts = craneLib.buildDepsOnly args;
          cargoExtraArgs = args.cargoExtraArgs + " --features custom-protocol";
          APP_VERSION = version;
          inherit pnpmDeps;
          nativeBuildInputs = args.nativeBuildInputs ++ nodeArgs.nativeBuildInputs ++ [pkgs.makeWrapper] ++ lib.optional isLinux pkgs.wrapGAppsHook3;
          preBuild = webBuild;
          postInstall = ''
            wrapProgram "$out/bin/canicode-desktop" \
              --set-default CANICODE_SERVER_BIN ${lib.getExe canicode-server}
          '';
          meta.mainProgram = "canicode-desktop";
        });
  hasAndroidDeps = androidEnv != {} && exists "nix/android-gradle-deps.json";
  canicode-android-apk =
    if !hasAndroidDeps
    then unavailable "canicode-android-apk" "canicode-android-apk" "an x86_64 Linux Android SDK and a pinned offline Gradle dependency cache (nix/android-gradle-deps.json) are required"
    else let
      gradleCache = pkgs.fetchurl (readJson "nix/android-gradle-deps.json");
    in
      pkgs.stdenvNoCC.mkDerivation (nodeArgs
        // androidEnv
        // {
          pname = "canicode-android-apk";
          meta.platforms = [system];
          nativeBuildInputs = nodeArgs.nativeBuildInputs ++ [pkgs.jdk17 pkgs.unzip];
          buildPhase = ''
            runHook preBuild
            export GRADLE_USER_HOME="$TMPDIR/gradle"
            mkdir -p "$GRADLE_USER_HOME"
            tar xf ${gradleCache} -C "$GRADLE_USER_HOME"
            cd apps/mobile
            EXPO_NO_GIT_STATUS=1 pnpm exec expo prebuild --no-install --platform android
            cd android
            ./gradlew --no-daemon --offline :app:assembleRelease
            runHook postBuild
          '';
          installPhase = ''
            runHook preInstall
            install -Dm644 app/build/outputs/apk/release/app-release.apk "$out/canicode.apk"
            runHook postInstall
          '';
        });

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
        windows-x64 = nativeArchive "x86_64-windows" "zip" buildNative.canicode-native-windows;
        windows-arm64 = nativeArchive "aarch64-windows" "zip" buildNative.canicode-native-windows-aarch64;
      };
  };
in
  buildNative
  // {
    inherit canicode-server canicode-cli canicode-desktop canicode-android-apk release-bundle;
    pnpm-deps = pnpmDeps;
    default = canicode-cli;
  }
