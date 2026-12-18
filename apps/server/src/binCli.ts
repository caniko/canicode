import { doctorCommand } from "./cli/doctor.ts";
import { policyCommand } from "./cli/policy.ts";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Argument, CliOutput, Command } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import { normalizeOptionalFlagValue } from "@t3tools/shared/cliArgs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import packageJson from "../package.json" with { type: "json" };
import { acpMcpBridgeCommand, acpMcpCallCommand } from "./cli/acpMcpBridge.ts";
import { authCommand } from "./cli/auth.ts";
import { environmentCommand } from "./cli/environment.ts";
import { appCommand } from "./cli/app.ts";
import { browserCommand } from "./cli/browser.ts";
import { desktopCommand } from "./cli/desktop.ts";
import { migrateHomeCommand } from "./cli/migrateHome.ts";
import { pairCommand } from "./cli/pair.ts";
import { SystemdSocket, takeSystemdSocket } from "./systemdSocket.ts";
import { hasCloudPublicConfig } from "./cloud/publicConfig.ts";
import { extendConnectionAttemptTimeout, keepOutboundFetchOnHttp1 } from "./outboundHttp.ts";
import { sharedServerCommandFlags } from "./cli/config.ts";
import { projectCommand } from "./cli/project.ts";
import { feedbackCommand } from "./cli/feedback.ts";
import { operatorRequestCommand } from "./cli/operatorRequest.ts";
import { threadCommand } from "./cli/thread.ts";
import { workflowCommand } from "./cli/workflow.ts";
import { runDefaultServerCommand, serveCommand, startCommand } from "./cli/server.ts";
import { updateCommand } from "./cli/update.ts";
import {
  confirmCliInstall,
  inTerminalForeground,
  installCommand,
  offerCliInstall,
} from "./cli/install.ts";
import { uninstallCommand } from "./cli/uninstall.ts";
import { runServiceLauncherCli } from "./cli/serviceLauncher.ts";
import { speechWorkerCommand } from "./cli/speechWorker.ts";
import { claudeHistoryCommand } from "./cli/claudeHistory.ts";
import { sshHelperCommand } from "./cli/sshHelper.ts";
import { serviceCommand } from "./cli/service.ts";
import { servicePreflightCommand } from "./cli/servicePreflight.ts";
import { themeCommand } from "./cli/theme.ts";
import { traceCommand } from "./cli/trace.ts";
import { tlsCommand } from "./cli/tls.ts";
import { connectCommand, statusCommand, upCommand } from "./cli/up.ts";

const layerCliRuntime = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer);

const connectPublicConfigMissingMessage =
  "T3 Connect commands are unavailable: this build is missing T3 Connect public configuration.";

class ConnectPublicConfigMissingError extends CliError.UserError {
  override get message() {
    return connectPublicConfigMissingMessage;
  }
}

const connectUnavailableCommand = Command.make("connect", {
  command: Argument.String("command").pipe(Argument.variadic),
}).pipe(
  Command.withDescription("T3 Connect is unavailable in builds without public configuration."),
  Command.unlisted,
  Command.withHandler(() =>
    Effect.fail(
      new CliError.ShowHelp({
        commandPath: ["canicode", "connect"],
        errors: [new ConnectPublicConfigMissingError({ cause: connectPublicConfigMissingMessage })],
      }),
    ),
  ),
);

export const makeCli = ({ cloudEnabled = hasCloudPublicConfig } = {}) =>
  Command.make("canicode", { ...sharedServerCommandFlags }).pipe(
    Command.withDescription(
      "Open Canicode in your browser. To use it from your other devices, run `canicode up`.",
    ),
    Command.withHandler((flags) => runDefaultServerCommand(flags)),
    Command.withSubcommands([
      Command.make("help").pipe(
        Command.withDescription("Show command help."),
        Command.withHandler(() =>
          Effect.fail(new CliError.ShowHelp({ commandPath: ["canicode"], errors: [] })),
        ),
      ),
      acpMcpBridgeCommand,
      acpMcpCallCommand,
      startCommand,
      serveCommand,
      appCommand,
      pairCommand,
      tlsCommand,
      authCommand,
      environmentCommand,
      browserCommand,
      desktopCommand,
      projectCommand,
      operatorRequestCommand,
      threadCommand,
      feedbackCommand,
      workflowCommand,
      upCommand,
      statusCommand,
      serviceCommand,
      updateCommand,
      installCommand,
      uninstallCommand,
      migrateHomeCommand,
      // bin.ts runs the bare service invocation; this keeps flags and help working like other commands.
      Command.make("__service-launcher").pipe(
        Command.unlisted,
        // The launcher owns shutdown until its child exits; `runMain` would interrupt that shutdown.
        Command.withHandler(() => Effect.sync(() => void runServiceLauncherCli())),
      ),
      claudeHistoryCommand,
      speechWorkerCommand,
      sshHelperCommand,

      servicePreflightCommand,
      themeCommand,
      traceCommand,
      doctorCommand,
      policyCommand,
      cloudEnabled ? connectCommand : connectUnavailableCommand,
    ]),
  );

export const cli = makeCli();

export const cliPresenter: CliOutput.Presenter = {
  present: (event) =>
    event._tag === "InvalidInvocation" && event.commandPath[1] === "operator-request"
      ? Console.Console.pipe(
          Effect.flatMap((console) =>
            CliOutput.defaultPresenter
              .present(event)
              .pipe(Effect.provideService(Console.Console, { ...console, log: console.error })),
          ),
        )
      : CliOutput.defaultPresenter.present(event),
};

export function runCli() {
  extendConnectionAttemptTimeout();
  keepOutboundFetchOnHttp1();
  const args = process.argv.slice(2);
  const socket = takeSystemdSocket(
    process.env,
    process.pid,
    Effect.runSync(HostProcess.Platform),
    args[0],
  );
  if (socket !== undefined && socket !== 3) return NodeRuntime.runMain(Effect.fail(socket));
  offerCliInstall({
    args,
    // A child started over IPC (a service launcher) has no one to answer.
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY) && process.send === undefined,
    foreground: inTerminalForeground,
    confirm: confirmCliInstall,
  }).pipe(
    // The offer handles its own errors; even an unexpected defect must not stop the command.
    Effect.catchDefect(() => Effect.succeed(true)),
    Effect.flatMap((proceed) =>
      proceed
        ? Command.runWith(cli, { version: packageJson.version })(
            normalizeOptionalFlagValue(args, "--wg"),
          )
        : Effect.sync(() => {
            process.exitCode = 130;
          }),
    ),
    Effect.scoped,
    Effect.provideService(CliOutput.Presenter, cliPresenter),
    Effect.provideService(SystemdSocket, socket),
    Effect.provide(layerCliRuntime),
    NodeRuntime.runMain,
  );
}
