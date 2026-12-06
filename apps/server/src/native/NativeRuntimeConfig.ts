import type * as ServerConfig from "../config.ts";

export interface NativeRuntimeOptions {
  readonly wgInterface?: string | undefined;
  readonly allowedCidrs?: ReadonlyArray<string> | undefined;
  readonly tls?: { readonly cert: string; readonly key: string } | undefined;
  readonly disableProcessMonitor?: boolean | undefined;
  readonly cloudflareAccess?: boolean | undefined;
}

export const nativeRuntimeOptions = Symbol("canicode/nativeRuntimeOptions");

export type WithNativeRuntimeOptions = ServerConfig.ServerConfig["Service"] & {
  readonly [nativeRuntimeOptions]?: NativeRuntimeOptions;
};

export const enabled = (value: string | undefined) => value === "1" || value === "true";

export const parseCidrs = (value: string | undefined) => value?.split(/[,\s]+/u).filter(Boolean);

export function optionsFromEnvironment(env: NodeJS.ProcessEnv): NativeRuntimeOptions {
  const cert = env.CANICODE_TLS_CERT?.trim();
  const key = env.CANICODE_TLS_KEY?.trim();
  return {
    wgInterface: env.CANICODE_WG_INTERFACE?.trim() || undefined,
    allowedCidrs: parseCidrs(env.CANICODE_WG_CIDRS),
    tls: cert && key ? { cert, key } : undefined,
    disableProcessMonitor: enabled(env.CANICODE_DISABLE_PROCESS_MONITOR),
    cloudflareAccess: enabled(env.CANICODE_ENABLE_CLOUDFLARE_ACCESS),
  };
}

export function runtimeOptions(config: WithNativeRuntimeOptions): NativeRuntimeOptions {
  return config[nativeRuntimeOptions] ?? optionsFromEnvironment(process.env);
}
