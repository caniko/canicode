// @effect-diagnostics nodeBuiltinImport:off - Fixtures drive git and cp directly and read raw stat data.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as CheckoutCloner from "./CheckoutCloner.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import { makeWorktreeCheckoutCache, verifyCanixWorktreePortal } from "./worktreeCheckoutCache.ts";

// Tests close their own scope first, so background cache builds finish before the temp folder goes.
const layerTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-worktree-checkout-cache-test-",
}).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

// macOS clones for real; elsewhere `cp -a` stands in, keeping mtimes like a clone does.
const testCloner = Effect.gen(function* () {
  const native = yield* CheckoutCloner.CheckoutCloner.pipe(Effect.provide(CheckoutCloner.layer));
  return (
    native ??
    ((source: string, destination: string) =>
      Effect.try({
        try: () => void NodeChildProcess.execFileSync("cp", ["-a", source, destination]),
        catch: (cause) => new CheckoutCloner.CheckoutCloneError({ source, destination, cause }),
      }))
  );
});

const sh = (cwd: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).replace(/\r?\n$/u, "");

const setup = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "worktree-checkout-cache-" });
  const repo = NodePath.join(root, "repo");
  NodeFS.mkdirSync(repo);
  sh(repo, ["init", "-q", "-b", "main"]);
  sh(repo, ["config", "user.name", "Test"]);
  sh(repo, ["config", "user.email", "test@test.com"]);
  sh(repo, ["config", "filter.probe.smudge", "cat"]);
  sh(repo, ["config", "filter.probe.clean", "cat"]);
  NodeFS.writeFileSync(
    NodePath.join(repo, ".gitattributes"),
    "*.bat text eol=crlf\n*.gen filter=probe\n",
  );
  NodeFS.writeFileSync(NodePath.join(repo, "README.md"), "# test\n");
  NodeFS.writeFileSync(NodePath.join(repo, "run.bat"), "echo hi\r\n");
  NodeFS.mkdirSync(NodePath.join(repo, "src"));
  NodeFS.writeFileSync(NodePath.join(repo, "src", "tool.sh"), "#!/bin/sh\n", { mode: 0o755 });
  NodeFS.symlinkSync("README.md", NodePath.join(repo, "readme-link"));
  sh(repo, ["add", "."]);
  sh(repo, ["commit", "-qm", "initial"]);

  const spawned: Array<ReadonlyArray<string>> = [];
  const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
  const spawner = ChildProcessSpawner.make((command) => {
    if (ChildProcess.isStandardCommand(command)) spawned.push(command.args.map(String));
    return delegate.spawn(command);
  });
  const clone = yield* testCloner;
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(CheckoutCloner.CheckoutCloner, clone),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.Environment, {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      }),
    );
  const driver = yield* provide(makeGitVcsDriverCore());
  const { worktreeCheckoutCacheDir } = yield* ServerConfig.ServerConfig;
  const cache = (yield* provide(
    makeWorktreeCheckoutCache({ cacheDir: worktreeCheckoutCacheDir, execute: driver.execute }),
  ))!;
  const create = (name: string, refName = "main", fastCheckout = true) =>
    provide(
      driver.createWorktree(
        { cwd: repo, refName, newRefName: name, path: NodePath.join(root, name) },
        { fastCheckout },
      ),
    ).pipe(Effect.map(({ worktree }) => worktree.path));
  // Whether the last creation of `name` checked out with Git rather than cloning.
  const checkedOutWithGit = (name: string) =>
    spawned.some(
      (args) =>
        args.includes("add") &&
        args.includes(NodePath.join(root, name)) &&
        !args.includes("--no-checkout"),
    );
  return {
    root,
    repo,
    create,
    checkedOutWithGit,
    cacheDir: worktreeCheckoutCacheDir,
    build: (worktreePath: string) => provide(cache.build(worktreePath, 0)),
  };
});

// Every tracked file and its type, mode and contents, so two checkouts can be compared.
const snapshot = (worktreePath: string) =>
  sh(worktreePath, ["ls-files", "-z"])
    .split("\0")
    .filter(Boolean)
    .map((name) => {
      const file = NodePath.join(worktreePath, name);
      const stat = NodeFS.lstatSync(file);
      return [
        name,
        stat.mode,
        stat.isSymbolicLink() ? NodeFS.readlinkSync(file) : NodeFS.readFileSync(file, "utf8"),
      ];
    });

// Git's recorded stat data matches each file, so status will not re-read them.
const indexMatchesFiles = (worktreePath: string) => {
  const debug = sh(worktreePath, ["ls-files", "--debug"]);
  for (const block of debug.split(/\n(?=\S)/)) {
    const name = block.split("\n")[0]!;
    const ino = Number(block.match(/ino: (\d+)/)![1]);
    const size = Number(block.match(/size: (\d+)/)![1]);
    const stat = NodeFS.lstatSync(NodePath.join(worktreePath, name), { bigint: true });
    if (ino !== Number(stat.ino & 0xffff_ffffn) || size !== Number(stat.size)) return false;
  }
  return true;
};

// The feature is macOS-only; the fixtures need symlinks.
describe.skipIf(!symlinksSupported)("worktree checkout cache", () => {
  it.effect("verifies repaired portals and preserves conflicting .work entries", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "canix-portals-" });
      const state = NodePath.join(root, "CustomState", "by-project");
      const portalTarget = NodePath.join(state, "owned", "repo");
      const brokenTarget = NodePath.join(state, "incubator", "repo");
      const wrongClassTarget = NodePath.join(state, "forks", "repo");
      const wrongTarget = NodePath.join(state, "owned", "other-repo");
      for (const directory of [portalTarget, wrongClassTarget, wrongTarget]) {
        yield* fs.makeDirectory(directory, { recursive: true });
      }
      const managed = NodePath.join(root, "projects", "worktrees", "repo");
      const missing = NodePath.join(managed, "missing");
      const broken = NodePath.join(managed, "broken");
      const ready = NodePath.join(managed, "ready");
      const failed = NodePath.join(managed, "failed");
      const unavailable = NodePath.join(managed, "unavailable");
      const noOp = NodePath.join(managed, "no-op");
      const wrongRepair = NodePath.join(managed, "wrong-repair");
      const wrongClass = NodePath.join(managed, "wrong-class");
      const wrongProject = NodePath.join(managed, "wrong-project");
      const plain = NodePath.join(managed, "plain");
      const unmanaged = NodePath.join(root, "other-projects", "worktrees", "repo", "unmanaged");
      const worktrees = [
        missing,
        broken,
        ready,
        failed,
        unavailable,
        noOp,
        wrongRepair,
        wrongClass,
        wrongProject,
        plain,
        unmanaged,
      ];
      for (const worktree of worktrees) {
        yield* fs.makeDirectory(worktree, { recursive: true });
      }
      yield* fs.symlink(brokenTarget, NodePath.join(broken, ".work"));
      yield* fs.symlink(portalTarget, NodePath.join(ready, ".work"));
      yield* fs.symlink(wrongClassTarget, NodePath.join(wrongClass, ".work"));
      yield* fs.symlink(wrongTarget, NodePath.join(wrongProject, ".work"));
      yield* fs.makeDirectory(NodePath.join(plain, ".work"));
      yield* fs.writeFileString(NodePath.join(plain, ".work", "keep.txt"), "keep");

      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawned: string[][] = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) return delegate.spawn(command);
        const args = command.args.map(String);
        spawned.push([String(command.command), ...args]);
        const pathIndex = args.indexOf("--path");
        const worktree = pathIndex === -1 ? undefined : args[pathIndex + 1];
        const apply = args.includes("--apply");
        if (worktree === unavailable) {
          return delegate.spawn(ChildProcess.make(NodePath.join(root, "absent-bin"), []));
        }
        const expectedPortal = worktree === broken ? brokenTarget : portalTarget;
        if (!apply) {
          const payload = JSON.stringify({
            ok: true,
            data: { entries: [{ portal: expectedPortal, conflict: null }] },
          });
          return delegate.spawn(
            ChildProcess.make(process.execPath, [
              "-e",
              "process.stdout.write(process.argv[1]);",
              payload,
            ]),
          );
        }
        if (worktree === noOp)
          return delegate.spawn(ChildProcess.make(process.execPath, ["-e", ""]));
        return delegate.spawn(
          ChildProcess.make(process.execPath, [
            "-e",
            "const [root, target, failed] = process.argv.slice(1); " +
              "if (failed === 'true') process.exit(1); " +
              "const fs = require('node:fs'); const link = require('node:path').join(root, '.work'); " +
              "fs.mkdirSync(target, { recursive: true }); " +
              "if (!fs.existsSync(link)) fs.symlinkSync(target, link, 'dir');",
            worktree ?? "",
            worktree === broken
              ? brokenTarget
              : worktree === wrongRepair
                ? wrongTarget
                : portalTarget,
            String(worktree === failed),
          ]),
        );
      });
      const warnings: unknown[] = [];
      const logger = Logger.layer([
        Logger.make(({ message }) => {
          warnings.push(message);
        }),
      ]);
      for (const worktree of worktrees) {
        yield* verifyCanixWorktreePortal(worktree).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(logger),
        );
      }
      const applyCalls = spawned.filter((args) => args.includes("--apply"));
      assert.deepEqual(
        applyCalls,
        [missing, broken, failed, noOp, wrongRepair].map((worktree) => [
          "canix",
          "workspace",
          "portal",
          "--path",
          worktree,
          "--apply",
        ]),
      );
      assert.isFalse(spawned.some((args) => args.includes(unmanaged)));
      for (const worktree of [missing, ready]) {
        assert.equal(yield* fs.readLink(NodePath.join(worktree, ".work")), portalTarget);
      }
      assert.equal(
        yield* fs.realPath(NodePath.join(broken, ".work")),
        yield* fs.realPath(brokenTarget),
      );
      assert.equal(yield* fs.readLink(NodePath.join(wrongClass, ".work")), wrongClassTarget);
      assert.include(
        JSON.stringify(warnings),
        JSON.stringify({
          worktreePath: wrongClass,
          repo: "repo",
          expectedPortal: portalTarget,
        }),
      );
      assert.equal(yield* fs.readLink(NodePath.join(wrongProject, ".work")), wrongTarget);
      assert.equal(yield* fs.readFileString(NodePath.join(plain, ".work", "keep.txt")), "keep");
      for (const [worktree, portalState] of [
        [noOp, "missing"],
        [wrongRepair, "conflict"],
      ]) {
        assert.include(
          JSON.stringify(warnings),
          JSON.stringify({
            worktreePath: worktree,
            repo: "repo",
            expectedPortal: portalTarget,
            code: 0,
            portalState,
          }),
        );
      }
      for (const worktree of [failed, unavailable, noOp, unmanaged]) {
        assert.notInclude(yield* fs.readDirectory(worktree), ".work");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["fast"])(
    "clones a cached checkout that matches what git worktree add writes (%s)",
    (branch) =>
      Effect.gen(function* () {
        const fixture = yield* setup;
        const stock = yield* fixture.create("stock", "main", false);
        yield* fixture.build(stock);

        const fast = yield* fixture.create(branch);
        assert.isFalse(fixture.checkedOutWithGit(branch));
        assert.deepStrictEqual(snapshot(fast), snapshot(stock));
        assert.equal(sh(fast, ["status", "--porcelain"]), "");
        assert.equal(sh(fast, ["rev-parse", "--abbrev-ref", "HEAD"]), branch);
        assert.isTrue(indexMatchesFiles(fast));
        // The clone has its own files: editing one leaves the cache and the other worktree alone.
        NodeFS.writeFileSync(NodePath.join(fast, "README.md"), "changed\n");
        assert.equal(sh(stock, ["status", "--porcelain"]), "");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("moves an older cached checkout to the requested commit", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* fixture.build(yield* fixture.create("base", "main", false));
      NodeFS.writeFileSync(NodePath.join(fixture.repo, "README.md"), "# newer\n");
      NodeFS.writeFileSync(NodePath.join(fixture.repo, "added.txt"), "new file\n");
      NodeFS.rmSync(NodePath.join(fixture.repo, "run.bat"));
      sh(fixture.repo, ["add", "-A"]);
      sh(fixture.repo, ["commit", "-qm", "newer"]);

      const fast = yield* fixture.create("fast");
      assert.isFalse(fixture.checkedOutWithGit("fast"));
      const stock = yield* fixture.create("stock", "main", false);
      assert.deepStrictEqual(snapshot(fast), snapshot(stock));
      assert.equal(sh(fast, ["status", "--porcelain"]), "");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("caches a far newer commit by moving the older cached checkout", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* fixture.build(yield* fixture.create("base", "main", false));
      NodeFS.mkdirSync(NodePath.join(fixture.repo, "many"));
      for (let index = 0; index < 600; index++) {
        NodeFS.writeFileSync(NodePath.join(fixture.repo, "many", `${index}.txt`), `${index}\n`);
      }
      NodeFS.writeFileSync(NodePath.join(fixture.repo, "README.md"), "# newer\n");
      sh(fixture.repo, ["add", "-A"]);
      sh(fixture.repo, ["commit", "-qm", "many files"]);
      const stock = yield* fixture.create("stock", "main", false);
      yield* fixture.build(stock);

      const fast = yield* fixture.create("fast");
      assert.isFalse(fixture.checkedOutWithGit("fast"));
      assert.deepStrictEqual(snapshot(fast), snapshot(stock));
      assert.equal(sh(fast, ["status", "--porcelain"]), "");
      assert.isTrue(indexMatchesFiles(fast));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("runs the post-checkout hook as git worktree add would", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* fixture.build(yield* fixture.create("base", "main", false));
      const marker = NodePath.join(fixture.root, "hook-args");
      const hook = NodePath.join(fixture.repo, ".git", "hooks", "post-checkout");
      NodeFS.writeFileSync(hook, `#!/bin/sh\necho "$@" > "${marker}"\n`, { mode: 0o755 });

      yield* fixture.create("fast");
      assert.isFalse(fixture.checkedOutWithGit("fast"));
      const commit = sh(fixture.repo, ["rev-parse", "main"]);
      assert.equal(NodeFS.readFileSync(marker, "utf8").trim(), `${"0".repeat(40)} ${commit} 1`);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("does not cache checkouts whose attributes name a filter", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      NodeFS.writeFileSync(NodePath.join(fixture.repo, ".gitattributes"), "*.bin filter=lfs\n");
      NodeFS.writeFileSync(NodePath.join(fixture.repo, "asset.bin"), "pointer\n");
      sh(fixture.repo, ["add", "-A"]);
      sh(fixture.repo, ["commit", "-qm", "lfs"]);
      yield* fixture.build(yield* fixture.create("stock", "main", false));
      yield* fixture.create("next");
      assert.isTrue(fixture.checkedOutWithGit("next"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  const cacheEntry = (fixture: { cacheDir: string }) => {
    const [bucket] = NodeFS.readdirSync(fixture.cacheDir);
    const [entry] = NodeFS.readdirSync(NodePath.join(fixture.cacheDir, bucket!));
    return NodePath.join(fixture.cacheDir, bucket!, entry!, "files");
  };

  it.effect.each([
    {
      name: "a cached file changed",
      change: (fixture: { cacheDir: string; repo: string; root: string }) =>
        NodeFS.writeFileSync(NodePath.join(cacheEntry(fixture), "README.md"), "tampered with\n"),
    },
    {
      name: "a file was added to the cache",
      change: (fixture: { cacheDir: string; repo: string; root: string }) =>
        NodeFS.writeFileSync(NodePath.join(cacheEntry(fixture), "src", "extra.txt"), "extra\n"),
    },
    {
      name: "the repository's checkout settings changed",
      change: (fixture: { cacheDir: string; repo: string; root: string }) =>
        sh(fixture.repo, ["config", "core.autocrlf", "true"]),
    },
    {
      // Moving the cached checkout forward would keep README.md's old line endings.
      name: "attributes changed since the cached commit",
      change: (fixture: { cacheDir: string; repo: string; root: string }) => {
        NodeFS.appendFileSync(
          NodePath.join(fixture.repo, ".gitattributes"),
          "*.md text eol=crlf\n",
        );
        sh(fixture.repo, ["commit", "-qam", "crlf markdown"]);
      },
    },
    {
      // The cached tree has the rule but no matching file; the move would run the filter itself.
      name: "the move adds a file that uses a filter",
      change: (fixture: { cacheDir: string; repo: string; root: string }) => {
        NodeFS.writeFileSync(NodePath.join(fixture.repo, "asset.gen"), "generated\n");
        sh(fixture.repo, ["add", "-A"]);
        sh(fixture.repo, ["commit", "-qm", "generated asset"]);
      },
    },
  ])("checks out with Git when $name", ({ change }) =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* fixture.build(yield* fixture.create("base", "main", false));
      change(fixture);

      const created = yield* fixture.create("fallback");
      assert.isTrue(fixture.checkedOutWithGit("fallback"));
      const stock = yield* fixture.create("stock", "main", false);
      assert.deepStrictEqual(snapshot(created), snapshot(stock));
      assert.equal(sh(created, ["status", "--porcelain"]), "");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
