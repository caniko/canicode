{self}: {
  config,
  lib,
  pkgs,
  ...
}: let
  cfg = config.services.canicode.inventoryRevision;
  server = self.packages.${pkgs.stdenv.hostPlatform.system}.canicode-server;
  authority = lib.getExe' server "canicode-inventory";
  state = "/var/lib/canicode-inventory";
  serviceConfig = {
    User = "canicode-inventory";
    Group = "canicode-inventory";
    StateDirectory = "canicode-inventory";
    StateDirectoryMode = "0700";
    UMask = "0077";
    NoNewPrivileges = true;
    CapabilityBoundingSet = "";
    ProtectSystem = "strict";
    ProtectHome = true;
    PrivateTmp = true;
    RestrictAddressFamilies = ["AF_UNIX"];
  };
in {
  options.services.canicode.inventoryRevision = {
    enable = lib.mkEnableOption "the host-wide Canicode device inventory revision authority";
    users = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [];
      description = "Local Canicode and SSH accounts allowed to request device inventory revisions.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = cfg.users != [] && lib.all (name: builtins.hasAttr name config.users.users) cfg.users;
        message = "Canicode inventory revisions require at least one client and all clients must be local users.";
      }
    ];
    users.users.canicode-inventory = {
      isSystemUser = true;
      group = "canicode-inventory";
    };
    users.groups.canicode-inventory = {};
    users.groups.canicode-inventory-clients.members = cfg.users;

    # Start manually once at first cutover. Missing state after that is a recovery
    # incident, never permission to start numbering again at boot or on upgrade.
    systemd.services.canicode-inventory-init = {
      description = "Initialize the Canicode inventory counter once";
      unitConfig.OnSuccess = "canicode-inventory.socket";
      serviceConfig =
        serviceConfig
        // {
          Type = "oneshot";
          ExecStart = "${authority} init ${state}";
        };
    };
    systemd.sockets.canicode-inventory = {
      description = "Canicode device inventory revision requests";
      wantedBy = ["sockets.target"];
      unitConfig.ConditionPathExists = "${state}/inventory.sqlite";
      socketConfig = {
        ListenStream = "/run/canicode-inventory.sock";
        SocketGroup = "canicode-inventory-clients";
        SocketMode = "0660";
        RemoveOnStop = true;
      };
    };
    systemd.services.canicode-inventory = {
      description = "Canicode device inventory revision authority";
      requires = ["canicode-inventory.socket"];
      after = ["canicode-inventory.socket"];
      serviceConfig = serviceConfig // {ExecStart = "${authority} serve ${state}";};
    };
  };
}
