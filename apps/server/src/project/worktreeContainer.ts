import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  anchorResolvedExecutablePath,
  resolvePhysicalDirectoryPathDetailed,
  usesWindowsPhysicalPathSemantics,
} from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import { explicitBareRepositoryEnv, unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";

export const stripGitMetadataTrailingNewlines = (contents: string): string =>
  contents.replace(/[\r\n]+$/u, "");

export const parseGitfileTarget = (contents: string): string | undefined => {
  const prefix = "gitdir: ";
  if (!contents.startsWith(prefix)) return undefined;
  const target = stripGitMetadataTrailingNewlines(contents.slice(prefix.length));
  return target === "" ? undefined : target;
};

// Resolve POSIX `..` physically across symlinks and anchor Windows pointers to baseDir's drive.
export const resolveGitDirectoryPointerDetailed = Effect.fnUntraced(function* (
  baseDir: string,
  rawTarget: string,
  isWindows: boolean,
) {
  const winSemantics = usesWindowsPhysicalPathSemantics(isWindows, rawTarget, baseDir);
  const rawJoined = anchorResolvedExecutablePath(
    rawTarget,
    winSemantics ? "win32" : "linux",
    baseDir,
  );
  return yield* resolvePhysicalDirectoryPathDetailed(rawJoined, winSemantics, baseDir);
});

export const resolveGitDirectoryPointer = Effect.fnUntraced(function* (
  baseDir: string,
  rawTarget: string,
  isWindows: boolean,
) {
  const outcome = yield* resolveGitDirectoryPointerDetailed(baseDir, rawTarget, isWindows);
  return outcome.kind === "ok" ? outcome.path : undefined;
});

/**
 * Resolves a Git file pointer (such as `<commonGitDir>/worktrees/<name>/gitdir` pointing to
 * `<linkedRoot>/.git`) by physically resolving its parent directory against `baseDir` without
 * lexically folding `..` across symlinks on POSIX. Anchors Windows root-relative pointers against
 * `baseDir` and distinguishes `ok`, clean `missing`, and I/O/access `error`.
 */
export const resolveGitFilePointerDetailed = Effect.fnUntraced(function* (
  baseDir: string,
  rawTarget: string,
  isWindows: boolean,
) {
  const path = yield* Path.Path;
  const winSemantics = usesWindowsPhysicalPathSemantics(isWindows, rawTarget, baseDir);
  const rawJoined = anchorResolvedExecutablePath(
    rawTarget,
    winSemantics ? "win32" : "linux",
    baseDir,
  );
  const trimmedTrailing = rawJoined.replace(winSemantics ? /[\\/]+$/u : /\/+$/u, "");
  const lastSep = winSemantics
    ? Math.max(trimmedTrailing.lastIndexOf("/"), trimmedTrailing.lastIndexOf("\\"))
    : trimmedTrailing.lastIndexOf("/");
  const leaf = lastSep >= 0 ? trimmedTrailing.slice(lastSep + 1) : trimmedTrailing;
  if (lastSep >= 0 && leaf.length > 0 && leaf !== "." && leaf !== "..") {
    let rawParent =
      lastSep === 0
        ? winSemantics
          ? trimmedTrailing.slice(0, 1)
          : "/"
        : trimmedTrailing.slice(0, lastSep);
    // R67: Preserve Windows drive roots (`C:\.git` -> `C:\`, not drive-relative `C:`).
    if (winSemantics && /^[a-zA-Z]:$/u.test(rawParent)) {
      rawParent = `${rawParent}\\`;
    }
    const parentOutcome = yield* resolvePhysicalDirectoryPathDetailed(
      rawParent,
      winSemantics,
      baseDir,
    );
    if (parentOutcome.kind === "ok") {
      return {
        kind: "ok" as const,
        filePath: path.join(parentOutcome.path, leaf),
        parentDir: parentOutcome.path,
      };
    }
    if (parentOutcome.kind === "error") {
      return {
        kind: "error" as const,
      };
    }
  }
  const lexicalFilePath = path.resolve(baseDir, rawJoined);
  return {
    kind: "missing" as const,
    lexicalFilePath,
    lexicalParentDir: path.dirname(lexicalFilePath),
  };
});

export const resolveGitFilePointer = Effect.fnUntraced(function* (
  baseDir: string,
  rawTarget: string,
  isWindows: boolean,
) {
  const path = yield* Path.Path;
  const detailed = yield* resolveGitFilePointerDetailed(baseDir, rawTarget, isWindows);
  if (detailed.kind === "ok" || detailed.kind === "missing") {
    return detailed;
  }
  const winSemantics = usesWindowsPhysicalPathSemantics(isWindows, rawTarget, baseDir);
  const rawJoined = anchorResolvedExecutablePath(
    rawTarget,
    winSemantics ? "win32" : "linux",
    baseDir,
  );
  const lexicalFilePath = path.resolve(baseDir, rawJoined);
  return {
    kind: "missing" as const,
    lexicalFilePath,
    lexicalParentDir: path.dirname(lexicalFilePath),
  };
});

const splitNul = (stdout: string) => stdout.split("\0").filter((entry) => entry !== "");

/**
 * Whether a folder only holds a repository's metadata and worktrees: its `.git` file points at
 * metadata inside it, a linked worktree lives inside it, and either the repository is bare or it
 * has commits but no index. A checkout whose tracked files are all deleted keeps its index, and a
 * fresh one has no commit. Anything this cannot establish answers false.
 */
export const makeIsWorktreeContainer = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const env = {
    ...unsetInheritedRepositoryEnv(process.env, platform),
    ...explicitBareRepositoryEnv(process.env, platform),
  };

  const realPath = (target: string) => fileSystem.realPath(target).pipe(Effect.option);
  const isInside = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };

  return Effect.fn("ProjectService.isWorktreeContainer")(function* (workspaceRoot: string) {
    // A `.git` directory is an ordinary checkout, so only a gitfile costs any Git process.
    const gitfileTarget = yield* fileSystem.readFileString(path.join(workspaceRoot, ".git")).pipe(
      Effect.map(parseGitfileTarget),
      Effect.orElseSucceed(() => undefined),
    );
    if (gitfileTarget === undefined) return false;
    const root = yield* realPath(workspaceRoot);
    if (root._tag === "None") return false;
    // R67: Resolve `.git` gitfile targets physically without folding `..` across symlinks.
    const gitDir = yield* resolveGitDirectoryPointer(
      root.value,
      gitfileTarget,
      platform === "win32",
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    if (gitDir === undefined) return false;
    if (!isInside(root.value, gitDir)) return false;

    const git = (args: ReadonlyArray<string>) =>
      processRunner
        .run({
          command: "git",
          args: ["-C", workspaceRoot, ...args],
          env,
          timeoutBehavior: "timedOutResult",
        })
        .pipe(
          Effect.map((result) => (result.code === 0 && !result.timedOut ? result.stdout : null)),
          Effect.orElseSucceed(() => null),
        );

    // Initializing Git in a bare container clears core.bare, so it is refused while still bare.
    const isBare = yield* git(["rev-parse", "--is-bare-repository"]);
    if (isBare === null) return false;
    if (isBare.trim() !== "true") {
      const hasCommit = yield* git(["rev-parse", "--quiet", "--verify", "HEAD^{commit}"]);
      if (hasCommit === null) return false;
      const hasIndex = yield* fileSystem
        .exists(path.join(gitDir, "index"))
        .pipe(Effect.orElseSucceed(() => true));
      if (hasIndex) return false;
    }

    // Pre-2.36 Git rejects worktree list -z; normalize its line output to NUL records.
    const worktrees =
      (yield* git(["worktree", "list", "--porcelain", "-z"])) ??
      (yield* git(["worktree", "list", "--porcelain"]))?.replaceAll("\n", "\0") ??
      null;
    if (worktrees === null) return false;
    // The first entry is the main worktree, which Git reports as the metadata directory here.
    const linkedWorktreePaths = splitNul(worktrees)
      .filter((field) => field.startsWith("worktree "))
      .slice(1)
      .map((field) => field.slice("worktree ".length));
    for (const worktreePath of linkedWorktreePaths) {
      const worktree = yield* realPath(worktreePath);
      if (worktree._tag === "Some" && isInside(root.value, worktree.value)) return true;
    }
    return false;
  });
});
