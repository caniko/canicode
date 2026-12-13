export const PRODUCT_ID = "canicode";
export const DEFAULT_HOME_DIRECTORY = ".canicode-v2";
export const DEV_HOME_DIRECTORY = ".canicode-dev";
export const NPM_CLI_PACKAGE = "@canicode/cli";
export const PRODUCT_HOME_MARKER = ".product-identity";
export const PRODUCT_RUNTIME_MARKER = ".install-product";
const PRODUCT_RELEASE_REPOSITORY = "caniko/canicode";
export const PRODUCT_RELEASE_BASE_URL = `https://github.com/${PRODUCT_RELEASE_REPOSITORY}/releases/download`;
export const productReleaseIndexPageUrl = (page: number) =>
  `https://api.github.com/repos/${PRODUCT_RELEASE_REPOSITORY}/releases?per_page=100&page=${page}`;

export function stripUpstreamEnvironment(env: Record<string, string | undefined>): void {
  for (const name of Object.keys(env)) {
    const upper = name.toUpperCase();
    if (upper.startsWith("T3CODE_") && upper !== "T3CODE_HOME") delete env[name];
  }
}

export const isProductIdentity = (value: string) => value.trim() === PRODUCT_ID;

export const isProductRuntimeComplete = (versionMarker: string, version: string, product: string) =>
  isProductIdentity(product) && versionMarker.trim() === version;

/** Remap Canicode settings; only the legacy home is accepted as upstream input. */
export function applyProductEnvironment(env: Record<string, string | undefined>): void {
  stripUpstreamEnvironment(env);
  for (const name of Object.keys(env)) {
    const upper = name.toUpperCase();
    if (!upper.startsWith("CANICODE_") || upper === "CANICODE_HOME") continue;
    if (name !== upper && env[upper] !== undefined) continue;
    env[`T3CODE_${upper.slice("CANICODE_".length)}`] = env[name];
  }
}
