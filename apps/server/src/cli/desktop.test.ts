import type * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { Command } from "effect/cli";
import { vi } from "vite-plus/test";

import { desktopCommand } from "./desktop.ts";

const spawnSync = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof NodeChildProcess>()),
  spawnSync,
}));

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
      const profile = {
        connectionId: "bearer:local",
        httpBaseUrl: "https://custom.example/api/",
        wsBaseUrl: "wss://custom.example/socket/",
      };
      const catalog = JSON.stringify({ schemaVersion: 1, profiles: [profile], credentials: [] });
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
          peers: [{ host: "host", cli: "cli", routes: [], urls: ["http://localhost:3000"] }],
        }),
      );
      const imports: unknown[] = [];
      spawnSync.mockImplementation((program: string, args: string[], options: { input: string }) => {
        if (program === "cli" && args[2] === "list") return { status: 0, stdout: "[]" };
        if (
          program === "curl" &&
          args.at(-1) === "http://localhost:3000/.well-known/t3/environment"
        ) {
          return { status: 0, stdout: JSON.stringify({ environmentId: "local", label: "Host" }) };
        }
        if (program === "cli" && args[2] === "issue") {
          return { status: 0, stdout: JSON.stringify({ sessionId: "new", token: "fresh" }) };
        }
        if (program === "desktop") {
          imports.push(JSON.parse(options.input));
          return { status: 0 };
        }
        throw new Error("Unexpected enrollment command");
      });
      yield* run(["connect", "--config", config]);
      expect(imports).toMatchObject([
        { profiles: [profile], credentials: [{ credential: { token: "fresh" } }] },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
);
