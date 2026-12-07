// @effect-diagnostics nodeBuiltinImport:off -- Observe OS signals sent to the actual fixture process.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics nodeBuiltinImport:off -- Build the executable fixture consumed by the native adapter.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// @effect-diagnostics nodeBuiltinImport:off -- Resolve the fixture path on the host filesystem.
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import { CanicodeNativeClient } from "./CanicodeNativeClient.ts";

function withHelper<E>(
  ignoreShutdown: boolean,
  run: (
    client: CanicodeNativeClient["Service"],
    scope: Scope.Closeable,
    receipt: string,
  ) => Effect.Effect<void, E>,
  platform = HostProcess.Platform.defaultValue(),
  peerMesh?: boolean,
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "canicode-native-test-")),
        ),
        (dir) =>
          Effect.promise(() => {
            vi.unstubAllEnvs();
            return NodeFSP.rm(dir, { recursive: true, force: true });
          }),
      );
      const bin = NodePath.join(dir, "native-fixture.cjs");
      const receipt = NodePath.join(dir, "shutdown.json");
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          bin,
          `#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
const { MessageChannel } = require("node:worker_threads");
const input = createInterface({ input: process.stdin });
const shutdown = { eof: false, sigterm: false };
let proxyRequests = 0;
const { port1 } = new MessageChannel();
port1.on("message", () => {});
function finish() {
  if (${ignoreShutdown} || !shutdown.eof || (${platform !== "win32"} && !shutdown.sigterm)) return;
  writeFileSync(${JSON.stringify(receipt)}, JSON.stringify(shutdown));
  process.exit(0);
}
process.stdin.on("end", () => { shutdown.eof = true; finish(); });
process.on("SIGTERM", () => { shutdown.sigterm = true; finish(); });
input.on("line", (line) => {
  const { id, op, params } = JSON.parse(line);
  let result;
  if (op === "health") result = { version: String(process.pid), actors: [], wgInterfaces: [] };
  else if (op === "wg.peerProxy") {
    if (Object.keys(params).length !== 0) throw new Error("expected empty params");
    result = {
      proxyUrl: "http://127.0.0.1:12345",
      proxyToken: process.pid.toString(16) + (++proxyRequests).toString(16),
    };
  } else if (op === "sqlite.vacuum") {
    if (params.dbPath !== "/fixture/statev2.sqlite") throw new Error("expected the server database");
    result = null;
  } else if (op === "peerMesh.status") {
    const variables = ["CANICODE_PEER_MESH_ENABLED", "CANICODE_PEER_MESH_KEY",
      "CANICODE_PEER_MESH_PORT", "CANICODE_PEER_MESH_PEERS",
      "CANICODE_MESH_KEY", "CANICODE_MESH_PORT", "CANICODE_MESH_PEERS"];
    result = { peerId: "", listenAddrs: [], allowlist: [],
      error: variables.map((key) => process.env[key]).join("|") };
  } else if (op === "peerMesh.ping") {
    if (params.address !== "/ip4/192.0.2.1/udp/3774/quic-v1") throw new Error("expected QUIC address");
    if (params.peerId === "listed" && params.nonce === 42) {
      result = { ok: true, peerId: params.peerId, rttMs: 2, peerStatus: params.peerId };
    } else {
      result = { ok: false, peerId: params.peerId, error: "peer is not allowlisted" };
    }
  } else {
    throw new Error("unexpected op: " + op);
  }
  process.stdout.write(JSON.stringify({ id, ok: true, result }) + "\\n");
});
`,
          { mode: 0o700 },
        ),
      );
      vi.stubEnv("CANICODE_NATIVE_BIN", bin);
      vi.stubEnv("CANICODE_NATIVE_SOCKET", undefined);
      const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
        Scope.close(scope, Exit.void),
      );
      const client = yield* CanicodeNativeClient.make(
        {
          wgInterface: "wg-default",
          allowedCidrs: ["192.0.2.0/24"],
          ...(peerMesh !== undefined ? { peerMesh } : {}),
        },
        platform,
      ).pipe(Effect.provideService(Scope.Scope, scope));
      yield* run(client, scope, receipt);
    }),
  );
}

if (HostProcess.Platform.defaultValue() !== "win32") {
  it.live("reuses the proxy handle until the IPC connection closes", () =>
    withHelper(false, (client) =>
      Effect.gen(function* () {
        const [first, concurrent] = yield* Effect.all(
          [client.wgPeerProxy(), client.wgPeerProxy()],
          {
            concurrency: 2,
          },
        );
        expect(concurrent).toEqual(first);
        expect(yield* client.wgPeerProxy()).toEqual(first);
        const health = yield* client.health();
        const disconnected = yield* Stream.runDrain(client.subscribeEvents()).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        process.kill(Number(health.version), "SIGKILL");
        expect(Exit.isFailure(yield* Fiber.await(disconnected))).toBe(true);
        expect((yield* client.wgPeerProxy()).proxyToken).not.toBe(first.proxyToken);
      }),
    ),
  );

  it.live("requests page reclamation on the explicit server database", () =>
    withHelper(false, (client) =>
      Effect.gen(function* () {
        expect(yield* client.sqliteVacuum({ dbPath: "/fixture/statev2.sqlite" })).toBeNull();
      }),
    ),
  );

  it.live("preserves mesh configuration and decodes both ping outcomes across IPC", () =>
    Effect.gen(function* () {
      const env = {
        CANICODE_PEER_MESH_ENABLED: "0",
        CANICODE_PEER_MESH_KEY: "/preferred",
        CANICODE_PEER_MESH_PORT: "3774",
        CANICODE_PEER_MESH_PEERS: "listed",
        CANICODE_MESH_KEY: "/legacy",
        CANICODE_MESH_PORT: "3775",
        CANICODE_MESH_PEERS: "legacy",
      };
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      const address = "/ip4/192.0.2.1/udp/3774/quic-v1";
      vi.stubEnv("CANICODE_FLEETIX_PEERS", JSON.stringify({ listed: address }));
      yield* withHelper(false, (client) =>
        Effect.gen(function* () {
          expect(yield* client.peerMeshStatus()).toMatchObject({
            listenAddrs: [],
            error: Object.values(env).join("|"),
          });
          expect(yield* client.peerMeshPing({ peerId: "listed", nonce: 42 })).toEqual({
            ok: true,
            peerId: "listed",
            rttMs: 2,
            peerStatus: "listed",
          });
          expect(yield* client.peerMeshPing({ peerId: "unlisted", address })).toEqual({
            ok: false,
            peerId: "unlisted",
            error: "peer is not allowlisted",
          });
        }),
      );
    }),
  );

  it.live("keeps the explicit mesh flag unset for legacy key-only configuration", () =>
    Effect.gen(function* () {
      vi.stubEnv("CANICODE_PEER_MESH_ENABLED", undefined);
      vi.stubEnv("CANICODE_PEER_MESH_KEY", undefined);
      vi.stubEnv("CANICODE_PEER_MESH_PORT", undefined);
      vi.stubEnv("CANICODE_PEER_MESH_PEERS", undefined);
      vi.stubEnv("CANICODE_MESH_KEY", "/legacy");
      vi.stubEnv("CANICODE_MESH_PORT", undefined);
      vi.stubEnv("CANICODE_MESH_PEERS", undefined);
      yield* withHelper(false, (client) =>
        Effect.gen(function* () {
          expect(yield* client.peerMeshStatus()).toMatchObject({
            error: "||||/legacy||",
          });
        }),
      );
    }),
  );

  it.live("lets explicit peerMesh option override CANICODE_PEER_MESH_ENABLED env", () =>
    Effect.gen(function* () {
      vi.stubEnv("CANICODE_PEER_MESH_ENABLED", "false");
      vi.stubEnv("CANICODE_PEER_MESH_KEY", "/preferred");
      vi.stubEnv("CANICODE_PEER_MESH_PORT", undefined);
      vi.stubEnv("CANICODE_PEER_MESH_PEERS", undefined);
      vi.stubEnv("CANICODE_MESH_KEY", undefined);
      vi.stubEnv("CANICODE_MESH_PORT", undefined);
      vi.stubEnv("CANICODE_MESH_PEERS", undefined);
      yield* withHelper(
        false,
        (client) =>
          Effect.gen(function* () {
            expect(yield* client.peerMeshStatus()).toMatchObject({
              error: "1|/preferred|||||",
            });
          }),
        "linux",
        true,
      );
    }),
  );

  it.live("on Unix closes stdio before SIGTERM and lets the helper exit gracefully", () =>
    withHelper(false, (client, scope, receipt) =>
      Effect.gen(function* () {
        const kill = NodeChildProcess.ChildProcess.prototype.kill;
        using signal = vi
          .spyOn(NodeChildProcess.ChildProcess.prototype, "kill")
          .mockImplementation(function (this: NodeChildProcess.ChildProcess, ...args) {
            expect(this.stdin?.writableEnded).toBe(true);
            expect(this.stdout?.destroyed).toBe(true);
            return kill.apply(this, args);
          });
        yield* client.health();
        const closing = yield* Scope.close(scope, Exit.void).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        const signalsAtClose = [...signal.mock.calls];
        yield* Fiber.join(closing);
        expect(signalsAtClose).toEqual([["SIGTERM"]]);
        expect(signal.mock.calls).toEqual([["SIGTERM"]]);
        const [child] = signal.mock.contexts;
        expect(child).toBeInstanceOf(NodeChildProcess.ChildProcess);
        if (child instanceof NodeChildProcess.ChildProcess) expect(child.exitCode).toBe(0);
        expect(JSON.parse(yield* Effect.promise(() => NodeFSP.readFile(receipt, "utf8")))).toEqual({
          eof: true,
          sigterm: true,
        });
      }),
    ),
  );

  it.live("on Windows lets the helper exit on EOF without signaling it", () =>
    withHelper(
      false,
      (client, scope, receipt) =>
        Effect.gen(function* () {
          using signal = vi.spyOn(NodeChildProcess.ChildProcess.prototype, "kill");
          yield* client.health();
          yield* Scope.close(scope, Exit.void);
          expect(signal).not.toHaveBeenCalled();
          expect(
            JSON.parse(yield* Effect.promise(() => NodeFSP.readFile(receipt, "utf8"))),
          ).toEqual({ eof: true, sigterm: false });
        }),
      "win32",
    ),
  );

  it.live("on Windows force-kills only after the 3-second EOF grace period", () =>
    withHelper(
      true,
      (client, scope) =>
        Effect.gen(function* () {
          const { version } = yield* client.health();
          const kill = NodeChildProcess.ChildProcess.prototype.kill;
          using signal = vi
            .spyOn(NodeChildProcess.ChildProcess.prototype, "kill")
            .mockImplementation(function (this: NodeChildProcess.ChildProcess) {
              expect(this.stdin?.writableEnded).toBe(true);
              expect(this.stdout?.destroyed).toBe(true);
              // A Windows child is forcibly terminated even when kill() defaults to SIGTERM.
              return kill.call(this, "SIGKILL");
            });
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          const closing = yield* Scope.close(scope, Exit.void).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          let escalated = false;
          yield* Effect.gen(function* () {
            expect(signal).not.toHaveBeenCalled();
            yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_999));
            expect(signal).not.toHaveBeenCalled();
            yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1));
            expect(signal).toHaveBeenCalledExactlyOnceWith();
            escalated = true;
          }).pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                vi.useRealTimers();
                if (!escalated) process.kill(Number(version), "SIGKILL");
                yield* Fiber.join(closing);
              }),
            ),
          );
        }),
      "win32",
    ),
  );

  it.live.each([false, true])("escalates at 3 seconds (group signal fails: %s)", (groupFails) =>
    withHelper(true, (client, scope) =>
      Effect.gen(function* () {
        const health = yield* client.health();
        const pid = Number(health.version);
        const killProcess = process.kill;
        using groupKill = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
          if (groupFails && target === -pid && signal === "SIGKILL") {
            throw new Error("Cannot signal process group");
          }
          return killProcess(target, signal);
        });
        using childKill = vi.spyOn(NodeChildProcess.ChildProcess.prototype, "kill");
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const closing = yield* Scope.close(scope, Exit.void).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        let escalated = false;
        yield* Effect.gen(function* () {
          expect(childKill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_999));
          expect(groupKill).not.toHaveBeenCalledWith(-pid, "SIGKILL");
          expect(childKill).not.toHaveBeenCalledWith("SIGKILL");
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1));
          escalated = groupFails
            ? childKill.mock.calls.some(([signal]) => signal === "SIGKILL")
            : groupKill.mock.calls.some(
                ([target, signal]) => target === -pid && signal === "SIGKILL",
              );
          expect(groupKill).toHaveBeenCalledExactlyOnceWith(-pid, "SIGKILL");
          expect(escalated).toBe(true);
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              vi.useRealTimers();
              if (!escalated) killProcess(-pid, "SIGKILL");
              yield* Fiber.join(closing);
            }),
          ),
        );
        const [child] = childKill.mock.contexts;
        expect(child).toBeInstanceOf(NodeChildProcess.ChildProcess);
        if (child instanceof NodeChildProcess.ChildProcess)
          expect(child.signalCode).toBe("SIGKILL");
      }),
    ),
  );
}
