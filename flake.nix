{
  description = "Canicode: WireGuard-first coding agent workspace";
  inputs.harbor.url = "git+https://github.com/caniko/harbor.git?ref=feat/canicode-helpers&rev=198818eea03ed3d8817c0534fbc706bdc834ecbd&submodules=1";
  # Pin the Linux desktop runtime independently of Harbor's build toolchain.
  inputs.preview-nixpkgs.url = "github:NixOS/nixpkgs/e713fda5ec9fad59317d86214b1ee646a11896ea";

  outputs = {
    self,
    harbor,
    preview-nixpkgs,
  }: let
    inherit (harbor.inputs) nixpkgs nixpkgs-darwin treefmt-nix git-hooks;
    inherit (harbor.lib) core rust;
    inherit (nixpkgs) lib;
    systems = ["x86_64-linux" "aarch64-linux" "aarch64-darwin" "x86_64-darwin"];
    perSystem = lib.genAttrs systems (system: let
      selectedNixpkgs =
        if system == "x86_64-darwin"
        then nixpkgs-darwin
        else nixpkgs;
      pkgs = import selectedNixpkgs {inherit system;};
      inherit (pkgs.stdenv.hostPlatform) isLinux;
      inherit
        (rust.mkToolchain {
          inherit pkgs;
          toolchainProfile = "stable";
          targets = [];
        })
        craneLib
        rustToolchain
        ;
      cross = rust.mkCross {
        inherit pkgs system;
        macosSdkStorePath = harbor.lib.pins.macosSdk.storePath;
      };
      node = harbor.lib.javascript.node;
      packageJson = ./package.json;
      inherit (import ./nix/node.nix {inherit pkgs node packageJson;}) nodejs pnpm;
      nodeShell = node.mkNodeDevShell {
        inherit pkgs nodejs pnpm packageJson;
        opencodeLsp.enable = false;
      };
      # WebKitGTK 2.54.2+ inserts av1parse to supply vaav1dec's required profile.
      desktopPkgs =
        if isLinux
        then preview-nixpkgs.legacyPackages.${system}
        else pkgs;
      extraTauriLibraries =
        if isLinux
        then [desktopPkgs.at-spi2-atk]
        else [pkgs.openssl];
      # Use the cached plugin build without loading unrelated Rust plugins into WebKit.
      gstDav1d = desktopPkgs.runCommand "gst-plugin-dav1d" {} ''
        install -Dm755 ${desktopPkgs.gst_all_1.gst-plugins-rs}/lib/gstreamer-1.0/libgstdav1d.so -t "$out/lib/gstreamer-1.0"
      '';
      # WebKitGTK aborts its web process without the appsink and autoaudiosink plugins.
      gstPluginPath = lib.optionalString isLinux (lib.makeSearchPathOutput "lib" "lib/gstreamer-1.0" (with desktopPkgs.gst_all_1; [
        gstreamer
        gst-plugins-base
        gst-plugins-good
        gst-plugins-bad
        gst-libav
        gstDav1d
      ]));
      # WebKitGTK cannot draw VA-decoded external OES textures into the device canvas.
      gstDmabufFormats = "NV12";
      nativeLibraries = rust.mkTauriNativeLibraries {
        pkgs = desktopPkgs;
        extraLibraries = extraTauriLibraries;
      };
      rustShell =
        (rust.mkDevShells {
          inherit pkgs craneLib cross;
          packages = [pkgs.pkg-config pkgs.protobuf];
          opencodeLsp.enable = false;
          enableOsxcrossEnv = false;
        }).default;
      androidSdkArgs = {
        platformVersions = ["37"];
        buildToolsVersions = ["37.0.0"];
        ndkVersions = ["27.1.12297006"];
      };
      androidSdk = harbor.lib.android.mkAndroidSdk (androidSdkArgs // {inherit pkgs;});
      # Linux ARM development can use adb; the composed Android build SDK uses x86_64 host tools.
      useAndroidSdk = system == "x86_64-linux";
      androidEnv = lib.optionalAttrs useAndroidSdk {
        ANDROID_HOME = "${androidSdk.androidsdk}/libexec/android-sdk";
        ANDROID_SDK_ROOT = androidEnv.ANDROID_HOME;
      };
      treefmt = treefmt-nix.lib.evalModule pkgs (import ./nix/treefmt.nix {
        harbor-meta.treefmtModules.nix = harbor.treefmtModules.core-nix;
      });
      preCommit =
        (import "${git-hooks}/nix" {
          nixpkgs = selectedNixpkgs;
          inherit system;
          isFlakes = true;
        }).run {
          src = self;
          hooks.treefmt = {
            enable = true;
            package = treefmt.config.build.wrapper;
          };
        };
      extraChecks = import ./nix/checks.nix {
        inherit pkgs core;
        inherit (harbor.inputs) home-manager;
        canicodeModule = self.homeManagerModules.default;
        src = self.outPath;
        packages = {inherit (self.packages.${system}) canicode-native canicode-server;};
      };
    in {
      packages = import ./nix/packages.nix {
        inherit pkgs desktopPkgs system self harbor craneLib cross extraTauriLibraries gstPluginPath gstDmabufFormats androidEnv androidSdk androidSdkArgs nodejs pnpm;
      };
      devShells = {
        default = core.devShell.mkShell {
          inherit pkgs;
          shells = [rustShell nodeShell];
          packages =
            [pkgs.jdk17 desktopPkgs.librsvg pkgs.wireguard-tools]
            ++ lib.optional (lib.meta.availableOn pkgs.stdenv.hostPlatform pkgs.android-tools) pkgs.android-tools
            ++ lib.optional useAndroidSdk androidSdk.androidsdk;
          mkShellArgs = {
            buildInputs = nativeLibraries;
          };
          env =
            androidEnv
            // lib.optionalAttrs isLinux {
              GST_PLUGIN_SYSTEM_PATH_1_0 = gstPluginPath;
              WEBKIT_GST_DMABUF_FORMATS = gstDmabufFormats;
            };
          extraShellHook = ''
            unset NIX_CFLAGS_COMPILE NIX_CFLAGS_COMPILE_FOR_BUILD NIX_LDFLAGS NIX_LDFLAGS_FOR_BUILD
            ${preCommit.shellHook}
          '';
        };
        ci = core.devShell.mkShell {
          inherit pkgs;
          shells = [nodeShell];
          packages = [rustToolchain pkgs.cargo-nextest pkgs.cargo-audit pkgs.git pkgs.jq pkgs.python3 pkgs.librsvg pkgs.oxlint pkgs.typescript treefmt.config.build.wrapper];
        };
      };
      formatter = treefmt.config.build.wrapper;
      checks =
        {
          formatting = treefmt.config.build.check self;
          pre-commit = preCommit;
          upstream-watch =
            pkgs.runCommand "canicode-upstream-watch-tests" {
              nativeBuildInputs = [pkgs.git pkgs.python3];
            } ''
              cp -r ${./scripts/upstream} upstream
              cd upstream
              python -B -m unittest discover
              touch "$out"
            '';
        }
        // extraChecks;
    });
    outputsFor = name: lib.mapAttrs (_: outputs: outputs.${name}) perSystem;
  in {
    packages = outputsFor "packages";
    devShells = outputsFor "devShells";
    formatter = outputsFor "formatter";
    checks = outputsFor "checks";
    nixosModules.default = import ./nix/modules/nixos.nix {inherit self;};
    homeManagerModules.default = import ./nix/modules/home-manager.nix {inherit self;};
  };
}
