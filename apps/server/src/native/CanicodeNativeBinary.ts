// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

export const resolveBinary = Effect.fn("CanicodeNativeBinary.resolve")(function* (
  environment?: NodeJS.ProcessEnv,
) {
  const env = environment ?? (yield* HostProcess.Environment);
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const name = platform === "win32" ? "canicode-native.exe" : "canicode-native";
  const dir = import.meta.dirname;
  const executableDir = NodePath.dirname(yield* HostProcess.ExecutablePath);
  const cargoDir = env.CARGO_BUILD_BUILD_DIR;
  const profilePaths = (target: string) => [
    NodePath.join(target, "release", name),
    NodePath.join(target, "debug", name),
  ];
  const override = env.CANICODE_NATIVE_BIN?.trim();
  const candidates = [
    ...(override ? [NodePath.resolve(override)] : []),
    NodePath.join(dir, name),
    NodePath.join(dir, "bin", name),
    NodePath.join(dir, "canicode-native", `${platform}-${architecture}`, name),
    NodePath.join(dir, "..", name),
    NodePath.join(executableDir, name),
    NodePath.join(executableDir, "..", "Resources", name),
    ...profilePaths(NodePath.resolve(dir, "../../../../target")),
    ...profilePaths(NodePath.resolve(dir, "../../../target")),
    ...(cargoDir
      ? [...profilePaths(NodePath.resolve(cargoDir)), NodePath.resolve(cargoDir, name)]
      : []),
  ];
  for (const candidate of candidates) {
    const executable = yield* Effect.promise(async () => {
      try {
        await NodeFS.promises.access(
          candidate,
          platform === "win32" ? NodeFS.constants.F_OK : NodeFS.constants.X_OK,
        );
        return (await NodeFS.promises.stat(candidate)).isFile();
      } catch {
        return false;
      }
    });
    if (executable) return candidate;
  }
  return undefined;
});
