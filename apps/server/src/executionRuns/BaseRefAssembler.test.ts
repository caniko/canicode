import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect } from "vite-plus/test";
import { assembleBaseRef, executionGit } from "./BaseRefAssembler.ts";
import { verifyOwnedDiff } from "./OwnedDiffVerifier.ts";

const scopedRef = "refs/canicode/exec-runs/run-1/T4";
const repository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "canicode-git-" });
  const root = path.join(dir, "worker repo");
  const file = (name: string) => path.join(root, name);
  yield* fs.makeDirectory(file("src"), { recursive: true });
  const run = executionGit(root);
  const git = (...args: string[]) => run(args);
  yield* git("init", "-q", "-b", "main");
  yield* git("config", "--local", "user.name", "Git fixture");
  yield* git("config", "--local", "user.email", "fixture@example.invalid");
  const write = (name: string, value: string) => fs.writeFileString(file(name), value);
  const commit = Effect.fn("test.commit")(function* (parent?: string) {
    yield* git("add", "-A");
    const tree = (yield* git("write-tree")).trim();
    const sha = (yield* git(
      "commit-tree",
      tree,
      ...(parent ? ["-p", parent] : []),
      "-m",
      "fixture",
    )).trim();
    yield* git("update-ref", "HEAD", sha);
    return sha;
  });
  yield* write("src/shared file", "base\n");
  yield* write("protected", "untouched\n");
  const baseSha = yield* commit();
  const branch = Effect.fn("test.branch")(function* (name: string, target: string) {
    yield* git("switch", "-q", "-c", name, "main");
    yield* write(target, `${name}\n`);
    return yield* commit(baseSha);
  });
  const assemble = (predecessorShas: string[], runId = "run-1") =>
    assembleBaseRef({
      repoRoot: root,
      rootBaseRef: "main",
      predecessorShas,
      runId,
      planThreadId: "T4",
    });
  const verify = (ownedFiles: string[], headSha = baseSha) =>
    verifyOwnedDiff({ worktreePath: root, baseSha, headSha, ownedFiles });
  const checkout = Effect.gen(function* () {
    return {
      head: yield* git("rev-parse", "HEAD"),
      branch: yield* git("symbolic-ref", "HEAD"),
      index: yield* fs.readFile(file(".git/index")),
      worktrees: yield* git("worktree", "list", "--porcelain"),
      unstaged: yield* git("diff", "--binary"),
      status: yield* git("status", "--porcelain=v1", "-z"),
    };
  });
  return { fs, file, git, write, commit, baseSha, branch, assemble, verify, checkout };
});

describe("assembleBaseRef", () => {
  it.live("uses the root or sole reviewed SHA without publishing a merge", () =>
    Effect.gen(function* () {
      const { git, baseSha, branch, assemble, checkout } = yield* repository;
      const one = yield* branch("one", "one");
      const before = yield* checkout;
      expect(yield* assemble([])).toEqual({ ok: true, baseRef: "main", commitSha: baseSha });
      expect(yield* assemble([one])).toEqual({ ok: true, baseRef: one, commitSha: one });
      expect(yield* git("for-each-ref", scopedRef)).toBe("");
      expect(yield* checkout).toEqual(before);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("publishes a tree containing every predecessor without touching a dirty checkout", () =>
    Effect.gen(function* () {
      const { git, branch, write, assemble, checkout } = yield* repository;
      const shas = [
        yield* branch("one", "one"),
        yield* branch("two", "two"),
        yield* branch("three", "three"),
      ];
      yield* git("switch", "-q", "main");
      yield* write("protected", "staged\n");
      yield* git("add", "protected");
      yield* write("protected", "unstaged\n");
      yield* write("one", "untracked collision\n");
      const before = yield* checkout;
      const result = yield* assemble(shas);
      expect(yield* checkout).toEqual(before);
      const sha = (yield* git("rev-parse", "--verify", scopedRef)).trim();
      expect(result).toEqual({ ok: true, baseRef: scopedRef, commitSha: sha });
      for (const predecessor of shas) {
        expect((yield* git("merge-base", predecessor, sha)).trim()).toBe(predecessor);
      }
      for (const name of ["one", "two", "three"]) {
        expect(yield* git("show", `${sha}:${name}`)).toBe(`${name}\n`);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("reports conflict paths without publishing partial merges or leaking worktrees", () =>
    Effect.gen(function* () {
      const { git, branch, assemble, checkout } = yield* repository;
      const one = yield* branch("one", "src/shared file");
      const two = yield* branch("two", "other");
      const three = yield* branch("three", "src/shared file");
      const before = yield* checkout;
      expect(yield* assemble([one, two, three])).toMatchObject({
        ok: false,
        conflictFiles: ["src/shared file"],
      });
      expect(yield* git("for-each-ref", scopedRef)).toBe("");
      expect(yield* checkout).toEqual(before);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "rejects option-like commits and never follows a scoped symref into the primary branch",
    () =>
      Effect.gen(function* () {
        const { git, branch, assemble, checkout } = yield* repository;
        const one = yield* branch("one", "one");
        const two = yield* branch("two", "two");
        yield* git("switch", "-q", "main");
        yield* git("symbolic-ref", scopedRef, "refs/heads/main");
        const before = yield* checkout;
        expect((yield* assemble(["--help"])).ok).toBe(false);
        expect((yield* assemble([one, two], "other/run")).ok).toBe(false);
        expect((yield* assemble([one, two])).ok).toBe(true);
        expect(yield* checkout).toEqual(before);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("verifyOwnedDiff", () => {
  it.live(
    "returns the exact net Git patch for commits, staged, unstaged, deleted and new files",
    () =>
      Effect.gen(function* () {
        const { git, fs, file, baseSha, branch, write, verify, checkout } = yield* repository;
        const head = yield* branch("worker", "committed");
        yield* write("src/shared file", "intermediate\n");
        yield* write("staged", "index\n");
        yield* git("add", "-A");
        yield* write("src/shared file", "final\n");
        yield* fs.remove(file("protected"));
        yield* write("--new file", "untracked\n");
        const before = yield* checkout;
        const result = yield* verify(
          ["committed", "./src\\shared file", "staged", "protected", "--new file"],
          head,
        );
        expect(yield* checkout).toEqual(before);
        yield* git("add", "-A");
        expect(result).toEqual({
          ok: true,
          changedFiles: ["--new file", "committed", "protected", "src/shared file", "staged"],
          diffText: yield* git("diff", "--cached", "--binary", "--no-renames", baseSha),
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("checks every layer, even when a later restore hides a forbidden edit", () =>
    Effect.gen(function* () {
      const { git, fs, file, branch, write, verify } = yield* repository;
      const head = yield* branch("worker", "protected");
      yield* write("protected", "untouched\n");
      yield* write("src/shared file", "staged\n");
      yield* git("add", "src/shared file");
      yield* write("src/shared file", "base\n");
      yield* write("untracked", "extra\n");
      expect(yield* verify([], head)).toEqual({
        ok: false,
        violations: expect.arrayContaining(["protected", "src/shared file", "untracked"]),
      });
      yield* fs.remove(file("protected"));
      expect(yield* verify(["src/shared file", "untracked"], head)).toEqual({
        ok: false,
        violations: ["protected"],
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("rejects unstaged modifications and deletions outside the declaration", () =>
    Effect.gen(function* () {
      const { fs, file, write, verify } = yield* repository;
      yield* write("protected", "other\n");
      yield* fs.remove(file("src/shared file"));
      expect(yield* verify(["allowed"])).toEqual({
        ok: false,
        violations: ["protected", "src/shared file"],
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("requires ownership of both sides of staged and committed renames", () =>
    Effect.gen(function* () {
      const { git, baseSha, commit, verify } = yield* repository;
      yield* git("mv", "protected", "moved");
      expect(yield* verify(["moved"])).toEqual({ ok: false, violations: ["protected"] });
      const head = yield* commit(baseSha);
      expect(yield* verify(["protected"], head)).toEqual({ ok: false, violations: ["moved"] });
      expect(yield* verify(["protected", "moved"], head)).toMatchObject({
        ok: true,
        changedFiles: ["moved", "protected"],
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("rejects external, dangling and unowned symlink targets, including a masked commit", () =>
    Effect.gen(function* () {
      const { fs, file, write, commit, baseSha, verify } = yield* repository;
      yield* write("../outside", "private\n");
      yield* fs.symlink("../outside", file("escape"));
      const head = yield* commit(baseSha);
      yield* fs.remove(file("escape"));
      yield* write("escape", "replacement\n");
      yield* fs.symlink("protected", file("internal"));
      yield* fs.symlink("../missing", file("dangling"));
      yield* fs.symlink("../outside", file("external"));
      const links = ["escape", "internal", "dangling", "external"];
      expect(yield* verify(links, head)).toEqual({
        ok: false,
        violations: expect.arrayContaining(links),
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("checks pre-existing links even when writes through them leave no Git changes", () =>
    Effect.gen(function* () {
      const { fs, file, write, commit, baseSha } = yield* repository;
      yield* write("../outside", "private\n");
      yield* fs.symlink("../outside", file("link"));
      yield* fs.symlink("..", file("dir"));
      yield* fs.symlink(file("protected"), file("../alias"));
      const head = yield* commit(baseSha);
      yield* write("link", "changed\n");
      const result = yield* verifyOwnedDiff({
        worktreePath: file("."),
        baseSha: head,
        headSha: head,
        ownedFiles: ["link", "dir/alias", "protected"],
      });
      expect(result).toEqual({ ok: false, violations: ["link", "dir/alias"] });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("allows links to owned files but not case aliases, globs or stale heads", () =>
    Effect.gen(function* () {
      const { fs, file, verify } = yield* repository;
      yield* fs.symlink("../protected", file("src/link"));
      const owned = ["src/link", "protected"];
      expect(yield* verify(owned)).toMatchObject({ ok: true, changedFiles: ["src/link"] });
      expect((yield* verify(["src/link", "Protected"])).ok).toBe(false);
      expect((yield* verify(["src/*", "protected"])).ok).toBe(false);
      expect((yield* verify(owned, "0".repeat(40))).ok).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("rejects oversized patches instead of presenting a truncated review", () =>
    Effect.gen(function* () {
      const { write, verify } = yield* repository;
      yield* write("large", "x".repeat(1024 * 1024));
      expect(yield* verify(["large"])).toEqual({
        ok: false,
        violations: ["Git output exceeds the review limit."],
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
