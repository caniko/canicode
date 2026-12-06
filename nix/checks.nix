{
  pkgs,
  src,
  packages ? {},
  serverEntry ? null,
  ...
}: let
  inherit (pkgs) lib;
  scripts = "${src}/scripts/guardrails";
  node = pkgs.nodejs_24 or pkgs.nodejs;
  shell = pkgs.bash;
  check = name: inputs: script:
    pkgs.runCommand "canicode-${name}" {nativeBuildInputs = [shell] ++ inputs;} ''
      ${script}
      touch "$out"
    '';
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
    banned-endpoints = check "banned-endpoints" (with pkgs; [ripgrep unzip gnutar gzip bzip2 xz zstd]) ''
      bash "${scripts}/check-banned-endpoints.sh" --root "${src}"
      ${lib.optionalString (artifactPaths != []) ''
        bash "${scripts}/check-banned-endpoints.sh" --root "${src}" --artifact -- ${lib.escapeShellArgs artifactPaths}
      ''}
    '';
    mobile-contract = check "mobile-contract" [node] ''
      node "${scripts}/check-mobile-contract.ts" --root "${src}"
    '';
    piying-features = check "piying-features" [pkgs.python3] ''
      bash "${scripts}/check-piying-features.sh" --root "${src}"
    '';
    zero-bloat = check "zero-bloat" [pkgs.ripgrep] ''
      bash "${scripts}/check-zero-bloat.sh" --root "${src}"
    '';
  }
  // lib.optionalAttrs (server != null || entry != null) {
    zero-egress = check "zero-egress" [node pkgs.git] ''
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
