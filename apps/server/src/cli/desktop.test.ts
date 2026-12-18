import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { Command } from "effect/cli";
import { ChildProcessSpawner } from "effect/process";

import { desktopCommand } from "./desktop.ts";

const run = Command.runWith(desktopCommand, { version: "0.0.0" });

it.effect.each(["object", "legacy string"])(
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
      const catalog = JSON.stringify({
        schemaVersion: 1,
        targets: [{ ...target, _tag: "BearerConnectionTarget" }],
        profiles: [profile],
        credentials: [],
        remoteDpopTokens: [],
        disabledEnvironmentIds: [],
      });
      yield* fs.writeFileString(
        join(baseDir, "desktop-connection-catalog.json"),
        encoding === "legacy string" ? JSON.stringify(catalog) : catalog,
      );
      const config = join(baseDir, "peers.json");
      yield* fs.writeFileString(
        config,
        JSON.stringify({
          baseDir,
          localHost: "host",
          desktop: "desktop",
          peers: [{ host: "host", cli: "cli", routes: [], urls: ["http://localhost:3000/"] }],
        }),
      );
      const imports: string[] = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand") return Effect.die("Unexpected pipeline");
        const { command: program, args } = command;
        let output = "";
        if (program === "cli" && args[2] === "list") output = "[]";
        else if (
          program === "curl" &&
          args.at(-1) === "http://localhost:3000/.well-known/t3/environment"
        ) {
          output = JSON.stringify({ environmentId: "local", label: "Host" });
        } else if (program === "cli" && args[2] === "issue") {
          output = JSON.stringify({ sessionId: "new", token: "fresh" });
        } else if (program !== "desktop") return Effect.die("Unexpected enrollment command");
        const code = ChildProcessSpawner.ExitCode(0);
        const stdout = Stream.make(new TextEncoder().encode(output));
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(code),
            exitStatus: Effect.succeed({ _tag: "Exited", code }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin:
              program === "desktop"
                ? Sink.forEach((chunk: Uint8Array) =>
                    Effect.sync(() => void imports.push(new TextDecoder().decode(chunk))),
                  )
                : Sink.drain,
            stdout,
            stderr: Stream.empty,
            all: stdout,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      });
      yield* run(["connect", "--config", config]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      expect(JSON.parse(imports.join(""))).toMatchObject({
        credentialsOnly: true,
        profiles: [{ ...profile, label: "Host" }],
        credentials: [{ credential: { token: "fresh" } }],
      });
      const receipt = yield* fs.readFileString(join(baseDir, "desktop-enrollment", "host.session"));
      expect(receipt).toMatch(/^new [a-f0-9]{64}\n$/);
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("maps invalid enrollment plans to a CLI user error", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { join } = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const config = join(baseDir, "bad.json");
    yield* fs.writeFileString(config, "{not json");
    const error = yield* run(["connect", "--config", config]).pipe(Effect.flip);
    expect(error._tag).toBe("UserError");
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
