// @effect-diagnostics nodeBuiltinImport:off - Exercise the actual login shell parser.
import * as NodeChildProcess from "node:child_process";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as TestClock from "effect/testing/TestClock";

import * as ProcessRunner from "../processRunner.ts";
import * as DesktopEnrollment from "./DesktopEnrollment.ts";

const NOW_MS = Date.parse("2026-12-18T12:00:00.000Z");
const FRESH_EXPIRES_AT = "2027-01-10T12:00:00.000Z";

it("wraps the SSH command in one single-quoted sh payload", () => {
  const command = DesktopEnrollment.formatRemoteShellCommand("owner's cli", ["it's here", "\\"]);
  expect(command).toMatch(/^sh -c 'exec "[^']+"'$/);
  expect(command.match(/'/g)).toHaveLength(2);
  expect(command).not.toContain("\\\\");
});

it.for(["sh", "nu", "bash", "zsh", "fish"])("preserves remote argv through %s -c", (shell, ctx) => {
  const args = [
    "",
    "two words",
    "owner's",
    'say "hi"',
    "$HOME",
    "$(printf expanded)",
    "back\\slash\\",
    "`printf expanded`",
    "first\nsecond\n",
    "mixed\\'\"$`",
  ];
  const command = DesktopEnrollment.formatRemoteShellCommand(process.execPath, [
    "-e",
    "process.stdout.write(JSON.stringify(process.argv.slice(1)))",
    "--",
    ...args,
  ]);
  const result = NodeChildProcess.spawnSync(shell, ["-c", command], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (result.error) {
    if (shell !== "sh" && "code" in result.error && result.error.code === "ENOENT") {
      return ctx.skip(`${shell} is not on PATH`);
    }
    throw result.error;
  }
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(args);
});

const makeProcessResult = (
  overrides: Partial<ProcessRunner.ProcessRunOutput> = {},
): ProcessRunner.ProcessRunOutput => ({
  stdout: "",
  stderr: "",
  code: 0 as ProcessRunner.ProcessRunOutput["code"],
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
  ...overrides,
});

const makeLayer = (
  run: (
    input: ProcessRunner.ProcessRunInput,
  ) => Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessRunError>,
) =>
  DesktopEnrollment.layer.pipe(
    Layer.provide(
      Layer.succeed(ProcessRunner.ProcessRunner, ProcessRunner.ProcessRunner.of({ run })),
    ),
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );

const sha256Hex = Effect.fn("test.sha256Hex")(function* (value: string) {
  const digest = yield* Digest.Digest;
  return Hex.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(value)));
});

const writeCatalog = Effect.fn("test.writeCatalog")(function* (
  baseDir: string,
  catalog: unknown,
  encoding: "object" | "legacy string" = "object",
) {
  const fs = yield* FileSystem.FileSystem;
  const { join } = yield* Path.Path;
  const serialized = JSON.stringify(catalog);
  yield* fs.writeFileString(
    join(baseDir, "desktop-connection-catalog.json"),
    encoding === "legacy string" ? JSON.stringify(serialized) : serialized,
  );
});

it.effect.each(["object", "legacy string"] as const)(
  "renews a saved connection without replacing custom routes in a %s catalog",
  (encoding) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { join } = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(join(baseDir, "userdata"));
      yield* fs.writeFileString(join(baseDir, "userdata", "environment-id"), "local");

      const target = { connectionId: "bearer:local", environmentId: "local", label: "Custom" };
      const profile = {
        ...target,
        _tag: "BearerConnectionProfile",
        httpBaseUrl: "https://custom.example/api/",
        wsBaseUrl: "wss://custom.example/socket/",
      };
      yield* writeCatalog(
        baseDir,
        {
          schemaVersion: 1,
          targets: [{ ...target, _tag: "BearerConnectionTarget" }],
          profiles: [profile],
          credentials: [],
          remoteDpopTokens: [],
          disabledEnvironmentIds: [],
        },
        encoding,
      );

      const imports: Array<string> = [];
      const probedUrls: Array<string> = [];
      const layer = makeLayer((input) => {
        if (input.command === "cli" && input.args[2] === "list") {
          return Effect.succeed(makeProcessResult({ stdout: "[]" }));
        }
        if (input.command === "curl") {
          const url = input.args.at(-1) ?? "";
          probedUrls.push(url);
          if (url === "http://localhost:3000/.well-known/t3/environment") {
            return Effect.succeed(
              makeProcessResult({
                stdout: JSON.stringify({ environmentId: "local", label: "Host" }),
              }),
            );
          }
        }
        if (input.command === "cli" && input.args[2] === "issue") {
          return Effect.succeed(
            makeProcessResult({ stdout: JSON.stringify({ sessionId: "new", token: "fresh" }) }),
          );
        }
        if (input.command === "desktop") {
          imports.push(input.stdin ?? "");
          return Effect.succeed(makeProcessResult());
        }
        return Effect.die(`Unexpected command: ${input.command}`);
      });

      const outcome = yield* DesktopEnrollment.DesktopEnrollment.use((service) =>
        service.enrollPeer(
          {
            baseDir,
            localHost: "host",
            desktop: "desktop",
            peers: [],
          },
          { host: "host", cli: "cli", routes: [], urls: ["http://localhost:3000/"] },
        ),
      ).pipe(Effect.provide(layer));

      expect(outcome).toBe("enrolled");
      expect(probedUrls).toEqual(["http://localhost:3000/.well-known/t3/environment"]);
      expect(JSON.parse(imports.join(""))).toMatchObject({
        credentialsOnly: true,
        profiles: [{ ...profile, label: "Host" }],
        credentials: [{ credential: { token: "fresh" } }],
      });
      const receipt = yield* fs.readFileString(join(baseDir, "desktop-enrollment", "host.session"));
      expect(receipt).toBe(`new ${yield* sha256Hex("fresh")}\n`);
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each([
  {
    name: "root URL with trailing slash",
    rawUrl: "https://peer.example/",
    expectedProbe: "https://peer.example/.well-known/t3/environment",
    expectedHttp: "https://peer.example/",
    expectedWs: "wss://peer.example/",
  },
  {
    name: "root URL without trailing slash",
    rawUrl: "http://127.0.0.1:3773",
    expectedProbe: "http://127.0.0.1:3773/.well-known/t3/environment",
    expectedHttp: "http://127.0.0.1:3773/",
    expectedWs: "ws://127.0.0.1:3773/",
  },
  {
    name: "subpath URL with trailing slash",
    rawUrl: "https://peer.example/canicode/",
    expectedProbe: "https://peer.example/canicode/.well-known/t3/environment",
    expectedHttp: "https://peer.example/canicode/",
    expectedWs: "wss://peer.example/canicode/",
  },
])(
  "normalizes $name consistently for descriptor probe and catalog import",
  ({ rawUrl, expectedProbe, expectedHttp, expectedWs }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { join } = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(join(baseDir, "userdata"));
      yield* fs.writeFileString(join(baseDir, "userdata", "environment-id"), "env-1");

      const probedUrls: Array<string> = [];
      const imports: Array<string> = [];
      const layer = makeLayer((input) => {
        if (input.command === "cli" && input.args[2] === "list") {
          return Effect.succeed(makeProcessResult({ stdout: "[]" }));
        }
        if (input.command === "curl") {
          probedUrls.push(input.args.at(-1) ?? "");
          return Effect.succeed(
            makeProcessResult({
              stdout: JSON.stringify({ environmentId: "env-1", label: "Peer" }),
            }),
          );
        }
        if (input.command === "cli" && input.args[2] === "issue") {
          return Effect.succeed(
            makeProcessResult({ stdout: JSON.stringify({ sessionId: "s-1", token: "tok-1" }) }),
          );
        }
        if (input.command === "desktop") {
          imports.push(input.stdin ?? "");
          return Effect.succeed(makeProcessResult());
        }
        return Effect.die(`Unexpected command: ${input.command}`);
      });

      const outcome = yield* DesktopEnrollment.DesktopEnrollment.use((service) =>
        service.enrollPeer(
          { baseDir, localHost: "host", desktop: "desktop", peers: [] },
          { host: "host", cli: "cli", routes: [], urls: [rawUrl] },
        ),
      ).pipe(Effect.provide(layer));

      expect(outcome).toBe("enrolled");
      expect(probedUrls).toEqual([expectedProbe]);
      const payload = JSON.parse(imports.join(""));
      expect(payload.credentialsOnly).toBeUndefined();
      expect(payload.profiles).toEqual([
        {
          connectionId: "bearer:env-1",
          environmentId: "env-1",
          label: "Peer",
          _tag: "BearerConnectionProfile",
          httpBaseUrl: expectedHttp,
          wsBaseUrl: expectedWs,
        },
      ]);
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "matches managed routes regardless of trailing slashes and upgrades fallback routes",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fs = yield* FileSystem.FileSystem;
      const { join } = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(join(baseDir, "desktop-enrollment"), { recursive: true });
      yield* fs.writeFileString(
        join(baseDir, "desktop-enrollment", "remote.session"),
        `sess-1 ${yield* sha256Hex("existing-token")}\n`,
      );
      yield* writeCatalog(baseDir, {
        schemaVersion: 1,
        targets: [
          {
            connectionId: "bearer:remote-env",
            environmentId: "remote-env",
            label: "Remote",
            _tag: "BearerConnectionTarget",
          },
        ],
        profiles: [
          {
            connectionId: "bearer:remote-env",
            environmentId: "remote-env",
            label: "Remote",
            _tag: "BearerConnectionProfile",
            httpBaseUrl: "https://lan.example/",
            wsBaseUrl: "wss://lan.example/",
          },
        ],
        credentials: [
          {
            connectionId: "bearer:remote-env",
            credential: { _tag: "BearerConnectionCredential", token: "existing-token" },
          },
        ],
        remoteDpopTokens: [],
        disabledEnvironmentIds: [],
      });

      const probedUrls: Array<string> = [];
      const imports: Array<string> = [];
      let issuedCalled = false;
      const layer = makeLayer((input) => {
        if (input.command === "ssh") {
          const remoteCommand = input.args.at(-1) ?? "";
          if (remoteCommand.startsWith(`sh -c 'exec "cat" `)) {
            return Effect.succeed(makeProcessResult({ stdout: "remote-env\n" }));
          }
          if (remoteCommand.includes('"list"')) {
            return Effect.succeed(
              makeProcessResult({
                stdout: JSON.stringify([
                  {
                    sessionId: "sess-1",
                    subject: "canicode:desktop:local",
                    expiresAt: FRESH_EXPIRES_AT,
                  },
                ]),
              }),
            );
          }
          if (remoteCommand.includes('"issue"')) {
            issuedCalled = true;
            return Effect.die("Should reuse existing session token");
          }
        }
        if (input.command === "curl") {
          probedUrls.push(input.args.at(-1) ?? "");
          return Effect.succeed(
            makeProcessResult({
              stdout: JSON.stringify({ environmentId: "remote-env", label: "Remote" }),
            }),
          );
        }
        if (input.command === "desktop") {
          imports.push(input.stdin ?? "");
          return Effect.succeed(makeProcessResult());
        }
        return Effect.die(`Unexpected command: ${input.command}`);
      });

      const outcome = yield* DesktopEnrollment.DesktopEnrollment.use((service) =>
        service.enrollPeer(
          { baseDir, localHost: "local", desktop: "desktop", peers: [] },
          {
            host: "remote",
            cli: "cli",
            routes: ["user@remote"],
            urls: ["https://vpn.example/", "https://lan.example/"],
          },
        ),
      ).pipe(Effect.provide(layer));

      expect(outcome).toBe("enrolled");
      expect(issuedCalled).toBe(false);
      expect(probedUrls).toEqual(["https://vpn.example/.well-known/t3/environment"]);
      expect(JSON.parse(imports.join(""))).toMatchObject({
        profiles: [
          {
            httpBaseUrl: "https://vpn.example/",
            wsBaseUrl: "wss://vpn.example/",
          },
        ],
        credentials: [{ credential: { token: "existing-token" } }],
      });
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "treats an already-preferred trailing-slash route with a valid receipt as unchanged",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fs = yield* FileSystem.FileSystem;
      const { join } = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(join(baseDir, "desktop-enrollment"), { recursive: true });
      yield* fs.writeFileString(
        join(baseDir, "desktop-enrollment", "remote.session"),
        `sess-1 ${yield* sha256Hex("existing-token")}\n`,
      );
      yield* writeCatalog(baseDir, {
        schemaVersion: 1,
        targets: [],
        profiles: [
          {
            connectionId: "bearer:remote-env",
            httpBaseUrl: "https://vpn.example/",
            wsBaseUrl: "wss://vpn.example/",
          },
        ],
        credentials: [
          {
            connectionId: "bearer:remote-env",
            credential: { token: "existing-token" },
          },
        ],
      });

      const layer = makeLayer((input) => {
        if (input.command === "ssh") {
          const remoteCommand = input.args.at(-1) ?? "";
          if (remoteCommand.startsWith(`sh -c 'exec "cat" `)) {
            return Effect.succeed(makeProcessResult({ stdout: "remote-env\n" }));
          }
          if (remoteCommand.includes('"list"')) {
            return Effect.succeed(
              makeProcessResult({
                stdout: JSON.stringify([
                  {
                    sessionId: "sess-1",
                    subject: "canicode:desktop:local",
                    expiresAt: FRESH_EXPIRES_AT,
                  },
                ]),
              }),
            );
          }
        }
        return Effect.die(`Unexpected command: ${input.command}`);
      });

      const outcome = yield* DesktopEnrollment.DesktopEnrollment.use((service) =>
        service.enrollPeer(
          { baseDir, localHost: "local", desktop: "desktop", peers: [] },
          {
            host: "remote",
            cli: "cli",
            routes: ["user@remote"],
            urls: ["https://vpn.example/", "https://lan.example/"],
          },
        ),
      ).pipe(Effect.provide(layer));

      expect(outcome).toBe("unchanged");
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("revokes a newly issued session when desktop connection import fails", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { join } = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    yield* fs.makeDirectory(join(baseDir, "userdata"));
    yield* fs.writeFileString(join(baseDir, "userdata", "environment-id"), "local");

    const revoked: Array<string> = [];
    const layer = makeLayer((input) => {
      if (input.command === "cli" && input.args[2] === "list") {
        return Effect.succeed(makeProcessResult({ stdout: "[]" }));
      }
      if (input.command === "curl") {
        return Effect.succeed(
          makeProcessResult({
            stdout: JSON.stringify({ environmentId: "local", label: "Host" }),
          }),
        );
      }
      if (input.command === "cli" && input.args[2] === "issue") {
        return Effect.succeed(
          makeProcessResult({ stdout: JSON.stringify({ sessionId: "issued-1", token: "secret" }) }),
        );
      }
      if (input.command === "desktop") {
        return Effect.succeed(
          makeProcessResult({ code: 1 as ProcessRunner.ProcessRunOutput["code"] }),
        );
      }
      if (input.command === "cli" && input.args[2] === "revoke") {
        revoked.push(input.args[3] ?? "");
        return Effect.succeed(makeProcessResult());
      }
      return Effect.die(`Unexpected command: ${input.command}`);
    });

    const error = yield* DesktopEnrollment.DesktopEnrollment.use((service) =>
      service.enrollPeer(
        { baseDir, localHost: "host", desktop: "desktop", peers: [] },
        { host: "host", cli: "cli", routes: [], urls: ["http://localhost:3000/"] },
      ),
    ).pipe(Effect.flip, Effect.provide(layer));

    expect(error._tag).toBe("DesktopEnrollmentPeerError");
    if (error._tag === "DesktopEnrollmentPeerError") {
      expect(error.stage).toBe("connection-import");
      expect(error.host).toBe("host");
    }
    expect(revoked).toEqual(["issued-1"]);
    expect(yield* fs.exists(join(baseDir, "desktop-enrollment", "host.session"))).toBe(false);
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("skips offline SSH peers on transport failure but fails on trust errors", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped();

    const layer = makeLayer((input) => {
      if (input.command === "ssh") {
        const route = input.args[6];
        if (route === "user@offline") {
          return Effect.succeed(
            makeProcessResult({
              code: 255 as ProcessRunner.ProcessRunOutput["code"],
              stderr: "ssh: connect to host offline port 22: Connection timed out\n",
            }),
          );
        }
        return Effect.succeed(
          makeProcessResult({
            code: 255 as ProcessRunner.ProcessRunOutput["code"],
            stderr: "Permission denied (publickey).\n",
          }),
        );
      }
      return Effect.die(`Unexpected command: ${input.command}`);
    });

    const planError = yield* DesktopEnrollment.DesktopEnrollment.use((service) =>
      service.enrollPlan({
        baseDir,
        localHost: "local",
        desktop: "desktop",
        peers: [
          {
            host: "offline",
            cli: "cli",
            routes: ["user@offline"],
            urls: ["https://offline.example/"],
          },
          {
            host: "untrusted",
            cli: "cli",
            routes: ["user@untrusted"],
            urls: ["https://untrusted.example/"],
          },
        ],
      }),
    ).pipe(Effect.flip, Effect.provide(layer));

    expect(planError._tag).toBe("DesktopEnrollmentPlanError");
    expect(planError.failedHosts).toEqual(["untrusted"]);
    expect(planError.results).toEqual([
      { host: "offline", status: "skipped" },
      { host: "untrusted", status: "failed" },
    ]);
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each([
  "ftp://peer.example",
  "https://user:pass@peer.example",
  "https://peer.example/?query=1",
  "https://peer.example/#hash",
  "not-a-url",
])("rejects invalid configured peer URL %s", (badUrl) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const layer = makeLayer(() => Effect.die("Should not spawn any process for invalid URL"));

    const error = yield* DesktopEnrollment.DesktopEnrollment.use((service) =>
      service.enrollPeer(
        { baseDir, localHost: "host", desktop: "desktop", peers: [] },
        { host: "host", cli: "cli", routes: [], urls: [badUrl] },
      ),
    ).pipe(Effect.flip, Effect.provide(layer));

    expect(error._tag).toBe("DesktopEnrollmentConfigError");
    if (error._tag === "DesktopEnrollmentConfigError") {
      expect(error.reason).toBe("invalid-peer-url");
    }
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
