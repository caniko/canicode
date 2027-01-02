{
  description = "Canicode: WireGuard-first coding agent workspace";
  # GPUI 0.3 uses str::trim_prefix, stable since Rust 1.100.
  inputs.harbor.inputs.rust-overlay.url = "github:oxalica/rust-overlay/7fa794cf6ea35b7d64455be9972fdd967d5748d5";
  inputs.harbor.url = "git+https://github.com/caniko/harbor.git?ref=feat/harbor-monorepo-components&rev=55cb6193437399261944f10afdc0f6f28284b003&submodules=1";
  # The mobile Harbor release lacks Canicode's guardrail, Node, Tauri and
  # Expo helpers. Keep their previous gitlinks as sources, not extra flakes.
  inputs.harbor-meta = {
    url = "github:caniko/harbor-meta/c3a9059165c0c54041a191c76cd69f6ba4a7a5b2";
    flake = false;
  };
  inputs.harbor-js = {
    url = "github:caniko/harbor-js/a61e1f3c51c266a76bd6b143eb6c88bf5cf4fa29";
    flake = false;
  };
  inputs.harbor-rs = {
    url = "github:caniko/harbor-rs/8bc6651265b2490b2889d2fbcc450160424afb4b";
    flake = false;
  };
  inputs.harbor-android = {
    url = "github:caniko/harbor-android/fe7cc6268c66df0d34b0f6b8f1c013097aa5368f";
    flake = false;
  };
  # Pin the Linux desktop runtime independently of Harbor's build toolchain.
  inputs.preview-nixpkgs.url = "github:NixOS/nixpkgs/e713fda5ec9fad59317d86214b1ee646a11896ea";

  outputs = {
    self,
    harbor,
    harbor-meta,
    harbor-js,
    harbor-rs,
    harbor-android,
    preview-nixpkgs,
  }: let
    inherit (harbor.inputs) nixpkgs treefmt-nix git-hooks;
    inherit (nixpkgs) lib;
    core =
      harbor.lib.core
      // {
        mkGuardrailCheck = import "${harbor-meta}/lib/guardrail-check.nix" {inherit lib;};
      };
    node = import "${harbor-js}/lib/node.nix" {
      inherit lib;
      metaDevShell = core.devShell;
    };
    android = import "${harbor-android}/lib" {harbor-meta = core;};
    rust =
      harbor.lib.rust
      // {
        inherit
          (import "${harbor-rs}/lib" {
            inherit (harbor.inputs) crane osxcross;
            harbor-meta = core;
          })
          mkTauriNativeLibraries
          mkTauriPackage
          mkReleaseArchive
          mkReleaseBundle
          ;
      };
    systems = ["x86_64-linux" "aarch64-linux" "aarch64-darwin"];
    perSystem = lib.genAttrs systems (system: let
      pkgs = import nixpkgs {inherit system;};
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
      androidSdk = android.mkAndroidSdk (androidSdkArgs // {inherit pkgs;});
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
          inherit nixpkgs;
          inherit system;
          isFlakes = true;
        }).run {
          src = self;
          hooks.treefmt = {
            enable = true;
            package = treefmt.config.build.wrapper;
          };
        };
      wiring = import ./nix/packages.nix {
        inherit pkgs desktopPkgs system self craneLib extraTauriLibraries gstPluginPath gstDmabufFormats androidEnv androidSdk androidSdkArgs nodejs pnpm;
        harbor =
          harbor
          // {
            lib =
              harbor.lib
              // {
                inherit android rust;
                javascript = {inherit node;};
              };
          };
      };
      extraChecks = import ./nix/checks.nix {
        inherit pkgs core craneLib;
        inherit (wiring) cargoArgs products legacy;
        inherit (harbor.inputs) home-manager;
        canicodeModule = self.homeManagerModules.default;
        src = self.outPath;
      };
    in {
      inherit (wiring) packages;
      devShells = {
        default = core.devShell.mkShell {
          inherit pkgs;
          shells = [rustShell nodeShell];
          packages =
            [pkgs.jdk21 desktopPkgs.librsvg pkgs.wireguard-tools]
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
          upstream-watch = self.packages.${system}.canicode-upstream-watch;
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
    nixosModules.inventory-revision = import ./nix/modules/inventory-revision.nix {inherit self;};
    homeManagerModules.default = import ./nix/modules/home-manager.nix {inherit self;};
  };
}
