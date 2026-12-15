{
  pkgs,
  core,
  src,
  home-manager,
  canicodeModule,
  packages ? {},
  serverEntry ? null,
  ...
}: let
  inherit (pkgs) lib;
  scripts = "${src}/scripts/guardrails";
  node = pkgs.nodejs_24 or pkgs.nodejs;
  check = name: kind: inputs: script:
    core.mkGuardrailCheck {
      inherit pkgs src kind script;
      name = "canicode-${name}";
      nativeBuildInputs = [pkgs.bash] ++ inputs;
    };
  artifactPaths = lib.unique (map toString (lib.filter lib.isDerivation (builtins.attrValues packages)));
  server = packages.canicode-server or null;
  entry =
    if serverEntry != null
    then serverEntry
    else if builtins.pathExists (src + "/apps/server/dist/bin.mjs")
    then "${src}/apps/server/dist/bin.mjs"
    else null;
in
  {
    home-manager-settings = import ./check-settings.nix {inherit pkgs home-manager canicodeModule;};
    banned-endpoints = check "banned-endpoints" "static" (with pkgs; [ripgrep unzip gnutar gzip bzip2 xz zstd]) ''
      bash "${scripts}/check-banned-endpoints.sh" --root "${src}"
      ${lib.optionalString (artifactPaths != []) ''
        bash "${scripts}/check-banned-endpoints.sh" --root "${src}" --artifact -- ${lib.escapeShellArgs artifactPaths}
      ''}
    '';
    mobile-contract = check "mobile-contract" "contract" [node] ''
      node "${scripts}/check-mobile-contract.ts" --root "${src}"
    '';
    piying-features = check "piying-features" "feature" [pkgs.python3] ''
      bash "${scripts}/check-piying-features.sh" --root "${src}"
    '';
    zero-bloat = check "zero-bloat" "static" [pkgs.ripgrep] ''
      bash "${scripts}/check-zero-bloat.sh" --root "${src}"
    '';
  }
  // lib.optionalAttrs (server != null || entry != null) {
    zero-egress = check "zero-egress" "contract" [node pkgs.git] ''
      ${
        if server != null
        then ''
          server=
          for candidate in ${lib.escapeShellArgs (lib.unique [(server.meta.mainProgram or "canicode-server") "canicode" "t3"])}; do
            if [[ -x "${server}/bin/$candidate" ]]; then server="${server}/bin/$candidate"; break; fi
          done
          if [[ -z "$server" ]]; then
            echo 'zero-egress: canicode-server package has no executable CLI' >&2
            exit 1
          fi
          bash "${scripts}/check-zero-egress.sh" --root "${src}" --preload-only --server-cmd "$server"
        ''
        else ''
          bash "${scripts}/check-zero-egress.sh" --root "${src}" --preload-only --server-entry ${lib.escapeShellArg (toString entry)}
        ''
      }
    '';
  }
