// @effect-diagnostics nodeBuiltinImport:off -- Observe OS signals sent to the actual fixture process.
import { ChildProcess } from "node:child_process";
// @effect-diagnostics nodeBuiltinImport:off -- Build the executable fixture consumed by the native adapter.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
// @effect-diagnostics nodeBuiltinImport:off -- Resolve the fixture path on the host filesystem.
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";

import { CanicodeNativeClient } from "./CanicodeNativeClient.ts";

async function withHelper(
  ignoreShutdown: boolean,
  run: (
    client: CanicodeNativeClient["Service"],
    scope: Scope.Closeable,
    receipt: string,
  ) => Promise<void>,
  platform = process.platform,
  peerMesh?: boolean,
) {
  const dir = await mkdtemp(join(tmpdir(), "canicode-native-test-"));
  const bin = join(dir, "native-fixture.cjs");
  const receipt = join(dir, "shutdown.json");
  try {
    await writeFile(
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
    );
    vi.stubEnv("CANICODE_NATIVE_BIN", bin);
    vi.stubEnv("CANICODE_NATIVE_SOCKET", undefined);
    const scope = Scope.makeUnsafe();
    try {
      const client = await Effect.runPromise(
        Effect.provideService(
          CanicodeNativeClient.make(
            {
              wgInterface: "wg-default",
              allowedCidrs: ["192.0.2.0/24"],
              ...(peerMesh !== undefined ? { peerMesh } : {}),
            },
            platform,
          ),
          Scope.Scope,
          scope,
        ),
      );
      await run(client, scope, receipt);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.platform !== "win32") {
  it("reuses the proxy handle until the IPC connection closes", async () => {
    await withHelper(false, async (client) => {
      const [first, concurrent] = await Promise.all([
        Effect.runPromise(client.wgPeerProxy()),
        Effect.runPromise(client.wgPeerProxy()),
      ]);
      expect(concurrent).toEqual(first);
      expect(await Effect.runPromise(client.wgPeerProxy())).toEqual(first);
      const health = await Effect.runPromise(client.health());
      const disconnected = Effect.runPromiseExit(Stream.runDrain(client.subscribeEvents()));
      process.kill(Number(health.version), "SIGKILL");
      expect(Exit.isFailure(await disconnected)).toBe(true);
      expect((await Effect.runPromise(client.wgPeerProxy())).proxyToken).not.toBe(first.proxyToken);
    });
  });

  it("requests page reclamation on the explicit server database", async () => {
    await withHelper(false, async (client) => {
      expect(
        await Effect.runPromise(client.sqliteVacuum({ dbPath: "/fixture/statev2.sqlite" })),
      ).toBeNull();
    });
  });

  it("preserves mesh configuration and decodes both ping outcomes across IPC", async () => {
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
    await withHelper(false, async (client) => {
      expect(await Effect.runPromise(client.peerMeshStatus())).toMatchObject({
        listenAddrs: [],
        error: Object.values(env).join("|"),
      });
      const address = "/ip4/192.0.2.1/udp/3774/quic-v1";
      expect(
        await Effect.runPromise(client.peerMeshPing({ peerId: "listed", address, nonce: 42 })),
      ).toEqual({ ok: true, peerId: "listed", rttMs: 2, peerStatus: "listed" });
      expect(await Effect.runPromise(client.peerMeshPing({ peerId: "unlisted", address }))).toEqual(
        { ok: false, peerId: "unlisted", error: "peer is not allowlisted" },
      );
    });
  });

  it("keeps the explicit mesh flag unset for legacy key-only configuration", async () => {
    vi.stubEnv("CANICODE_PEER_MESH_ENABLED", undefined);
    vi.stubEnv("CANICODE_PEER_MESH_KEY", undefined);
    vi.stubEnv("CANICODE_PEER_MESH_PORT", undefined);
    vi.stubEnv("CANICODE_PEER_MESH_PEERS", undefined);
    vi.stubEnv("CANICODE_MESH_KEY", "/legacy");
    vi.stubEnv("CANICODE_MESH_PORT", undefined);
    vi.stubEnv("CANICODE_MESH_PEERS", undefined);
    await withHelper(false, async (client) => {
      expect(await Effect.runPromise(client.peerMeshStatus())).toMatchObject({
        error: "||||/legacy||",
      });
    });
  });

  it("lets explicit peerMesh option override CANICODE_PEER_MESH_ENABLED env", async () => {
    vi.stubEnv("CANICODE_PEER_MESH_ENABLED", "false");
    vi.stubEnv("CANICODE_PEER_MESH_KEY", "/preferred");
    vi.stubEnv("CANICODE_PEER_MESH_PORT", undefined);
    vi.stubEnv("CANICODE_PEER_MESH_PEERS", undefined);
    vi.stubEnv("CANICODE_MESH_KEY", undefined);
    vi.stubEnv("CANICODE_MESH_PORT", undefined);
    vi.stubEnv("CANICODE_MESH_PEERS", undefined);
    await withHelper(
      false,
      async (client) => {
        expect(await Effect.runPromise(client.peerMeshStatus())).toMatchObject({
          error: "1|/preferred|||||",
        });
      },
      "linux",
      true,
    );
  });

  it("on Unix closes stdio before SIGTERM and lets the helper exit gracefully", async () => {
    await withHelper(false, async (client, scope, receipt) => {
      const kill = ChildProcess.prototype.kill;
      using signal = vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(function (
        this: ChildProcess,
        ...args
      ) {
        expect(this.stdin?.writableEnded).toBe(true);
        expect(this.stdout?.destroyed).toBe(true);
        return kill.apply(this, args);
      });
      await Effect.runPromise(client.health());
      const closing = Effect.runPromise(Scope.close(scope, Exit.void));
      const signalsAtClose = [...signal.mock.calls];
      await closing;
      expect(signalsAtClose).toEqual([["SIGTERM"]]);
      expect(signal.mock.calls).toEqual([["SIGTERM"]]);
      const [child] = signal.mock.contexts;
      expect(child).toBeInstanceOf(ChildProcess);
      if (child instanceof ChildProcess) expect(child.exitCode).toBe(0);
      expect(JSON.parse(await readFile(receipt, "utf8"))).toEqual({ eof: true, sigterm: true });
    });
  });

  it("on Windows lets the helper exit on EOF without signaling it", async () => {
    await withHelper(
      false,
      async (client, scope, receipt) => {
        using signal = vi.spyOn(ChildProcess.prototype, "kill");
        await Effect.runPromise(client.health());
        await Effect.runPromise(Scope.close(scope, Exit.void));
        expect(signal).not.toHaveBeenCalled();
        expect(JSON.parse(await readFile(receipt, "utf8"))).toEqual({ eof: true, sigterm: false });
      },
      "win32",
    );
  });

  it("on Windows force-kills only after the 3-second EOF grace period", async () => {
    await withHelper(
      true,
      async (client, scope) => {
        const { version } = await Effect.runPromise(client.health());
        const kill = ChildProcess.prototype.kill;
        using signal = vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(function (
          this: ChildProcess,
        ) {
          expect(this.stdin?.writableEnded).toBe(true);
          expect(this.stdout?.destroyed).toBe(true);
          // A Windows child is forcibly terminated even when kill() defaults to SIGTERM.
          return kill.call(this, "SIGKILL");
        });
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const closing = Effect.runPromise(Scope.close(scope, Exit.void));
        let escalated = false;
        try {
          expect(signal).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(2_999);
          expect(signal).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          expect(signal).toHaveBeenCalledExactlyOnceWith();
          escalated = true;
        } finally {
          vi.useRealTimers();
          if (!escalated) process.kill(Number(version), "SIGKILL");
          await closing;
        }
      },
      "win32",
    );
  });

  it.each([false, true])("escalates at 3 seconds (group signal fails: %s)", async (groupFails) => {
    await withHelper(true, async (client, scope) => {
      const health = await Effect.runPromise(client.health());
      const pid = Number(health.version);
      const killProcess = process.kill;
      using groupKill = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
        if (groupFails && target === -pid && signal === "SIGKILL") {
          throw new Error("Cannot signal process group");
        }
        return killProcess(target, signal);
      });
      using childKill = vi.spyOn(ChildProcess.prototype, "kill");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const closing = Effect.runPromise(Scope.close(scope, Exit.void));
      let escalated = false;
      try {
        expect(childKill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
        await vi.advanceTimersByTimeAsync(2_999);
        expect(groupKill).not.toHaveBeenCalledWith(-pid, "SIGKILL");
        expect(childKill).not.toHaveBeenCalledWith("SIGKILL");
        await vi.advanceTimersByTimeAsync(1);
        escalated = groupFails
          ? childKill.mock.calls.some(([signal]) => signal === "SIGKILL")
          : groupKill.mock.calls.some(
              ([target, signal]) => target === -pid && signal === "SIGKILL",
            );
        expect(groupKill).toHaveBeenCalledExactlyOnceWith(-pid, "SIGKILL");
        expect(escalated).toBe(true);
      } finally {
        vi.useRealTimers();
        if (!escalated) killProcess(-pid, "SIGKILL");
        await closing;
      }
      const [child] = childKill.mock.contexts;
      expect(child).toBeInstanceOf(ChildProcess);
      if (child instanceof ChildProcess) expect(child.signalCode).toBe("SIGKILL");
    });
  });
}
