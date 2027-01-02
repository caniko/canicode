{
  pkgs,
  src,
  products,
  legacy,
}: let
  inherit (pkgs) lib;
  closure = roots: pkgs.closureInfo {rootPaths = builtins.attrValues roots;};
  derivation = drv: builtins.unsafeDiscardOutputDependency drv.drvPath;
  outputs = builtins.attrValues products;
  scan = "${pkgs.python3}/bin/python ${./zero-node.py}";
  indirect = pkgs.writeText "runtime-control" "${pkgs.nodejs}";
  buildOnly = pkgs.runCommand "build-control" {nativeBuildInputs = [indirect];} "touch $out";
  webkit = pkgs.writeText "webkitgtk-runtime-control" "control";
  embedded = pkgs.writeTextFile {
    name = "embedded-runtime-control";
    destination = "/libexec/launch";
    executable = true;
    text = "#!/usr/bin/env node\n";
  };
  # Until the bridge is retired, check the candidate sources and report the full tree separately.
  scope = lib.optionalString (legacy != {}) (lib.escapeShellArgs [
    "crates"
    "vendor"
    "native/canicode-native"
    "apps/mobile-android"
    "packaging/desktop"
    "nix/products.nix"
    ".simit"
    ".github/workflows/canicode-guardrails.yml"
    ".github/workflows/upstream-watch.yml"
    ".github/workflows/release-desktop.yml"
  ]);
in
  {
    zero-node = pkgs.runCommand "canicode-zero-node" {nativeBuildInputs = [pkgs.brotli];} ''
      check_control() {
        local rc=0
        "$@" > control 2>&1 || rc=$?
        if [[ $rc != "$expected" ]] || ! grep -Fq "$reason" control; then
          cat control >&2
          exit 1
        fi
      }
      expected=1
      reason=nodejs check_control ${scan} build ${derivation buildOnly}
      reason=nodejs check_control ${scan} runtime ${closure {inherit indirect;}}/store-paths
      reason=webkitgtk check_control ${scan} runtime ${closure {inherit webkit;}}/store-paths
      reason=libexec/launch check_control ${scan} runtime ${closure {inherit embedded;}}/store-paths
      expected=2 reason=missing-paths check_control ${scan} runtime missing-paths
      mkdir -p test/{.github,.simit,packaging}
      for path in crates/canicode-web/static/bootstrap.js native/kde-snap-shot/src/{activate,feedbackGeometry}.js; do
        install -Dm644 "${src}/$path" "test/$path"
      done
      ${scan} source test
      for path in .github/control.ts .simit/control.cjs packaging/control.mts; do
        touch "test/$path"
        reason="$path" check_control ${scan} source test
        rm "test/$path"
      done
      printf 'Command::new(root.join("%s"));\n' node_modules/.bin/vp > test/launcher.rs
      reason=launcher.rs:1 check_control ${scan} source test
      ${scan} source ${src} ${scope}
      ${scan} build ${lib.escapeShellArgs (map derivation outputs)}
      ${scan} artifact ${lib.escapeShellArgs outputs}
      ${scan} runtime ${closure products}/store-paths
      cp ${closure products}/store-paths "$out"
    '';
  }
  // lib.optionalAttrs (legacy != {}) {
    zero-node-legacy = pkgs.runCommand "canicode-zero-node-legacy-report" {} ''
      report() {
        local rc=0
        "$@" >> "$out" || rc=$?
        test "$rc" -le 1
      }
      report ${scan} source ${src}
      report ${scan} runtime ${closure legacy}/store-paths
      wc -l "$out"
    '';
  }
