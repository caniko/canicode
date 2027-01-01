import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/cli";

import { runServicePreflight } from "../cloud/servicePreflight.ts";

export const servicePreflightCommand = Command.make("__service-preflight", {
  databasePath: Flag.String("database-path"),
  launcherProtocol: Flag.Int("launcher-protocol"),
}).pipe(
  Command.unlisted,
  Command.withHandler((input) => {
    const result = runServicePreflight(input);
    if (result.status === "blocked" && result.exitCode !== undefined) {
      process.exitCode = result.exitCode;
    }
    return Console.log(JSON.stringify(result)).pipe(Effect.asVoid);
  }),
);
