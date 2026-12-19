import {
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  WS_METHODS,
  clientRpcRequiredScopes,
  type AuthEnvironmentScope,
  type ClientGuardedRpcTag,
} from "@t3tools/contracts";

// These Wave 1 RPCs have server scopes but do not yet have client guard entries in contracts.
const runtimeScopes = {
  [WS_METHODS.serverListAllAcpRegistrySessions]: AuthOrchestrationReadScope,
  [WS_METHODS.serverListAcpRegistryProjects]: AuthOrchestrationReadScope,
  [WS_METHODS.serverListAcpRegistryExtensions]: AuthOrchestrationReadScope,
  [WS_METHODS.serverSetAcpRegistryExtensionSource]: AuthProvidersManageScope,
  [WS_METHODS.ompLoginListProviders]: AuthProvidersManageScope,
  [WS_METHODS.ompLoginSubscribe]: AuthProvidersManageScope,
  [WS_METHODS.ompMcpList]: AuthProvidersManageScope,
  [WS_METHODS.ompMcpAuthSubscribe]: AuthProvidersManageScope,
  [WS_METHODS.clientSettingsSubscribe]: AuthOrchestrationReadScope,
  [WS_METHODS.composerDraftsSubscribe]: AuthOrchestrationReadScope,
  [WS_METHODS.webPushGetPublicKey]: AuthOrchestrationReadScope,
  [WS_METHODS.webPushSubscribe]: AuthOrchestrationReadScope,
  [WS_METHODS.webPushUnsubscribe]: AuthOrchestrationReadScope,
} as const;

type RuntimeScopedRpc = keyof typeof runtimeScopes;
export type RuntimeGuardedRpcTag = ClientGuardedRpcTag | RuntimeScopedRpc;

export function runtimeRpcRequiredScopes(
  method: string,
  input: unknown,
): readonly AuthEnvironmentScope[] {
  const scopes = clientRpcRequiredScopes(method, input);
  return scopes.length === 0 && Object.hasOwn(runtimeScopes, method)
    ? [runtimeScopes[method as RuntimeScopedRpc]]
    : scopes;
}
