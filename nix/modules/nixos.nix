{ self }:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.canicode;
in
{
  options.services.canicode = {
    enable = lib.mkEnableOption "Canicode (C²) WireGuard-first server";

    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.canicode-cli;
      description = "Canicode CLI/server package to run.";
    };

    wireguard = {
      interface = lib.mkOption {
        type = lib.types.str;
        default = "wg0";
        description = "WireGuard interface bound by WgEdgeActor alongside 127.0.0.1.";
      };

      trustedCidrs = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ ];
        example = [
          "10.66.0.0/24"
          "fd42:42:42::/64"
        ];
        description = "Optional explicit WireGuard peer CIDRs allowed for plain HTTP peer links.";
      };
    };

    port = lib.mkOption {
      type = lib.types.port;
      default = 3773;
      description = "Port bound on 127.0.0.1 and the configured WireGuard interface.";
    };

    tls = {
      certFile = lib.mkOption {
        type = lib.types.nullOr lib.types.path;
        default = null;
        description = "Optional PEM certificate path for WireGuard HTTPS (enables browser Web Push/PWA).";
      };
      keyFile = lib.mkOption {
        type = lib.types.nullOr lib.types.path;
        default = null;
        description = "Optional PEM private key path matching certFile.";
      };
    };

    disableProcessMonitor = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Disable ProcessMonitorActor (sysinfo) completely.";
    };
  };

  config = lib.mkIf cfg.enable {
    systemd.services.canicode = {
      description = "Canicode (C²) Server (WireGuard-first)";
      after = [
        "network-online.target"
        "wireguard-${cfg.wireguard.interface}.service"
      ];
      wants = [ "network-online.target" ];
      wantedBy = [ "multi-user.target" ];

      environment =
        {
          CANICODE_HOME = "/var/lib/canicode";
          CANICODE_WG_INTERFACE = cfg.wireguard.interface;
          CANICODE_PORT = toString cfg.port;
          DO_NOT_TRACK = "1";
        }
        // lib.optionalAttrs (cfg.wireguard.trustedCidrs != [ ]) {
          CANICODE_WG_CIDRS = lib.concatStringsSep "," cfg.wireguard.trustedCidrs;
        }
        // lib.optionalAttrs (cfg.tls.certFile != null && cfg.tls.keyFile != null) {
          CANICODE_TLS_CERT = toString cfg.tls.certFile;
          CANICODE_TLS_KEY = toString cfg.tls.keyFile;
        }
        // lib.optionalAttrs cfg.disableProcessMonitor {
          CANICODE_DISABLE_PROCESS_MONITOR = "1";
        };

      serviceConfig = {
        ExecStart = "${lib.getExe cfg.package} serve --wg ${cfg.wireguard.interface}";
        DynamicUser = true;
        StateDirectory = "canicode";
        StateDirectoryMode = "0700";
        Restart = "on-failure";
        RestartSec = 2;

        # Strict systemd sandboxing while preserving AF_NETLINK for OS WireGuard route inspection
        NoNewPrivileges = true;
        PrivateTmp = true;
        ProtectSystem = "strict";
        ProtectHome = "read-only";
        ProtectKernelTunables = true;
        ProtectKernelModules = true;
        ProtectControlGroups = true;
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
  };
}
