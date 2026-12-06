import * as Context from "effect/Context";
import type * as ServerConfig from "../config.ts";

export interface NativeRuntimeOptions {
  readonly wgInterface?: string | undefined;
  readonly allowedCidrs?: ReadonlyArray<string> | undefined;
  readonly tls?: { readonly cert: string; readonly key: string } | undefined;
  readonly disableProcessMonitor?: boolean | undefined;
  readonly cloudflareAccess?: boolean | undefined;
  readonly peerMesh?: boolean | undefined;
  readonly edge?:
    | {
        readonly enabled: true;
        readonly requireWireguard: boolean;
        readonly lan?: boolean | undefined;
        readonly externalEdgeUrl?: string | undefined;
        readonly edgePort?: number | undefined;
      }
    | undefined;
}

export interface EdgeEndpoint {
  readonly edgeUrl: string;
  readonly wgInterface?: string;
  readonly tlsEnabled: boolean;
}

export const ActiveEdge = Context.Reference<EdgeEndpoint | undefined>("canicode/ActiveEdge", {
  defaultValue: () => undefined,
});

export const nativeRuntimeOptions = Symbol("canicode/nativeRuntimeOptions");

export type WithNativeRuntimeOptions = ServerConfig.ServerConfig["Service"] & {
  readonly [nativeRuntimeOptions]?: NativeRuntimeOptions;
};

export const enabled = (value: string | undefined) => value === "1" || value === "true";

export const disabled = (value: string | undefined) => value === "0" || value === "false";

export const parseBoolEnv = (value: string | undefined): boolean | undefined =>
  enabled(value) ? true : disabled(value) ? false : undefined;

export const parseCidrs = (value: string | undefined) => value?.split(/[,\s]+/u).filter(Boolean);

export function parseEdgeUrl(value: string): URL | undefined {
  const url = URL.parse(value);
  if (
    url &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    !url.username &&
    !url.password &&
    url.pathname === "/" &&
    !url.search &&
    !url.hash &&
    url.hostname !== "0.0.0.0" &&
    url.hostname !== "[::]"
  )
    return url;
  return undefined;
}

export function optionsFromEnvironment(env: NodeJS.ProcessEnv): NativeRuntimeOptions {
  const cert = env.CANICODE_TLS_CERT?.trim();
  const key = env.CANICODE_TLS_KEY?.trim();
  const wgInterface = env.CANICODE_WG_INTERFACE?.trim() || undefined;
  const externalEdgeUrl = env.CANICODE_EDGE_URL?.trim() || undefined;
  const requireWireguard =
    !disabled(env.CANICODE_WG_ENABLED) &&
    (wgInterface !== undefined || enabled(env.CANICODE_WG_ENABLED));
  const tls = cert && key ? { cert, key } : undefined;
  return {
    wgInterface,
    allowedCidrs: parseCidrs(env.CANICODE_WG_CIDRS),
    tls,
    peerMesh: parseBoolEnv(env.CANICODE_PEER_MESH_ENABLED),
    edge:
      requireWireguard || tls || externalEdgeUrl
        ? {
            enabled: true,
            requireWireguard,
            lan: enabled(env.CANICODE_LAN),
            externalEdgeUrl,
          }
        : undefined,
    disableProcessMonitor: enabled(env.CANICODE_DISABLE_PROCESS_MONITOR),
    cloudflareAccess: enabled(env.CANICODE_ENABLE_CLOUDFLARE_ACCESS),
  };
}

export function runtimeOptions(config: WithNativeRuntimeOptions): NativeRuntimeOptions {
  return config[nativeRuntimeOptions] ?? optionsFromEnvironment(process.env);
}
