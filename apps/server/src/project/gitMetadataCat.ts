import { composeWorkspaceConsumerEnv } from "@t3tools/provider-core/server/workspaceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { anchorResolvedExecutablePath, resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

// Keep executable lookup and the spawned helper on the same unwound POSIX host environment.
export const resolveGitMetadataCat = Effect.fnUntraced(function* (
  hostEnvironment: NodeJS.ProcessEnv,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
) {
  const env = composeWorkspaceConsumerEnv({
    kind: "provider",
    baseEnv: hostEnvironment,
    isWindows: false,
    delta: {},
  }).env;
  const resolved = yield* resolveCommandPath("cat", { env }).pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.orElseSucceed(() => null),
  );
  if (
    resolved === null &&
    !(yield* fileSystem.exists("/bin/cat").pipe(Effect.orElseSucceed(() => false)))
  ) {
    return undefined;
  }
  return {
    command: resolved === null ? "/bin/cat" : anchorResolvedExecutablePath(resolved, "linux"),
    env,
    extendEnv: false as const,
  };
});
