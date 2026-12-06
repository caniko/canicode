import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import { resolveBinary } from "../native/CanicodeNativeBinary.ts";
import * as ProcessRunner from "../processRunner.ts";
import { wgFlag } from "./config.ts";
import { hostShellWord } from "./invocation.ts";

const daysSchema = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 0xffff_ffff }));
const decodeTlsFiles = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      caCert: Schema.String,
      caKey: Schema.String,
      serverCert: Schema.String,
      serverKey: Schema.String,
      sans: Schema.Array(Schema.String),
      days: daysSchema,
      wgInterface: Schema.NullOr(Schema.String),
    }),
  ),
);

const init = Command.make("init", {
  wg: wgFlag,
  out: Flag.String("out").pipe(Flag.withAlias("out-dir"), Flag.withDefault(".")),
  days: Flag.Int("days").pipe(Flag.withSchema(daysSchema), Flag.withDefault(365)),
  force: Flag.Boolean("force").pipe(
    Flag.withDescription("Replace existing certificates and keys."),
    Flag.withDefault(false),
  ),
  san: Flag.String("san").pipe(Flag.atLeast(0)),
  json: Flag.Boolean("json").pipe(Flag.withDefault(false)),
}).pipe(
  Command.withDescription(
    "Generate a local CA and TLS credentials. Use --wg [IFACE] to include WireGuard addresses.",
  ),
  Command.withHandler(
    Effect.fn("cli.tls.init")(function* (flags) {
      const binary = yield* resolveBinary(yield* HostProcess.Environment);
      if (!binary)
        return yield* new CliError.UserError({
          cause: "canicode-native is not installed; set CANICODE_NATIVE_BIN to the executable.",
        });
      const path = yield* Path.Path;
      const args = ["tls", "init", "--out", path.resolve(flags.out), "--days", String(flags.days)];
      if (Option.isSome(flags.wg)) args.push(flags.wg.value ? `--wg=${flags.wg.value}` : "--wg");
      if (flags.force) args.push("--force");
      for (const san of flags.san) args.push(`--san=${san}`);
      const runner = yield* ProcessRunner.ProcessRunner;
      const result = yield* runner.run({
        command: binary,
        args,
        timeout: "10 seconds",
        maxOutputBytes: 64 * 1024,
      });
      if (result.code !== 0) {
        return yield* new CliError.UserError({
          cause:
            result.stderr.trim() || `canicode-native tls init exited with code ${result.code}.`,
        });
      }
      const files = yield* decodeTlsFiles(result.stdout);
      if (flags.json) return yield* Console.log(result.stdout.trim());
      const platform = yield* HostProcess.Platform;
      const cert = hostShellWord(platform, files.serverCert);
      const key = hostShellWord(platform, files.serverKey);
      const wgArgs =
        files.wgInterface === null ? "" : ` --wg ${hostShellWord(platform, files.wgInterface)}`;
      const launch =
        platform === "win32"
          ? `$env:CANICODE_TLS_CERT = ${cert}; $env:CANICODE_TLS_KEY = ${key}; canicode serve${wgArgs}`
          : `CANICODE_TLS_CERT=${cert} CANICODE_TLS_KEY=${key} canicode serve${wgArgs}`;
      yield* Console.log(
        [
          `CA certificate: ${files.caCert} (trust this CA on each client before pairing).`,
          `Server certificate: ${files.serverCert}`,
          `Server private key: ${files.serverKey}`,
          `WireGuard interface: ${files.wgInterface ?? "not selected"}`,
          `IP/DNS SANs: ${files.sans.join(", ")}`,
          `Validity: ${files.days} days`,
          "",
          "Start the TLS edge:",
          `  ${launch}`,
        ].join("\n"),
      );
    }, Effect.provide(ProcessRunner.layer)),
  ),
);

export const tlsCommand = Command.make("tls").pipe(
  Command.withDescription("Manage Canicode edge TLS credentials."),
  Command.withSubcommands([init]),
);
