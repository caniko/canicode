import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { Argument, Command, Flag } from "effect/cli";

// Check the resolved root before the external inventory program walks anything,
// not later when its output comes back through `project import`.
export const projectSyncCommand = Command.make("sync", {
  permittedRoots: Flag.String("permitted-root").pipe(Flag.atLeast(1)),
  program: Argument.String("program"),
  args: Argument.variadic(Argument.String("args")),
}).pipe(
  Command.withDescription("Run a project importer inside the permitted workspace roots."),
  Command.withHandler(({ permittedRoots, program, args }) =>
    Effect.try({
      try: () => {
        const root = process.env.CANIX_WORKSPACE_ROOT;
        if (!root || !NodePath.isAbsolute(root)) throw new Error("Expected absolute CANIX_WORKSPACE_ROOT");
        const workspace = NodeFS.realpathSync(root);
        const allowed = permittedRoots.some((path) => {
          if (!NodePath.isAbsolute(path)) return false;
          try {
            const rel = NodePath.relative(NodeFS.realpathSync(path), workspace);
            return !NodePath.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${NodePath.sep}`);
          } catch {
            return false;
          }
        });
        if (!allowed) throw new Error("Resolved workspace root is outside permitted roots");
        const result = NodeChildProcess.spawnSync(program, args, {
          stdio: "inherit",
          env: { ...process.env, CANIX_WORKSPACE_ROOT: workspace },
        });
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error(`Project sync failed: ${result.signal ?? result.status}`);
      },
      catch: (cause) => cause instanceof Error ? cause : new Error("Project sync failed"),
    }),
  ),
);
