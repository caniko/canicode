{self}: {
  config,
  lib,
  pkgs,
  ...
}: let
  cfg = config.programs.canicode;
  inherit (pkgs.stdenv.hostPlatform) system isLinux;
  packages = self.packages.${system};
  privacyEnvironment = {DO_NOT_TRACK = "1";};
  serviceHome =
    if cfg.homeDir != null
    then cfg.homeDir
    else "${config.home.homeDirectory}/.canicode-v2";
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
  };

  config = lib.mkIf cfg.enable (lib.mkMerge [
    {
      assertions = [
        {
          assertion = !cfg.service.enable || isLinux;
          message = "programs.canicode.service.enable requires Linux with a systemd user manager.";
        }
      ];
      home.packages = [cfg.package] ++ lib.optional cfg.installDesktop cfg.desktopPackage;
      home.sessionVariables = privacyEnvironment // lib.optionalAttrs (cfg.homeDir != null) {CANICODE_HOME = cfg.homeDir;};
    }
    (lib.mkIf (cfg.service.enable && isLinux) {
      systemd.user.services.canicode = {
        Unit = {Description = "Canicode server";};
        Service = {
          ExecStart = "${lib.getExe cfg.package} serve --no-startup-pairing";
          Environment = lib.mapAttrsToList (name: value: ''"${name}=${lib.escape ["\\" "\""] value}"'') (privacyEnvironment // {CANICODE_HOME = serviceHome;});
          Restart = "on-failure";
          RestartPreventExitStatus = 78;
          RestartSec = 2;
          UMask = "0077";
          NoNewPrivileges = true;
        };
        Install.WantedBy = ["default.target"];
      };
    })
  ]);
}
