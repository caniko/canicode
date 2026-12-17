// @effect-diagnostics nodeBuiltinImport:off -- Tests use real Git worktrees and filesystem metadata to exercise trust and cache boundaries.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  buildCleanDirenvProbeBaseline,
  buildHookFreeBorrowedShellCommand,
  composeWorkspaceConsumerEnv,
  layerWorkspaceEnvironment,
  makeWorkspaceEnvironmentResolver,
  redactWorkspaceEnvironmentDiagnostic,
  runDirenvProcess,
  WorkspaceEnvironmentService,
  workspaceBaselineFingerprint,
  type WorkspaceEnvironmentChangeEvent,
  type WorkspaceEnvironmentDelta,
  type WorkspaceEnvironmentResolverOptions,
} from "./workspaceEnvironment.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";

const nativePlatform = HostProcess.Platform.defaultValue();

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

describe("workspace environment review and approvals", () => {
  it("only publishes changed redacted state, isolates listeners and stops after unsubscribe", async () => {
    const resolver = makeWorkspaceEnvironmentResolver({
      promotionActive: async () => false,
      runDirenv: ([command]) =>
        command === "status" ? Promise.resolve(report(rc, 0)) : exported(rc, { TOKEN: "secret" }),
    });
    const request = { cwd, baselineGeneration };
    const events: WorkspaceEnvironmentChangeEvent[] = [];
    resolver.subscribe(() => {
      throw new Error("broken subscriber");
    });
    const unsubscribe = resolver.subscribe((event) => events.push(event));
    const initial = await resolver.resolve(request);
    await resolver.resolve(request);
    await NodeFSP.appendFile(rc, "use flake\n");
    const changed = await resolver.resolve(request);
    await resolver.invalidate(cwd);
    unsubscribe();
    await resolver.resolve(request);
    if (initial.status !== "ready" || changed.status !== "ready") throw new Error("expected ready");
    expect(initial.generation).not.toBe(changed.generation);
    expect(events).toEqual([
      {
        kind: "resolved",
        cwd,
        canonicalCwd: cwd,
        status: "ready",
        source: "approved-local",
        generation: initial.generation,
      },
      {
        kind: "resolved",
        cwd,
        canonicalCwd: cwd,
        status: "ready",
        source: "approved-local",
        generation: changed.generation,
      },
      { kind: "invalidated", cwd, canonicalCwd: cwd },
    ]);
  });

  it("inspects approved local state without running the hook and drops stale cache metadata", async () => {
    const runDirenv = vi.fn<NonNullable<WorkspaceEnvironmentResolverOptions["runDirenv"]>>(
      async ([command]) => (command === "status" ? report(rc, 0) : exported(rc)),
    );
    const resolver = makeWorkspaceEnvironmentResolver({
      promotionActive: async () => false,
      runDirenv,
    });
    const request = { cwd, baselineGeneration };
    const cold = await resolver.inspect(request);
    expect(cold).toMatchObject({
      status: "ready",
      source: "approved-local",
      rcPath: rc,
      canApprove: false,
    });
    expect(cold).not.toHaveProperty("generation");
    expect(runDirenv.mock.calls.map(([args]) => args)).toEqual([["status", "--json"]]);

    const reloaded = await resolver.reload(request);
    expect(reloaded.generation).toBeDefined();
    expect(await resolver.inspect(request)).toEqual(reloaded);
    await NodeFSP.appendFile(rc, "# changed\n");
    expect(await resolver.inspect(request)).toEqual(cold);
    expect(runDirenv.mock.calls.filter(([[command]]) => command === "export")).toHaveLength(1);
  });

  it("refuses a stale revision and sends a clean environment to explicit allow", async () => {
    let allowed = 1;
    const runDirenv = vi.fn<NonNullable<WorkspaceEnvironmentResolverOptions["runDirenv"]>>(
      async ([command], { env }) => {
        if (command === "allow") {
          expect(env).not.toHaveProperty("T3_ACP_MCP_TOKEN");
          expect(env).not.toHaveProperty("T3CODE_THREAD_ID");
          expect(env).not.toHaveProperty("DIRENV_DIFF");
          allowed = 0;
          return "";
        }
        return command === "status"
          ? report(rc, allowed)
          : exported(rc, { TOKEN: "exported-secret" });
      },
    );
    const resolver = makeWorkspaceEnvironmentResolver({
      hostEnvironment: { T3_ACP_MCP_TOKEN: "host-secret" },
      promotionActive: async () => false,
      runDirenv,
    });
    const events: WorkspaceEnvironmentChangeEvent[] = [];
    resolver.subscribe((event) => events.push(event));
    const request = {
      cwd,
      providerRoot: `${cwd}${NodePath.sep}.`,
      baselineGeneration,
      selectionVars: { T3CODE_THREAD_ID: "selection-secret" },
    };
    const initial = await resolver.inspect({ ...request, includeReview: true });
    expect(initial).toMatchObject({ status: "not-allowed", canApprove: true });
    if (!initial.review) throw new Error("expected review");
    const content = "use flake\nexport API_TOKEN=edited-secret\n";
    await NodeFSP.writeFile(rc, content);
    const approval = { ...request, expectedRcPath: rc };
    await expect(
      resolver.approve({ ...approval, expectedRcRevision: initial.review.rcRevision }),
    ).rejects.toThrow("changed since review");
    const expectedRcRevision = NodeCrypto.createHash("sha256").update(content).digest("hex");
    const otherRc = NodePath.join(cwd, ".other");
    const alias = NodePath.join(root, "workspace-alias");
    await NodeFSP.symlink(cwd, alias, "junction");
    await expect(
      resolver.approve({
        ...approval,
        expectedRcPath: NodePath.join(alias, ".envrc"),
        expectedRcRevision,
      }),
    ).rejects.toThrow("changed since review");
    await NodeFSP.writeFile(otherRc, content);
    await expect(
      resolver.approve({
        ...approval,
        expectedRcPath: otherRc,
        expectedRcRevision,
      }),
    ).rejects.toThrow("changed since review");
    await NodeFSP.rm(rc);
    await expect(resolver.approve({ ...approval, expectedRcRevision })).rejects.toThrow(
      "changed since review",
    );
    expect(runDirenv.mock.calls.some(([[command]]) => command === "allow")).toBe(false);
    await NodeFSP.writeFile(rc, content);
    const result = await resolver.approve({ ...approval, expectedRcRevision });
    expect(
      runDirenv.mock.calls.filter(([[command]]) => command === "allow").map(([args]) => args),
    ).toEqual([["allow", rc]]);
    expect(result).toMatchObject({ status: "ready", source: "approved-local", canApprove: false });
    expect(result).not.toHaveProperty("delta");
    expect(events.map(({ kind }) => kind)).toEqual(["invalidated", "resolved", "approved"]);
  });

  it.each([false, true])(
    "finishes trust verification when cancelled during allow (edited: %s)",
    async (edited) => {
      const controller = new AbortController();
      const approvalApplied = vi.fn();
      const finish = vi.fn();
      const operations: string[] = [];
      const resolver = makeWorkspaceEnvironmentResolver({
        beginTask: () => ({ controller, approvalApplied, finish }),
        promotionActive: async () => false,
        runDirenv: async ([operation]) => {
          operations.push(operation);
          if (operation === "status") return report(rc, 1);
          if (operation === "allow") {
            controller.abort();
            if (edited) await NodeFSP.appendFile(rc, "# changed\n");
          }
          return "";
        },
      });
      const pending = resolver.approve({
        cwd,
        baselineGeneration,
        expectedRcPath: rc,
        expectedRcRevision: NodeCrypto.createHash("sha256")
          .update(await NodeFSP.readFile(rc))
          .digest("hex"),
      });
      if (edited) {
        await expect(pending).rejects.toMatchObject({ reason: "changed" });
        expect(operations).toEqual(["status", "allow", "deny"]);
        expect(approvalApplied).not.toHaveBeenCalled();
        expect(finish).toHaveBeenCalledWith("failed", "changed");
      } else {
        expect(await pending).toMatchObject({ cancelled: true });
        expect(operations).toEqual(["status", "allow"]);
        expect(approvalApplied).toHaveBeenCalledOnce();
        expect(finish).toHaveBeenCalledWith("cancelled");
      }
    },
  );

  it.each(["edited", "replaced by a symlink", "removed"] as const)(
    "revokes approval when the reviewed file is %s during allow",
    async (change) => {
      const original = await NodeFSP.readFile(rc);
      const replacement = NodePath.join(root, ".envrc");
      await NodeFSP.writeFile(replacement, original);
      let allowed = 1;
      const runDirenv = vi.fn<NonNullable<WorkspaceEnvironmentResolverOptions["runDirenv"]>>(
        async ([command]) => {
          if (command === "allow") {
            allowed = 0;
            if (change === "edited") {
              await NodeFSP.appendFile(rc, "# edited\n");
            } else {
              await NodeFSP.rm(rc);
              if (change === "replaced by a symlink")
                await NodeFSP.symlink(replacement, rc, "file");
            }
          } else if (command === "deny") {
            allowed = 2;
          } else {
            return report(rc, allowed);
          }
          return "";
        },
      );
      const resolver = makeWorkspaceEnvironmentResolver({
        hostEnvironment: { BASH_ENV: "/host/hook" },
        promotionActive: async () => false,
        runDirenv,
      });
      const events: WorkspaceEnvironmentChangeEvent[] = [];
      resolver.subscribe((event) => events.push(event));
      const request = { cwd, baselineGeneration };
      await expect(
        resolver.approve({
          ...request,
          expectedRcPath: rc,
          expectedRcRevision: NodeCrypto.createHash("sha256").update(original).digest("hex"),
        }),
      ).rejects.toMatchObject({ _tag: "WorkspaceEnvironmentApprovalError", reason: "changed" });
      expect(runDirenv.mock.calls.map(([args]) => args)).toEqual([
        ["status", "--json"],
        ["allow", rc],
        ["deny", rc],
      ]);
      expect(runDirenv.mock.calls[2]?.[1].env).not.toHaveProperty("BASH_ENV");
      expect(events).toEqual([{ cwd, canonicalCwd: cwd, kind: "invalidated" }]);
      expect(await resolver.inspect(request)).toMatchObject({ status: "denied", canApprove: true });
    },
  );
});

describe("hook-free borrowed shell launches", () => {
  it.each([
    [
      "bash",
      ["--rcfile", ".bashrc", "-ilc", "echo --login", "-l"],
      ["--noprofile", "--norc", "-ic", "echo --login", "-l"],
      ["BASH_ENV", "ENV", "PROMPT_COMMAND"],
    ],
    [
      "zsh",
      ["-l", "-o", "nopromptsp"],
      ["--no-rcs", "--no-globalrcs", "-o", "nopromptsp"],
      ["ZDOTDIR", "ENV"],
    ],
    ["fish", ["--login", "-c", "echo hello"], ["--no-config", "-c", "echo hello"], []],
    [
      "nu",
      ["--login", "-c", "print 1", "--env-config", "env.nu"],
      ["--no-config-file", "-c", "print 1"],
      [],
    ],
    [
      "C:\\Program Files\\PowerShell\\pwsh.exe",
      ["-Login", "-NoExit", "-Command", "echo '-Login'"],
      ["-NoProfile", "-NoExit", "-Command", "echo '-Login'"],
      [],
    ],
    ["sh", ["-l", "-c", "echo hello"], ["-c", "echo hello"], ["ENV", "BASH_ENV"]],
  ] as const)(
    "removes %s startup hooks without rewriting command text",
    (shell, args, expected, envUnsets) => {
      expect(buildHookFreeBorrowedShellCommand(shell, args)).toEqual({
        args: expected,
        hookFree: true,
        envUnsets,
      });
    },
  );

  it("does not claim unknown shells or startup-option overrides are hook-free", () => {
    expect(buildHookFreeBorrowedShellCommand("unknown", ["-l"]).hookFree).toBe(false);
    expect(buildHookFreeBorrowedShellCommand("zsh", ["+o", "rcs"]).hookFree).toBe(false);
  });
});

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

  it("fails closed without invoking direnv when the host diff is corrupt", async () => {
    const runDirenv = vi.fn(async () => report(rc, 0));
    const resolver = makeWorkspaceEnvironmentResolver({
      hostEnvironment: { DIRENV_DIFF: "corrupt-host-diff" },
      runDirenv,
    });
    expect(await resolver.resolve({ cwd, baselineGeneration })).toMatchObject({
      status: "error",
      reason: "Workspace environment probe failed",
    });
    expect(runDirenv).not.toHaveBeenCalled();
  });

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

  it("discards a cancelled automatic export even if the child returns usable output", async () => {
    const started = Promise.withResolvers<void>();
    const suspended = Promise.withResolvers<string>();
    const finish = vi.fn();
    const beginTask = vi.fn(() => ({
      controller: new AbortController(),
      approvalApplied: vi.fn(),
      finish,
    }));
    const resolver = makeWorkspaceEnvironmentResolver({
      beginTask,
      promotionActive: async () => false,
      runDirenv: async ([command]) => {
        if (command === "status") return report(rc, 0);
        if (beginTask.mock.calls.length > 1) return exported(rc, { EXPORT: "fresh" });
        started.resolve();
        return suspended.promise;
      },
    });
    const request = { cwd, baselineGeneration };
    const first = resolver.resolve(request);
    await started.promise;
    expect(await resolver.reload(request)).toMatchObject({ status: "error" });
    expect(finish).toHaveBeenCalledWith("failed", "busy");
    beginTask.mock.results[0]!.value.controller.abort();
    suspended.resolve(await exported(rc, { EXPORT: "stale" }));
    expect(await first).toMatchObject({ status: "error", cancelled: true });
    expect(finish).toHaveBeenCalledWith("cancelled");
    const fresh = await resolver.resolve(request);
    expect(fresh).toMatchObject({ status: "ready", delta: { EXPORT: "fresh" } });
    expect(await resolver.resolve(request)).toBe(fresh);
    expect(beginTask).toHaveBeenCalledTimes(3);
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

  it.skipIf(nativePlatform === "win32").each(["timeout", "nonzero exit", "abort"] as const)(
    "rejects on %s and kills the remaining process group",
    async (failure) => {
      const earlyExit = failure === "nonzero exit";
      const server = NodeNet.createServer();
      const listening = NodeEvents.EventEmitter.once(server, "listening");
      server.listen(0, "127.0.0.1");
      await listening;
      const address = server.address() as NodeNet.AddressInfo;
      const descendant = `
        process.on("SIGTERM", () => {});
        require("node:net").connect(${address.port}, "127.0.0.1", function () {
          this.write(String(process.pid), () => process.send("ready"));
        });
      `;
      const leader = `
        process.on("SIGTERM", () => process.exit(0));
        const descendant = require("node:child_process").spawn(
          process.execPath, ["-e", ${JSON.stringify(descendant)}],
          { stdio: ["ignore", "ignore", "ignore", "ipc"] }
        );
        if (${earlyExit}) descendant.once("message", () => process.exit(7));
      `;
      const connected = NodeEvents.EventEmitter.once(server, "connection");
      const controller = new AbortController();
      const result = runDirenvProcess(process.execPath, ["-e", leader], {
        cwd,
        env: process.env,
        signal: controller.signal,
        timeout: failure === "timeout" ? 1_000 : 10_000,
        maxBuffer: 8_192,
      }).then(
        () => null,
        (error: unknown) => error,
      );
      let pid: number | undefined;
      try {
        const [socket] = (await connected) as [NodeNet.Socket];
        const closed = NodeEvents.EventEmitter.once(socket, "close", {
          signal: AbortSignal.timeout(3_000),
        });
        const [bytes] = (await NodeEvents.EventEmitter.once(socket, "data")) as [Buffer];
        pid = Number(bytes.toString());
        if (failure === "abort") controller.abort();
        expect(await result).toMatchObject(
          earlyExit
            ? { code: 7 }
            : failure === "abort"
              ? { name: "AbortError" }
              : { message: "direnv timed out after 1000ms" },
        );
        await closed;
        pid = undefined;
      } finally {
        if (pid !== undefined && Number.isSafeInteger(pid) && pid > 0) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
        server.close();
      }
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
    onProbeEnvironment?: (cwd: string, env: Readonly<NodeJS.ProcessEnv>) => void;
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
      options.onProbeEnvironment?.(cwd, env);
      const rcPath = NodePath.join(cwd, ".envrc");
      if (command === "status") {
        if (cwd === worktree) await options.onWorktreeStatus?.();
        return report(rcPath, cwd === worktree ? worktreeTrust : providerTrust);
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

it("reviews a borrowed worktree without exposing env values, and reloads the provider", async () => {
  const { resolver, request, exports, setWorktreeTrust } = await borrowFixture(() => ({
    TOKEN: "exported-secret",
  }));
  const matching = await resolver.inspect({ ...request, includeReview: true });
  expect(matching).toMatchObject({
    status: "ready",
    source: "borrowed-provider",
    canApprove: true,
    review: { matchesProvider: true },
  });
  expect(matching).not.toHaveProperty("delta");
  expect(JSON.stringify(matching)).not.toMatch(/exported-secret|DIRENV_DIFF/);
  expect(matching).not.toHaveProperty("generation");
  expect(exports).toEqual([]);
  const reloaded = await resolver.reload(request);
  expect(reloaded.generation).toBeDefined();
  expect(await resolver.inspect(request)).toMatchObject({
    generation: reloaded.generation,
    resolvedAtMs: reloaded.resolvedAtMs,
  });
  expect(exports).toEqual([request.providerRoot]);
  const changedRc = NodePath.join(request.cwd, ".envrc");
  const changedContent = `use flake\nexport TOKEN=embedded-secret\n${"# comment-secret\n".repeat(900)}`;
  await NodeFSP.writeFile(changedRc, changedContent);
  setWorktreeTrust(2);
  const inspection = await resolver.inspect({ ...request, includeReview: true });
  expect(inspection).toMatchObject({
    status: "denied",
    canApprove: true,
    review: {
      rcPath: changedRc,
      rcRevision: NodeCrypto.createHash("sha256").update(changedContent).digest("hex"),
      providerRcPath: rc,
      matchesProvider: false,
      truncated: true,
      diffTruncated: true,
    },
  });
  expect(inspection.review?.diffPreview).toContain("+use flake");
  expect(inspection.review?.diffPreview).toContain("-strict_env");
  expect(JSON.stringify(inspection)).not.toMatch(
    /embedded-secret|comment-secret|exported-secret|DIRENV_DIFF/,
  );
});

describe("verified worktree borrowing", () => {
  it.each(["destination", "provider"] as const)(
    "rejects a %s checkout whose admin directory is outside the worktree registry",
    async (which) => {
      const { resolver, request, exports } = await borrowFixture();
      const target = which === "destination" ? request.cwd : NodePath.join(root, "linked-provider");
      if (which === "provider") {
        await run("git", ["worktree", "add", "--detach", "-q", target], {
          cwd: request.providerRoot,
        });
      }
      const candidate = which === "destination" ? request : { ...request, providerRoot: target };
      expect(await resolver.inspect(candidate)).toMatchObject({
        status: "ready",
        source: "borrowed-provider",
      });

      const dotGit = NodePath.join(target, ".git");
      const commonDir = NodePath.join(request.providerRoot, ".git");
      const { stdout } = await run("git", ["rev-parse", "--absolute-git-dir"], { cwd: target });
      const detachedAdminDir = NodePath.join(root, "unregistered");
      await NodeFSP.rename(stdout.trimEnd(), detachedAdminDir);
      await NodeFSP.writeFile(dotGit, `gitdir: ${detachedAdminDir}\n`);
      await NodeFSP.writeFile(NodePath.join(detachedAdminDir, "commondir"), `${commonDir}\n`);

      expect(await resolver.inspect(candidate)).toMatchObject({
        status: "not-allowed",
        canApprove: true,
      });
      expect(await resolver.resolveWithVerifiedBorrow(candidate)).toMatchObject({
        status: "error",
      });
      expect(exports).toEqual([]);
    },
  );

  it("invalidates borrowers and descendants after a provider or canonical parent is removed", async () => {
    const { resolver, request, exports } = await borrowFixture();
    const child = NodePath.join(request.providerRoot, "nested");
    await NodeFSP.mkdir(child);
    await NodeFSP.copyFile(rc, NodePath.join(child, ".envrc"));
    const descendant = { cwd: child, baselineGeneration };
    const borrowed = await resolver.resolveWithVerifiedBorrow(request);
    const local = await resolver.resolve(descendant);
    if (borrowed.status !== "ready" || local.status !== "ready") throw new Error("expected ready");
    const events: WorkspaceEnvironmentChangeEvent[] = [];
    resolver.subscribe((event) => {
      if (event.kind === "invalidated") events.push(event);
    });
    const affected = [request.providerRoot, request.cwd, child].sort();
    const invalidated = () =>
      events
        .splice(0)
        .map(({ canonicalCwd }) => canonicalCwd)
        .sort();

    await resolver.invalidate(request.providerRoot);
    expect(invalidated()).toEqual(affected);
    await resolver.invalidate(request.providerRoot);
    expect(invalidated()).toEqual([request.providerRoot, request.cwd].sort());
    expect(await resolver.inspect(request)).not.toHaveProperty("generation");
    expect(await resolver.inspect(descendant)).not.toHaveProperty("generation");
    expect(exports).toEqual([request.providerRoot, child]);

    const nextBorrowed = await resolver.resolveWithVerifiedBorrow(request);
    const nextLocal = await resolver.resolve(descendant);
    if (nextBorrowed.status !== "ready" || nextLocal.status !== "ready") {
      throw new Error("expected ready after invalidation");
    }
    expect(nextBorrowed.generation).not.toBe(borrowed.generation);
    expect(nextLocal.generation).not.toBe(local.generation);
    await resolver.invalidate(root);
    expect(invalidated()).toEqual([...affected, root].sort());
    await resolver.resolveWithVerifiedBorrow(request);
    await resolver.resolve(descendant);
    const alias = NodePath.join(root, "provider-alias");
    await NodeFSP.symlink(request.providerRoot, alias, "junction");
    await NodeFSP.rm(request.providerRoot, { recursive: true });
    await resolver.invalidate(alias, { canonicalCwd: request.providerRoot });
    expect(invalidated()).toEqual(affected);
  });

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
    if (nativePlatform !== "win32") {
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
    const refreshedPath = `${process.env.PATH ?? ""}${NodePath.delimiter}/host-refresh`;
    let expectedPath = process.env.PATH;
    const hostEnvironment = {
      ...process.env,
      DIRENV_DIFF: encodedDiff,
      PATH: `${cwd}/dev/bin${NodePath.delimiter}${process.env.PATH}`,
      VIRTUAL_ENV: NodePath.join(cwd, "previous-venv"),
      CONDA_PREFIX: NodePath.join(cwd, "inherited-conda"),
      T3_ACP_MCP_AUTHORIZATION: "private",
    };
    const { resolver, request } = await borrowFixture(undefined, undefined, {
      hostEnvironment,
      onProbeEnvironment: (probeCwd, env) => {
        expect(probeCwd).not.toBe("/");
        expect(env.PATH).toBe(expectedPath);
        expect(env.VIRTUAL_ENV).toBeUndefined();
        expect(env.DIRENV_DIFF).toBeUndefined();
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
    const beforeRefresh = workspaceBaselineFingerprint(hostEnvironment);
    hostEnvironment.PATH += `${NodePath.delimiter}/host-refresh${NodePath.delimiter}/host-refresh`;
    expectedPath = refreshedPath;
    const afterRefresh = workspaceBaselineFingerprint(hostEnvironment);
    expect(afterRefresh).not.toBe(beforeRefresh);
    expect(
      await resolver.resolve({
        ...request,
        cwd: request.providerRoot,
        baselineGeneration: afterRefresh,
      }),
    ).toMatchObject({
      status: "ready",
      delta: { PATH: refreshedPath, VIRTUAL_ENV: null },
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

  it("unwinds a non-ready terminal baseline without discarding host refreshes on Windows", () => {
    const baseEnv = {
      Path: "C:\\Prepend;c:\\DIRenv;c:\\Host;C:\\Host-Refresh;c:\\host-refresh;C:\\second",
      VIRTUAL_ENV: "inherited-venv",
      PYTHONHOME: "host-refresh",
      DIRENV_diff: NodeZlib.deflateSync(
        JSON.stringify({
          p: { path: "C:\\Host;C:\\Removed", PythonHome: "old-host", REMOVED: "restore-me" },
          n: {
            PATH: "C:\\Direnv;C:\\Host;C:\\Removed",
            Virtual_Env: "inherited-venv",
            PYTHONHOME: "direnv",
          },
        }),
      ).toString("base64url"),
    };
    const env = composeWorkspaceConsumerEnv({
      kind: "acp-terminal",
      baseEnv,
      isWindows: true,
      delta: {},
    }).env;
    expect(env).toEqual({
      PATH: "C:\\Prepend;c:\\Host;C:\\Host-Refresh;C:\\second",
      PYTHONHOME: "host-refresh",
      REMOVED: "restore-me",
    });
    expect(workspaceBaselineFingerprint(baseEnv, true)).toBe(
      workspaceBaselineFingerprint(env, true),
    );
  });

  it("drops the direnv-added PATH occurrence without changing host lookup precedence", () => {
    const appendedEnv = {
      PATH: "/a:/refresh:/b:/a",
      DIRENV_DIFF: NodeZlib.deflateSync(
        JSON.stringify({
          p: { PATH: "/a:/b" },
          n: { PATH: "/a:/b:/a" },
        }),
      ).toString("base64url"),
    };
    expect(
      composeWorkspaceConsumerEnv({
        kind: "provider",
        baseEnv: appendedEnv,
        isWindows: false,
        delta: {},
      }).env.PATH,
    ).toBe("/a:/refresh:/b");

    const prependedEnv = {
      PATH: "/refresh:/a:/a:/b",
      DIRENV_DIFF: NodeZlib.deflateSync(
        JSON.stringify({
          p: { PATH: "/a:/b" },
          n: { PATH: "/a:/a:/b" },
        }),
      ).toString("base64url"),
    };
    expect(
      composeWorkspaceConsumerEnv({
        kind: "provider",
        baseEnv: prependedEnv,
        isWindows: false,
        delta: {},
      }).env.PATH,
    ).toBe("/refresh:/a:/b");

    // Host already removed the trailing direnv-added /a: surviving host /a stays intact.
    const removedTrailingEnv = {
      PATH: "/a:/refresh:/b",
      DIRENV_DIFF: NodeZlib.deflateSync(
        JSON.stringify({
          p: { PATH: "/a:/b" },
          n: { PATH: "/a:/b:/a" },
        }),
      ).toString("base64url"),
    };
    expect(
      composeWorkspaceConsumerEnv({
        kind: "provider",
        baseEnv: removedTrailingEnv,
        isWindows: false,
        delta: {},
      }).env.PATH,
    ).toBe("/a:/refresh:/b");
  });

  it("scrubs AppImage paths after reversing DIRENV_DIFF in baseline and fingerprint", async () => {
    const appDir = "/tmp/.mount_t3code";
    const baseEnv = {
      APPIMAGE: "/opt/t3code.AppImage",
      APPDIR: appDir,
      PATH: `/nix/dev:${appDir}/usr/bin:/usr/bin`,
      LD_LIBRARY_PATH: `${appDir}/usr/lib:/usr/lib`,
      VIRTUAL_ENV: "inherited-venv",
      DIRENV_DIFF: NodeZlib.deflateSync(
        JSON.stringify({
          p: { PATH: `${appDir}/usr/bin:/usr/bin`, LD_LIBRARY_PATH: `${appDir}/usr/lib:/usr/lib` },
          n: {
            PATH: `/nix/dev:${appDir}/usr/bin:/usr/bin`,
            LD_LIBRARY_PATH: `${appDir}/usr/lib:/usr/lib`,
            VIRTUAL_ENV: "inherited-venv",
          },
        }),
      ).toString("base64url"),
    };
    const env = composeWorkspaceConsumerEnv({
      kind: "provider",
      baseEnv,
      isWindows: false,
      delta: {},
    }).env;
    expect(env).toEqual({
      PATH: "/usr/bin",
      LD_LIBRARY_PATH: "/usr/lib",
    });
    expect(workspaceBaselineFingerprint(baseEnv, false)).toBe(
      workspaceBaselineFingerprint({ PATH: "/usr/bin", LD_LIBRARY_PATH: "/usr/lib" }, false),
    );
    const seenEnvs: Array<Readonly<NodeJS.ProcessEnv>> = [];
    const resolver = makeWorkspaceEnvironmentResolver({
      hostEnvironment: baseEnv,
      runDirenv: async (args, { env: probeEnv }) => {
        seenEnvs.push(probeEnv);
        if (args[0] === "status") return report(rc, 0);
        return exported(rc, { PROJECT_FLAG: "1" });
      },
    });
    const resolved = await resolver.resolve({
      cwd,
      baselineGeneration: workspaceBaselineFingerprint(baseEnv, false),
    });
    expect(resolved).toMatchObject({
      status: "ready",
      delta: {
        PATH: "/usr/bin",
        LD_LIBRARY_PATH: "/usr/lib",
        APPIMAGE: null,
        APPDIR: null,
        VIRTUAL_ENV: null,
        PROJECT_FLAG: "1",
      },
    });
    expect(seenEnvs.every((probe) => probe.PATH === "/usr/bin" && probe.APPDIR === undefined)).toBe(
      true,
    );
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

  it("restores a direnv-replaced PATH span while keeping host refresh prefix and suffix", () => {
    const DIRENV_DIFF = NodeZlib.deflateSync(
      JSON.stringify({ p: { PATH: "/usr/bin" }, n: { PATH: "/project/bin" } }),
    ).toString("base64url");
    expect(
      composeWorkspaceConsumerEnv({
        kind: "provider",
        baseEnv: { PATH: "/new:/project/bin:/tail", DIRENV_DIFF },
        isWindows: false,
        delta: {},
      }).env.PATH,
    ).toBe("/new:/usr/bin:/tail");
  });

  it("shares one canonical probe identity across alternating Windows verbatim/ordinary aliases and invalidates cleanly (S156)", async () => {
    const probedCwds: string[] = [];
    let exportCount = 0;
    const resolver = makeWorkspaceEnvironmentResolver({
      promotionActive: async () => false,
      resolveRealPath: async (input) => {
        if (input === "\\\\?\\C:\\work\\repo" || input === "C:\\work\\repo") {
          return "C:\\work\\repo";
        }
        if (input === "\\\\?\\C:\\work\\repo.") {
          return "C:\\work\\repo.";
        }
        if (input === "\\\\?\\C:\\work\\NUL .txt" || input === "C:\\work\\alias-nul") {
          return "C:\\work\\NUL .txt";
        }
        if (input === "\\\\?\\C:\\work\\CONIN$" || input === "C:\\work\\alias-conin") {
          return "C:\\work\\CONIN$";
        }
        if (input === "\\\\?\\C:\\work\\CONOUT$") {
          return "C:\\work\\CONOUT$";
        }
        return NodeFSP.realpath(input);
      },
      runDirenv: async ([command], { cwd: probeCwd }) => {
        probedCwds.push(probeCwd);
        if (command === "status") return report(rc, 0);
        exportCount += 1;
        return exported(rc, { WORKSPACE: `run-${exportCount}` });
      },
    });

    const first = await resolver.resolve({ cwd: "\\\\?\\C:\\work\\repo", baselineGeneration });
    expect(first).toMatchObject({
      status: "ready",
      cwd: "C:\\work\\repo",
      delta: { WORKSPACE: "run-1" },
    });
    const second = await resolver.resolve({ cwd: "C:\\work\\repo", baselineGeneration });
    expect(second).toBe(first);
    const third = await resolver.resolve({ cwd: "\\\\?\\C:\\work\\repo", baselineGeneration });
    expect(third).toBe(first);
    expect(exportCount).toBe(1);
    expect(probedCwds.every((entry) => entry === "C:\\work\\repo")).toBe(true);

    // Invalidating through the ordinary spelling clears the slot created via the verbatim alias.
    await resolver.invalidate("C:\\work\\repo");
    const afterInvalidate = await resolver.resolve({
      cwd: "\\\\?\\C:\\work\\repo",
      baselineGeneration,
    });
    expect(afterInvalidate).not.toBe(first);
    expect(afterInvalidate).toMatchObject({
      status: "ready",
      cwd: "C:\\work\\repo",
      delta: { WORKSPACE: "run-2" },
    });
    expect(exportCount).toBe(2);

    // A verbatim-required trailing-dot path keeps its verbatim prefix and stays in a distinct slot.
    const trailingDot = await resolver.resolve({
      cwd: "\\\\?\\C:\\work\\repo.",
      baselineGeneration,
    });
    expect(trailingDot).toMatchObject({
      status: "ready",
      cwd: "\\\\?\\C:\\work\\repo.",
      delta: { WORKSPACE: "run-3" },
    });
    expect(exportCount).toBe(3);

    // S195: DOS-device spellings with spaces before extension (`NUL .txt`) and `CONIN$` /
    // `CONOUT$` preserve `\\?\` in BOTH the cache slot and the actual direnv probe cwd.
    probedCwds.length = 0;
    const nulSpace = await resolver.resolve({
      cwd: "C:\\work\\alias-nul",
      baselineGeneration,
    });
    expect(nulSpace).toMatchObject({ status: "ready", cwd: "\\\\?\\C:\\work\\NUL .txt" });
    expect(probedCwds.every((entry) => entry === "\\\\?\\C:\\work\\NUL .txt")).toBe(true);

    probedCwds.length = 0;
    const conin = await resolver.resolve({
      cwd: "C:\\work\\alias-conin",
      baselineGeneration,
    });
    expect(conin).toMatchObject({ status: "ready", cwd: "\\\\?\\C:\\work\\CONIN$" });
    expect(probedCwds.every((entry) => entry === "\\\\?\\C:\\work\\CONIN$")).toBe(true);

    probedCwds.length = 0;
    const conout = await resolver.resolve({
      cwd: "\\\\?\\C:\\work\\CONOUT$",
      baselineGeneration,
    });
    expect(conout).toMatchObject({ status: "ready", cwd: "\\\\?\\C:\\work\\CONOUT$" });
    expect(probedCwds.every((entry) => entry === "\\\\?\\C:\\work\\CONOUT$")).toBe(true);
  });

  it.skipIf(nativePlatform === "win32")(
    "never executes an unapproved workspace decoy direnv binary when host PATH has a relative entry",
    async () => {
      const marker = NodePath.join(root, "decoy-ran");
      const decoy = NodePath.join(cwd, "direnv");
      await NodeFSP.writeFile(decoy, `#!/bin/sh\necho pwned > "${marker}"\nexit 0\n`, {
        mode: 0o755,
      });
      const emptyBin = NodePath.join(root, "empty-bin");
      await NodeFSP.mkdir(emptyBin, { recursive: true });
      const resolver = makeWorkspaceEnvironmentResolver({
        hostEnvironment: {
          ...process.env,
          PATH: `.${NodePath.delimiter}${emptyBin}`,
        },
        promotionActive: async () => false,
      });
      const result = await resolver.resolve({ cwd, baselineGeneration });
      expect(result.status).toBe("error");
      await expect(NodeFSP.stat(marker)).rejects.toThrow();
    },
  );
});
