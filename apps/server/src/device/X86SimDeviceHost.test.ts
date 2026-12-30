// @effect-diagnostics-next-line nodeBuiltinImport:off - The loopback fixture performs the RFC 6455 handshake and rotates real credentials.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Detects Linux procfs before registering ownership tests.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Exercises real descriptor modes, hard links and symlink replacement.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Binds a loopback listener with a real kernel socket owner and WebSocket upgrade.
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Constructs paths for the kernel-backed descriptor fixture.
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { fetch, WebSocket } from "undici";
import { it } from "@effect/vitest";
import { afterEach, describe, expect, vi } from "vite-plus/test";
import { DeviceHost, makeDeviceHostRegistry } from "./DeviceHost.ts";
import { readX86SimDescriptor } from "./X86SimDescriptor.ts";
import { X86SimDeviceHost } from "./X86SimDeviceHost.ts";

const hasProcfs = NodeFS.existsSync("/proc/self/fd") && NodeFS.existsSync("/proc/net/tcp");

// Only the process name is simulated. Check the real PID, UID, /proc socket owner and ephemeral port.
const service = vi.hoisted(() => ({ comm: "x86sim-serve\n" }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof NodeFSP>();
  return {
    ...fs,
    readFile: (path: string, encoding: "utf8") =>
      path === `/proc/${process.pid}/comm`
        ? Promise.resolve(service.comm)
        : fs.readFile(path, encoding),
  };
});

const udid = "A3104979-56C8-5348-B142-987654321ABC";
const id = udid.toLowerCase();
const other = "ABCDEF12-2134-5186-ABCD-123456789ABC";
const folder = "device-a64-1";
const sim = {
  id: udid,
  name: "My iPhone",
  version: "iOS 27",
  platform: "ios",
  booted: false,
  physical: false,
};
const phone = { id: folder, platform: "ios", installed: true, retail: false };
const helper = "/vendor/serve-sim/helper";
const shot = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  service.comm = "x86sim-serve\n";
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fixture(address = "127.0.0.1") {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "canicode-x86-"));
  cleanups.push(() => NodeFSP.rm(root, { force: true, recursive: true }));
  vi.stubEnv("XDG_RUNTIME_DIR", root);
  vi.stubEnv("XDG_DATA_HOME", root);
  const runtime = NodePath.join(root, "harbor-x86sim");
  const descriptor = NodePath.join(runtime, "x86sim-serve.json");
  await NodeFSP.mkdir(runtime, { mode: 0o700 });
  const deviceRoot = NodePath.join(root, "harbor", "x86sim", "var");
  async function map(name: string, value: string) {
    await NodeFSP.mkdir(NodePath.join(deviceRoot, name, "data"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(deviceRoot, name, "sim.env"),
      `SIMULATOR_UDID=${value}\n`,
    );
  }
  await map(folder, udid);
  const token = NodeCrypto.randomBytes(16).toString("hex");
  const started = 1_800_000_000;
  const me = { schema: 1, role: "control", owner: true, server: { started } };
  const phones = [{ ...phone }];
  const simulators = [{ ...sim }];
  const calls: { path: string; method: string; body: unknown; authorized: boolean }[] = [];
  const reply = { status: 200, action: { ok: true, id: udid }, png: shot, rotateAfterList: false };
  const errors: { message: string }[] = [];
  const server = NodeHttp.createServer(async (req, res) => {
    const path = req.url!;
    const authorized = req.headers.authorization === `Bearer ${token}`;
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({ path, method: req.method!, body: body && JSON.parse(body), authorized });
    if (reply.rotateAfterList && path === "/api/devices") await publish({ started: started + 1 });
    if (!authorized || reply.status !== 200) {
      res
        .writeHead(authorized ? reply.status : 401, { location: "/unexpected" })
        .end(`Bearer ${token}`);
      return;
    }
    if (path === `/api/phones/${folder}/screenshot.png`) {
      res.writeHead(200, { "content-type": "image/png" }).end(reply.png);
      return;
    }
    if (path.startsWith(`${helper}/${udid}/stream.`)) {
      res.end(Buffer.from([0, 0, 0, 2, 1, 42]));
      return;
    }
    const routes: Record<string, unknown> = {
      "/api/me": me,
      "/api/devices": { simulators, emulators: [], errors },
      "/api/phones": { schema: 1, phones },
      "/api/devices/boot": reply.action,
      "/vendor/serve-sim/grid/api/start": reply.action,
      "/api/devices/shutdown": reply.action,
    };
    if (!(path in routes)) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(routes[path]));
  });
  server.on("upgrade", (req, socket) => {
    const authorized = req.headers.authorization === `Bearer ${token}`;
    calls.push({ path: req.url!, method: "WS", body: null, authorized });
    if (!authorized || req.url !== `${helper}/ws?device=${udid}`) return void socket.destroy();
    const accept = NodeCrypto.createHash("sha1")
      .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.write(Buffer.from([0x82, 1, 0x83])); // input admitted
    socket.once("data", (frame: Buffer) => {
      // Echo the unmasked, single-byte input tag and close the test connection.
      socket.end(Buffer.from([0x82, 1, frame[6]! ^ frame[2]!, 0x88, 0]));
    });
  });
  const ready = Promise.withResolvers<void>();
  server.once("error", ready.reject);
  server.listen(0, address, ready.resolve);
  await ready.promise;
  cleanups.push(async () => {
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  });
  const bound = server.address();
  if (!bound || typeof bound === "string") throw new Error("Expected a TCP listener");
  const { port } = bound;
  const listen = `${address === "::1" ? "[::1]" : address}:${port}`;
  const state = {
    pid: process.pid,
    port,
    listen,
    started,
    require_token: true,
    control_token: token,
    local_url: `http://127.0.0.1:${port}/`,
    expires: null,
  };
  const publish = (changes: Record<string, unknown> = {}) =>
    NodeFSP.writeFile(descriptor, JSON.stringify({ ...state, ...changes }), { mode: 0o600 });
  await publish();
  return {
    errors,
    root,
    runtime,
    descriptor,
    deviceRoot,
    publish,
    map,
    token,
    calls,
    me,
    reply,
    phones,
    simulators,
    port,
    listen,
  };
}

const connect = X86SimDeviceHost.open({ enabled: true });

const registry = (flag: string | undefined) =>
  DeviceHost.pipe(
    Effect.flatMap(makeDeviceHostRegistry),
    Effect.provide(Layer.mock(DeviceHost, { id: "local", label: "Local" })),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnvRecord({ CANICODE_X86SIM_ENABLED: flag }),
    ),
  );

describe.runIf(hasProcfs)("private x86Sim discovery", () => {
  it.effect("a running hub and runtime build do not opt a service into x86Sim", () =>
    Effect.gen(function* () {
      const f = yield* Effect.promise(() => fixture());
      vi.stubEnv("CANICODE_X86SIM_RUNTIME_BUILD", "test");
      for (const setting of [undefined, "0", "false", "true", " 1 "]) {
        expect([...(yield* registry(setting)).keys()]).toEqual(["local"]);
      }
      expect(f.calls).toEqual([]);
    }),
  );

  it.effect("pins one private generation per registry and revokes retained routes on stop", () =>
    Effect.gen(function* () {
      const f = yield* Effect.promise(() => fixture());
      const host = (yield* registry("1")).get("x86sim:local")!;
      expect(yield* host.summary).toMatchObject({
        id: "x86sim:local",
        platforms: [{ platform: "ios", available: true }],
      });
      expect((yield* host.platformAvailability("android")).available).toBe(false);
      expect(yield* host.current).toBeNull();
      expect(f.calls).toEqual([]);

      const ready = yield* host.ensureReady(() => Effect.void);
      const agent = yield* host.ensureAgentReady(() => Effect.void);
      expect(agent.agentDevice).toBeNull();
      expect(agent.devices).toBe(ready.devices);
      expect(yield* host.current).toBe(ready);
      expect(f.calls.map(({ path }) => path)).toEqual(["/api/me"]);
      expect((yield* ready.run("hostname", [])).code).not.toBe(0);
      yield* ready.devices.list;
      const route = () => ready.upstream!(`${helper}/${id}/stream.avcc`, new URLSearchParams());
      expect((yield* route())?.url).toBe(`http://${f.listen}${helper}/${udid}/stream.avcc`);
      expect(JSON.stringify([yield* host.summary, ready, yield* route()])).not.toContain(f.token);

      const independent = (yield* registry("1")).get(host.id)!;
      expect(yield* independent.current).toBeNull();
      yield* host.resetForRetry!;
      expect(yield* host.current).toBeNull();
      expect(yield* route()).toBeNull();
      const next = yield* host.ensureReady(() => Effect.void);
      expect(next.devices).not.toBe(ready.devices);
      yield* host.stop;
      expect(yield* host.current).toBeNull();
      expect(yield* Effect.flip(next.devices.list)).toMatchObject({ cause: "credentials_expired" });
    }),
  );

  it.effect(
    "does not contact the service without opt-in or fall back outside the private directory",
    () =>
      Effect.gen(function* () {
        const f = yield* Effect.promise(() => fixture());
        expect(yield* X86SimDeviceHost.open({ enabled: false })).toBeNull();
        yield* Effect.promise(() =>
          NodeFSP.rename(f.descriptor, NodePath.join(f.root, "x86sim-serve.json")),
        );
        expect(yield* Effect.promise(readX86SimDescriptor)).toBeNull();
        expect(yield* Effect.flip(X86SimDeviceHost.open({ enabled: true }))).toMatchObject({
          _tag: "DeviceHostUnavailableError",
          hostId: "x86sim:local",
          reason: "unavailable",
        });
        vi.stubEnv("XDG_RUNTIME_DIR", "");
        expect(yield* Effect.promise(readX86SimDescriptor)).toBeNull();
        vi.stubEnv("XDG_RUNTIME_DIR", "relative");
        yield* Effect.promise(async () => {
          await expect(readX86SimDescriptor()).rejects.toMatchObject({
            code: "invalid_descriptor",
          });
        });
        expect(f.calls).toEqual([]);
      }),
  );

  it("requires exact modes, owner and a single-link regular file", async () => {
    const f = await fixture();
    for (const [path, mode] of [
      [f.root, 0o750],
      [f.runtime, 0o777],
      [f.descriptor, 0o644],
      [f.descriptor, 0o700],
    ] as const) {
      await NodeFSP.chmod(path, mode);
      await expect(readX86SimDescriptor()).rejects.toMatchObject({ code: "invalid_descriptor" });
      await NodeFSP.chmod(path, path === f.descriptor ? 0o600 : 0o700);
    }
    const uid = vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
    await expect(readX86SimDescriptor()).rejects.toMatchObject({ code: "invalid_descriptor" });
    uid.mockRestore();
    await NodeFSP.link(f.descriptor, NodePath.join(f.root, "linked"));
    await expect(readX86SimDescriptor()).rejects.toMatchObject({ code: "invalid_descriptor" });
  });

  it.each(["root", "runtime", "descriptor"] as const)("refuses symlink at %s", async (which) => {
    const f = await fixture();
    const path = f[which];
    if (which === "root") {
      await NodeFSP.symlink(path, NodePath.join(f.root, "alias"));
      vi.stubEnv("XDG_RUNTIME_DIR", NodePath.join(f.root, "alias"));
    } else {
      await NodeFSP.rename(path, `${path}.saved`);
      await NodeFSP.symlink(`${path}.saved`, path);
    }
    await expect(readX86SimDescriptor()).rejects.toMatchObject({ code: "invalid_descriptor" });
  });

  it("rejects unsafe endpoints, malformed state, stale PIDs, foreign listeners and expired tokens before HTTP", async () => {
    const f = await fixture();
    for (const changes of [
      { listen: `localhost:${f.port}` },
      { listen: `[::ffff:127.0.0.1]:${f.port}` },
      { listen: `0.0.0.0:${f.port}` },
      { listen: `127.0.0.1@other:${f.port}` },
      { local_url: `http://example.org:${f.port}/` },
      { port: 0 },
      { port: 65536 },
      { port: 1.1 },
      { require_token: false },
      { control_token: "bad\r\nHeader: value" },
      { pid: -1 },
    ]) {
      await f.publish(changes);
      await expect(readX86SimDescriptor()).rejects.toMatchObject({ code: "invalid_descriptor" });
    }
    await NodeFSP.writeFile(f.descriptor, `{"control_token":"${f.token}"`);
    await expect(readX86SimDescriptor()).rejects.toMatchObject({ message: "invalid_descriptor" });
    await f.publish({ expires: 1 });
    await expect(readX86SimDescriptor()).rejects.toMatchObject({ code: "credentials_expired" });
    await f.publish({ pid: 0x7fffffff });
    await expect(readX86SimDescriptor()).rejects.toMatchObject({ code: "stale_service" });
    await f.publish({ listen: `[::1]:${f.port}` });
    await expect(readX86SimDescriptor()).rejects.toMatchObject({ code: "stale_service" });
    await f.publish();
    service.comm = "node\n";
    await expect(readX86SimDescriptor()).rejects.toMatchObject({ code: "stale_service" });
    expect(f.calls).toEqual([]);
  });

  it.effect("requires the control owner of the recorded service generation", () =>
    Effect.gen(function* () {
      const f = yield* Effect.promise(() => fixture());
      f.me.owner = false;
      expect(yield* Effect.flip(connect)).toMatchObject({ reason: "stale_service" });
      f.me.owner = true;
      f.me.server.started++;
      expect(yield* Effect.flip(connect)).toMatchObject({ reason: "stale_service" });
    }),
  );
});

describe.runIf(hasProcfs)("x86Sim Device Hub", () => {
  it.effect.each(["127.0.0.1", "::1"])(
    "correlates duplicate labels in reverse order and uses the actual %s listener",
    (address) =>
      Effect.gen(function* () {
        const f = yield* Effect.promise(() => fixture(address));
        f.simulators.unshift({ ...sim, id: other });
        f.phones.push({ ...phone, id: "device-a64-2" });
        yield* Effect.promise(() => f.map("device-a64-2", other.toLowerCase()));
        const host = yield* connect;
        const { devices } = yield* host.list;
        expect(devices).toEqual([
          { ...sim, id: other.toLowerCase() },
          { ...sim, id },
        ]);
        expect(host.agentFolder(id)).toBe(folder);
        expect(host.agentFolder(other.toLowerCase())).toBe("device-a64-2");
        const target = devices[1]!;
        expect(yield* host.boot(target)).toBe(id);
        yield* host.attach(target);
        expect(yield* host.screenshot(target)).toEqual(shot);
        yield* host.shutdown(target);
        const start = { path: "/vendor/serve-sim/grid/api/start", body: { udid } };
        expect(
          f.calls.filter((c) => c.method === "POST").map(({ path, body }) => ({ path, body })),
        ).toEqual([
          { path: "/api/devices/boot", body: { platform: "ios", id: udid, name: sim.name } },
          start,
          start,
          { path: "/api/devices/shutdown", body: { platform: "ios", id: udid, name: sim.name } },
        ]);
        expect(f.calls.some((c) => c.path === `/api/phones/${folder}/screenshot.png`)).toBe(true);
        expect(f.calls.every((c) => c.authorized)).toBe(true);
      }),
  );

  it.effect(
    "refuses ambiguous folders, duplicate UDIDs, and missing or unsafe data paths, including after listing",
    () =>
      Effect.gen(function* () {
        const f = yield* Effect.promise(() => fixture());
        const host = yield* connect;
        const target = (yield* host.list).devices[0]!;
        f.simulators.push({ ...sim, id });
        expect(yield* Effect.flip(host.list)).toMatchObject({
          cause: "ambiguous_identity",
        });
        f.simulators.pop();
        f.phones.push({ ...phone });
        expect(yield* Effect.flip(host.list)).toMatchObject({
          cause: "ambiguous_identity",
        });
        f.phones[1]!.id = "device-a64-2";
        yield* Effect.promise(() => f.map("device-a64-2", id));
        expect(yield* Effect.flip(host.screenshot(target))).toMatchObject({
          cause: "ambiguous_identity",
        });
        f.phones.pop();
        yield* Effect.promise(() => f.map(folder, other));
        expect(yield* Effect.flip(host.shutdown(target))).toMatchObject({
          cause: "unmapped_identity",
        });
        f.phones[0]!.id = "../device-a64-2";
        expect(yield* Effect.flip(host.list)).toMatchObject({
          cause: "unmapped_identity",
        });
        f.phones[0]!.id = folder;
        yield* Effect.promise(() => f.map(folder, id));
        yield* Effect.promise(() =>
          NodeFSP.rm(NodePath.join(f.deviceRoot, folder, "data"), { recursive: true }),
        );
        yield* Effect.promise(() =>
          NodeFSP.symlink(
            NodePath.join(f.deviceRoot, "device-a64-2", "data"),
            NodePath.join(f.deviceRoot, folder, "data"),
          ),
        );
        expect(yield* Effect.flip(host.list)).toMatchObject({
          cause: "unmapped_identity",
        });
        expect(f.calls.every((c) => c.method === "GET" && !c.path.endsWith(".png"))).toBe(true);
      }),
  );

  it.effect("never admits retail firmware, physical devices or other platforms", () =>
    Effect.gen(function* () {
      const f = yield* Effect.promise(() => fixture());
      const host = yield* connect;
      for (const record of [
        { ...phone, retail: true },
        { ...phone, platform: "watchos" },
        { ...phone, installed: false },
      ]) {
        f.phones[0] = record;
        expect(yield* Effect.flip(host.list)).toMatchObject({
          reason: "invalid_payload",
        });
      }
      f.phones[0] = phone;
      f.simulators[0]!.physical = true;
      expect(yield* Effect.flip(host.list)).toMatchObject({
        reason: "invalid_payload",
      });
    }),
  );

  it.effect("distinguishes an empty inventory from failed discovery and revokes stale routes", () =>
    Effect.gen(function* () {
      const f = yield* Effect.promise(() => fixture());
      const host = yield* connect;
      const target = (yield* host.list).devices[0]!;
      f.reply.action.ok = false;
      expect(yield* Effect.flip(host.shutdown(target))).toMatchObject({ reason: "hub_rejected" });
      const active = yield* host.upstream(`${helper}/${id}/stream.avcc`, new URLSearchParams());
      expect(active?.url).toBe(`http://${f.listen}${helper}/${udid}/stream.avcc`);
      f.simulators.length = f.phones.length = 0;
      f.errors.push({ message: f.token });
      const error = yield* Effect.flip(host.list);
      expect(error).toMatchObject({ reason: "hub_rejected" });
      expect(JSON.stringify(error).includes(f.token)).toBe(false);
      expect(yield* host.upstream(`${helper}/${id}/stream.avcc`, new URLSearchParams())).toBeNull();
      f.errors.pop();
      expect((yield* host.list).devices).toEqual([]);
    }),
  );

  it.effect(
    "routes only authenticated AVCC/MJPEG streams and the input socket, without credentials in URLs or diagnostics",
    () =>
      Effect.gen(function* () {
        const f = yield* Effect.promise(() => fixture());
        const host = yield* connect;
        yield* host.list;
        const route = (path: string, query = "") => host.upstream(path, new URLSearchParams(query));
        const input = yield* route(`${helper}/ws`, `device=${id}`);
        if (!input) throw new Error("No input route");
        for (const suffix of ["stream.avcc", "stream.mjpeg"]) {
          const stream = yield* route(`${helper}/${id}/${suffix}`);
          if (!stream) throw new Error("No stream route");
          expect(stream.url).toBe(`http://${f.listen}${helper}/${udid}/${suffix}`);
          const video = yield* Effect.promise(() => fetch(stream.url, { headers: stream.headers }));
          expect(yield* Effect.promise(() => video.bytes())).toEqual(
            Uint8Array.from([0, 0, 0, 2, 1, 42]),
          );
        }
        expect(input.url).toBe(`http://${f.listen}${helper}/ws?device=${udid}`);
        expect(input.protocols).toEqual([]);
        const ws = new WebSocket(input.url.replace(/^http/, "ws"), { headers: input.headers });
        ws.binaryType = "arraybuffer";
        const tags: number[] = [];
        const closed = Promise.withResolvers<void>();
        ws.onerror = () => closed.reject(new Error("Input failed"));
        ws.onmessage = (event) => {
          tags.push(new Uint8Array(event.data)[0]!);
          if (tags.length === 1) ws.send(Uint8Array.of(0x03));
        };
        ws.onclose = () => closed.resolve();
        yield* Effect.promise(() => closed.promise);
        expect(tags).toEqual([0x83, 0x03]);
        expect(f.calls.every((c) => c.authorized)).toBe(true);
        for (const [path, query] of [
          [`${helper}/ws`, `device=${id}&device=${id}`],
          [`${helper}/ws`, `device=${id}&t=evil`],
          [`${helper}/${id}/stream.avcc`, "url=http://example.org"],
          [`${helper}/%2e%2e/stream.avcc`, ""],
          ["//example.org", ""],
          [`${helper}/${other.toLowerCase()}/stream.avcc`, ""],
        ] as const) {
          expect(yield* route(path, query)).toBeNull();
        }
        const visible = [
          host,
          input,
          yield* Effect.promise(readX86SimDescriptor),
          yield* host.list,
          f.calls,
        ];
        expect(
          (NodeUtil.inspect(visible, { depth: null }) + JSON.stringify(visible)).includes(f.token),
        ).toBe(false);
      }),
  );

  it.effect.each([401, 403])(
    "invalidates an expired generation on HTTP %i and never propagates the response",
    (status) =>
      Effect.gen(function* () {
        const f = yield* Effect.promise(() => fixture());
        const host = yield* connect;
        yield* host.list;
        f.reply.status = status;
        const video = yield* host.upstream(`${helper}/${id}/stream.avcc`, new URLSearchParams());
        if (!video) throw new Error("Missing stream route");
        const response = yield* Effect.promise(() => fetch(video.url, { headers: video.headers }));
        expect(response.status).toBe(status);
        yield* Effect.promise(async () => {
          await response.body?.cancel();
        });
        const error = yield* Effect.flip(host.list);
        expect(error).toMatchObject({ reason: "hub_rejected", cause: "credentials_expired" });
        expect(host.disconnected.aborted).toBe(true);
        expect((NodeUtil.inspect(error) + JSON.stringify(error)).includes(f.token)).toBe(false);
        f.reply.status = 200;
        const count = f.calls.length;
        expect(
          yield* host.upstream(`${helper}/ws`, new URLSearchParams({ device: id })),
        ).toBeNull();
        expect(f.calls.length).toBe(count);
        expect((yield* (yield* connect).list).devices[0]?.id).toBe(id);
      }),
  );

  it.effect("uses the wrapped launcher data root but rejects two competing inventories", () =>
    Effect.gen(function* () {
      const f = yield* Effect.promise(() => fixture());
      const nested = NodePath.join(f.root, "harbor", "x86sim", "harbor", "x86sim");
      yield* Effect.promise(() => NodeFSP.mkdir(nested, { recursive: true }));
      yield* Effect.promise(() => NodeFSP.rename(f.deviceRoot, NodePath.join(nested, "var")));
      const host = yield* connect;
      expect((yield* host.list).devices[0]?.id).toBe(id);
      yield* Effect.promise(() => f.map(folder, other));
      expect(yield* Effect.flip(host.list)).toMatchObject({
        cause: "ambiguous_identity",
      });
    }),
  );

  it.effect("stops a multi-request operation when the hub restarts during discovery", () =>
    Effect.gen(function* () {
      const f = yield* Effect.promise(() => fixture());
      const host = yield* connect;
      f.reply.rotateAfterList = true;
      expect(yield* Effect.flip(host.list)).toMatchObject({
        cause: "stale_service",
      });
      expect(host.disconnected.aborted).toBe(true);
      expect(f.calls.map(({ path }) => path)).toEqual(["/api/me", "/api/devices"]);
    }),
  );

  it.effect(
    "does not follow redirects, trust reflected credentials, or retarget sessions after token rotation",
    () =>
      Effect.gen(function* () {
        const f = yield* Effect.promise(() => fixture());
        const host = yield* connect;
        const target = (yield* host.list).devices[0]!;
        f.reply.status = 307;
        expect(yield* Effect.flip(host.list)).toMatchObject({
          reason: "hub_rejected",
        });
        expect(f.calls.some((c) => c.path === "/unexpected")).toBe(false);
        f.reply.status = 200;
        f.simulators[0]!.name = f.token;
        expect(yield* Effect.flip(host.list)).toMatchObject({
          reason: "invalid_payload",
        });
        f.simulators[0]!.name = sim.name;
        f.reply.png = Buffer.concat([shot, Buffer.from(f.token)]);
        expect(yield* Effect.flip(host.screenshot(target))).toMatchObject({
          reason: "invalid_payload",
        });
        f.reply.action.id = other;
        expect(yield* Effect.flip(host.boot(target))).toMatchObject({
          reason: "invalid_payload",
        });
        expect(f.calls.some((c) => c.path.endsWith("/start"))).toBe(false);
        yield* Effect.promise(() =>
          f.publish({ control_token: NodeCrypto.randomBytes(16).toString("hex") }),
        );
        const count = f.calls.length;
        expect(yield* Effect.flip(host.attach(target))).toMatchObject({
          cause: "stale_service",
        });
        expect(f.calls.length).toBe(count);
      }),
  );
});
