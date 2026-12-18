import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import { Argument, Command, Flag } from "effect/cli";
import * as CliError from "effect/cli/CliError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

// Check the resolved root before the external inventory program walks anything,
// not later when its output comes back through `project import`.
export const projectSyncCommand = Command.make("sync", {
  permittedRoots: Flag.String("permitted-root").pipe(Flag.atLeast(1)),
  program: Argument.String("program"),
  args: Argument.variadic(Argument.String("args")),
}).pipe(
  Command.withDescription("Run a project importer inside the permitted workspace roots."),
  Command.withHandler(
    Effect.fn("Project.sync")(function* ({ permittedRoots, program, args }) {
      const env = yield* HostProcess.Environment;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = env.CANIX_WORKSPACE_ROOT;
      if (!root || !path.isAbsolute(root)) {
        return yield* new CliError.UserError({
          cause: "Expected absolute CANIX_WORKSPACE_ROOT",
        });
      }
      const workspace = yield* fs
        .realPath(root)
        .pipe(Effect.mapError((cause) => new CliError.UserError({ cause })));
      let allowed = false;
      for (const candidate of permittedRoots) {
        if (!path.isAbsolute(candidate)) continue;
        const resolved = yield* Effect.result(fs.realPath(candidate));
        if (Result.isFailure(resolved)) continue;
        const rel = path.relative(resolved.success, workspace);
        if (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`)) {
          allowed = true;
          break;
        }
      }
      if (!allowed) {
        return yield* new CliError.UserError({
          cause: "Resolved workspace root is outside permitted roots",
        });
      }
      const exitCode = yield* spawner
        .exitCode(
          ChildProcess.make(program, args, {
            stdin: "inherit",
            stdout: "inherit",
            stderr: "inherit",
            env: { CANIX_WORKSPACE_ROOT: workspace },
            extendEnv: true,
          }),
        )
        .pipe(Effect.mapError((cause) => new CliError.UserError({ cause })));
      if (exitCode !== 0) {
        return yield* new CliError.UserError({
          cause: `Project sync failed: ${exitCode}`,
        });
      }
    }),
  ),
);
