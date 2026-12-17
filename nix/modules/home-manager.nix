{self}: args @ {
  config,
  lib,
  pkgs,
  ...
}: let
  cfg = config.programs.canicode;
  autopilot = import ./autopilot.nix {inherit lib;};
  inherit (pkgs.stdenv.hostPlatform) system isLinux;
  packages = self.packages.${system};
  desktopItem = import ../desktop-item.nix {
    inherit pkgs;
    executable = lib.getExe' cfg.desktopPackage "canicode-desktop";
  };
  privacyEnvironment = {DO_NOT_TRACK = "1";};
  preview = cfg.previewBrowser;
  previewEnvironment = lib.optionalAttrs (preview.package != null) {
    CANICODE_PREVIEW_BROWSER_BIN = let
      executable = lib.getExe preview.package;
      # Only Chromium should see these libraries, not the server or its agents.
      wrapped = pkgs.runCommand "canicode-preview-browser" {nativeBuildInputs = [pkgs.makeWrapper];} ''
        makeWrapper ${executable} "$out/bin/chromium" \
          --prefix LD_LIBRARY_PATH : ${lib.makeLibraryPath preview.dynamicLibraries}
      '';
    in
      if preview.dynamicLibraries == []
      then executable
      else "${wrapped}/bin/chromium";
  };
  serviceHome =
    if cfg.homeDir != null
    then cfg.homeDir
    else "${config.home.homeDirectory}/.canicode-v2";
  tlsEnabled = cfg.tls.certFile != null && cfg.tls.keyFile != null;
  edgeEnabled = cfg.wireguard.edgePort != null;
  inherit (cfg.service) socketActivation;
  bindFlags =
    if socketActivation
    then "--lan --host 0.0.0.0"
    else "--host 127.0.0.1";
  scheme =
    if tlsEnabled
    then "https"
    else "http";
  edgeUrl =
    if cfg.edge.url != null
    then lib.replaceStrings ["%"] ["%%"] cfg.edge.url
    else "${scheme}://%H:${toString cfg.wireguard.edgePort}";
  credentialPath = lib.types.nullOr (lib.types.addCheck (lib.types.strMatching "/[^:%\n\r]+") (path:
    !builtins.hasContext path
    && !lib.hasPrefix "${builtins.storeDir}/" path
    && path != builtins.storeDir
    && !(lib.any (part: lib.elem part ["" "." ".."]) (lib.splitString "/" (lib.removePrefix "/" path)))));
  wireguardEnvironment = lib.optionalAttrs (cfg.wireguard.interface != null) {
    CANICODE_WG_INTERFACE = cfg.wireguard.interface;
  };
  autopilotEnvironment = autopilot.environment cfg.autopilot;
  workspaceEnvironment =
    lib.optionalAttrs (cfg.worktreesDirectory != null) {
      CANICODE_WORKTREES_DIRECTORY = cfg.worktreesDirectory;
    }
    // lib.optionalAttrs (cfg.fleetixPeers != []) {
      CANICODE_PEER_MESH_PEERS = lib.concatStringsSep "," cfg.fleetixPeers;
    };
  placementEnvironment = lib.optionalAttrs cfg.fleetixPlacement.enable ({
      CANICODE_FLEETIX_PLACEMENT = "1";
      CANICODE_FLEETIX_CLAIM_TTL_SECS = toString cfg.fleetixPlacement.claimTtlSecs;
    }
    // lib.optionalAttrs (cfg.fleetixPlacement.claimMemory != null) {
      CANICODE_FLEETIX_CLAIM_MEMORY = cfg.fleetixPlacement.claimMemory;
    }
    // lib.optionalAttrs (cfg.fleetixPlacement.hostMap != {}) {
      CANICODE_FLEETIX_HOST_MAP = lib.concatStringsSep "," (
        lib.mapAttrsToList (peer: host: "${peer}=${host}") cfg.fleetixPlacement.hostMap
      );
    }
    // lib.optionalAttrs (cfg.fleetixPlacement.projectMap != {}) {
      CANICODE_FLEETIX_PROJECT_MAP = lib.concatStringsSep "," (
        lib.mapAttrsToList (project: key: "${project}=${key}") cfg.fleetixPlacement.projectMap
      );
    });
  systemdEnvironment = lib.mapAttrsToList (name: value: ''"${name}=${lib.escape ["\\" "\""] value}"'');
in {
  imports = [(import ./canicode-settings.nix {inherit serviceHome;})];

  options.programs.canicode = {
    enable = lib.mkEnableOption "Canicode";
    autopilot = autopilot.options;
    package = lib.mkOption {
      type = lib.types.package;
      default = packages.canicode-cli;
      defaultText = lib.literalExpression "canicode.packages.\${pkgs.stdenv.hostPlatform.system}.canicode-cli";
      description = "Canicode CLI package.";
    };
    installDesktop = lib.mkEnableOption "the Canicode desktop app";
    desktopPackage = lib.mkOption {
      type = lib.types.package;
      default = packages.canicode-desktop;
      defaultText = lib.literalExpression "canicode.packages.\${pkgs.stdenv.hostPlatform.system}.canicode-desktop";
      description = "Desktop package installed when installDesktop is enabled.";
    };
    previewBrowser = {
      package = lib.mkOption {
        type = lib.types.nullOr lib.types.package;
        default =
          if isLinux && cfg.installDesktop
          then pkgs.ungoogled-chromium
          else null;
        defaultText = lib.literalExpression "if pkgs.stdenv.hostPlatform.isLinux && config.programs.canicode.installDesktop then pkgs.ungoogled-chromium else null";
        description = "Chromium package for embedded previews and HTML renders. Null leaves browser selection to the launcher.";
      };
      dynamicLibraries = lib.mkOption {
        type = lib.types.listOf lib.types.package;
        default = [];
        example = lib.literalExpression "[ pkgs.libglvnd ]";
        description = "Additional shared libraries for the preview browser's dynamic linker on Linux.";
      };
    };
    homeDir = lib.mkOption {
      type = lib.types.nullOr (lib.types.strMatching "/[^%\n\r]+");
      default = null;
      description = "Absolute directory for Canicode user data. When null, the service uses ~/.canicode-v2 and each CLI channel uses its own default.";
    };
    worktreesDirectory = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Default absolute directory for new Canicode worktrees.";
    };
    fleetixPeers = lib.mkOption {
      type = lib.types.listOf (lib.types.strMatching "[1-9A-HJ-NP-Za-km-z]+");
      default = [];
      description = "Allowed libp2p peer IDs. The peer mesh still requires a private key.";
    };
    fleetixPlacement = {
      enable = lib.mkEnableOption "opt-in Fleetix Hub compute placement and scoped claims for remote delegation";
      claimTtlSecs = lib.mkOption {
        type = lib.types.ints.between 30 300;
        default = 90;
        description = "Lifetime of a Fleetix compute claim in seconds between renewals.";
      };
      claimMemory = lib.mkOption {
        type = lib.types.nullOr (lib.types.strMatching "[0-9]+([KMGT]i?B)?");
        default = null;
        description = "Optional memory reservation requested for each remote task.";
      };
      hostMap = lib.mkOption {
        type = lib.types.attrsOf (lib.types.enum ["atlas" "nomad"]);
        default = {};
        description = "Map linked environment IDs to Fleetix compute hosts (atlas or nomad).";
      };
      projectMap = lib.mkOption {
        type = lib.types.attrsOf (lib.types.strMatching "[a-z0-9][a-z0-9-]*");
        default = {};
        description = "Map Canicode project IDs, repository keys, or folder basenames to Fleetix adjacent project keys.";
      };
    };
    service.enable = lib.mkEnableOption "the Canicode systemd user service (Linux only)";
    service.socketActivation = lib.mkEnableOption "systemd socket activation for private IPv4 LAN serving";
    port = lib.mkOption {
      type = lib.types.port;
      default = 3773;
      description = "Server port on loopback, or on all IPv4 interfaces with private LAN socket activation.";
    };
    wireguard = {
      interface = lib.mkOption {
        type = lib.types.nullOr (lib.types.strMatching "[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,14}");
        default = null;
        description = "WireGuard interface to use. Null lets the native edge discover an interface.";
      };
      trustedCidrs = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [];
        description = "Optional WireGuard peer CIDRs allowed for plain HTTP peer links.";
      };
      edgePort = lib.mkOption {
        type = lib.types.nullOr lib.types.port;
        default = null;
        description = "Port of the native edge listener. Null disables the edge. A user service cannot grant extra capabilities to bind WireGuard interfaces.";
      };
    };
    tls = {
      certFile = lib.mkOption {
        type = credentialPath;
        default = null;
        description = "Absolute runtime path outside the Nix store to the PEM certificate for the edge.";
      };
      keyFile = lib.mkOption {
        type = credentialPath;
        default = null;
        description = "Absolute runtime path outside the Nix store to the matching PEM private key.";
      };
    };
    paperclip.admissionPublicKeyFile = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Absolute runtime path to the PEM-encoded Ed25519 public key for signed Paperclip admissions. Use a separate verification key per environment or bind signed claims to the receiving environment with environmentId.";
    };
    edge = {
      lan = lib.mkEnableOption "listening for LAN connections on the native edge";
      package = lib.mkOption {
        type = lib.types.package;
        default = packages.canicode-native;
        defaultText = lib.literalExpression "canicode.packages.\${pkgs.stdenv.hostPlatform.system}.canicode-native";
        description = "Native package that runs the edge listener.";
      };
      url = lib.mkOption {
        type = lib.types.nullOr (lib.types.strMatching "https?://[^/?#@[:space:]]+/?");
        default = null;
        description = "Advertised edge URL. Defaults to the system hostname and edge port, with HTTPS when TLS is configured. Set this when peers resolve a different name or the certificate uses a different name.";
      };
    };
    disableProcessMonitor = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Disable the native process monitor.";
    };
  };

  config = lib.mkIf cfg.enable (lib.mkMerge [
    {
      assertions = [
        {
          assertion = preview.dynamicLibraries == [] || (isLinux && preview.package != null);
          message = "programs.canicode.previewBrowser.dynamicLibraries requires Linux and a previewBrowser.package.";
        }
        {
          assertion = !socketActivation || (cfg.service.enable && isLinux && cfg.port > 0 && !edgeEnabled && !tlsEnabled && cfg.wireguard.interface == null && cfg.edge.url == null);
          message = "Canicode socket activation requires a Linux user service, a nonzero port and direct LAN serving without an edge, WireGuard interface or TLS.";
        }
        {
          assertion = !cfg.service.enable || isLinux;
          message = "programs.canicode.service.enable requires Linux with a systemd user manager.";
        }
        {
          assertion = (cfg.tls.certFile == null) == (cfg.tls.keyFile == null);
          message = "Set both programs.canicode.tls.certFile and programs.canicode.tls.keyFile.";
        }
        {
          assertion = !tlsEnabled || edgeEnabled;
          message = "programs.canicode.tls requires programs.canicode.wireguard.edgePort.";
        }
        {
          assertion = cfg.paperclip.admissionPublicKeyFile == null || lib.hasPrefix "/" cfg.paperclip.admissionPublicKeyFile;
          message = "programs.canicode.paperclip.admissionPublicKeyFile must be an absolute path.";
        }
        {
          assertion = !edgeEnabled || (cfg.port > 0 && cfg.wireguard.edgePort > 0 && cfg.wireguard.edgePort != cfg.port);
          message = "The Canicode listener and edge require distinct, nonzero ports.";
        }
        {
          assertion = !edgeEnabled || (cfg.service.enable && isLinux);
          message = "programs.canicode.wireguard.edgePort requires programs.canicode.service.enable on Linux.";
        }
        {
          assertion = !cfg.fleetixPlacement.enable || lib.all (peer: builtins.match "[^,=\r\n]+" peer != null) (lib.attrNames cfg.fleetixPlacement.hostMap);
          message = "programs.canicode.fleetixPlacement.hostMap keys must be nonempty and cannot contain commas, equals signs, or line breaks.";
        }
        {
          assertion = !cfg.fleetixPlacement.enable || lib.all (project: builtins.match "[^,=\r\n]+" project != null) (lib.attrNames cfg.fleetixPlacement.projectMap);
          message = "programs.canicode.fleetixPlacement.projectMap keys must be nonempty and cannot contain commas, equals signs, or line breaks.";
        }
      ];
      home.packages = [cfg.package] ++ lib.optional cfg.installDesktop cfg.desktopPackage;
      # The JSON may contain shell syntax, quotes or backslashes from the prompt.
      home.sessionVariablesExtra = lib.concatStringsSep "\n" (lib.mapAttrsToList (name: value: "export ${name}=${lib.escapeShellArg value}") autopilotEnvironment);
      home.sessionVariables =
        privacyEnvironment
        // previewEnvironment
        // workspaceEnvironment
        // placementEnvironment
        // lib.optionalAttrs (cfg.homeDir != null) {CANICODE_HOME = cfg.homeDir;}
        // lib.optionalAttrs (cfg.paperclip.admissionPublicKeyFile != null) {
          CANICODE_PAPERCLIP_ADMISSION_PUBLIC_KEY_FILE = cfg.paperclip.admissionPublicKeyFile;
        };
    }
    (lib.mkIf (isLinux && cfg.installDesktop) {
      warnings =
        lib.optional (!(args.osConfig.hardware.graphics.enable or true))
        "Canicode desktop: hardware.graphics.enable is disabled; WebKitGTK may use software rendering.";
      xdg.dataFile."applications/canicode-desktop.desktop".source = "${desktopItem}/share/applications/canicode-desktop.desktop";
    })
    (lib.mkIf (cfg.service.enable && isLinux) {
      xdg.configFile."canicode/activation.json" = lib.mkIf socketActivation {
        text = builtins.toJSON {
          baseDir = serviceHome;
          inherit (cfg) port;
        };
      };
      systemd.user.sockets.canicode = lib.mkIf socketActivation {
        Unit.Description = "Canicode private LAN listener";
        Socket = {
          ListenStream = "0.0.0.0:${toString cfg.port}";
          FileDescriptorName = "canicode";
          Accept = false;
          FlushPending = false;
        };
        Install.WantedBy = ["sockets.target"];
      };
      systemd.user.timers.canicode-maintenance = lib.mkIf socketActivation {
        Unit.Description = "Wake idle Canicode for hourly storage maintenance";
        Timer = {
          Unit = "canicode.service";
          OnCalendar = "hourly";
        };
        Install.WantedBy = ["timers.target"];
      };
      systemd.user.services.canicode = {
        Unit = {
          Description = "Canicode server";
          Requires = lib.mkIf socketActivation ["canicode.socket"];
          After = lib.mkIf socketActivation ["canicode.socket"];
        };
        Service = {
          ExecStart = "${lib.getExe cfg.package} serve ${bindFlags} --no-startup-pairing --port ${toString cfg.port}";
          Environment = systemdEnvironment (
            privacyEnvironment
            // previewEnvironment
            // {CANICODE_HOME = serviceHome;}
            // lib.optionalAttrs socketActivation {CANICODE_SYSTEMD_SOCKET = "1";}
            // lib.mapAttrs (_: lib.replaceStrings ["%"] ["%%"]) workspaceEnvironment
            // lib.mapAttrs (_: lib.replaceStrings ["%"] ["%%"]) autopilotEnvironment
            // lib.mapAttrs (_: lib.replaceStrings ["%"] ["%%"]) placementEnvironment
            // wireguardEnvironment
            // lib.optionalAttrs (cfg.wireguard.trustedCidrs != []) {
              CANICODE_WG_CIDRS = lib.replaceStrings ["%"] ["%%"] (lib.concatStringsSep "," cfg.wireguard.trustedCidrs);
            }
            // lib.optionalAttrs cfg.disableProcessMonitor {CANICODE_DISABLE_PROCESS_MONITOR = "1";}
            // lib.optionalAttrs (cfg.paperclip.admissionPublicKeyFile != null) {
              CANICODE_PAPERCLIP_ADMISSION_PUBLIC_KEY_FILE = lib.replaceStrings ["%"] ["%%"] cfg.paperclip.admissionPublicKeyFile;
            }
            // lib.optionalAttrs (!edgeEnabled && cfg.wireguard.interface != null) {CANICODE_WG_ENABLED = "0";}
            // lib.optionalAttrs edgeEnabled {CANICODE_EDGE_URL = edgeUrl;}
          );
          Restart = "on-failure";
          RestartPreventExitStatus = 78;
          RestartSec = 2;
          UMask = "0077";
          NoNewPrivileges = true;
        };
        Install.WantedBy = ["default.target"];
      };
      systemd.user.services.canicode-edge = lib.mkIf edgeEnabled {
        Unit = {
          Description = "Canicode edge";
          After = ["canicode.service"];
          Requires = ["canicode.service"];
          PartOf = ["canicode.service"];
        };
        Service =
          {
            ExecStart = "${lib.getExe cfg.edge.package} edge --wg --upstream 127.0.0.1:${toString cfg.port} --port ${toString cfg.wireguard.edgePort}${lib.optionalString cfg.edge.lan " --lan"}";
            Environment = systemdEnvironment (
              wireguardEnvironment
              // lib.optionalAttrs tlsEnabled {
                CANICODE_TLS_CERT = "%d/canicode-tls-cert";
                CANICODE_TLS_KEY = "%d/canicode-tls-key";
              }
            );
            NoNewPrivileges = true;
            Restart = "on-failure";
            RestartSec = 5;
          }
          // lib.optionalAttrs tlsEnabled {
            LoadCredential = [
              "canicode-tls-cert:${cfg.tls.certFile}"
              "canicode-tls-key:${cfg.tls.keyFile}"
            ];
          };
        Install.WantedBy = ["default.target"];
      };
    })
  ]);
}
