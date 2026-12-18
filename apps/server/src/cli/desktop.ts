import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { Command, Flag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import * as DesktopEnrollment from "../desktop/DesktopEnrollment.ts";
import * as ProcessRunner from "../processRunner.ts";

// Shares the enclosing Desktop.enroll span while emitting per-peer status lines.
const reportResults = Effect.fnUntraced(function* (
  results: ReadonlyArray<DesktopEnrollment.DesktopEnrollmentPeerResult>,
) {
  for (const entry of results) {
    if (entry.status === "skipped") {
      yield* Console.error(`Canicode desktop: skipping unreachable peer ${entry.host}`);
    } else if (entry.status === "failed") {
      yield* Console.error(`Canicode desktop: could not refresh ${entry.host}`);
    }
  }
});

const connectCommand = Command.make("connect", { config: Flag.String("config") }).pipe(
  Command.withDescription("Enroll or renew desktop peers from a JSON configuration."),
  Command.withHandler(
    Effect.fn("Desktop.enroll")(function* ({ config }) {
      const fs = yield* FileSystem.FileSystem;
      const enrollment = yield* DesktopEnrollment.DesktopEnrollment;
      const plan = yield* fs.readFileString(config).pipe(
        Effect.flatMap(DesktopEnrollment.decodePlan),
        Effect.mapError(() => new CliError.UserError({ cause: "Invalid desktop enrollment plan" })),
      );
      yield* enrollment.enrollPlan(plan).pipe(
        Effect.tap(reportResults),
        Effect.catchTags({
          DesktopEnrollmentPlanError: (error) =>
            reportResults(error.results).pipe(
              Effect.andThen(Effect.fail(new CliError.UserError({ cause: error.message }))),
            ),
        }),
      );
    }),
  ),
  Command.provide(DesktopEnrollment.layer.pipe(Layer.provide(ProcessRunner.layer))),
);

export const desktopCommand = Command.make("desktop").pipe(
  Command.withSubcommands([connectCommand]),
);
