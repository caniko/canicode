{lib}: let
  model = lib.types.nullOr (lib.types.submodule {
    options = {
      instanceId = lib.mkOption {
        type = lib.types.nonEmptyStr;
        description = "Configured provider instance or text generator ID.";
      };
      model = lib.mkOption {
        type = lib.types.nonEmptyStr;
        description = "Model ID advertised by this instance.";
      };
    };
  });
in {
  options = {
    systemPrompt = lib.mkOption {
      type = lib.types.nullOr (lib.types.addCheck lib.types.nonEmptyStr (s: builtins.stringLength s <= 8000 && lib.trim s != ""));
      default = null;
      description = "Default Autopilot instructions. Do not include secrets: the prompt is stored in the Nix store and sent to models.";
    };
    orchestratorModel = lib.mkOption {
      type = model;
      default = null;
      description = "Model for reviewing unsettled threads. Prefer a large context window. Null follows each project's text generation model.";
    };
    suborchestratorModel = lib.mkOption {
      type = model;
      default = null;
      description = "Model for delegated thread reviews. Null follows the orchestrator.";
    };
  };
  environment = cfg: let
    defaults = lib.filterAttrs (_: value: value != null) {
      autopilotSystemPrompt = cfg.systemPrompt;
      autopilotOrchestratorModelSelection = cfg.orchestratorModel;
      autopilotSuborchestratorModelSelection = cfg.suborchestratorModel;
    };
  in
    lib.optionalAttrs (defaults != {}) {
      CANICODE_AUTOPILOT_DEFAULTS = builtins.toJSON defaults;
    };
}
