// @effect-diagnostics nodeBuiltinImport:off -- Tests use real Git worktrees and filesystem metadata to exercise trust and cache boundaries.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  buildCleanDirenvProbeBaseline,
  composeWorkspaceConsumerEnv,
  layerWorkspaceEnvironment,
  makeWorkspaceEnvironmentResolver,
  redactWorkspaceEnvironmentDiagnostic,
  WorkspaceEnvironmentService,
  type WorkspaceEnvironmentDelta,
} from "./workspaceEnvironment.ts";

const run = NodeUtil.promisify(NodeChildProcess.execFile);
let root: string;
let cwd: string;
let rc: string;
const baselineGeneration = "host-1";

beforeEach(async () => {
  vi.stubEnv("DIRENV_DIFF", undefined);
  root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "workspace-env-")),
  );
  cwd = NodePath.join(root, "workspace");
  await NodeFSP.mkdir(cwd);
  rc = NodePath.join(cwd, ".envrc");
  await NodeFSP.writeFile(rc, "strict_env\nexport WORKSPACE=ok\n");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await NodeFSP.rm(root, { force: true, recursive: true });
});

function report(path: string | null, allowed: number) {
  return JSON.stringify({
    state: { foundRC: path === null ? null : { path, allowed }, loadedRC: null },
  });
}

async function exported(path: string, delta: WorkspaceEnvironmentDelta = {}, files: string[] = []) {
  const watches = await Promise.all(
    [path, ...files].map(async (path) => {
      const file = await NodeFSP.stat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      return { path, exists: Boolean(file), modtime: file ? Math.floor(file.mtimeMs / 1000) : 0 };
    }),
  );
  return JSON.stringify({
    DIRENV_FILE: path,
    DIRENV_DIFF: "private-diff",
    DIRENV_WATCHES: NodeZlib.deflateSync(JSON.stringify(watches)).toString("base64url"),
    ...delta,
  });
}

describe("workspace environment probing", () => {
  it.each([
    [null, 0, "absent"],
    [".envrc", 1, "not-allowed"],
    [".envrc", 2, "denied"],
    [".envrc", 9, "error"],
  ] as const)(
    "reports RC %s with trust %s as %s without exporting",
    async (path, allowed, status) => {
      const runDirenv = vi.fn(async () => report(path === null ? null : rc, allowed));
      const resolver = makeWorkspaceEnvironmentResolver({
        runDirenv,
        promotionActive: async () => false,
      });
      expect(await resolver.resolve({ cwd, baselineGeneration })).toMatchObject({
        status,
        cwd,
        baselineGeneration,
      });
      expect(runDirenv.mock.calls).toHaveLength(1);
      expect(runDirenv).toHaveBeenCalledWith(
        ["status", "--json"],
        expect.objectContaining({ cwd }),
      );
    },
  );

  it("probes with shell selection in an isolated baseline and separates cache keys", async () => {
    const cargo = {
      CARGO_BUILD_BUILD_DIR: "/build",
      CARGO_INCREMENTAL: "0",
      RUSTC_WRAPPER: "/sccache",
    };
    const hostEnvironment = {
      ...cargo,
      PATH: "/host",
      DIRENV_DIR: "old",
      DIRENV_FILE: "old",
      DIRENV_WATCHES: "old",
      DIRENV_IN_ENVRC: "old",
      IN_NIX_SHELL: "old",
      NIX_DIRENV_DID_FALLBACK: "old",
      PROJECT_DEV_SHELL_ACTIVE: "old",
      BASH_ENV: "old",
      ENV: "old",
      T3_ACP_MCP_AUTHORIZATION: "bridge",
      T3_ACP_MCP_ENDPOINT: "bridge",
      T3_ACP_MCP_NODE: "bridge",
      T3_ACP_MCP_ENTRYPOINT: "bridge",
      T3_ANTIGRAVITY_TRUSTED_POOL_PROXY_URL: "bridge",
      T3CODE_THREAD_ID: "bridge",
      CANICODE_OPERATOR_REQUEST_CREATE_ENDPOINT: "bridge",
      CANICODE_OPERATOR_REQUEST_CREATE_AUTHORIZATION: "bridge",
    };
    const exports: string[] = [];
    const resolver = makeWorkspaceEnvironmentResolver({
      hostEnvironment,
      promotionActive: async () => false,
      runDirenv: async ([command], { env }) => {
        expect(env).toEqual({
          ...cargo,
          PATH: hostEnvironment.PATH,
          FLAVOR: "test",
          PROJECT_DEV_SHELL: env.PROJECT_DEV_SHELL,
        });
        if (command === "status") return report(rc, 0);
        exports.push(env.PROJECT_DEV_SHELL ?? "missing");
        return exported(rc, { PATH: `/${env.PROJECT_DEV_SHELL}`, CARGO_INCREMENTAL: null });
      },
    });
    const request = {
      cwd,
      baselineGeneration,
      selectionVars: { PROJECT_DEV_SHELL: "node", FLAVOR: "test" },
    };
    const node = await resolver.resolve(request);
    expect(node).toMatchObject({
      status: "ready",
      source: "approved-local",
      delta: { PATH: "/node", CARGO_INCREMENTAL: null, PROJECT_DEV_SHELL: "node" },
    });
    expect(
      await resolver.resolve({
        ...request,
        selectionVars: { FLAVOR: "test", PROJECT_DEV_SHELL: "node" },
      }),
    ).toBe(node);
    expect(
      await resolver.resolve({
        ...request,
        selectionVars: { ...request.selectionVars, PROJECT_DEV_SHELL: "rust" },
      }),
    ).toMatchObject({ status: "ready", delta: { PATH: "/rust" } });
    hostEnvironment.PATH = "/new-host";
    expect(await resolver.resolve({ ...request, baselineGeneration: "host-2" })).not.toBe(node);
    expect(exports).toEqual(["node", "rust", "node"]);
    expect(hostEnvironment.T3_ACP_MCP_AUTHORIZATION).toBe("bridge");
  });

  it("uses only the host direnv trust config for both probes", async () => {
    const config = NodePath.join(root, "direnv-config");
    const resolver = makeWorkspaceEnvironmentResolver({
      hostEnvironment: { DIRENV_CONFIG: config },
      promotionActive: async () => false,
      runDirenv: async ([command], { env }) => {
        if (command === "status") return report(rc, env.DIRENV_CONFIG === config ? 0 : 1);
        return exported(rc, { WORKSPACE: env.DIRENV_CONFIG === config ? "trusted" : "wrong" });
      },
    });
    expect(
      await resolver.resolve({
        cwd,
        baselineGeneration,
        selectionVars: { DIRENV_CONFIG: "/other-policy" },
      }),
    ).toMatchObject({ status: "ready", delta: { WORKSPACE: "trusted" } });
  });

  it("accepts cold and renewed generated profiles but invalidates the cache on deletion", async () => {
    const cache = NodePath.join(cwd, ".direnv");
    const profile = NodePath.join(cache, "flake-profile-fixture.rc");
    await NodeFSP.mkdir(cache);
    let exports = 0;
    const resolver = makeWorkspaceEnvironmentResolver({
      promotionActive: async () => false,
      runDirenv: async ([command]) => {
        if (command === "status") return report(rc, 0);
        await NodeFSP.writeFile(profile, String(++exports));
        return exported(rc, { WORKSPACE: String(exports) }, [profile]);
      },
    });
    const request = { cwd, baselineGeneration };
    expect(await resolver.resolve(request)).toMatchObject({
      status: "ready",
      delta: { WORKSPACE: "1" },
    });
    await NodeFSP.writeFile(rc, "# reload\n");
    expect(await resolver.resolve(request)).toMatchObject({
      status: "ready",
      delta: { WORKSPACE: "2" },
    });
    await NodeFSP.rm(profile);
    expect(await resolver.resolve(request)).toMatchObject({
      status: "ready",
      delta: { WORKSPACE: "3" },
    });
  });

  it("rejects manual reload exports with a stale present profile or a missing watched profile", async () => {
    const cache = NodePath.join(cwd, ".direnv");
    const profile = NodePath.join(cache, "flake-profile-fixture.rc");
    await NodeFSP.mkdir(cache);
    await NodeFSP.writeFile(profile, "stale");
    await NodeFSP.utimes(profile, 1_700_000_000, 1_700_000_000);
    let watchProfile = false;
    const resolver = makeWorkspaceEnvironmentResolver({
      promotionActive: async () => false,
      runDirenv: async ([command]) =>
        command === "status" ? report(rc, 0) : exported(rc, {}, watchProfile ? [profile] : []),
    });
    const request = { cwd, baselineGeneration };
    const error = {
      status: "error",
      reason: expect.stringContaining("stale or missing nix-direnv profile"),
    };
    expect(await resolver.resolve(request)).toMatchObject(error);
    await NodeFSP.rm(profile);
    watchProfile = true;
    expect(await resolver.resolve(request)).toMatchObject(error);
  });

  it.each([
    "invalid JSON",
    "bad delta",
    "command failed",
    "nix fallback",
    "not loaded",
    "pending approval",
  ])("fails closed and drops private data when the export is %s", async (mode) => {
    const secret = "private-bridge-token";
    const resolver = makeWorkspaceEnvironmentResolver({
      hostEnvironment: { T3_ACP_MCP_AUTHORIZATION: secret },
      promotionActive: async () => false,
      runDirenv: async ([command], { env }) => {
        expect(env.T3_ACP_MCP_AUTHORIZATION).toBeUndefined();
        if (command === "status") return report(rc, 0);
        if (mode === "command failed") throw new Error(`DIRENV_DIFF=${secret}`);
        if (mode === "invalid JSON") return `DIRENV_DIFF=${secret}`;
        if (mode === "bad delta") return JSON.stringify({ SECRET: [secret] });
        if (mode === "not loaded") return JSON.stringify({ PATH: "/partial" });
        return exported(rc, {
          SECRET: secret,
          ...(mode === "nix fallback"
            ? { NIX_DIRENV_DID_FALLBACK: "1" }
            : { DIRENV_REQUIRED: "pending" }),
        });
      },
    });
    const result = await resolver.resolve({ cwd, baselineGeneration });
    expect(result).toMatchObject({ status: "error", rcPath: rc });
    expect(JSON.stringify(result)).not.toMatch(/private-bridge-token|DIRENV_DIFF|SECRET/);
    expect(JSON.stringify(redactWorkspaceEnvironmentDiagnostic(result))).not.toMatch(
      /private-bridge-token|DIRENV_DIFF|SECRET|baselineGeneration/,
    );
  });

  it("revokes cached ready on promotion, then allocates a fresh generation", async () => {
    let promoting = false;
    let exports = 0;
    const resolver = makeWorkspaceEnvironmentResolver({
      promotionActive: async () => promoting,
      runDirenv: async ([command]) =>
        command === "status" ? report(rc, 0) : exported(rc, { EXPORT: String(++exports) }),
    });
    const request = { cwd, baselineGeneration };
    const first = await resolver.resolve(request);
    expect(first).toMatchObject({ status: "ready", delta: { EXPORT: "1" } });
    promoting = true;
    expect(await resolver.resolve(request)).toMatchObject({
      status: "error",
      reason: expect.stringContaining("promotion"),
    });
    expect(exports).toBe(1);
    promoting = false;
    expect(await resolver.resolve(request)).toMatchObject({
      status: "ready",
      delta: { EXPORT: "2" },
    });
  });

  it("validates watched file size and revocation when mtime and the RC itself do not change", async () => {
    const watched = NodePath.join(cwd, "other-input");
    await NodeFSP.writeFile(watched, "a");
    const mtime = 1_700_000_000;
    await NodeFSP.utimes(watched, mtime, mtime);
    let exports = 0;
    let allowed = 0;
    const resolver = makeWorkspaceEnvironmentResolver({
      promotionActive: async () => false,
      runDirenv: async ([command]) =>
        command === "status"
          ? report(rc, allowed)
          : exported(rc, { EXPORT: String(++exports) }, [watched]),
    });
    const request = { cwd, baselineGeneration };
    expect(await resolver.resolve(request)).toMatchObject({
      status: "ready",
      delta: { EXPORT: "1" },
    });
    await NodeFSP.writeFile(watched, "larger");
    await NodeFSP.utimes(watched, mtime, mtime);
    expect(await resolver.resolve(request)).toMatchObject({
      status: "ready",
      delta: { EXPORT: "2" },
    });
    allowed = 2;
    expect(await resolver.resolve(request)).toMatchObject({ status: "denied" });
    expect(exports).toBe(2);
  });

  it("shares in-flight exports but never lets an invalidated flight refill the cache", async () => {
    const suspended = Promise.withResolvers<string>();
    let statuses = 0;
    let exports = 0;
    const resolver = makeWorkspaceEnvironmentResolver({
      promotionActive: async () => false,
      runDirenv: async ([command]) => {
        if (command === "status") {
          statuses++;
          return report(rc, 0);
        }
        if (++exports === 1) return suspended.promise;
        return exported(rc, { EXPORT: String(exports) });
      },
    });
    const request = { cwd, baselineGeneration };
    const first = resolver.resolve(request);
    const second = resolver.resolve(request);
    await vi.waitFor(() => {
      expect(statuses).toBe(2);
      expect(exports).toBe(1);
    });
    suspended.resolve(await exported(rc, { EXPORT: "1" }));
    const [left, right] = await Promise.all([first, second]);
    expect(left).toMatchObject({ status: "ready", delta: { EXPORT: "1" } });
    expect(right).toBe(left);
    expect(exports).toBe(1);

    const blocked = Promise.withResolvers<string>();
    const started = Promise.withResolvers<void>();
    const other = makeWorkspaceEnvironmentResolver({
      promotionActive: async () => false,
      runDirenv: async ([command]) => {
        if (command === "status") return report(rc, 0);
        if (!startedResolved) {
          startedResolved = true;
          started.resolve();
          return blocked.promise;
        }
        return exported(rc, { EXPORT: "fresh" });
      },
    });
    let startedResolved = false;
    const old = other.resolve(request);
    await started.promise;
    await other.invalidate(cwd);
    const fresh = await other.resolve(request);
    blocked.resolve(await exported(rc, { EXPORT: "stale" }));
    expect(await old).toMatchObject({ status: "error" });
    expect(fresh).toMatchObject({ status: "ready", delta: { EXPORT: "fresh" } });
    expect(await other.resolve(request)).toBe(fresh);
  });

  it.each(["denied", "not-allowed", "file changed", "promotion started"])(
    "does not return a late export after %s",
    async (transition) => {
      const suspended = Promise.withResolvers<string>();
      const started = Promise.withResolvers<void>();
      let allowed = 0;
      let promoting = false;
      const resolver = makeWorkspaceEnvironmentResolver({
        promotionActive: async () => promoting,
        runDirenv: async ([command]) => {
          if (command === "status") return report(rc, allowed);
          started.resolve();
          return suspended.promise;
        },
      });
      const request = { cwd, baselineGeneration };
      const old = resolver.resolve(request);
      await started.promise;
      const stale = await exported(rc, { EXPORT: "stale" });
      if (transition === "denied" || transition === "not-allowed") {
        allowed = transition === "denied" ? 2 : 1;
        expect(await resolver.resolve(request)).toMatchObject({ status: transition });
        // Even if approval returns, this flight belongs to the revoked epoch.
        allowed = 0;
      } else if (transition === "promotion started") promoting = true;
      else await NodeFSP.writeFile(rc, "export CHANGED=a\n");
      suspended.resolve(stale);
      expect(await old).toMatchObject({ status: "error" });
    },
  );

  it("checks trust after an exit-zero export with direnv bookkeeping", async () => {
    let allowed = 0;
    const resolver = makeWorkspaceEnvironmentResolver({
      promotionActive: async () => false,
      runDirenv: async ([command]) => {
        if (command === "status") return report(rc, allowed);
        allowed = 2;
        return exported(rc);
      },
    });
    expect(await resolver.resolve({ cwd, baselineGeneration })).toMatchObject({ status: "denied" });
  });

  it("blocks the actual Git promotion marker without invoking export", async () => {
    await run("git", ["init", "-q"], { cwd });
    await NodeFSP.writeFile(
      NodePath.join(cwd, ".git", "environment-promotion"),
      "recovery pending",
    );
    const runDirenv = vi.fn(async () => report(rc, 0));
    const result = await makeWorkspaceEnvironmentResolver({ runDirenv }).resolve({
      cwd,
      baselineGeneration,
    });
    expect(result).toMatchObject({ status: "error", reason: expect.stringContaining("promotion") });
    expect(runDirenv).toHaveBeenCalledTimes(1);
  });

  it.skipIf(NodeChildProcess.spawnSync("flock", ["--version"]).status !== 0)(
    "blocks a cached environment on the held promotion flock, not on the persistent anchor",
    async () => {
      await run("git", ["init", "-q"], { cwd });
      const lock = NodePath.join(cwd, ".git", "environment-preparation.lock");
      await NodeFSP.writeFile(lock, "");
      const resolver = makeWorkspaceEnvironmentResolver({
        runDirenv: async ([command]) => (command === "status" ? report(rc, 0) : exported(rc)),
      });
      const request = { cwd, baselineGeneration };
      expect(await resolver.resolve(request)).toMatchObject({ status: "ready" });
      const holder = NodeChildProcess.spawn(
        "flock",
        [
          "--exclusive",
          lock,
          process.execPath,
          "-e",
          "process.stdout.write('ready'); process.stdin.resume();",
        ],
        { stdio: ["pipe", "pipe", "ignore"] },
      );
      const exited = NodeEvents.EventEmitter.once(holder, "exit");
      try {
        const acquired = await Promise.race([
          NodeEvents.EventEmitter.once(holder.stdout, "data").then(() => true),
          exited.then(() => false),
        ]);
        expect(acquired).toBe(true);
        expect(await resolver.resolve(request)).toMatchObject({
          status: "error",
          reason: expect.stringContaining("promotion"),
        });
      } finally {
        holder.stdin.end();
        await exited;
      }
      expect(await resolver.resolve(request)).toMatchObject({ status: "ready" });
    },
  );

  it.skipIf(NodeChildProcess.spawnSync("direnv", ["version"]).status !== 0)(
    "uses real direnv JSON and rejects a strict shell failure",
    async () => {
      const config = NodePath.join(root, "config");
      const data = NodePath.join(root, "data");
      await NodeFSP.mkdir(NodePath.join(config, "direnv"), { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(config, "direnv", "direnv.toml"),
        `[whitelist]\nexact = [${JSON.stringify(rc)}]\n`,
      );
      const resolver = makeWorkspaceEnvironmentResolver({
        hostEnvironment: {
          ...buildCleanDirenvProbeBaseline(process.env),
          XDG_CONFIG_HOME: config,
          DIRENV_CONFIG: NodePath.join(config, "direnv"),
          XDG_DATA_HOME: data,
        },
      });
      expect(await resolver.resolve({ cwd, baselineGeneration })).toMatchObject({
        status: "ready",
        delta: { WORKSPACE: "ok" },
      });
      await NodeFSP.writeFile(rc, "strict_env\nexport WORKSPACE=partial\nfalse\n");
      expect(await resolver.resolve({ cwd, baselineGeneration })).toMatchObject({
        status: "error",
      });
    },
  );

  it.effect("resolves through the Effect service layer", () =>
    Effect.gen(function* () {
      const resolver = yield* WorkspaceEnvironmentService;
      expect(yield* resolver.resolve({ cwd, baselineGeneration })).toEqual({
        status: "absent",
        cwd,
        baselineGeneration,
      });
    }).pipe(
      Effect.provide(
        layerWorkspaceEnvironment({
          runDirenv: async () => report(null, 0),
          promotionActive: async () => false,
        }),
      ),
    ),
  );
});

async function borrowFixture(
  delta: (providerRoot: string) => WorkspaceEnvironmentDelta = () => ({}),
  onExport?: (worktree: string) => Promise<void>,
  options: {
    watch?: readonly string[];
    onWorktreeStatus?: () => Promise<void>;
    hostEnvironment?: NodeJS.ProcessEnv;
    unwind?: (env: Readonly<NodeJS.ProcessEnv>) => string;
  } = {},
) {
  const providerRoot = cwd;
  const worktree = NodePath.join(root, "worktree");
  await Promise.all(
    ["flake.nix", "flake.lock", "more.env", ...(options.watch ?? [])].map((file) =>
      NodeFSP.writeFile(NodePath.join(providerRoot, file), file),
    ),
  );
  await run("git", ["init", "-q"], { cwd: providerRoot });
  await run("git", ["add", "."], { cwd: providerRoot });
  await run(
    "git",
    [
      "-c",
      "user.name=Workspace fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgSign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-qm",
      "fixture",
    ],
    { cwd: providerRoot },
  );
  await run("git", ["worktree", "add", "--detach", "-q", worktree], { cwd: providerRoot });
  let worktreeTrust = 1;
  let providerTrust = 0;
  const exports: string[] = [];
  const resolver = makeWorkspaceEnvironmentResolver({
    hostEnvironment: options.hostEnvironment ?? process.env,
    runDirenv: async ([command], { cwd, env }) => {
      if (cwd === "/" && command === "export" && options.unwind) {
        return options.unwind(env);
      }
      const rcPath = NodePath.join(cwd, ".envrc");
      if (command === "status") {
        if (cwd === worktree) await options.onWorktreeStatus?.();
        return report(rcPath, cwd === worktree ? worktreeTrust : providerTrust);
      }
      if (options.unwind) {
        expect(env.PATH).toBe(process.env.PATH);
        expect(env.VIRTUAL_ENV).toBeUndefined();
        expect(env.DIRENV_DIFF).toBeUndefined();
      }
      exports.push(cwd);
      await onExport?.(worktree);
      return exported(
        rcPath,
        delta(providerRoot),
        options.watch?.map((file) => NodePath.join(cwd, file)),
      );
    },
  });
  return {
    resolver,
    exports,
    request: {
      cwd: worktree,
      providerRoot,
      baselineGeneration,
      extraEnvInputs: ["more.env"],
      rootVars: ["PROJECT_ROOT", "NH_FLAKE"],
    },
    setWorktreeTrust: (state: number) => {
      worktreeTrust = state;
    },
    setProviderTrust: (state: number) => {
      providerTrust = state;
    },
  };
}

describe("verified worktree borrowing", () => {
  it("borrows only a matching provider and rebinds explicit roots", async () => {
    const { resolver, exports, request } = await borrowFixture((provider) => ({
      PROJECT_ROOT: provider,
      NH_FLAKE: NodePath.join(provider, "sub"),
      PWD: provider,
      PATH: `/nix/store/tools/bin${NodePath.delimiter}/usr/bin`,
      NONINTERACTIVE: "0",
      BASH_ENV: "provider-hook",
      ENV: "provider-hook",
      T3_ACP_MCP_AUTHORIZATION: "private",
    }));
    const first = await resolver.resolveWithVerifiedBorrow(request);
    expect(first).toMatchObject({
      status: "ready",
      source: "borrowed-provider",
      providerRoot: request.providerRoot,
      delta: {
        PROJECT_ROOT: request.cwd,
        NH_FLAKE: NodePath.join(request.cwd, "sub"),
        PWD: request.cwd,
        NONINTERACTIVE: "1",
      },
    });
    expect(JSON.stringify(first)).not.toMatch(/DIRENV|provider-hook|private/);
    expect(await resolver.resolveWithVerifiedBorrow(request)).toEqual(first);
    expect(exports).toEqual([request.providerRoot]);
  });

  it.each(["flake.lock", "more.env"])("rejects mismatched %s before export", async (file) => {
    const { resolver, exports, request } = await borrowFixture();
    await NodeFSP.writeFile(NodePath.join(request.cwd, file), "different");
    expect(await resolver.resolveWithVerifiedBorrow(request)).toMatchObject({ status: "error" });
    expect(exports).toEqual([]);
  });

  it("rejects files that change while probing, even if both copies end up matching", async () => {
    const { resolver, exports, request } = await borrowFixture(undefined, async (worktree) => {
      await NodeFSP.writeFile(NodePath.join(worktree, "more.env"), "changed");
      await NodeFSP.writeFile(NodePath.join(cwd, "more.env"), "changed");
    });
    expect(await resolver.resolveWithVerifiedBorrow(request)).toMatchObject({ status: "error" });
    expect(exports).toEqual([request.providerRoot]);
  });

  it("rejects paths escaping the checkout and does not follow input symlinks", async () => {
    const { resolver, request, exports } = await borrowFixture();
    expect(
      await resolver.resolveWithVerifiedBorrow({ ...request, extraEnvInputs: ["../input"] }),
    ).toMatchObject({ status: "error" });
    if (NodePath.sep !== "\\") {
      await NodeFSP.rm(NodePath.join(request.cwd, "more.env"));
      await NodeFSP.symlink(
        NodePath.join(request.providerRoot, "more.env"),
        NodePath.join(request.cwd, "more.env"),
      );
      expect(await resolver.resolveWithVerifiedBorrow(request)).toMatchObject({ status: "error" });
    }
    expect(exports).toEqual([]);
  });

  it("never borrows from denied worktrees or providers without approval", async () => {
    const { resolver, exports, request, setWorktreeTrust, setProviderTrust } =
      await borrowFixture();
    setWorktreeTrust(2);
    expect(await resolver.resolveWithVerifiedBorrow(request)).toMatchObject({ status: "denied" });
    setWorktreeTrust(1);
    setProviderTrust(1);
    expect(await resolver.resolveWithVerifiedBorrow(request)).toMatchObject({ status: "error" });
    expect(exports).toEqual([]);
  });

  it("rechecks the worktree's deny decision after a provider export", async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const { resolver, exports, request, setWorktreeTrust } = await borrowFixture(
      undefined,
      async () => {
        started.resolve();
        await finish.promise;
      },
    );
    const borrowing = resolver.resolveWithVerifiedBorrow(request);
    await started.promise;
    setWorktreeTrust(2);
    finish.resolve();
    expect(await borrowing).toMatchObject({ status: "denied", cwd: request.cwd });
    expect(exports).toEqual([request.providerRoot]);
  });

  it("strips only the nix-direnv reload helper from borrowed PATH", async () => {
    const { resolver, request } = await borrowFixture((provider) => ({
      PATH: [NodePath.join(provider, ".direnv", "bin") + "/", "/host/bin"].join(NodePath.delimiter),
    }));
    expect(await resolver.resolveWithVerifiedBorrow(request)).toMatchObject({
      status: "ready",
      source: "borrowed-provider",
      delta: { PATH: "/host/bin" },
    });
  });

  it("requires the Git metadata to link back to the destination before and after refresh", async () => {
    let statuses = 0;
    let backlink = "";
    const { resolver, request, exports } = await borrowFixture(undefined, undefined, {
      onWorktreeStatus: async () => {
        if (++statuses === 3) await NodeFSP.writeFile(backlink, NodePath.join(cwd, ".git") + "\n");
      },
    });
    const { stdout } = await run("git", ["rev-parse", "--path-format=absolute", "--git-dir"], {
      cwd: request.cwd,
    });
    backlink = NodePath.join(stdout.trimEnd(), "gitdir");
    await NodeFSP.writeFile(backlink, NodePath.join(cwd, ".git") + "\n");
    expect(await resolver.resolveWithVerifiedBorrow(request)).toMatchObject({ status: "error" });
    expect(exports).toEqual([]);
    await NodeFSP.writeFile(backlink, NodePath.join(request.cwd, ".git") + "\n");
    expect(await resolver.resolveWithVerifiedBorrow(request)).toMatchObject({ status: "error" });
    expect(exports).toEqual([request.providerRoot]);
  });

  it("compares toolchain files watched by the provider without an explicit extra input", async () => {
    const toolchain = "rust-toolchain.toml";
    const { resolver, request } = await borrowFixture(undefined, undefined, { watch: [toolchain] });
    expect(await resolver.resolveWithVerifiedBorrow(request)).toMatchObject({ status: "ready" });
    await NodeFSP.writeFile(NodePath.join(request.cwd, toolchain), "different toolchain");
    expect(await resolver.resolveWithVerifiedBorrow(request)).toMatchObject({ status: "error" });
  });

  it("rechecks watched destination file identities after refreshing worktree trust", async () => {
    const toolchain = "rust-toolchain.toml";
    let statuses = 0;
    const { resolver, request } = await borrowFixture(undefined, undefined, {
      watch: [toolchain],
      onWorktreeStatus: async () => {
        if (++statuses === 2) {
          const path = NodePath.join(root, "worktree", toolchain);
          await NodeFSP.rm(path);
          await NodeFSP.writeFile(path, toolchain);
        }
      },
    });
    expect(await resolver.resolveWithVerifiedBorrow(request)).toMatchObject({
      status: "error",
      reason: expect.stringContaining("changed during resolution"),
    });
  });

  it("unwinds a loaded host shell before probing and rejects inherited provider-local paths", async () => {
    const encodedDiff = NodeZlib.deflateSync(
      JSON.stringify({
        p: { PATH: process.env.PATH ?? "" },
        n: {
          PATH: `${cwd}/dev/bin${NodePath.delimiter}${process.env.PATH}`,
          VIRTUAL_ENV: NodePath.join(cwd, "previous-venv"),
        },
      }),
    ).toString("base64url");
    const { resolver, request } = await borrowFixture(undefined, undefined, {
      hostEnvironment: {
        ...process.env,
        DIRENV_DIFF: encodedDiff,
        PATH: `${cwd}/dev/bin${NodePath.delimiter}${process.env.PATH}`,
        VIRTUAL_ENV: NodePath.join(cwd, "previous-venv"),
        CONDA_PREFIX: NodePath.join(cwd, "inherited-conda"),
        T3_ACP_MCP_AUTHORIZATION: "private",
      },
      unwind: () => {
        throw new Error("should decode DIRENV_DIFF without invoking direnv in /");
      },
    });
    expect(await resolver.resolve({ ...request, cwd: request.providerRoot })).toMatchObject({
      status: "ready",
      delta: { PATH: process.env.PATH, VIRTUAL_ENV: null },
    });
    expect(await resolver.resolveWithVerifiedBorrow(request)).toMatchObject({
      status: "error",
      reason: expect.stringContaining("mutable provider paths"),
    });
  });

  it.each(["VIRTUAL_ENV", "CONDA_PREFIX", "PATH", "PYTHONPATH"])(
    "refuses a provider-local mutable %s",
    async (name) => {
      const { resolver, request } = await borrowFixture((provider) => ({
        [name]: NodePath.join(provider, ".venv", "bin"),
      }));
      expect(await resolver.resolveWithVerifiedBorrow(request)).toMatchObject({
        status: "error",
        reason: expect.stringContaining("mutable"),
      });
    },
  );

  it("refuses relative path entries that resolve inside the provider from the worktree", async () => {
    const { resolver, request } = await borrowFixture(() => ({
      PATH: `../workspace/.venv/bin${NodePath.delimiter}${process.env.PATH}`,
    }));
    expect(await resolver.resolveWithVerifiedBorrow(request)).toMatchObject({
      status: "error",
      reason: expect.stringContaining("mutable"),
    });
  });

  it("canonicalizes symlink/.. entries against consumer cwd before collapsing ..", async () => {
    const { resolver, request } = await borrowFixture(() => ({
      PATH: `provider-link/..${NodePath.delimiter}${process.env.PATH}`,
    }));
    const subdir = NodePath.join(request.providerRoot, "sub");
    await NodeFSP.mkdir(subdir, { recursive: true });
    await NodeFSP.symlink(subdir, NodePath.join(request.cwd, "provider-link"));
    expect(await resolver.resolveWithVerifiedBorrow(request)).toMatchObject({
      status: "error",
      reason: expect.stringContaining("mutable"),
    });
  });

  it("canonicalizes existing symlink ancestors even when the leaf directory does not yet exist", async () => {
    const { resolver, request } = await borrowFixture(() => ({
      PATH: `${NodePath.join(root, "worktree", "provider-link", "future-out", "bin")}${NodePath.delimiter}${process.env.PATH}`,
    }));
    const subdir = NodePath.join(request.providerRoot, "sub");
    await NodeFSP.mkdir(subdir, { recursive: true });
    await NodeFSP.symlink(subdir, NodePath.join(request.cwd, "provider-link"));
    expect(await resolver.resolveWithVerifiedBorrow(request)).toMatchObject({
      status: "error",
      reason: expect.stringContaining("mutable"),
    });
  });

  it("fails closed on dangling symlinks in borrowed PATH", async () => {
    const { resolver, request } = await borrowFixture(() => ({
      PATH: `${NodePath.join(root, "worktree", "dangling-link", "bin")}${NodePath.delimiter}${process.env.PATH}`,
    }));
    await NodeFSP.symlink(
      NodePath.join(request.providerRoot, "not-yet-created"),
      NodePath.join(request.cwd, "dangling-link"),
    );
    expect(await resolver.resolveWithVerifiedBorrow(request)).toMatchObject({
      status: "error",
      reason: expect.stringContaining("mutable"),
    });
  });

  it("accepts optional watched files absent on both sides and rejects one-sided presence", async () => {
    const { resolver, request } = await borrowFixture(undefined, undefined, {
      watch: [],
    });
    const optionalMissing = NodePath.join(request.providerRoot, "devshell.toml");
    const customResolver = makeWorkspaceEnvironmentResolver({
      hostEnvironment: process.env,
      runDirenv: async ([command], { cwd: dir }) => {
        const rcPath = NodePath.join(dir, ".envrc");
        if (command === "status") return report(rcPath, dir === request.cwd ? 1 : 0);
        return exported(rcPath, { WORKSPACE: "ok" }, [optionalMissing]);
      },
    });
    // Both sides lack devshell.toml -> allowed to borrow.
    expect(await customResolver.resolveWithVerifiedBorrow(request)).toMatchObject({
      status: "ready",
      source: "borrowed-provider",
    });
    // Creating devshell.toml only in the worktree -> mismatch -> rejected.
    await NodeFSP.writeFile(NodePath.join(request.cwd, "devshell.toml"), "name = 'drift'\n");
    await customResolver.invalidate(request.cwd);
    expect(await customResolver.resolveWithVerifiedBorrow(request)).toMatchObject({
      status: "error",
    });
    expect(resolver).toBeDefined();
  });

  it("accepts cold nix-profile-*.rc creation", async () => {
    const profile = NodePath.join(cwd, ".direnv", "nix-profile-abc123.rc");
    await NodeFSP.mkdir(NodePath.join(cwd, ".direnv"), { recursive: true });
    const resolver = makeWorkspaceEnvironmentResolver({
      hostEnvironment: process.env,
      promotionActive: async () => false,
      runDirenv: async ([command]) => {
        if (command === "status") return report(rc, 0);
        await NodeFSP.writeFile(profile, "export NIX_SHELL=1\n");
        return exported(rc, { NIX_SHELL: "1" }, [profile]);
      },
    });
    expect(await resolver.resolve({ cwd, baselineGeneration })).toMatchObject({
      status: "ready",
      source: "approved-local",
      delta: { NIX_SHELL: "1" },
    });
  });

  it("ignores renewed direnv approval receipts when checking profile freshness", async () => {
    const dataHome = NodePath.join(root, "xdg-data");
    const allowDir = NodePath.join(dataHome, "direnv", "allow");
    const receipt = NodePath.join(allowDir, "receipt-hash");
    const profile = NodePath.join(cwd, ".direnv", "flake-profile-abc123.rc");
    await NodeFSP.mkdir(allowDir, { recursive: true });
    await NodeFSP.mkdir(NodePath.join(cwd, ".direnv"), { recursive: true });
    await NodeFSP.writeFile(profile, "export NIX_SHELL=1\n");
    await NodeFSP.writeFile(receipt, `${rc}\n`);
    const base = 1_700_000_000;
    await NodeFSP.utimes(rc, base, base);
    await NodeFSP.utimes(profile, base + 2, base + 2);
    await NodeFSP.utimes(receipt, base + 4, base + 4);
    const resolver = makeWorkspaceEnvironmentResolver({
      hostEnvironment: { ...process.env, XDG_DATA_HOME: NodePath.join(root, "host-data") },
      promotionActive: async () => false,
      runDirenv: async ([command]) =>
        command === "status" ? report(rc, 0) : exported(rc, { NIX_SHELL: "1" }, [profile, receipt]),
    });
    expect(
      await resolver.resolve({
        cwd,
        baselineGeneration,
        selectionVars: { XDG_DATA_HOME: dataHome },
      }),
    ).toMatchObject({
      status: "ready",
      source: "approved-local",
      delta: { NIX_SHELL: "1" },
    });
  });

  it("compares non-generated watched files under .direnv during borrowing", async () => {
    const { request } = await borrowFixture();
    await NodeFSP.mkdir(NodePath.join(request.providerRoot, ".direnv"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(request.providerRoot, ".direnv", "local.env"), "FOO=1\n");
    const customResolver = makeWorkspaceEnvironmentResolver({
      hostEnvironment: process.env,
      runDirenv: async ([command], { cwd: dir }) => {
        const rcPath = NodePath.join(dir, ".envrc");
        if (command === "status") return report(rcPath, dir === request.cwd ? 1 : 0);
        return exported(rcPath, { WORKSPACE: "ok" }, [
          NodePath.join(request.providerRoot, ".direnv", "local.env"),
        ]);
      },
    });
    expect(await customResolver.resolveWithVerifiedBorrow(request)).toMatchObject({
      status: "error",
    });
    await NodeFSP.mkdir(NodePath.join(request.cwd, ".direnv"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(request.cwd, ".direnv", "local.env"), "FOO=1\n");
    await customResolver.invalidate(request.cwd);
    expect(await customResolver.resolveWithVerifiedBorrow(request)).toMatchObject({
      status: "ready",
      source: "borrowed-provider",
    });
  });

  it("rebinds inherited root vars, nulls inherited GIT_INDEX_FILE, and resolves relative/empty PATH entries to absolute paths", async () => {
    const { resolver, request } = await borrowFixture(undefined, undefined, {
      hostEnvironment: {
        ...process.env,
        PROJECT_ROOT: cwd,
        GIT_INDEX_FILE: NodePath.join(cwd, ".git", "index"),
        PATH: `${NodePath.delimiter}bin${NodePath.delimiter}${process.env.PATH}`,
      },
    });
    await NodeFSP.mkdir(NodePath.join(request.cwd, "bin"), { recursive: true });
    const result = await resolver.resolveWithVerifiedBorrow({
      ...request,
      rootVars: ["PROJECT_ROOT"],
    });
    expect(result).toMatchObject({
      status: "ready",
      source: "borrowed-provider",
      delta: {
        PROJECT_ROOT: request.cwd,
        GIT_INDEX_FILE: null,
        PATH: `${request.cwd}${NodePath.delimiter}${NodePath.join(request.cwd, "bin")}${NodePath.delimiter}${process.env.PATH}`,
      },
    });
  });

  it("unconditionally nulls blocked Git/lock keys even when provider unsets them and hashes emitted delta into borrowed generation", async () => {
    const { resolver, request } = await borrowFixture(
      () => ({
        GIT_INDEX_FILE: null,
        PATH: `tool-link${NodePath.delimiter}${process.env.PATH}`,
      }),
      undefined,
      {
        hostEnvironment: {
          ...process.env,
          GIT_INDEX_FILE: NodePath.join(cwd, ".git", "index"),
        },
      },
    );
    const v1 = NodePath.join(root, "tool-v1");
    const v2 = NodePath.join(root, "tool-v2");
    await NodeFSP.mkdir(v1, { recursive: true });
    await NodeFSP.mkdir(v2, { recursive: true });
    const link = NodePath.join(request.cwd, "tool-link");
    await NodeFSP.symlink(v1, link);
    const first = await resolver.resolveWithVerifiedBorrow(request);
    expect(first).toMatchObject({
      status: "ready",
      source: "borrowed-provider",
      delta: { GIT_INDEX_FILE: null, CANIX_NIX_EVAL_LOCK_HELD: null },
    });
    if (first.status === "ready") {
      const composed = composeWorkspaceConsumerEnv({
        kind: "provider",
        baseEnv: { ...process.env, GIT_INDEX_FILE: NodePath.join(cwd, ".git", "index") },
        delta: first.delta,
      });
      expect(composed.env.GIT_INDEX_FILE).toBeUndefined();
    }
    await NodeFSP.rm(link);
    await NodeFSP.symlink(v2, link);
    const second = await resolver.resolveWithVerifiedBorrow(request);
    expect(second.status).toBe("ready");
    if (first.status === "ready" && second.status === "ready") {
      expect(second.generation).not.toBe(first.generation);
    }
  });

  it("invalidates cached slot when given a symlink/.. path that canonicalizes to the workspace", async () => {
    let calls = 0;
    const resolver = makeWorkspaceEnvironmentResolver({
      hostEnvironment: process.env,
      promotionActive: async () => false,
      runDirenv: async ([command]) =>
        command === "status" ? report(rc, 0) : exported(rc, { COUNT: String(++calls) }),
    });
    const sub = NodePath.join(cwd, "sub");
    await NodeFSP.mkdir(sub, { recursive: true });
    const other = NodePath.join(root, "other");
    await NodeFSP.mkdir(other, { recursive: true });
    await NodeFSP.symlink(sub, NodePath.join(other, "link"));

    expect(await resolver.resolve({ cwd, baselineGeneration })).toMatchObject({
      status: "ready",
      delta: { COUNT: "1" },
    });
    await resolver.invalidate(`${NodePath.join(other, "link")}/..`);
    expect(await resolver.resolve({ cwd, baselineGeneration })).toMatchObject({
      status: "ready",
      delta: { COUNT: "2" },
    });
  });
});

describe("workspace consumer composition", () => {
  const baseEnv = {
    PATH: "/host",
    REMOVE: "host",
    CARGO_BUILD_BUILD_DIR: "/build",
    CARGO_INCREMENTAL: "0",
    RUSTC_WRAPPER: "/wrapper",
    T3_ACP_MCP_AUTHORIZATION: "host-secret",
    BASH_ENV: "host-hook",
  };
  const workspace = {
    status: "ready",
    source: "borrowed-provider",
    cwd: "/worktree",
    providerRoot: "/provider",
    baselineGeneration,
    rcPath: "/worktree/.envrc",
    generation: "env-1",
    resolvedAtMs: 1,
    delta: {
      PATH: "/workspace",
      REMOVE: null,
      RUSTC_WRAPPER: "/explicit",
      T3_ACP_MCP_AUTHORIZATION: "untrusted",
    },
  } as const;

  it("isolates provider overlays and keeps Cargo defaults unless set or unset", () => {
    expect(
      composeWorkspaceConsumerEnv({
        kind: "provider",
        baseEnv,
        delta: workspace.delta,
        instanceEnv: { PATH: "/instance", T3_ACP_MCP_ENDPOINT: "wrong" },
        bridgeEnv: { T3_ACP_MCP_AUTHORIZATION: "isolated" },
      }).env,
    ).toEqual({
      PATH: "/instance",
      CARGO_BUILD_BUILD_DIR: "/build",
      CARGO_INCREMENTAL: "0",
      RUSTC_WRAPPER: "/explicit",
      T3_ACP_MCP_AUTHORIZATION: "isolated",
    });
  });

  it("gives explicit terminal requests PATH precedence and removes bridge keys from every layer", () => {
    expect(
      composeWorkspaceConsumerEnv({
        kind: "acp-terminal",
        baseEnv,
        delta: workspace.delta,
        isWindows: true,
        sessionEnv: { REMOVE: "session", T3CODE_THREAD_ID: "thread" },
        requestEnv: { Path: "/request", t3_acp_mcp_node: "wrong", ENV: "request-hook" },
      }).env,
    ).toEqual({
      Path: "/request",
      CARGO_BUILD_BUILD_DIR: "/build",
      CARGO_INCREMENTAL: "0",
      RUSTC_WRAPPER: "/explicit",
    });
  });

  it("binds workspace MCP environment to cwd, generation and credential scope", () => {
    const result = composeWorkspaceConsumerEnv({
      kind: "workspace-mcp",
      baseEnv,
      workspace,
      credentialScope: "workspace-only",
      credentialEnv: { MCP_TOKEN: "scoped-token" },
    });
    expect(result.bindingKey).toEqual({
      workspaceCwd: "/worktree",
      envGeneration: "env-1",
      credentialScope: "workspace-only",
    });
    expect(result.env).toMatchObject({ PATH: "/workspace", MCP_TOKEN: "scoped-token" });
    expect(result.env.T3_ACP_MCP_AUTHORIZATION).toBeUndefined();
    expect(redactWorkspaceEnvironmentDiagnostic(workspace)).toEqual({
      status: "ready",
      source: "borrowed-provider",
      cwd: "/worktree",
      rcPath: "/worktree/.envrc",
      generation: "env-1",
    });
  });

  it("does not mix login hooks and borrowed PTY environments", () => {
    expect(() =>
      composeWorkspaceConsumerEnv({ kind: "pty", baseEnv, workspace, login: true }),
    ).toThrow(/hook-free/);
    expect(
      composeWorkspaceConsumerEnv({
        kind: "pty",
        baseEnv,
        workspace,
        login: true,
        hookFreeBorrowedPty: true,
      }).env,
    ).toMatchObject({ PATH: "/workspace" });
    expect(
      composeWorkspaceConsumerEnv({ kind: "pty", baseEnv, workspace, login: false }).env.BASH_ENV,
    ).toBeUndefined();
  });

  it("preserves authoritative CANICODE_HOME over baseEnv, workspace delta, and sessionEnv", () => {
    const pollutedBase = { ...baseEnv, CANICODE_HOME: "/wrong/inherited" };
    const pollutedWorkspace = {
      ...workspace,
      delta: { ...workspace.delta, CANICODE_HOME: "/wrong/workspace" },
    };
    const authoritative = "/authoritative/canicode-home";

    expect(
      composeWorkspaceConsumerEnv({
        kind: "provider",
        baseEnv: pollutedBase,
        delta: pollutedWorkspace.delta,
        canicodeHome: authoritative,
      }).env.CANICODE_HOME,
    ).toBe(authoritative);

    expect(
      composeWorkspaceConsumerEnv({
        kind: "acp-terminal",
        baseEnv: pollutedBase,
        delta: pollutedWorkspace.delta,
        sessionEnv: { CANICODE_HOME: "/wrong/session" },
        canicodeHome: authoritative,
      }).env.CANICODE_HOME,
    ).toBe(authoritative);

    const mcp = composeWorkspaceConsumerEnv({
      kind: "workspace-mcp",
      isWindows: true,
      baseEnv: { ...baseEnv, canicode_home: "/wrong/inherited" },
      workspace: pollutedWorkspace,
      credentialScope: "workspace-only",
      credentialEnv: { CANICODE_HOME: "/wrong/cred" },
      canicodeHome: authoritative,
    });
    expect(mcp.env.CANICODE_HOME).toBe(authoritative);
    expect(mcp.env).not.toHaveProperty("canicode_home");
  });
});
