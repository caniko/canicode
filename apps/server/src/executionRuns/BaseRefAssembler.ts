import * as NodeBuffer from "node:buffer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { ChildProcess } from "effect/process";
import * as Stream from "effect/Stream";

export const commitShaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

// A server started from a Git hook can inherit another checkout's repository and index.
export function executionGit(cwd: string) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^GIT_/iu.test(key) || /^GIT_(?:AUTHOR|COMMITTER)_/iu.test(key),
    ),
  );
  const options = [
    "--no-optional-locks",
    "--no-replace-objects",
    "--literal-pathspecs",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.untrackedCache=false",
    "-c",
    "core.splitIndex=false",
  ];
  return Effect.fn("ExecutionGit.run")(
    function* (args: string[], overrides?: { env?: Record<string, string>; maxBytes?: number }) {
      const child = yield* ChildProcess.make("git", [...options, ...args], {
        cwd,
        extendEnv: false,
        env: overrides?.env ? { ...env, ...overrides.env } : env,
        stdin: "ignore",
        stderr: "ignore",
      });
      const chunks: Uint8Array[] = [];
      let size = 0;
      yield* Stream.runForEach(child.stdout, (chunk) => {
        size += chunk.length;
        if (size > (overrides?.maxBytes ?? 8 * 1024 * 1024)) {
          return Effect.fail({ _tag: "OutputTooLarge" as const });
        }
        chunks.push(chunk);
        return Effect.void;
      });
      const code = yield* child.exitCode;
      const stdout =
        chunks.length === 1 && NodeBuffer.Buffer.isBuffer(chunks[0])
          ? chunks[0]
          : NodeBuffer.Buffer.concat(chunks, size);
      if (!NodeBuffer.isUtf8(stdout)) {
        return yield* Effect.fail({ _tag: "InvalidGitOutput" as const });
      }
      const text = stdout.toString();
      if (code === 1 && args[0] === "merge-tree") {
        const conflictFiles = text.split("\0").slice(1).filter(Boolean);
        return yield* Effect.fail({ _tag: "MergeConflict" as const, conflictFiles });
      }
      if (code !== 0) return yield* Effect.fail({ _tag: "GitFailed" as const });
      return text;
    },
    Effect.scoped,
    Effect.timeout("30 seconds"),
  );
}

interface AssemblyInput {
  repoRoot: string;
  rootBaseRef: string;
  predecessorShas: readonly string[];
  runId: string;
  planThreadId: string;
}

function failure(message: string, conflictFiles: string[] = []) {
  return { ok: false as const, conflictFiles, message };
}

const refComponent = /^[\w-]+(?:\.[\w-]+)*$/u;

export const assembleBaseRef = Effect.fn("BaseRefAssembler.assembleBaseRef")(
  function* ({ repoRoot, rootBaseRef, predecessorShas, runId, planThreadId }: AssemblyInput) {
    const git = executionGit(repoRoot);
    const resolve = (ref: string) =>
      git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).pipe(
        Effect.map((out) => out.trim()),
      );
    for (const sha of predecessorShas) {
      if (!commitShaPattern.test(sha) || (yield* resolve(sha)) !== sha) {
        return failure("Expected a reviewed commit SHA.");
      }
    }
    if (predecessorShas.length === 1) {
      const commitSha = predecessorShas[0]!;
      return { ok: true as const, baseRef: commitSha, commitSha };
    }
    if (!rootBaseRef || (rootBaseRef.startsWith("-") && rootBaseRef !== "-")) {
      return failure("Invalid root base ref.");
    }
    let commitSha = yield* resolve(rootBaseRef === "-" ? "@{-1}" : rootBaseRef);
    if (predecessorShas.length === 0) {
      return { ok: true as const, baseRef: rootBaseRef, commitSha };
    }
    if (!refComponent.test(runId) || !refComponent.test(planThreadId)) {
      return failure("Invalid execution run ref.");
    }
    const baseRef = `refs/canicode/exec-runs/${runId}/${planThreadId}`;
    for (const sha of predecessorShas) {
      const ancestor = (yield* git(["merge-base", commitSha, sha])).trim();
      if (ancestor === sha) continue;
      if (ancestor === commitSha) {
        commitSha = sha;
        continue;
      }

      // merge-tree uses a private in-memory index. No checkout, MERGE_HEAD or cleanup window.
      const tree = yield* git([
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--no-messages",
        "-z",
        commitSha,
        sha,
      ]);
      commitSha = (yield* git([
        "commit-tree",
        tree.slice(0, -1),
        "-p",
        commitSha,
        "-p",
        sha,
        "-m",
        `Assemble ${baseRef}`,
      ])).trim();
    }
    // Publish only the complete merge, never following an existing symbolic ref.
    yield* git(["update-ref", "--no-deref", baseRef, commitSha]);
    return { ok: true as const, baseRef, commitSha };
  },
  Effect.provide(NodeServices.layer),
  Effect.catch((error) =>
    Effect.succeed(
      error._tag === "MergeConflict"
        ? failure("Reviewed predecessors conflict.", error.conflictFiles)
        : failure("Could not assemble the Git base ref."),
    ),
  ),
);
