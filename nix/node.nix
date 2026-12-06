{
  pkgs,
  system,
  node,
  packageJson,
}: let
  inherit (pkgs) lib;
  isLinux = pkgs.stdenv.hostPlatform.isLinux;
  nodeVersion = (builtins.fromJSON (builtins.readFile packageJson)).engines.node;
  pnpmVersion = node.readPnpmVersion {inherit packageJson;};
  pins =
    {
      x86_64-linux = {
        target = "linux-x64";
        nodeHash = "5c063e46bab0fbc1c17cc445d7ff129cbdcd0471be6ed83b6ab864f8143bc864";
        pnpmHash = "sha512-F6K8e/jWxiuEYJaQtRRUG9ynBSTEHa+t7Lf86MKuOO5UA7WVVMbi+oB8nY6iKW++ncWS2yG6T9faXZGxqNsfoQ==";
      };
      aarch64-linux = {
        target = "linux-arm64";
        nodeHash = "89e1853138db51e8b82d3e98ba9c0d3f2956a28e5e55ea1b7e12d25aae92d5dd";
        pnpmHash = "sha512-7joGShZ44Nk3WpNU+60JoOPjCXlgxhJAq11S2UiVtwCUDgTer1yTPPfxGW8pxaD6046actYLIYDbZNlubHWs0A==";
      };
      x86_64-darwin = {
        target = "darwin-x64";
        nodeHash = "2693310b2820f9350d29524f21344e1c623875bab773457d55b2aceb9670716f";
        pnpmHash = "sha512-vlBfGkruqQRsEHTW43cPwpYd7QlbIJ//cvpAdb3bVXkI8SgTPoXhCnc05m+ZNiPrrEkBsX/t7KHw9aXpkzPm3Q==";
      };
      aarch64-darwin = {
        target = "darwin-arm64";
        nodeHash = "af6202f5370a3a5209e85dc543758dfd9f44c8726626a236730cd603a67a8559";
        pnpmHash = "sha512-tnrdUB8ecJoehuKKqi1YHCBVl61xtJ9XVGcx5EviC6fWO4DeGI8GtXrjvJxDBM3nuVjJeWistgsUp/N142x4sw==";
      };
    }.${
      system
    };
  mkDistribution = {
    pname,
    version,
    src,
    installPhase,
  }:
    pkgs.stdenvNoCC.mkDerivation {
      inherit pname version src installPhase;
      nativeBuildInputs = lib.optional isLinux pkgs.autoPatchelfHook;
      buildInputs = lib.optional isLinux pkgs.stdenv.cc.cc.lib;
      dontStrip = true;
      dontConfigure = true;
      dontBuild = true;
      meta.mainProgram = pname;
      meta.platforms = [system];
    };
  nodejs =
    (mkDistribution {
      pname = "node";
      version = "26.13.1";
      src = pkgs.fetchurl {
        url = "https://nodejs.org/dist/v${nodejs.version}/node-v${nodejs.version}-${pins.target}.tar.xz";
        sha256 = pins.nodeHash;
      };
      installPhase = ''
        runHook preInstall
        mkdir -p "$out"
        cp -r bin include lib share "$out/"
        HOST_PATH="$out/bin:''${HOST_PATH:-}" patchShebangs --host "$out/bin" "$out/lib/node_modules"
        substituteInPlace "$out/lib/node_modules/npm/bin/npm-cli.js" "$out/lib/node_modules/npm/bin/npx-cli.js" \
          --replace-quiet "#!/usr/bin/env node" "#!$out/bin/node"
        runHook postInstall
      '';
    }).overrideAttrs (_: {
      passthru.python = pkgs.python3;
    });
  # pnpm 12 ships a native executable; Harbor's mkPnpmPackage wraps the Node-based pnpm builder.
  pnpm =
    (mkDistribution {
      pname = "pnpm";
      version = "12.14.0";
      src = pkgs.fetchurl {
        url = "https://registry.npmjs.org/@pnpm/exe.${pins.target}/-/exe.${pins.target}-${pnpm.version}.tgz";
        hash = pins.pnpmHash;
      };
      installPhase = ''
        runHook preInstall
        install -Dm755 pnpm "$out/bin/pnpm"
        runHook postInstall
      '';
    }).overrideAttrs (_: {
      passthru.nodejs-slim = nodejs;
    });
in
  assert lib.assertMsg (nodeVersion == nodejs.version) "Update the pinned Node distributions in nix/node.nix to match package.json";
  assert lib.assertMsg (pnpmVersion == pnpm.version) "Update the pinned pnpm distributions in nix/node.nix to match package.json"; {
    inherit nodejs pnpm;
  }
