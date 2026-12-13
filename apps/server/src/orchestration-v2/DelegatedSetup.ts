// @effect-diagnostics nodeBuiltinImport:off - read-only Git tree and content check before the terminal accepts input.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import type { CoreSink } from "./CoreSink.ts";
import { digest } from "./CoreLedger.ts";

// The host supplies these approvals, never the checkout, launch request or plugin.
const approvals = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      projectRoot: Schema.String,
      tree: Schema.String,
      command: Schema.String,
      issuer: Schema.String,
      expires: Schema.String,
      allowAuto: Schema.Boolean,
    }),
  ),
);
const git = NodeUtil.promisify(NodeChildProcess.execFile);
const inspect = (cwd: string) =>
  Effect.tryPromise({
    try: async () => {
      const path = NodePath.join(cwd, "t3.json");
      const contents = await NodeFSP.readFile(path, "utf8").catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        },
      );
      if (contents === null) return null;
      const project = parseT3ProjectFile(contents);
      if (!project || (await NodeFSP.realpath(path)) !== path)
        throw new Error("Invalid setup definition");
      const scripts = project.scripts?.filter((s) => s.runOnWorktreeCreate) ?? [];
      const script = scripts[0];
      if (!script) return null;
      if (scripts.length !== 1) throw new Error("Ambiguous setup definition");
      const args = ["-C", cwd, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
      const options = { timeout: 10000, maxBuffer: 1024 * 1024 };
      const tree = (await git("git", [...args, "write-tree"], options)).stdout.trim();
      const changes = await git(
        "git",
        [...args, "diff-files", "--name-only", "--ignore-submodules=none"],
        options,
      );
      const untracked = await git("git", [...args, "ls-files", "--others"], options);
      const tracked = await git(
        "git",
        [...args, "ls-files", "--error-unmatch", "t3.json"],
        options,
      );
      if (!tracked.stdout || changes.stdout || untracked.stdout)
        throw new Error("Setup closure changed");
      return { tree, command: script.command, contents: digest(contents) };
    },
    catch: () => "SETUP_UNVERIFIED" as const,
  });

export const delegatedSetup = Effect.fn("Core.delegatedSetup")(function* (
  core: CoreSink,
  thread: string,
  projectRoot: string,
  cwd: string,
  script: string | undefined,
  config: string | undefined,
  permitted: Effect.Effect<boolean>,
) {
  const task = yield* core.ledger.task(thread);
  if (!task || task.role === "main") return undefined;
  const snapshot = yield* inspect(cwd).pipe(Effect.orElseSucceed(() => false as const));
  if (snapshot === null && !script) return { status: "not_configured" } as const;
  const binding = digest({
    projectRoot,
    cwd,
    snapshot,
    script,
    permission: task.permission_snapshot_ref,
  });
  const authorized = yield* Schema.decodeEffect(approvals)(config ?? "[]").pipe(
    Effect.orElseSucceed(() => []),
  );
  const time = yield* Clock.currentTimeMillis;
  const grant =
    snapshot &&
    authorized.find(
      (g) =>
        g.allowAuto &&
        g.projectRoot === projectRoot &&
        g.tree === snapshot.tree &&
        g.command === snapshot.command &&
        g.command === script &&
        Date.parse(g.expires) > time,
    );
  if (!grant || !(yield* permitted)) {
    yield* core.recordSetup(thread, binding, null, "skipped_unapproved", script);
    return { status: "skipped_unapproved" } as const;
  }
  const id = digest([thread, binding, grant]);
  yield* core.ledger.issue(grant.issuer, {
    id,
    objective: task.objective_id,
    thread,
    authorization: { kind: "setup" },
    binding,
    capability: task.permission_snapshot_ref,
    expires: grant.expires,
  });
  const attempt = yield* core.recordSetup(thread, binding, id, "running", grant.command);
  let offset = 0;
  let logFailed = false;
  const recheck = Effect.gen(function* () {
    if (!(yield* permitted) || (yield* core.setup(thread, binding)) !== id) return false;
    const current = yield* inspect(cwd);
    return current !== null && digest(current) === digest(snapshot);
  }).pipe(Effect.orElseSucceed(() => false));
  return {
    status: "running",
    command: grant.command,
    recheck,
    onOutput: (chunk: string) =>
      core.logSetup(task.objective_id, attempt, offset++, chunk).pipe(
        Effect.asVoid,
        Effect.catch(() =>
          Effect.sync(() => {
            logFailed = true;
          }),
        ),
      ),
    finish: (exit: number | null, evidence: string, skipped = false) =>
      core
        .finishSetup(thread, binding, attempt, exit, evidence, skipped)
        .pipe(
          Effect.andThen(
            Effect.suspend(() =>
              logFailed ? Effect.fail("SETUP_LOG_INCOMPLETE" as const) : Effect.void,
            ),
          ),
        ),
  } as const;
});
