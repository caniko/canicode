{serviceHome}: {
  config,
  lib,
  pkgs,
  ...
}: let
  inherit (lib) mkOption types;
  cfg = config.programs.canicode;
  json = (pkgs.formats.json {}).type;
  fields = type: names:
    lib.genAttrs names (name:
      mkOption {
        inherit type;
        description = "Canicode ${name}. Leave unset to preserve the application's value.";
      });
  # Freeform options accept future keys, but must not restore retired preferences.
  retiredSettings = [
    "githubStarPromptDismissed"
    "effortDisplay"
    "htmlPreviewWidth"
    "showSkillsInSlashMenu"
    "confirmThreadUnpin"
    "confirmThreadArchive"
    "threadDetailsUsageEnabled"
    "voiceMicrophone"
    "pullRequestMergeMethodOverrides"
  ];
  # Structured settings (including provider-specific options) use their native JSON shape.
  # Keep unknown fields usable with newer clients.
  settings = declared: description:
    mkOption {
      type = types.submodule ({options, ...}: {
        freeformType = types.attrsOf json;
        # Null resets some preferences; only an absent definition means unmanaged.
        options =
          declared
          // {
            _unset = mkOption {
              internal = true;
              readOnly = true;
              type = types.listOf types.str;
              default = lib.filter (key: !options.${key}.isDefined) (lib.attrNames declared);
            };
          };
      });
      default = {};
      apply = values: removeAttrs values (["_unset"] ++ values._unset ++ retiredSettings);
      inherit description;
    };
  hostId = types.addCheck (types.strMatching "[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}") (s: s != "local");
  sshHost = types.submodule {
    options = {
      kind = mkOption {
        type = types.enum ["ssh"];
        default = "ssh";
      };
      id = mkOption {type = hostId;};
      label = mkOption {type = types.nonEmptyStr;};
      target = mkOption {type = types.strMatching "[^[:space:]-][^[:space:]]*";};
      identityFile = mkOption {
        type = types.nullOr types.nonEmptyStr;
        default = null;
        description = "Path to the SSH identity, not its contents.";
      };
      port = mkOption {
        type = types.nullOr (types.ints.between 1 65535);
        default = null;
      };
    };
  };
  serverOptions =
    fields types.bool [
      "fastWorktreeCheckout"
      "enableProviderUpdateChecks"
      "continueThreadsAfterServerUpdate"
      "keepAwakeWhileAgentsWork"
      "requireConnectDeviceApproval"
      "enableAgentBrowserAccess"
      "enablePreviewTunnel"
      "defaultAutoPull"
      "projectSettingsFolded"
      "providerDisplayNamesMigrated"
      "enableAgentDeviceAccess"
      "enableDeviceSupport"
      "deviceOnboardingCompleted"
      "simlockDeviceHostsEnabled"
      "compactIdleThreads"
      "snoozeLimitedThreads"
      "autoResumeLimitedThreads"
      "hideTaggedThreads"
      "guestSharingEnabled"
      "linkedEnvironmentsEnabled"
      "workflowsEnabled"
      "promptSuggestionsEnabled"
      "mcpGatewayEnabled"
      "sidebarAutoSettleKeepPullRequests"
      "sidebarAutoSettleOnMerge"
      "newWorktreesStartFromOrigin"
      "ghqCloneLayout"
      "removeAgentCreditsOnMerge"
      "reviewGuidesEnabled"
    ]
    // fields types.str [
      "worktreesDirectory"
      "responseStreamingMode"
      "speechModelId"
      "speechAcceleration"
      "speechModelUnloadTimeout"
      "autopilotSystemPrompt"
      "defaultRuntimeMode"
      "backgroundActivityProfile"
      "defaultTheme"
      "defaultThemeSetAt"
      "defaultAppearanceSetAt"
      "addProjectBaseDirectory"
      "threadTitleInstructions"
      "branchNamingMode"
      "branchNamePrefix"
      "branchNameInstructions"
      "reviewGuideInstructions"
      "idleCompaction"
    ]
    // fields (types.enum ["" "light" "dark" "system"]) ["defaultAppearance"]
    // fields (types.ints.between 0 10000) ["workflowSkippedRunsKept"]
    // fields (types.either types.ints.positive (types.enum ["unlimited"])) ["usageHistoryRetentionDays"]
    // fields types.ints.unsigned ["automaticGitFetchInterval" "providerHealthRefreshInterval"]
    // fields (types.listOf json) ["previousWorktreesDirectories" "speechProjectCustomWords" "defaultProjectScripts" "easDeviceHosts" "simlockDeviceHosts" "snoozePresets" "hiddenThreadTags" "disabledSkills"]
    // fields (types.attrsOf json) [
      "storageCleanup"
      "agentFeedback"
      "cloudSpeechCredentials"
      "projectAgentBrowserAccessOverrides"
      "projectScriptOverrides"
      "projectAutoPullOverrides"
      "projectSettingsOverrides"
      "backgroundActivity"
      "textGenerationModelSelection"
      "sourceControlWritingStyle"
      "providerInstances"
      "observability"
      "sourceControlHosts"
      "offeredSourceControlProviders"
      "usageLimitSources"
      "textGenerators"
      "secretProviders"
      "usagePriceOverrides"
      "usageModelAliases"
      "mcpServers"
    ]
    // fields json ["usageModelFilter"]
    // fields (types.nullOr (types.listOf json)) ["favorites"]
    // fields (types.nullOr (types.attrsOf json)) [
      "providerModelPreferences"
      "worktreeCleanup"
      "defaultModelSelection"
      "fallbackModelSelection"
      "autopilotOrchestratorModelSelection"
      "autopilotSuborchestratorModelSelection"
      "speechPostProcessingModelSelection"
      "sourceControlWriterModelSelection"
      "reviewGuideModelSelection"
    ]
    // fields (types.nullOr types.str) ["environmentIcon" "pullRequestMergeMethod"]
    // fields (types.nullOr (types.enum ["local" "worktree"])) ["defaultThreadEnvMode"]
    // fields (types.nullOr (types.enum ["recursive" "top-level" "none"])) ["worktreeSubmodules"]
    // fields (types.nullOr (types.addCheck types.number (n: n >= 1 && n <= 90))) ["sidebarAutoSettleAfterDays"]
    // {
      deviceHosts = mkOption {
        type = types.listOf sshHost;
        apply = map (lib.filterAttrs (_: v: v != null));
        description = "Remote SSH device hosts. The local host is implicit.";
      };
    };
  clientOptions =
    fields types.bool [
      "inAppNotificationsEnabled"
      "loadBalancingEnabled"
      "revealAccountEmails"
      "browserRecordingShowKeyPresses"
      "browserRecordingShowMousePresses"
      "browserAutoShowFloatingPreview"
      "confirmTerminalClose"
      "confirmThreadDelete"
      "diffFilesCollapsed"
      "diffIgnoreWhitespace"
      "fontSmoothing"
      "persistComposerContextStrip"
      "pullRequestLinksOpenInApp"
      "composerRichTextEnabled"
      "proactivePanelsEnabled"
      "boringSidebarEnabled"
      "boringSidebarMultilineRows"
      "screenReaderWindowTitle"
      "sidebarWorkingShelfEnabled"
      "speechTranslateToEnglish"
      "speechSilenceFiltering"
      "speechStreaming"
      "speechRemoveFillerWords"
      "snapShotEnabled"
      "snapShotIncludeAccessibility"
      "snapShotPlaySound"
      "snapShotFlash"
      "snapShotAnimations"
      "wordWrap"
      "mathRenderingEnabled"
      "fullTranscript"
    ]
    // fields types.str [
      "notificationMode"
      "diffColorScheme"
      "chatWidth"
      "browserDefaultAppearance"
      "browserLinkTarget"
      "browserSearchEngine"
      "browserCustomSearchUrl"
      "browserDefaultProfileId"
      "diffLayout"
      "environmentIdentificationMode"
      "fontFamilyCode"
      "fontFamilyComposer"
      "fontFamilySans"
      "fontFamilyTerminal"
      "sendShortcut"
      "followUpBehavior"
      "sideThreadOpenTarget"
      "toolCallVisibility"
      "screenReaderAnnouncements"
      "sidebarProjectGroupingMode"
      "sidebarProjectSortOrder"
      "sidebarThreadSortOrder"
      "timestampFormat"
      "voiceShortcutMode"
      "speechLanguage"
      "speechCorrectionWord"
      "language"
      "snapShotSound"
    ]
    // fields (types.nullOr types.str) ["onboardingCompletedAt"]
    // fields (types.ints.between 50 200) ["appearanceContrast"]
    // fields (types.ints.between 0 400) ["panelAnimationDurationMs"]
    // fields (types.ints.between 40 100) ["glassOpacity"]
    // fields (types.ints.between 12 20) ["fontSizeInterface" "fontSizePrompt"]
    // fields (types.ints.between 10 18) ["fontSizeCode"]
    // fields (types.ints.between 8 20) ["fontSizeTerminal"]
    // fields (types.enum [0.25 0.33 0.5 0.67 0.75 0.8 0.9 1 1.1 1.25 1.5 1.75 2 2.5 3 4 5]) ["browserDefaultZoomFactor"]
    // fields (types.enum [30 60]) ["browserRecordingFrameRate"]
    // fields (types.listOf json) ["browserProfiles" "favorites" "threadDetailsOrder" "voiceMicrophones" "speechCustomWords"]
    // fields (types.attrsOf json) ["loadBalancingWeights" "browserDefaultViewport" "providerModelPreferences" "threadDetailsItems" "sidebarRowLayout" "sidebarProjectGroupingOverrides" "speechPostProcessingPrompt" "snapShotShortcut"]
    // fields (types.either types.bool (types.enum ["direct" "hold" "double-click"])) ["confirmQuit"];
  # DEVICE_LOCAL_CLIENT_SETTING_KEYS in packages/contracts/src/settings.ts.
  localKeys = [
    "snapShotEnabled"
    "snapShotIncludeAccessibility"
    "snapShotShortcut"
    "snapShotPlaySound"
    "snapShotSound"
    "snapShotFlash"
    "snapShotAnimations"
    "confirmQuit"
    "browserProfiles"
    "browserDefaultProfileId"
    "browserDefaultViewport"
    "browserDefaultZoomFactor"
    "browserRecordingFrameRate"
    "browserRecordingShowKeyPresses"
    "browserRecordingShowMousePresses"
    "panelAnimationDurationMs"
    "glassOpacity"
    "fontSizeInterface"
    "fontSizePrompt"
    "fontSizeCode"
    "fontSizeTerminal"
    "fontFamilyCode"
    "fontFamilyComposer"
    "fontFamilySans"
    "fontFamilyTerminal"
    "fontSmoothing"
  ];
  localSettings = lib.filterAttrs (name: _: lib.elem name localKeys) cfg.clientSettings;
  declarations = {
    inherit (cfg) settings settingsFile keybindings themes fleetDefaultModelSelection modelSeed;
    clientSettings = removeAttrs cfg.clientSettings localKeys;
    inherit localSettings reservedThemes retiredSettings;
  };
  configured = cfg.fleetDefaultModelSelection != null || cfg.settings != {} || cfg.settingsFile != null || cfg.clientSettings != {} || cfg.keybindings != null || cfg.themes != {};
  manifest = pkgs.writeText "canicode-settings.json" (builtins.toJSON declarations);
  applySettings = "${pkgs.python3}/bin/python3 -I ${./canicode-settings.py} ${manifest}";
  hostIds = map (host: host.id) (cfg.settings.deviceHosts or []);
  markerName = types.strMatching "\\.[a-zA-Z0-9][a-zA-Z0-9.-]*";
  selectionType = types.submodule {
    options = {
      instanceId = mkOption {type = types.nonEmptyStr;};
      model = mkOption {type = types.nonEmptyStr;};
      options = mkOption {type = types.listOf json;};
    };
  };
  validSeed = value: builtins.isString value && builtins.match "#[[:xdigit:]]{3}([[:xdigit:]]{3})?" value != null;
  # UNPUBLISHABLE_THEME_IDS in packages/shared/src/themePalettes.ts.
  reservedThemes = [
    "system"
    "light"
    "dark"
    "t3-code"
    "t3-chat"
    "grove"
    "ocean"
    "ocean-blue"
    "ember"
    "iris"
    "t3-chat-dark"
    "t3-grove"
    "t3-ocean"
    "t3-ember"
    "t3-iris"
  ];
in {
  options.programs.canicode = {
    fleetDefaultModelSelection = mkOption {
      type = types.nullOr selectionType;
      default = null;
      internal = true;
      description = "Initial selection to follow until the user changes or resets it.";
    };
    # Distributions can keep ownership of a previously seeded model without
    # overwriting a user's changes or baking deployment policy into Canicode.
    modelSeed = {
      marker = mkOption {
        type = markerName;
        default = ".default-model.json";
        internal = true;
      };
      legacy = mkOption {
        type = types.nullOr (types.submodule {
          options = {
            marker = mkOption {type = markerName;};
            selection = mkOption {type = selectionType;};
          };
        });
        default = null;
        internal = true;
      };
      initialSettings = mkOption {
        type = types.attrsOf json;
        default = {};
        internal = true;
      };
    };
    settings = settings serverOptions ''
      Server settings in settings.json format, including model selections, project overrides, providers and MCP servers.
      Objects merge recursively except model selections, which replace as a unit. Arrays and scalars replace. No secrets: this enters the Nix store.
    '';
    settingsFile = mkOption {
      type =
        types.nullOr (types.addCheck (types.strMatching "/[^\n\r]+") (path:
            !builtins.hasContext path && !lib.hasPrefix "${builtins.storeDir}/" path && !(lib.elem ".." (lib.splitString "/" path))));
      default = null;
      description = "Absolute path to a private runtime JSON object outside the Nix store, merged over settings. Prefer Canicode secret references.";
    };
    clientSettings = settings clientOptions ''
      Client preferences. Shared keys sync through the primary environment. Device-local keys apply to this desktop only.
      Omitted keys remain user-managed. Do not include secrets.
    '';
    keybindings = mkOption {
      type = types.nullOr (types.listOf (types.submodule {
        options = {
          key = mkOption {type = types.nonEmptyStr;};
          command = mkOption {type = types.nonEmptyStr;};
          when = mkOption {
            type = types.nullOr types.nonEmptyStr;
            default = null;
          };
        };
      }));
      default = null;
      apply = rules:
        if rules == null
        then null
        else map (lib.filterAttrs (_: v: v != null)) rules;
      description = "Complete ordered keybinding overrides. Null leaves them unmanaged; [] resets them.";
    };
    themes = mkOption {
      type = types.attrsOf (types.submodule {
        freeformType = types.attrsOf json;
        options = {
          name = mkOption {type = types.nonEmptyStr;};
          appearance = mkOption {type = types.enum ["light" "dark"];};
        };
      });
      default = {};
      description = "Published environment theme documents by ID. Select one with settings.defaultTheme.";
    };
  };
  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = lib.length hostIds == lib.length (lib.unique hostIds);
        message = "Canicode device host IDs must be unique.";
      }
      {
        assertion = lib.all (id: builtins.match "[a-z0-9][a-z0-9-]{0,47}" id != null && !(lib.elem id reservedThemes)) (lib.attrNames cfg.themes);
        message = "Invalid Canicode environment theme ID.";
      }
      {
        assertion = lib.all (theme:
          (theme.version or 1)
          == 1
          && lib.trim theme.name != ""
          && (!(theme ? canvas) || validSeed theme.canvas)
          && (!(theme ? accent) || validSeed theme.accent)
          && ((theme ? canvas && theme ? accent) || (builtins.isAttrs (theme.colors or null) && theme.colors != {})))
        (lib.attrValues cfg.themes);
        message = "Each Canicode v1 theme needs a name and #RGB or #RRGGBB canvas and accent seeds, or a non-empty colors palette.";
      }
      {
        assertion = localSettings == {} || cfg.installDesktop;
        message = "Device-local Canicode preferences require programs.canicode.installDesktop.";
      }
    ];
    home.activation.canicodeSettings = lib.mkIf configured (lib.hm.dag.entryBetween ["reloadSystemd"] ["writeBoundary"] ''
      run ${applySettings} ${lib.escapeShellArg serviceHome}
    '');
    systemd.user.services.canicode.Service.ExecStartPre =
      lib.mkIf (configured && cfg.service.enable && pkgs.stdenv.hostPlatform.isLinux) (lib.mkAfter [applySettings]);
  };
}
