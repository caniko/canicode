import * as NodeServices from "@effect/platform-node/NodeServices";
import type { CompiledThread } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { normalizeRepoPath } from "../../../../packages/shared/src/executionPlan/ownership.ts";
import { commitShaPattern, executionGit } from "./BaseRefAssembler.ts";

interface VerificationInput {
  worktreePath: string;
  baseSha: string;
  headSha: string;
  ownedFiles: CompiledThread["ownedFiles"];
}

const maxDiffBytes = 1024 * 1024;
const quoteAlternate = Schema.encodeSync(Schema.fromJsonString(Schema.String));
const raw = [
  "diff",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--ignore-submodules=none",
  "--no-renames",
  "--raw",
  "--no-abbrev",
  "-z",
];

function rejected(violations: string | Set<string>) {
  return {
    ok: false as const,
    violations: typeof violations === "string" ? [violations] : [...violations],
  };
}

// With rename detection off, each raw record has one path. Both ends of a move must pass.
function* changes(output: string) {
  const fields = output.split("\0");
  for (let i = 0; i < fields.length - 1; i += 2) {
    const [, mode, , oid, status] = fields[i]!.split(" ");
    yield { file: fields[i + 1]!, mode, oid, status };
  }
}

export const verifyOwnedDiff = Effect.fn("OwnedDiffVerifier.verifyOwnedDiff")(
  function* ({ worktreePath, baseSha, headSha, ownedFiles }: VerificationInput) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const owned = new Set<string>();
    for (const file of ownedFiles) {
      const normalized = normalizeRepoPath(file);
      if (!normalized.ok || normalized.isGlob || /(^|\/)\.git(\/|$)/iu.test(normalized.display)) {
        return rejected(file);
      }
      // Case folding is for detecting overlapping declarations, not granting access to aliases.
      owned.add(normalized.display);
    }
    if (!commitShaPattern.test(baseSha) || !commitShaPattern.test(headSha)) {
      return rejected("Expected full base and head commit SHAs.");
    }
    const root = yield* fs.realPath(worktreePath);
    const git = executionGit(root);
    if (
      (yield* git(["rev-parse", "--show-prefix", "--verify", "HEAD"])) !== `\n${headSha}\n` ||
      (yield* git(["rev-parse", "--verify", `${baseSha}^{commit}`])).trim() !== baseSha
    ) {
      return rejected("Expected the worker worktree root and reviewed commits.");
    }

    const violations = new Set<string>();
    const present = new Set<string>();
    const dirty = new Set<string>();
    const links = new Map<string, Set<string>>();
    // Check each boundary independently: an unstaged restore must not hide a commit or index edit.
    for (const revisions of [[baseSha, headSha], ["--cached", headSha], []]) {
      for (const { file, mode, oid, status } of changes(yield* git([...raw, ...revisions, "--"]))) {
        if (!owned.has(file) || status === "U" || mode === "160000") {
          violations.add(file);
          continue;
        }
        if (revisions[0] !== baseSha) dirty.add(file);
        if (status === "D") present.delete(file);
        else present.add(file);
        if (mode === "120000" && oid && !/^0+$/u.test(oid)) {
          const blobs = links.get(file) ?? new Set<string>();
          blobs.add(oid);
          links.set(file, blobs);
        }
      }
    }
    const entries = yield* git([
      "ls-files",
      "-v",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
    ]);
    for (const entry of entries.split("\0")) {
      if (!entry || entry.startsWith("H ")) continue;
      const file = entry.slice(2);
      // Skip-worktree and assume-unchanged entries can hide edits from diff.
      if (!entry.startsWith("? ") || !owned.has(file)) violations.add(file);
      else {
        present.add(file);
        dirty.add(file);
      }
    }

    const repoPath = (absolute: string) => path.relative(root, absolute).split(path.sep).join("/");
    const validLink = Effect.fn("OwnedDiffVerifier.validLink")(
      function* (file: string, storedTarget?: string) {
        const link = path.join(root, file);
        const parent = path.dirname(link);
        if (storedTarget === undefined && (yield* fs.realPath(parent)) !== parent) return false;
        const target = storedTarget ?? (yield* fs.readLink(link));
        const absolute = path.isAbsolute(target) ? target : `${parent}${path.sep}${target}`;
        if (!owned.has(repoPath(absolute))) return false;
        const resolved = yield* fs.realPath(storedTarget === undefined ? link : absolute);
        return owned.has(repoPath(resolved)) && (yield* fs.stat(resolved)).type === "File";
      },
      Effect.orElseSucceed(() => false),
    );
    const lstat = (file: string) =>
      fs.lstat(file).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
      );
    // A write through an existing link can leave the link itself unchanged in Git.
    for (const file of owned) {
      const absolute = path.join(root, file);
      const info = yield* lstat(absolute);
      if (info === null) {
        if (present.has(file)) violations.add(file);
        // ENOENT on a deleted leaf can also mean traversal through a dangling link.
        for (let dir = path.dirname(absolute); dir !== root; dir = path.dirname(dir)) {
          const parent = yield* lstat(dir);
          if (parent && parent.type !== "Directory") violations.add(file);
        }
      } else if (info.type === "SymbolicLink") {
        if (!(yield* validLink(file))) violations.add(file);
      } else if (info.type !== "File" || (yield* fs.realPath(absolute)) !== absolute) {
        violations.add(file);
      }
      // Check stored link targets too, even if a later edit replaced the link on disk.
      for (const oid of links.get(file) ?? []) {
        const target = yield* git(["cat-file", "blob", oid]);
        if (!(yield* validLink(file, target))) violations.add(file);
      }
    }
    if (violations.size) return rejected(violations);

    // Snapshot only verified dirty paths. Neither the worker index nor its object store gets
    // uncommitted content, and the reviewer sees a single net patch including new files.
    let env: Record<string, string> | undefined;
    if (dirty.size) {
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "canicode-diff-" });
      const objects = yield* git(["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
      env = {
        GIT_INDEX_FILE: path.join(temp, "index"),
        GIT_OBJECT_DIRECTORY: temp,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: quoteAlternate(objects.slice(0, -1)),
      };
      yield* git(["read-tree", "--no-sparse-checkout", headSha], { env });
      yield* git(["update-index", "--add", "--remove", "--", ...dirty], { env });
    }
    const revisions = env ? ["--cached", baseSha] : [baseSha, headSha];
    const patch = yield* git([...raw, "--patch", "--binary", ...revisions, "--"], {
      ...(env ? { env } : {}),
      maxBytes: maxDiffBytes,
    });
    const end = patch.indexOf("\0\0");
    if (!patch) return { ok: true as const, diffText: "", changedFiles: [] as string[] };
    if (end < 0) return rejected("Invalid Git patch.");
    const changedFiles: string[] = [];
    for (const { file, mode, oid } of changes(patch.slice(0, end + 1))) {
      if (!owned.has(file) || mode === "160000") return rejected(file);
      if (env && mode === "120000" && oid && !links.get(file)?.has(oid)) {
        const target = yield* git(["cat-file", "blob", oid], { env });
        if (!(yield* validLink(file, target))) return rejected(file);
      }
      changedFiles.push(file);
    }
    return { ok: true as const, diffText: patch.slice(end + 2), changedFiles };
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer),
  Effect.catch((error) =>
    Effect.succeed(
      rejected(
        error._tag === "OutputTooLarge"
          ? "Git output exceeds the review limit."
          : "Could not verify the Git diff.",
      ),
    ),
  ),
);
