{self}: {
  config,
  lib,
  pkgs,
  ...
}: let
  cfg = config.services.canicode;
  autopilot = import ./autopilot.nix {inherit lib;};
  tlsEnabled = cfg.tls.certFile != null && cfg.tls.keyFile != null;
  wireguardCapabilities = ["CAP_NET_ADMIN" "CAP_NET_RAW"];
  wireguardRouting = cfg.wireguard.interface != null || cfg.wireguard.trustedCidrs != [];
  packages = self.packages.${pkgs.stdenv.hostPlatform.system};
  credentialPath = lib.types.nullOr (lib.types.strMatching "/[^:%\n\r]+");
in {
  options.services.canicode = {
    enable = lib.mkEnableOption "Canicode (C²) WireGuard-first server";
    autopilot = autopilot.options;

    package = lib.mkOption {
      type = lib.types.package;
      default = packages.canicode-cli;
      defaultText = lib.literalExpression "canicode.packages.\${pkgs.stdenv.hostPlatform.system}.canicode-cli";
      description = "Canicode CLI/server package to run.";
    };

    installCli = lib.mkEnableOption "the Canicode CLI in the system profile";
    installDesktop = lib.mkEnableOption "the Canicode desktop app in the system profile";

    wireguard = {
      interface = lib.mkOption {
        type = lib.types.nullOr (lib.types.strMatching "[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,14}");
        default = "wg0";
        description = "WireGuard interface bound by WgEdgeActor alongside 127.0.0.1. Null lets the native edge discover an interface.";
      };

      trustedCidrs = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [];
        example = [
          "10.66.0.0/24"
          "fd42:42:42::/64"
        ];
        description = "Optional explicit WireGuard peer CIDRs allowed for plain HTTP peer links.";
      };

      edgePort = lib.mkOption {
        type = lib.types.nullOr lib.types.port;
        default = null;
        description = "Port of the native WireGuard listener. Null keeps the server on loopback only.";
      };
    };

    port = lib.mkOption {
      type = lib.types.port;
      default = 3773;
      description = "Port bound on loopback by the Canicode server.";
    };

    tls = {
      certFile = lib.mkOption {
        type = credentialPath;
        default = null;
        description = "Absolute runtime path to a PEM certificate for the native WireGuard listener.";
      };
      keyFile = lib.mkOption {
        type = credentialPath;
        default = null;
        description = "Absolute runtime path to the PEM private key matching certFile. Do not put it in the Nix store.";
      };
    };

    disableProcessMonitor = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Disable ProcessMonitorActor (sysinfo) completely.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = (cfg.tls.certFile == null) == (cfg.tls.keyFile == null);
        message = "Set both services.canicode.tls.certFile and services.canicode.tls.keyFile.";
      }
      {
        assertion = cfg.wireguard.edgePort == null || (cfg.port > 0 && cfg.wireguard.edgePort > 0 && cfg.wireguard.edgePort != cfg.port);
        message = "The Canicode listener and WireGuard edge require distinct, nonzero ports.";
      }
      {
        assertion = !tlsEnabled || cfg.wireguard.edgePort != null;
        message = "services.canicode.tls requires services.canicode.wireguard.edgePort.";
      }
    ];

    hardware.graphics.enable = lib.mkIf cfg.installDesktop (lib.mkDefault true);
    warnings =
      lib.optional (cfg.installDesktop && !config.hardware.graphics.enable)
      "Canicode desktop: hardware.graphics.enable is disabled; WebKitGTK may use software rendering.";

    environment.systemPackages =
      lib.optional cfg.installCli cfg.package
      ++ lib.optional cfg.installDesktop packages.canicode-desktop;

    systemd.services.canicode = {
      description = "Canicode (C²) Server (WireGuard-first)";
      after = ["network-online.target"] ++ lib.optional (cfg.wireguard.interface != null) "wireguard-${cfg.wireguard.interface}.service";
      wants = ["network-online.target"];
      wantedBy = ["multi-user.target"];

      environment =
        {
          CANICODE_HOME = "/var/lib/canicode";
          DO_NOT_TRACK = "1";
        }
        // lib.mapAttrs (_: lib.replaceStrings ["%"] ["%%"]) (autopilot.environment cfg.autopilot)
        // lib.optionalAttrs (cfg.wireguard.interface != null) {
          CANICODE_WG_INTERFACE = cfg.wireguard.interface;
        }
        // lib.optionalAttrs (cfg.wireguard.trustedCidrs != []) {
          CANICODE_WG_CIDRS = lib.concatStringsSep "," cfg.wireguard.trustedCidrs;
        }
        // lib.optionalAttrs cfg.disableProcessMonitor {
          CANICODE_DISABLE_PROCESS_MONITOR = "1";
        };

      serviceConfig = {
        ExecStart = "${lib.getExe cfg.package} serve --host 127.0.0.1 --no-startup-pairing --port ${toString cfg.port}";
        DynamicUser = true;
        StateDirectory = "canicode";
        StateDirectoryMode = "0700";
        UMask = "0077";
        Restart = "on-failure";
        RestartPreventExitStatus = 78;
        RestartSec = 2;

        # WireGuard interface discovery requires AF_NETLINK.
        NoNewPrivileges = true;
        PrivateTmp = true;
        ProtectSystem = "strict";
        ProtectHome = "read-only";
        ProtectKernelTunables = true;
        ProtectKernelModules = true;
        ProtectControlGroups = true;
        ProtectKernelLogs = true;
        RestrictSUIDSGID = true;
        CapabilityBoundingSet =
          if wireguardRouting
          then wireguardCapabilities
          else "";
        AmbientCapabilities = lib.optionals wireguardRouting wireguardCapabilities;
        RestrictAddressFamilies = [
          "AF_UNIX"
          "AF_INET"
          "AF_INET6"
          "AF_NETLINK"
        ];
        LockPersonality = true;
        RestrictRealtime = true;
      };
    };

    systemd.services.canicode-edge = lib.mkIf (cfg.wireguard.edgePort != null) {
      description = "Canicode WireGuard edge";
      after = ["canicode.service"] ++ lib.optional (cfg.wireguard.interface != null) "wireguard-${cfg.wireguard.interface}.service";
      requires = ["canicode.service"];
      partOf = ["canicode.service"];
      wantedBy = ["multi-user.target"];
      environment = lib.optionalAttrs (cfg.wireguard.interface != null) {
        CANICODE_WG_INTERFACE = cfg.wireguard.interface;
      };
      serviceConfig =
        {
          ExecStart = "${lib.getExe packages.canicode-native} edge --upstream 127.0.0.1:${toString cfg.port} --port ${toString cfg.wireguard.edgePort}";
          DynamicUser = true;
          NoNewPrivileges = true;
          CapabilityBoundingSet = wireguardCapabilities;
          AmbientCapabilities = wireguardCapabilities;
          ProtectSystem = "strict";
          ProtectHome = true;
          RestrictAddressFamilies = ["AF_UNIX" "AF_INET" "AF_INET6" "AF_NETLINK"];
          Restart = "on-failure";
        }
        // lib.optionalAttrs tlsEnabled {
          LoadCredential = [
            "canicode-tls-cert:${cfg.tls.certFile}"
            "canicode-tls-key:${cfg.tls.keyFile}"
          ];
          Environment = [
            "CANICODE_TLS_CERT=%d/canicode-tls-cert"
            "CANICODE_TLS_KEY=%d/canicode-tls-key"
          ];
        };
    };
  };
}
