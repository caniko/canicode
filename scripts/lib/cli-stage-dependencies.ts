export const STAGE_INSTALL_ARGS = ["install", "--prod"] as const;

type Platform = "linux" | "mac" | "win";
type Architecture = "arm64" | "x64";

export function resolveFffNativeDependencies(
  platform: Platform,
  arch: Architecture,
  version: string,
) {
  const target =
    platform === "mac"
      ? `darwin-${arch}`
      : platform === "win"
        ? `win32-${arch}`
        : `linux-${arch}-gnu`;
  return { [`@ff-labs/fff-bin-${target}`]: version };
}

export function createStageWorkspaceConfig({
  platform,
  arch,
  allowBuilds,
  patchedDependencies,
  overrides,
}: {
  readonly platform: Platform;
  readonly arch: Architecture;
  readonly allowBuilds?: Record<string, boolean>;
  readonly patchedDependencies?: Record<string, string>;
  readonly overrides?: Record<string, string>;
}) {
  const os = platform === "mac" ? "darwin" : platform === "win" ? "win32" : "linux";
  return {
    supportedArchitectures: {
      os: [os],
      cpu: [arch],
      ...(platform === "linux" ? { libc: ["glibc"] } : {}),
    },
    ...(allowBuilds && Object.keys(allowBuilds).length > 0 ? { allowBuilds } : {}),
    ...(patchedDependencies && Object.keys(patchedDependencies).length > 0
      ? { patchedDependencies }
      : {}),
    ...(overrides && Object.keys(overrides).length > 0 ? { overrides } : {}),
  };
}

export function createStagePatchedDependencies(
  patchedDependencies: Record<string, string>,
  dependencies: Record<string, unknown>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(patchedDependencies).filter(([key]) => {
      const separator = key.lastIndexOf("@");
      return Object.hasOwn(dependencies, separator > 0 ? key.slice(0, separator) : key);
    }),
  );
}
