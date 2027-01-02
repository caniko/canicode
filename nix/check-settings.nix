{
  pkgs,
  home-manager,
  canicodeModule,
}: let
  inherit (pkgs) lib;
  inherit (pkgs.stdenv.hostPlatform) isLinux;
  evaluate = canicode:
    (home-manager.lib.homeManagerConfiguration {
      inherit pkgs;
      modules = [
        canicodeModule
        {
          home = {
            username = "test";
            homeDirectory = "/home/test";
            stateVersion = "26.05";
          };
          programs.canicode = {enable = true;} // canicode;
        }
      ];
    }).config;
  night = {
    name = "Night";
    appearance = "dark";
    canvas = "#111";
    accent = "#adf";
  };
  stale = {
    githubStarPromptDismissed = true;
    effortDisplay = "bars";
    htmlPreviewWidth = "full";
    showSkillsInSlashMenu = false;
    confirmThreadUnpin = false;
    confirmThreadArchive = false;
    threadDetailsUsageEnabled = true;
    voiceMicrophone = "old-device";
    pullRequestMergeMethodOverrides.demo = "merge";
  };
  declared = {
    homeDir = "/home/test/profile";
    service.enable = isLinux;
    installDesktop = true;
    settings = {
      defaultTheme = "night";
      projectAutoPullOverrides.demo = false;
      pullRequestMergeMethod = "squash";
      idleCompaction = "onReturn";
    };
    clientSettings = {
      wordWrap = true;
      fontSizeCode = 14;
      confirmQuit = "hold";
      threadDetailsItems.usage = false;
      voiceMicrophones = [{kind = "default";}];
    };
    keybindings = [];
    themes = {inherit night;};
  };
  home = evaluate declared;
  activate = cfg: let
    inherit (cfg.programs.canicode) homeDir;
    base =
      if homeDir == null
      then "/home/test/.canicode-v2"
      else homeDir;
  in
    lib.replaceStrings [base] ["$base"] cfg.home.activation.canicodeSettings.data;
  updated = evaluate (declared // {themes.night = night // {accent = "#ff8800";};});
  private = evaluate {
    settingsFile = "/home/test/private.json";
    settings.defaultTheme = "night";
    themes = {inherit night;};
  };
  rejected = themes: !(builtins.tryEval (evaluate {inherit themes;})).success;
  filtered =
    (evaluate {
      settings = stale // {futureOption = true;};
      clientSettings = stale // {futureOption = true;};
    }).programs.canicode;
in
  assert filtered.settings == {futureOption = true;};
  assert filtered.clientSettings == {futureOption = true;};
  assert !((evaluate {}).home.activation ? canicodeSettings);
  assert !((evaluate (declared // {enable = false;})).home.activation ? canicodeSettings);
  assert rejected {system = night;};
  assert rejected {"../outside" = night;};
  assert rejected {bad = night // {accent = "red";};};
  assert rejected {bad = night // {version = 2;};};
    pkgs.runCommand "canicode-home-manager-settings" {nativeBuildInputs = [pkgs.jq pkgs.coreutils];} ''
      run() { "$@"; }
      base="$TMPDIR/profile"
      settings="$base/userdata/settings.json"
      theme="$base/userdata/themes/night.json"
      activate() {
        ${activate home}
      }
      activate
      echo '${builtins.toJSON stale}' > "$base/userdata/client-settings.json"
      activate
      jq -e '.defaultTheme == "night" and (.defaultThemeSetAt | endswith("Z"))' "$settings"
      jq -e '.pullRequestMergeMethod == "squash" and .idleCompaction == "onReturn"' "$settings"
      jq -e '.accent == "#adf"' "$theme"
      jq -e '. == {wordWrap:true,threadDetailsItems:{usage:false},voiceMicrophones:[{kind:"default"}]}' "$base/userdata/client-settings.json"
      jq -e '. == {fontSizeCode:14,confirmQuit:"hold"}' "$base/desktop-client-settings.json"
      jq -e '. == []' "$base/userdata/keybindings.json"
      test ! -L "$theme"
      test "$(stat -c %a "$theme")" = 600
      test "$(stat -c %a "$settings")" = 600
      original=$(stat -c %i "$theme" "$settings")
      stamp=$(jq -r .defaultThemeSetAt "$settings")
      activate
      ${lib.optionalString isLinux ''
        export CANICODE_HOME="$base"
        ${lib.concatStringsSep "\n" home.systemd.user.services.canicode.Service.ExecStartPre}
      ''}
      test "$(stat -c %i "$theme" "$settings")" = "$original"
      echo '{}' > "$base/userdata/themes/other.json"
      ${activate updated}
      jq -e --arg old "$stamp" '.defaultThemeSetAt != $old' "$settings"
      jq -e '.accent == "#ff8800"' "$theme"
      test -f "$base/userdata/themes/other.json"
      printf '%s\n' '{"projectAutoPullOverrides":{"other":true}, // local' '"defaultAppearance":"light",}' > "$settings"
      activate
      jq -e '.projectAutoPullOverrides == {demo:false, other:true} and .defaultAppearance == "light"
        and (has("defaultAppearanceSetAt") | not)' "$settings"
      mv "$theme" "$theme.saved"
      ln -s "$theme.saved" "$theme"
      echo '{}' > "$settings"
      if activate; then exit 1; fi
      test -L "$theme"
      jq -e '. == {}' "$settings"
      base="$TMPDIR/catalog"
      settings="$base/userdata/settings.json"
      catalog="$base/userdata/themes"
      mkdir -m 700 -p "$catalog"
      echo canicode > "$base/.product-identity"
      echo '{"defaultTheme":"grove"}' > "$settings"
      for i in {00..31}; do echo '{}' > "$catalog/a$i.json"; done
      if activate; then exit 1; fi
      test ! -e "$catalog/night.json"
      jq -e '.defaultTheme == "grove"' "$settings"
      mv "$catalog/a31.json" "$catalog/grove.json"
      activate
      jq -e '.defaultTheme == "night"' "$settings"
      for i in {00..03}; do
        printf '%530000s' ' ' > "$catalog/a$i.json"
        cat "$catalog/night.json" >> "$catalog/a$i.json"
      done
      if ( ${activate updated} ); then exit 1; fi
      jq -e '.accent == "#adf"' "$catalog/night.json"

      base="$TMPDIR/private"
      settings="$base/userdata/settings.json"
      # Use a runtime path inside the build sandbox, never a store file.
      run() {
        jq --arg file "$TMPDIR/private.json" '.settingsFile = $file' "$4" > manifest.json
        "$1" "$2" "$3" manifest.json "$5"
      }
      umask 077
      echo '${builtins.toJSON (stale // {defaultTheme = "grove";})}' > "$TMPDIR/private.json"
      ${activate private}
      jq -e --argjson stale '${builtins.toJSON stale}' 'all(keys[]; . as $key | $stale | has($key) | not)' "$settings"
      stamp=$(jq -er 'select(.defaultTheme == "grove") | .defaultThemeSetAt | select(endswith("Z"))' "$settings")
      jq '.githubStarPromptDismissed = true' "$settings" > "$settings.tmp"
      mv "$settings.tmp" "$settings"
      echo '{"defaultTheme":"","githubStarPromptDismissed":false}' > "$TMPDIR/private.json"
      ${activate private}
      jq -e --arg old "$stamp" '.defaultTheme == "" and .defaultThemeSetAt > $old' "$settings"
      jq -e '.githubStarPromptDismissed == true' "$settings"
      inode=$(stat -c %i "$settings")
      ${activate private}
      test "$(stat -c %i "$settings")" = "$inode"
      echo '{"defaultThemeSetAt":"2026-01-01T00:00:00.000Z"}' > "$TMPDIR/private.json"
      ${activate private}
      jq -e '.defaultTheme == "night" and .defaultThemeSetAt == "2026-01-01T00:00:00.000Z"' "$settings"
      echo '{"defaultAppearance":"system"}' > "$TMPDIR/private.json"
      rm "$settings"
      ${activate private}
      jq -e '.defaultAppearance == "system" and .defaultAppearanceSetAt == .defaultThemeSetAt
        and (.defaultThemeSetAt | endswith("Z"))' "$settings"
      inode=$(stat -c %i "$settings")
      ${activate private}
      test "$(stat -c %i "$settings")" = "$inode"
      echo '{}' > "$base/userdata/themes/night.json"
      ${activate private}
      jq -e '.defaultAppearanceSetAt == .defaultThemeSetAt' "$settings"
      echo '{"defaultAppearance":"light"}' > "$TMPDIR/private.json"
      ${activate private}
      jq -e '.defaultAppearance == "light" and .defaultAppearanceSetAt > .defaultThemeSetAt' "$settings"
      touch "$out"
    ''
