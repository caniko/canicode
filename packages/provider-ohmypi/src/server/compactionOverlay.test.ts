import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { withOmpConfigOverlay, withOmpNativeSubagentsPolicy } from "./compactionOverlay.ts";

describe("withOmpConfigOverlay", () => {
  it.each([
    { existing: undefined, platform: "linux", expected: "/k/off.yml" },
    { existing: "", platform: "linux", expected: "/k/off.yml" },
    // The user's overlays load first, so Canicode's switch still wins over them.
    { existing: "/u/a.yml:/u/b.yml", platform: "darwin", expected: "/u/a.yml:/u/b.yml:/k/off.yml" },
    { existing: "C:\\u\\a.yml", platform: "win32", expected: "C:\\u\\a.yml;/k/off.yml" },
  ] as const)("appends after $existing on $platform", ({ existing, platform, expected }) => {
    expect(withOmpConfigOverlay(existing, "/k/off.yml", platform)).toBe(expected);
  });
});

it.layer(NodeServices.layer)("Oh My Pi native subagent policy", (it) => {
  it.effect("appends only the scoped denial policy and removes it when the session closes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const original = "/user/base.yml:/state/auto-compaction-off.yml";
      for (const policy of [undefined, {}, { disableNativeSubagents: false }]) {
        expect(yield* withOmpNativeSubagentsPolicy(original, "linux", policy)).toBe(original);
      }
      const configPath = yield* Effect.gen(function* () {
        const files = yield* withOmpNativeSubagentsPolicy(original, "linux", {
          disableNativeSubagents: true,
        });
        expect(files).toBeDefined();
        const path = files!.slice(original.length + 1);
        expect(files).toBe(`${original}:${path}`);
        expect(yield* fs.readFileString(path)).toBe(
          "task:\n  maxRecursionDepth: 0\ntools:\n  approval:\n    task: deny\n",
        );
        return path;
      }).pipe(Effect.scoped);
      expect(yield* fs.exists(configPath)).toBe(false);
    }),
  );
});
