import { DEFAULT_HOME_DIRECTORY, PRODUCT_ID } from "./productIdentity.ts";

/** Installation identity follows the built version, not updater preferences or ambient config. */
export function resolveChannelIdentity(version: string) {
  const prerelease = /^[^-+]+-([^.]+)/.exec(version)?.[1];
  const channel =
    prerelease === "preview" || prerelease === "pr"
      ? "preview"
      : prerelease === "nightly"
        ? "nightly"
        : "stable";
  const suffix = channel === "stable" ? "" : `-${channel}`;
  const serviceName = `${PRODUCT_ID}-v2${suffix}`;
  return {
    channel,
    homeDirectory: `${DEFAULT_HOME_DIRECTORY}${suffix}`,
    profileDirectory: `${PRODUCT_ID}-v2${suffix}`,
    serviceName,
    serviceLabel: `com.canicode.v2${channel === "stable" ? "" : `.${channel}`}.service`,
  } as const;
}
