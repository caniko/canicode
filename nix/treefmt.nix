{harbor-meta}: _: {
  projectRootFile = "flake.nix";
  imports = [harbor-meta.treefmtModules.nix];
  settings.formatter.alejandra.includes = ["flake.nix" "nix/*.nix" "nix/modules/*.nix"];
}
