{lib}: let
  modelOption = lib.types.submodule {
    options = {
      id = lib.mkOption {
        type = lib.types.nonEmptyStr;
        description = "Provider option ID.";
      };
      value = lib.mkOption {
        type = lib.types.either lib.types.nonEmptyStr lib.types.bool;
        description = "Value for this provider option.";
      };
    };
  };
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
      options = lib.mkOption {
        type = lib.types.nullOr (lib.types.listOf modelOption);
        default = null;
        description = "Provider options for this model, such as thinking effort.";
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
      description = "Model for reviewing unsettled threads. Null follows the project's text generation override, then the fallback model.";
    };
    fallbackOrchestratorModel = lib.mkOption {
      type = model;
      default = null;
      description = "Review model when neither an orchestrator nor a project text generation model is set. Null follows the environment's text generation model.";
    };
    suborchestratorModel = lib.mkOption {
      type = model;
      default = null;
      description = "Model for delegated thread reviews. Null follows the orchestrator.";
    };
  };
  environment = cfg: let
    defaults = lib.filterAttrsRecursive (_: value: value != null) {
      autopilotSystemPrompt = cfg.systemPrompt;
      autopilotOrchestratorModelSelection = cfg.orchestratorModel;
      autopilotFallbackOrchestratorModelSelection = cfg.fallbackOrchestratorModel;
      autopilotSuborchestratorModelSelection = cfg.suborchestratorModel;
    };
  in
    lib.optionalAttrs (defaults != {}) {
      CANICODE_AUTOPILOT_DEFAULTS = builtins.toJSON defaults;
    };
}
