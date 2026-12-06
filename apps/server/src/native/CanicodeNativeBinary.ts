// @effect-diagnostics nodeBuiltinImport:off
import { constants, promises as fs } from "node:fs";
// @effect-diagnostics nodeBuiltinImport:off
import { dirname, join, resolve } from "node:path";
import * as Effect from "effect/Effect";

export const resolveBinary = Effect.fn("CanicodeNativeBinary.resolve")(function* (
  env: NodeJS.ProcessEnv = process.env,
) {
  const name = process.platform === "win32" ? "canicode-native.exe" : "canicode-native";
  const dir = import.meta.dirname;
  const executableDir = dirname(process.execPath);
  const cargoDir = env.CARGO_BUILD_BUILD_DIR;
  const profilePaths = (target: string) => [
    join(target, "release", name),
    join(target, "debug", name),
  ];
  const override = env.CANICODE_NATIVE_BIN?.trim();
  const candidates = [
    ...(override ? [resolve(override)] : []),
    join(dir, name),
    join(dir, "bin", name),
    join(dir, "canicode-native", `${process.platform}-${process.arch}`, name),
    join(dir, "..", name),
    join(executableDir, name),
    join(executableDir, "..", "Resources", name),
    ...profilePaths(resolve(dir, "../../../../target")),
    ...profilePaths(resolve(dir, "../../../target")),
    ...(cargoDir ? [...profilePaths(resolve(cargoDir)), resolve(cargoDir, name)] : []),
  ];
  for (const candidate of candidates) {
    const executable = yield* Effect.promise(async () => {
      try {
        await fs.access(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK);
        return (await fs.stat(candidate)).isFile();
      } catch {
        return false;
      }
    });
    if (executable) return candidate;
  }
  return undefined;
});
