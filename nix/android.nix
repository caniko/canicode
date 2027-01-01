{
  pkgs,
  rust,
  cargoArgs,
  androidEnv,
}: let
  inherit (pkgs) lib jdk21;
  gradle = pkgs.gradle_9.override {java = jdk21;};
  gradleFlags = [
    "-Pandroid.aapt2FromMavenOverride=${androidEnv.ANDROID_HOME}/build-tools/37.0.0/aapt2"
    "--max-workers=2"
  ];
  ndk = "${androidEnv.ANDROID_HOME}/ndk/27.1.12297006";
  toolchain = "${ndk}/toolchains/llvm/prebuilt/linux-x86_64/bin";
  targets = {
    aarch64-linux-android = "arm64-v8a";
    x86_64-linux-android = "x86_64";
  };
  inherit
    (rust.mkToolchain {
      inherit pkgs;
      toolchainProfile = "stable";
      targets = builtins.attrNames targets;
    })
    craneLib
    ;
  jni = pkgs.symlinkJoin {
    name = "canicode-jni";
    paths = lib.mapAttrsToList (target: abi: let
      arch = builtins.replaceStrings ["-"] ["_"] target;
      clang = "${toolchain}/${target}24-clang";
    in
      craneLib.buildPackage (cargoArgs
        // {
          pname = "canicode-mobile-ffi-${abi}";
          cargoExtraArgs = "--locked -p canicode-mobile-ffi --lib --target ${target}";
          "CC_${arch}" = clang;
          "AR_${arch}" = "${toolchain}/llvm-ar";
          "CARGO_TARGET_${lib.toUpper arch}_LINKER" = clang;
          "CARGO_TARGET_${lib.toUpper arch}_RUSTFLAGS" = "-C link-arg=-Wl,-z,max-page-size=16384";
          dontStrip = true;
          installPhaseCommand = ''
            install -Dm755 "''${CARGO_TARGET_DIR:-target}/${target}/release/libcanicode_mobile_ffi.so" \
              "$out/${abi}/libcanicode_mobile_ffi.so"
          '';
        }))
    targets;
  };
in
  pkgs.stdenvNoCC.mkDerivation (finalAttrs:
    androidEnv
    // {
      pname = "canicode-android-apk";
      version = "2.6.0";
      src = ../apps/mobile-android;
      postPatch = ''
        mkdir -p app/src/main/assets/notices
        cp -R ${../assets/notices}/. app/src/main/assets/notices/
      '';
      nativeBuildInputs = [jdk21 gradle pkgs.unzip];
      JAVA_HOME = jdk21.home;
      ANDROID_NDK_HOME = ndk;
      mitmCache = gradle.fetchDeps {
        pkg = finalAttrs.finalPackage;
        data = ./android-gradle-mitm-deps.json;
      };
      gradleFlags = gradleFlags ++ ["-PcanicodeJniLibsDir=${jni}"];
      gradleBuildTask = ":app:assembleRelease :app:verifyNoForbiddenDependencies :app:verifyApkNativeLibs";
      passthru.updateScript = import ./update-android-deps.nix {
        inherit gradle gradleFlags;
        pkg = finalAttrs.finalPackage;
      };
      installPhase = ''
        runHook preInstall
        install -Dm644 app/build/outputs/apk/release/app-release-unsigned.apk "$out/canicode-android-unsigned.apk"
        for notice in Ghostty-LICENSE Ghostty-VERSION THIRD_PARTY_NOTICES.md; do
          unzip -p "$out/canicode-android-unsigned.apk" "assets/notices/$notice" | cmp - "${../assets/notices}/$notice"
        done
        runHook postInstall
      '';
    })
