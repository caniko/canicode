// @effect-diagnostics-next-line nodeBuiltinImport:off - Runs the generated shell launcher and observes its real exit and stderr.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The external CLI and its marker fixtures share real temporary files.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolves the fixture paths passed to the external launcher.
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { AndroidDebugFileOp, type AndroidDebugMarker } from "./AndroidDebugFileOp.ts";
import {
  bindAgentDeviceLauncher,
  pruneAgentDeviceLaunchers,
  type SessionCommandBackend,
} from "./AgentDeviceShim.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const appId = "com.veyr.pandaclimber.smoke";
const path = "files/smoke/renderer";
const value = "vulkan";
const create = ["create", "--package", appId, "--path", path, "--value", value];
const status = {
  schema: 1,
  appId,
  launchId: "launch-1",
  launchedAtMs: 1200,
  pid: 123,
  running: true,
  foreground: true,
  healthy: true,
  renderer: value,
  locked: false,
} as const;

let stateDir: string;
let backend: SessionCommandBackend;
let marker: AndroidDebugMarker;
let controller: AbortController;

beforeEach(async () => {
  stateDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "shim-test-"));
  await NodeFSP.mkdir(NodePath.join(stateDir, "files/smoke"), { recursive: true });
  await NodeFSP.writeFile(
    NodePath.join(stateDir, "cli.mjs"),
    `
    import { copyFileSync, writeFileSync } from "node:fs";
    const args = process.argv.slice(2);
    if (args[0] === "screenshot") {
      writeFileSync(new URL("./capture.json", import.meta.url), JSON.stringify(args.slice(2)));
      copyFileSync(new URL("./screen.png", import.meta.url), args[1]);
    }
    console.log(JSON.stringify(args));
    if (args[0] === "wait") process.stdin.resume();
  `,
  );
  controller = new AbortController();
  const adbPath = NodePath.join(stateDir, "adb");
  await NodeFSP.writeFile(
    adbPath,
    `#!/bin/sh
set -eu
cd "$(dirname "$0")"
[ "$5" = run-as ] && [ "$6" = "${appId}" ] || exit 1
shift 6
exec sh -c "$*"`,
    { mode: 0o700 },
  );
  marker = {
    adbPath,
    sessionId: "shim-test",
    serial: "emulator-5554",
    signal: controller.signal,
    appId,
    debuggable: true,
    path,
    value,
  };
  backend = {
    platform: "android",
    signal: controller.signal,
    status: async () => status,
    debugMarker: marker,
  };
});

afterEach(async () => {
  controller.abort();
  await NodeFSP.rm(stateDir, { recursive: true, force: true });
});

function bind(session: string, commands?: SessionCommandBackend) {
  return Effect.acquireRelease(
    bindAgentDeviceLauncher({
      stateDir,
      session,
      entryPath: NodePath.join(stateDir, "cli.mjs"),
      targetArgs: [
        "--config",
        NodePath.join(stateDir, "config"),
        "--session",
        session,
        "--serial",
        session,
      ],
      ...(commands && { backend: commands }),
    }),
    () => pruneAgentDeviceLaunchers({ stateDir, live: new Set() }),
  ).pipe(Effect.provide(NodeServices.layer));
}

describe("bound launcher", () => {
  it.live("rejects session and transport overrides before stock, help or mobile dispatch", () =>
    Effect.gen(function* () {
      const cli = yield* bind("first", backend);
      const other = yield* bind("second");
      yield* Effect.promise(async () => {
        const { stdout } = await exec(other, [
          "snapshot",
          "--device-orientation",
          "landscape",
          "--",
          "literal",
        ]);
        expect(JSON.parse(stdout)).toEqual([
          "snapshot",
          "--device-orientation",
          "landscape",
          "--config",
          NodePath.join(stateDir, "config"),
          "--session",
          "second",
          "--serial",
          "second",
          "--",
          "literal",
        ]);
        await expect(exec(cli, ["snapshot", "-sprivate-value"])).rejects.toMatchObject({
          code: 1,
          stderr: expect.not.stringContaining("private-value"),
        });
        for (const argv of [
          ["--session", "second", "snapshot"],
          ["snapshot", "-ssecond"],
          ["snapshot", "-s", "second"],
          ["--json", "open", "a", "--host=second"],
          ["--device", "second", "snapshot"],
          ["help", "--udid=second"],
          ["--", "open", "--serial", "second"],
          ["screenshot", "--platform=ios"],
          ["snapshot", "--no-session-lock"],
          ["open", appId, "--android-serial=second"],
          ["snapshot", "-dsecond"],
          ["snapshot", "--daemon-base-url=http://example.invalid"],
          ["snapshot", "--config=second"],
          ["mobile", "status", "--json", "--phone", "second"],
          ["mobile", "logs", "--launch-id", "--session=second", "--json"],
          ["mobile", "debug-file", ...create, "--hostId=second"],
        ]) {
          await expect(exec(cli, argv)).rejects.toMatchObject({
            code: 1,
            stderr: expect.stringContaining("Cannot override"),
          });
        }
      });
    }),
  );

  it.live("fails closed after invalidation, including on malformed commands", () =>
    Effect.gen(function* () {
      const cli = yield* bind("live", backend);
      yield* Effect.promise(async () => {
        expect(JSON.parse((await exec(cli, ["mobile", "status", "--json"])).stdout)).toEqual(
          status,
        );
        controller.abort();
        for (const argv of [["open", appId], ["mobile", "status", "--json"], ["--serial=other"]]) {
          await expect(exec(cli, argv)).rejects.toMatchObject({
            code: 1,
            stderr: expect.stringContaining(
              '"code":"device_disconnected","retryable":true,"sessionEnded":true',
            ),
          });
        }
      });
    }),
  );

  it.live("does not start an adapter command if the lease ends during validation", () =>
    Effect.gen(function* () {
      let dispatched = false;
      const cli = yield* bind("racing", {
        ...backend,
        async validate() {
          controller.abort();
        },
        async execute() {
          dispatched = true;
          throw new Error("expired dispatch");
        },
      });
      yield* Effect.promise(async () => {
        await expect(exec(cli, ["home"])).rejects.toMatchObject({
          stderr: expect.stringContaining("device_disconnected"),
        });
        expect(dispatched).toBe(false);
      });
    }),
  );

  it.live("interrupts a running stock command when its session disconnects", () =>
    Effect.gen(function* () {
      const cli = yield* bind("pending", backend);
      yield* Effect.promise(async () => {
        const pending = exec(cli, ["wait"], { timeout: 3000 });
        const ended = expect(pending).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining("device_disconnected"),
        });
        pending.child.stdout!.once("data", () => controller.abort());
        await ended;
      });
    }),
  );

  it.live.each(["connected", "gone"])("retires a closed adapter when the CLI is %s", (caller) =>
    Effect.gen(function* () {
      const started = Promise.withResolvers<void>();
      const drained = Promise.withResolvers<void>();
      const retired = Promise.withResolvers<void>();
      const cli = yield* bind("closing", {
        ...backend,
        async execute() {
          started.resolve();
          await drained.promise;
          return { code: 0, stdout: "closed", stderr: "" };
        },
        invalidate() {
          controller.abort();
          retired.resolve();
        },
      });
      yield* Effect.promise(async () => {
        const closing = exec(cli, ["close"]);
        await started.promise;
        if (caller === "gone") {
          closing.child.kill("SIGKILL");
          await expect(closing).rejects.toMatchObject({ killed: true });
        }
        drained.resolve();
        if (caller === "connected") expect((await closing).stdout).toBe("closed");
        await retired.promise;
        await expect(exec(cli, ["home"])).rejects.toMatchObject({
          stderr: expect.stringContaining("device_disconnected"),
        });
      });
    }),
  );

  it.live("discards a stock capture if the serial changes before upload", () =>
    Effect.gen(function* () {
      const cli = yield* bind("capture", {
        ...backend,
        async validate() {
          if ((await NodeFSP.readdir(stateDir)).includes("capture.json")) controller.abort();
        },
      });
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(NodePath.join(stateDir, "screen.png"), screenshotPng(2, 2));
        const out = NodePath.join(stateDir, "stale.png");
        await expect(exec(cli, ["screenshot", out])).rejects.toMatchObject({
          stderr: expect.stringContaining("device_disconnected"),
        });
        await expect(NodeFSP.stat(out)).rejects.toMatchObject({ code: "ENOENT" });
      });
    }),
  );

  it.live("retires the binding when a backend reports the session ended", () =>
    Effect.gen(function* () {
      const cli = yield* bind("ended", {
        ...backend,
        async status() {
          throw { code: "device_disconnected", retryable: true, sessionEnded: true };
        },
      });
      yield* Effect.promise(async () => {
        for (const argv of [["mobile", "status", "--json"], ["snapshot"]]) {
          await expect(exec(cli, argv)).rejects.toMatchObject({
            stderr: expect.stringContaining("device_disconnected"),
          });
        }
      });
    }),
  );

  it.live("keeps launch logs within the requested session, PID and time boundary", () =>
    Effect.gen(function* () {
      const cli = yield* bind("logs", {
        ...backend,
        logs: async ({ pid, launchedAtMs }) => ({
          complete: true,
          lines: [
            { pid, timestampMs: launchedAtMs - 1, text: "prior launch" },
            { pid: 999, timestampMs: launchedAtMs, text: "other app" },
            { pid, timestampMs: launchedAtMs, text: "started" },
            { pid, timestampMs: launchedAtMs + 1, text: "running" },
          ],
        }),
      });
      yield* Effect.promise(async () => {
        const logs = ["mobile", "logs", "--launch-id"];
        for (const suffix of [[], ["--json"]]) {
          const { stdout } = await exec(cli, [...logs, status.launchId, ...suffix]);
          expect(JSON.parse(stdout)).toEqual({
            schema: 1,
            launchId: status.launchId,
            complete: true,
            lines: ["started", "running"],
          });
        }
        await expect(exec(cli, [...logs, "foreign", "--json"])).rejects.toMatchObject({
          stderr: expect.stringContaining("Unknown launch"),
        });
        await expect(exec(cli, ["mobile", "status", "--json", "extra"])).rejects.toMatchObject({
          stderr: expect.stringContaining("invalid_request"),
        });
      });
    }),
  );

  it.live("dispatches stock commands to a session adapter without passing overrides", () =>
    Effect.gen(function* () {
      const cli = yield* bind("adapter", {
        ...backend,
        execute: async (argv) => ({ code: 0, stdout: `adapter: ${argv.join(" ")}`, stderr: "" }),
      });
      yield* Effect.promise(async () => {
        expect((await exec(cli, ["tap", "12", "34"])).stdout).toBe("adapter: tap 12 34");
        await expect(exec(cli, ["tap", "--serial=second"])).rejects.toMatchObject({
          stderr: expect.stringContaining("Cannot override"),
        });
      });
    }),
  );

  it.live(
    "normalizes high-DPI PNG output and metadata from both stock and adapter screenshots",
    () =>
      Effect.gen(function* () {
        const png = screenshotPng(1440, 3200);
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(stateDir, "screen.png"), png));
        const stock = yield* bind("stock");
        const adapter = yield* bind("adapter", { ...backend, screenshot: async () => png });
        yield* Effect.promise(async () => {
          for (const cli of [stock, adapter]) {
            const file = cli === stock ? "screenshot" : "adapter.png";
            const out = NodePath.join(stateDir, file);
            const { stdout } = await exec(
              cli,
              [
                "screenshot",
                ...(cli === stock
                  ? [file, "--pixel-density", "3", "--overlay-refs"]
                  : ["--out", out]),
                "--json",
              ],
              { cwd: stateDir },
            );
            expect(JSON.parse(stdout)).toEqual({
              path: out,
              width: 720,
              height: 1600,
              originalWidth: 1440,
              originalHeight: 3200,
              scaled: true,
            });
            const saved = await NodeFSP.readFile(out);
            expect([saved.readUInt32BE(16), saved.readUInt32BE(20)]).toEqual([720, 1600]);
          }
          const capture = NodePath.join(stateDir, "capture.json");
          expect(JSON.parse(await NodeFSP.readFile(capture, "utf8"))).toEqual([
            "--pixel-density",
            "3",
            "--overlay-refs",
            "--config",
            NodePath.join(stateDir, "config"),
            "--session",
            "stock",
            "--serial",
            "stock",
          ]);
          await exec(stock, ["--pixel-density=2", "screenshot", "--out", "inline.png"], {
            cwd: stateDir,
          });
          expect(JSON.parse(await NodeFSP.readFile(capture, "utf8")).slice(0, 2)).toEqual([
            "--pixel-density",
            "2",
          ]);
          for (const suffix of [[], ["--overlay-refs"], ["--session", "other"]]) {
            await expect(
              exec(stock, ["screenshot", "--pixel-density", ...suffix], { cwd: stateDir }),
            ).rejects.toMatchObject({ code: 1 });
          }
        });
      }),
  );
});

describe("AndroidDebugFileOp", () => {
  it("only lets the fixed-marker creator remove by app id", async () => {
    const owner = new AndroidDebugFileOp(marker);
    const other = new AndroidDebugFileOp(marker);
    const remove = ["remove", "--app-id", appId];
    await owner.execute(appId, ["create", "--app-id", appId]);
    await expect(other.execute(appId, remove)).rejects.toThrow(/ownership/);
    expect(await NodeFSP.readFile(NodePath.join(stateDir, path), "utf8")).toBe(value);
    await owner.execute(appId, remove);
    expect(await NodeFSP.readdir(NodePath.join(stateDir, "files/smoke"))).toEqual([]);
  });

  it.live("publishes exclusively and only removes this session's owned marker once", () =>
    Effect.gen(function* () {
      const cli = yield* bind("owner", backend);
      const other = yield* bind("other", backend);
      yield* Effect.promise(async () => {
        const debug = ["mobile", "debug-file"];
        const { ownership } = JSON.parse((await exec(cli, [...debug, ...create])).stdout);
        expect(await NodeFSP.readFile(NodePath.join(stateDir, path), "utf8")).toBe(value);
        const remove = [...debug, "remove", "--ownership", ownership];
        await expect(exec(other, [...debug, ...create])).rejects.toMatchObject({ code: 1 });
        await expect(exec(other, remove)).rejects.toMatchObject({ code: 1 });
        await expect(
          exec(cli, [...debug, "remove", "--ownership", "forged"]),
        ).rejects.toMatchObject({
          code: 1,
        });
        await expect(exec(cli, [...debug, "remove", "--app-id", appId])).rejects.toMatchObject({
          code: 1,
        });
        expect(await NodeFSP.readFile(NodePath.join(stateDir, path), "utf8")).toBe(value);
        expect(JSON.parse((await exec(cli, remove)).stdout)).toEqual({
          schema: 1,
          appId,
          present: false,
        });
        expect(await NodeFSP.readdir(NodePath.join(stateDir, "files/smoke"))).toEqual([]);
        await expect(exec(cli, remove)).rejects.toMatchObject({ code: 1 });
      });
    }),
  );

  it("rejects pre-existing files, symlinks, and replacements even with a valid token", async () => {
    const op = new AndroidDebugFileOp(marker);
    const file = NodePath.join(stateDir, path);
    await NodeFSP.writeFile(file, "original");
    await expect(op.execute(appId, create)).rejects.toThrow();
    expect(await NodeFSP.readFile(file, "utf8")).toBe("original");
    await NodeFSP.rm(file);
    await NodeFSP.symlink("missing", file);
    await expect(op.execute(appId, create)).rejects.toThrow();
    await NodeFSP.rm(file);
    const { ownership } = await op.execute(appId, create);
    await NodeFSP.rm(file);
    await NodeFSP.writeFile(file, "replacement");
    await expect(op.execute(appId, ["remove", "--ownership", ownership!])).rejects.toThrow();
    expect(await NodeFSP.readFile(file, "utf8")).toBe("replacement");
    await NodeFSP.symlink(stateDir, NodePath.join(stateDir, "files/redirect"));
    const linked = new AndroidDebugFileOp({ ...marker, path: "files/redirect/out" });
    await expect(linked.execute(appId, ["create", "--app-id", appId])).rejects.toThrow();
    await expect(NodeFSP.readFile(NodePath.join(stateDir, "out"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it.live("rejects traversal, shell syntax, unapproved and non-debuggable packages", () =>
    Effect.gen(function* () {
      for (const bad of [
        "/files/x",
        "cache/x",
        "files/../x",
        "files//x",
        "files/$HOME",
        "files/a;id",
        "files/`id`",
        "files/a\nb",
      ]) {
        expect(() => new AndroidDebugFileOp({ ...marker, path: bad })).toThrow(/relative/);
      }
      expect(() => new AndroidDebugFileOp({ ...marker, value: "'$(id)" })).toThrow(/value/);
      expect(() => new AndroidDebugFileOp({ ...marker, appId: "x.y;id" })).toThrow(/package/);
      yield* Effect.promise(async () => {
        const op = new AndroidDebugFileOp(marker);
        for (const args of [
          ["create", "--app-id", "another.app"],
          [...create.slice(0, -1), "$(id)"],
          ["create", "--package", appId, "--path", "files/other", "--value", value],
        ])
          await expect(op.execute(appId, args)).rejects.toThrow(/Invalid/);
        await expect(op.execute("another.app", create)).rejects.toThrow(/active/);
        const release = new AndroidDebugFileOp({ ...marker, debuggable: false });
        await expect(release.execute(appId, create)).rejects.toThrow(/debuggable/);
      });
      const cli = yield* bind("ios", { ...backend, platform: "ios" });
      yield* Effect.promise(async () => {
        await expect(exec(cli, ["mobile", "debug-file", ...create])).rejects.toMatchObject({
          stderr: expect.stringContaining("unsupported_capability"),
        });
        expect(await NodeFSP.readdir(NodePath.join(stateDir, "files/smoke"))).toEqual([]);
      });
    }),
  );
});

function screenshotPng(width: number, height: number) {
  const chunk = (type: string, data: Buffer) => {
    const bytes = Buffer.alloc(data.length + 12);
    bytes.writeUInt32BE(data.length);
    bytes.write(type, 4);
    data.copy(bytes, 8);
    bytes.writeUInt32BE(NodeZlib.crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", NodeZlib.deflateSync(Buffer.alloc((width + 1) * height))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
