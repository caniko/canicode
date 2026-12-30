// @effect-diagnostics-next-line nodeBuiltinImport:off - A subprocess fixture exercises the actual shell and marker filesystem.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolve the fixture's executable and package directory.
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { AndroidDebugFileOp, type AndroidDebugMarker } from "./AndroidDebugFileOp.ts";

const appId = "com.veyr.pandaclimber.smoke";
const path = "files/veyr-spatial-diagnostics";
const create = ["create", "--package", appId, "--path", path, "--value", "auto"];
const fixed = ["--app-id", appId];
const remove = (token: string) => ["remove", "--ownership", token];
const disconnected = { code: "device_disconnected", retryable: true, sessionEnded: true };
let root: string;
let file: string;
let marker: AndroidDebugMarker;
let op: AndroidDebugFileOp;

// Model adb shell's argument joining, not execFile's. Run the actual remote command
// under a temporary package root; only the transport and Android run-as are fake.
async function adb(body = 'exec sh -c "$*"') {
  await NodeFSP.writeFile(
    marker.adbPath,
    `#!/bin/sh
set -eu
cd "$(dirname "$0")"
printf '%s\\n' "$@" >> argv
[ "$1 $2 $3 $4 $5 $6" = "-s emulator-5554 shell -T run-as ${appId}" ] || exit 2
shift 6
${body}`,
    { mode: 0o700 },
  );
}

beforeEach(async () => {
  root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "debug-file-"));
  file = NodePath.join(root, path);
  marker = {
    sessionId: "session-1",
    serial: "emulator-5554",
    adbPath: NodePath.join(root, "adb"),
    signal: new AbortController().signal,
    appId,
    debuggable: true,
    path,
    value: "auto",
  };
  await adb();
  op = new AndroidDebugFileOp(marker);
});

afterEach(async () => {
  await NodeFSP.rm(root, { recursive: true, force: true });
});

describe("Android debug marker", () => {
  it("uses Veyr's fixed argv before launch and after exit, with an exclusive session receipt", async () => {
    const result = await op.execute(null, ["create", ...fixed]);
    expect(result).toMatchObject({
      schema: 1,
      appId,
      present: true,
      ownershipId: expect.any(String),
    });
    expect(await NodeFSP.readFile(file, "utf8")).toBe("auto");
    expect(await NodeFSP.readFile(NodePath.join(root, "argv"), "utf8")).not.toContain("auto");
    const other = new AndroidDebugFileOp({ ...marker, sessionId: "session-2" });
    await expect(other.execute(null, ["remove", ...fixed])).rejects.toThrow(/ownership/);
    expect(await op.execute(null, ["remove", ...fixed])).toEqual({
      schema: 1,
      appId,
      present: false,
    });
    expect(await NodeFSP.readdir(NodePath.dirname(file))).toEqual([]);
  });

  it("requires this session's explicit ownershipId, once, for the explicit form", async () => {
    const { ownershipId } = await op.execute(appId, create);
    const request = remove(ownershipId!);
    for (const binding of [{ sessionId: "session-2" }, { serial: "another" }]) {
      const other = new AndroidDebugFileOp({ ...marker, ...binding });
      await expect(other.execute(appId, request)).rejects.toThrow(/ownership/);
    }
    for (const args of [remove("unknown"), ["remove", ...fixed], [...request, "--force"]]) {
      await expect(op.execute(appId, args)).rejects.toThrow(/ownership/);
    }
    expect(await NodeFSP.readFile(file, "utf8")).toBe("auto");
    expect(await op.execute(appId, request)).toEqual({ schema: 1, appId, present: false });
    await expect(op.execute(appId, request)).rejects.toThrow(/ownership/);
  });

  it("never adopts a pre-existing marker or overwrites it", async () => {
    await NodeFSP.mkdir(NodePath.dirname(file));
    await NodeFSP.writeFile(file, "graphics");
    await expect(op.execute(appId, ["create", ...fixed])).rejects.toThrow(/already exists/);
    await expect(op.execute(appId, ["remove", ...fixed])).rejects.toThrow(/ownership/);
    expect(await NodeFSP.readFile(file, "utf8")).toBe("graphics");
    expect(await NodeFSP.readdir(NodePath.dirname(file))).toEqual([NodePath.basename(file)]);
  });

  it("publishes only one concurrent creator's file", async () => {
    await NodeFSP.mkdir(NodePath.dirname(file));
    const other = new AndroidDebugFileOp({ ...marker, sessionId: "session-2", value: "other" });
    const [first, second] = await Promise.allSettled([
      op.execute(appId, ["create", ...fixed]),
      other.execute(appId, ["create", ...fixed]),
    ]);
    expect([first.status, second.status].sort()).toEqual(["fulfilled", "rejected"]);
    const won = first.status === "fulfilled";
    expect(await NodeFSP.readFile(file, "utf8")).toBe(won ? "auto" : "other");
    await (won ? op : other).execute(appId, ["remove", ...fixed]);
    expect(await NodeFSP.readdir(NodePath.dirname(file))).toEqual([]);
  });

  it("rejects unsafe policies and mismatched or extended argv before invoking adb", async () => {
    for (const bad of [
      "/files/x",
      "cache/x",
      "files/../x",
      "files/./x",
      "files//x",
      "files/x y",
      "files/x;id",
      "files/$(id)",
      "files/x\n",
    ]) {
      expect(() => new AndroidDebugFileOp({ ...marker, path: bad })).toThrow(/relative/);
    }
    for (const bad of [
      "app",
      "com.1app",
      "a..b",
      "a.b;id",
      "a.b'",
      "a.b\n",
      "a." + "b".repeat(254),
    ]) {
      expect(() => new AndroidDebugFileOp({ ...marker, appId: bad })).toThrow(/package/);
    }
    for (const value of ["", "a".repeat(257), "a\nb", "$(id)", "'", "a b"]) {
      expect(() => new AndroidDebugFileOp({ ...marker, value })).toThrow(/value/);
    }
    for (const args of [
      ["create", "--app-id", "another.app"],
      [...create, "--serial", "other"],
      [...create.slice(0, -1), "other"],
      [...create.slice(0, 4), "files/other", "--value", "auto"],
      [...create.slice(0, 4), "files/../x", "--value", "auto"],
    ]) {
      await expect(op.execute(appId, args)).rejects.toThrow(/Invalid/);
    }
    await expect(op.execute("another.app", create)).rejects.toThrow(/active/);
    const release = new AndroidDebugFileOp({ ...marker, debuggable: false });
    await expect(release.execute(appId, create)).rejects.toThrow(/debuggable/);
    await expect(NodeFSP.stat(NodePath.join(root, "argv"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("requires the installed package to pass run-as even with a debuggable policy", async () => {
    await adb('echo "run-as: package not debuggable" >&2; exit 1');
    await expect(op.execute(appId, create)).rejects.toThrow("Package is not debuggable");
    await expect(NodeFSP.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects symlink parents and dangling leaves without writing through them", async () => {
    const files = NodePath.dirname(file);
    await NodeFSP.symlink(root, files);
    await expect(op.execute(appId, create)).rejects.toThrow();
    await NodeFSP.unlink(files);
    await NodeFSP.mkdir(files);
    const outside = NodePath.join(root, NodePath.basename(file));
    await NodeFSP.symlink(outside, file);
    await expect(op.execute(appId, create)).rejects.toThrow(/exists/);
    expect(await NodeFSP.readlink(file)).toBe(outside);
    await expect(NodeFSP.stat(outside)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("leaves a replacement alone even if both names now point to the replacement", async () => {
    const { ownershipId } = await op.execute(appId, create);
    const link = NodePath.join(NodePath.dirname(file), `.agent-device-${ownershipId}`);
    await NodeFSP.rename(file, `${file}.old`);
    await NodeFSP.unlink(link);
    await NodeFSP.writeFile(file, "replacement");
    await NodeFSP.link(file, link);
    await expect(op.execute(appId, remove(ownershipId!))).rejects.toThrow();
    expect(await NodeFSP.readFile(file, "utf8")).toBe("replacement");
  });

  it("restores a marker replaced between the identity check and the cleanup rename", async () => {
    const { ownershipId } = await op.execute(appId, create);
    await NodeFSP.writeFile(`${file}.incoming`, "replacement");
    // Interpose exactly at the filesystem operation, without timing the app race.
    await NodeFSP.writeFile(
      NodePath.join(root, "mv"),
      `#!/bin/sh
set -eu
PATH=$original
if [ -f veyr-spatial-diagnostics.incoming ]; then
  mv veyr-spatial-diagnostics.incoming veyr-spatial-diagnostics
fi
exec mv "$@"`,
      { mode: 0o700 },
    );
    await adb('original="$PATH" PATH="$PWD:$PATH" exec sh -c "$*"');
    await expect(op.execute(appId, remove(ownershipId!))).rejects.toThrow();
    expect(await NodeFSP.readFile(file, "utf8")).toBe("replacement");
  });

  it("ends the session on ADB loss at create, even if a receipt was printed", async () => {
    await adb(`echo 1:42; echo "adb: device 'emulator-5554' not found" >&2; exit 1`);
    await expect(op.execute(appId, create)).rejects.toEqual(disconnected);
    await adb();
    await expect(op.execute(appId, create)).rejects.toEqual(disconnected);
  });

  it("does not report cleanup if the transport is lost during removal", async () => {
    await op.execute(appId, ["create", ...fixed]);
    await adb('echo removed; echo "error: device offline" >&2; exit 1');
    await expect(op.execute(appId, ["remove", ...fixed])).rejects.toEqual(disconnected);
    expect(await NodeFSP.readFile(file, "utf8")).toBe("auto");
  });

  it.each([
    'echo "adb: error: failed to read response from device" >&2; exit 1',
    "echo removed; exit 255",
  ])("rejects a broken shell transport during cleanup: %s", async (failure) => {
    const { ownershipId } = await op.execute(appId, create);
    await adb(failure);
    await expect(op.execute(appId, remove(ownershipId!))).rejects.toEqual(disconnected);
  });

  it("rejects cleanup after the bound session is revoked", async () => {
    const controller = new AbortController();
    const bound = new AndroidDebugFileOp({ ...marker, signal: controller.signal });
    const { ownershipId } = await bound.execute(appId, create);
    controller.abort();
    await expect(bound.execute(appId, remove(ownershipId!))).rejects.toEqual(disconnected);
    expect(await NodeFSP.readFile(file, "utf8")).toBe("auto");
  });

  it("demands a positive cleanup receipt, not just exit zero", async () => {
    const { ownershipId } = await op.execute(appId, create);
    await adb("exit 0");
    await expect(op.execute(appId, remove(ownershipId!))).rejects.toThrow(/receipt/);
    expect(await NodeFSP.readFile(file, "utf8")).toBe("auto");
  });
});
