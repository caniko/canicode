{self}: args @ {
  config,
  lib,
  pkgs,
  ...
}: let
  cfg = config.programs.canicode;
  inherit (pkgs.stdenv.hostPlatform) system isLinux;
  packages = self.packages.${system};
  desktopItem = import ../desktop-item.nix {
    inherit pkgs;
    executable = lib.getExe' cfg.desktopPackage "canicode-desktop";
  };
  privacyEnvironment = {DO_NOT_TRACK = "1";};
  serviceHome =
    if cfg.homeDir != null
    then cfg.homeDir
    else "${config.home.homeDirectory}/.canicode-v2";
  tlsEnabled = cfg.tls.certFile != null && cfg.tls.keyFile != null;
  edgeEnabled = cfg.wireguard.edgePort != null;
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
  systemdEnvironment = lib.mapAttrsToList (name: value: ''"${name}=${lib.escape ["\\" "\""] value}"'');
in {
  options.programs.canicode = {
    enable = lib.mkEnableOption "Canicode";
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
    homeDir = lib.mkOption {
      type = lib.types.nullOr (lib.types.strMatching "/[^%\n\r]+");
      default = null;
      description = "Absolute directory for Canicode user data. When null, the service uses ~/.canicode-v2 and each CLI channel uses its own default.";
    };
    service.enable = lib.mkEnableOption "the Canicode systemd user service (Linux only)";
    port = lib.mkOption {
      type = lib.types.port;
      default = 3773;
      description = "Port bound on loopback by the Canicode server.";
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
      ];
      home.packages = [cfg.package] ++ lib.optional cfg.installDesktop cfg.desktopPackage;
      home.sessionVariables =
        privacyEnvironment
        // lib.optionalAttrs (cfg.homeDir != null) {CANICODE_HOME = cfg.homeDir;}
        // lib.optionalAttrs (cfg.paperclip.admissionPublicKeyFile != null) {
          CANICODE_PAPERCLIP_ADMISSION_PUBLIC_KEY_FILE = cfg.paperclip.admissionPublicKeyFile;
        };
    }
    (lib.mkIf (isLinux && cfg.installDesktop) {
      warnings = lib.optional (!(args.osConfig.hardware.graphics.enable or true))
        "Canicode desktop: hardware.graphics.enable is disabled; WebKitGTK may use software rendering.";
      xdg.dataFile."applications/canicode-desktop.desktop".source =
        "${desktopItem}/share/applications/canicode-desktop.desktop";
    })
    (lib.mkIf (cfg.service.enable && isLinux) {
      systemd.user.services.canicode = {
        Unit = {Description = "Canicode server";};
        Service = {
          ExecStart = "${lib.getExe cfg.package} serve --host 127.0.0.1 --no-startup-pairing --port ${toString cfg.port}";
          Environment = systemdEnvironment (
            privacyEnvironment
            // {CANICODE_HOME = serviceHome;}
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
