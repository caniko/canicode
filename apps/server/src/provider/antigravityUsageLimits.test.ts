import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { makeAntigravityUsageProbe } from "./antigravityUsageLimits.ts";

it.effect("disables passive quota probing and removes only the old token copy", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const profileDirectory = yield* fs.makeTempDirectoryScoped();
    const files = [
      path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
      path.join(
        profileDirectory,
        "usage-home",
        ".gemini",
        "antigravity-cli",
        "antigravity-oauth-token",
      ),
    ] as const;
    for (const file of files) {
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* fs.writeFileString(file, "instance-token");
    }

    const usage = yield* makeAntigravityUsageProbe({
      profileDirectory,
      authMethod: "oauth-personal",
      environment: {},
      executable: Effect.die("Passive usage must not resolve or launch the executable"),
    });
    const limits = yield* usage.probe;
    expect(limits.windows).toEqual([]);
    expect(limits.unavailable?.reason).toBe("unsupported");
    expect(yield* fs.exists(files[1])).toBe(false);
    expect(yield* fs.readFileString(files[0])).toBe("instance-token");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
