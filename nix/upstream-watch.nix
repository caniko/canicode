{
  lib,
  runCommandLocal,
  makeWrapper,
  python3,
  git,
  gh,
  toolbelt ? null,
  environment ? {},
}:
runCommandLocal "canicode-upstream-watch" {
  nativeBuildInputs = [makeWrapper];
  meta.mainProgram = "canicode-upstream-watch";
} ''
  install -Dm644 -t "$out/libexec" ${../scripts/upstream}/{canicode-upstream-watch,canicode_integrate,review}.py
  makeWrapper ${lib.getExe python3} "$out/bin/canicode-upstream-watch" \
    --add-flags "$out/libexec/canicode-upstream-watch.py" \
    --prefix PATH : ${lib.makeBinPath ([gh git] ++ lib.optional (toolbelt != null) toolbelt)} \
    ${lib.concatStringsSep " " (lib.mapAttrsToList (key: value: let
    flag =
      if lib.hasPrefix "CANICODE_" key
      then "--set"
      else "--set-default";
  in "${flag} ${lib.escapeShellArg key} ${lib.escapeShellArg value}")
  environment)}
  makeWrapper ${lib.getExe python3} "$out/bin/canicode-upstream-review" \
    --add-flags "$out/libexec/review.py"
''
