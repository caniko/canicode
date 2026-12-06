import type { AntigravitySettings } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";

import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly environment: NodeJS.ProcessEnv;
  /** The executable sessions use, held for the duration of the read. */
  readonly executable: Effect.Effect<
    { readonly executablePath: string; readonly version: string | null },
    AntigravityInstallationError,
    Scope.Scope
  >;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Remove the token copied by older versions without touching the actual provider sign-in.
  const clear = fs
    .remove(
      path.join(
        input.profileDirectory,
        "usage-home",
        ".gemini",
        "antigravity-cli",
        "antigravity-oauth-token",
      ),
      { force: true },
    )
    .pipe(Effect.ignore);
  yield* clear;
  return {
    probe: DateTime.now.pipe(
      Effect.map((now) =>
        makeUnavailableUsageLimits({
          checkedAt: DateTime.formatIso(now),
          reason: "unsupported",
        }),
      ),
    ),
    clear,
  };
});
