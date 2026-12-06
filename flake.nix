{
  description = "Canicode: WireGuard-first coding agent workspace";
  inputs.harbor.url = "git+https://github.com/caniko/harbor.git?rev=9eff4b99b427fb59ca0937fe53977c6c6a8b17de&submodules=1";

  outputs = {
    self,
    harbor,
  }: let
    inherit (harbor.inputs) nixpkgs nixpkgs-darwin treefmt-nix git-hooks;
    inherit (harbor.lib) core rust;
    inherit (nixpkgs) lib;
    systems = ["x86_64-linux" "aarch64-linux" "aarch64-darwin" "x86_64-darwin"];
    perSystem = lib.genAttrs systems (system: let
      pkgs = import (
        if system == "x86_64-darwin"
        then nixpkgs-darwin
        else nixpkgs
      ) {inherit system;};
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
      inherit (import ./nix/node.nix {inherit pkgs system node packageJson;}) nodejs pnpm;
      nodeShell = node.mkNodeDevShell {
        inherit pkgs nodejs pnpm packageJson;
        opencodeLsp.enable = false;
      };
      nativeLibraries =
        [pkgs.openssl]
        ++ lib.optionals isLinux (with pkgs; [
          glib
          gtk3
          webkitgtk_4_1
          libsoup_3
          libayatana-appindicator
          librsvg
        ]);
      rustShell =
        (rust.mkDevShells {
          inherit pkgs craneLib cross;
          pkgConfigDeps = nativeLibraries;
          packages = [pkgs.protobuf] ++ nativeLibraries;
          opencodeLsp.enable = false;
          enableOsxcrossEnv = false;
        }).default;
      androidSdk = harbor.lib.android.mkAndroidSdk {
        inherit pkgs;
        platformVersions = ["36"];
        buildToolsVersions = ["36.0.0"];
        ndkVersions = ["27.1.12297006"];
      };
      # Linux ARM development can use adb; the composed Android build SDK uses x86_64 host tools.
      useAndroidSdk = system == "x86_64-linux";
      androidEnv = lib.optionalAttrs useAndroidSdk {
        ANDROID_HOME = "${androidSdk.androidsdk}/libexec/android-sdk";
        ANDROID_SDK_ROOT = androidEnv.ANDROID_HOME;
      };
      treefmt = treefmt-nix.lib.evalModule pkgs {
        projectRootFile = "flake.nix";
        programs.alejandra.enable = true;
        settings.formatter.alejandra.includes = ["flake.nix" "nix/*.nix" "nix/modules/*.nix"];
      };
      preCommit = git-hooks.lib.${system}.run {
        src = self;
        hooks.treefmt = {
          enable = true;
          package = treefmt.config.build.wrapper;
        };
      };
      checkModule =
        if builtins.pathExists ./nix/checks.nix
        then import ./nix/checks.nix
        else {};
      checkArgs = {
        inherit pkgs system self lib harbor;
        inherit (self.packages.${system}) canicode-native canicode-server canicode-cli;
      };
      extraChecks =
        if builtins.isFunction checkModule
        then let
          args = builtins.functionArgs checkModule;
        in
          checkModule (
            if args == {}
            then checkArgs
            else builtins.intersectAttrs args checkArgs
          )
        else checkModule;
    in {
      packages = import ./nix/packages.nix {
        inherit pkgs system self harbor craneLib cross nativeLibraries androidEnv nodejs pnpm;
      };
      devShells = {
        default = core.devShell.mkShell {
          inherit pkgs;
          shells = [rustShell nodeShell];
          packages =
            [pkgs.jdk17 pkgs.librsvg pkgs.wireguard-tools]
            ++ lib.optional (lib.meta.availableOn pkgs.stdenv.hostPlatform pkgs.android-tools) pkgs.android-tools
            ++ lib.optional useAndroidSdk androidSdk.androidsdk;
          env = androidEnv;
          extraShellHook = preCommit.shellHook;
        };
        ci = core.devShell.mkShell {
          inherit pkgs;
          shells = [nodeShell harbor.devShells.${system}.ci];
          packages = [rustToolchain pkgs.cargo-nextest pkgs.cargo-audit pkgs.librsvg pkgs.oxlint pkgs.typescript-go treefmt.config.build.wrapper];
        };
      };
      formatter = treefmt.config.build.wrapper;
      checks =
        {
          formatting = treefmt.config.build.check self;
          pre-commit = preCommit;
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
