{
  pkgs,
  node,
  packageJson,
}: let
  inherit (pkgs) lib;
  nodeVersion = (builtins.fromJSON (builtins.readFile packageJson)).engines.node;
  pnpmVersion = node.readPnpmVersion {inherit packageJson;};
  nodejs = (node.mkNodeBinary {
    inherit pkgs;
    version = "26.13.1";
    hashes = {
      x86_64-linux = "sha256-XAY+Rrqw+8HBfMRF1/8SnL3NBHG+btg7arhk+BQ7yGQ=";
      aarch64-linux = "sha256-ieGFMTjbUei4LT6YupwNPylWoo5eVeobfhLSWq6S1d0=";
      x86_64-darwin = "sha256-JpMxCygg+TUNKVJPITROHGI4dbq3c0V9VbKs65ZwcW8=";
      aarch64-darwin = "sha256-r2IC9TcKOlIJ6F3FQ3WN/Z9EyHJmJqI2cwzWA6Z6hVk=";
    };
  }).overrideAttrs (_: {dontStrip = true;});
  pnpm = (node.mkPnpmExePackage {
    inherit pkgs nodejs;
    version = "12.14.0";
    hashes = {
      x86_64-linux = "sha512-F6K8e/jWxiuEYJaQtRRUG9ynBSTEHa+t7Lf86MKuOO5UA7WVVMbi+oB8nY6iKW++ncWS2yG6T9faXZGxqNsfoQ==";
      aarch64-linux = "sha512-7joGShZ44Nk3WpNU+60JoOPjCXlgxhJAq11S2UiVtwCUDgTer1yTPPfxGW8pxaD6046actYLIYDbZNlubHWs0A==";
      x86_64-darwin = "sha512-vlBfGkruqQRsEHTW43cPwpYd7QlbIJ//cvpAdb3bVXkI8SgTPoXhCnc05m+ZNiPrrEkBsX/t7KHw9aXpkzPm3Q==";
      aarch64-darwin = "sha512-tnrdUB8ecJoehuKKqi1YHCBVl61xtJ9XVGcx5EviC6fWO4DeGI8GtXrjvJxDBM3nuVjJeWistgsUp/N142x4sw==";
    };
  }).overrideAttrs (_: {dontStrip = true;});
in
  assert lib.assertMsg (nodeVersion == nodejs.version) "Update the pinned Node distributions in nix/node.nix to match package.json";
  assert lib.assertMsg (pnpmVersion == pnpm.version) "Update the pinned pnpm distributions in nix/node.nix to match package.json"; {
    inherit nodejs pnpm;
  }
