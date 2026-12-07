// @effect-diagnostics nodeBuiltinImport:off -- Migration needs lstat, no-follow opens, and an atomic directory rename.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";

import { resolveChannelIdentity } from "@t3tools/shared/channelIdentity";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ensureProductHome } from "@t3tools/shared/productHome";
import { PRODUCT_HOME_MARKER, PRODUCT_ID } from "@t3tools/shared/productIdentity";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Command, Flag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import packageJson from "../../package.json" with { type: "json" };
import { expandHomePath } from "../os-jank.ts";
import { isServerOwnershipHeld } from "../serverOwnership.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";

const recognizable = ["statev2.sqlite", "state.sqlite", "settings.json"];
const files = [
  ...recognizable,
  "statev2.sqlite-wal",
  "statev2.sqlite-shm",
  "state.sqlite-wal",
  "state.sqlite-shm",
  "environment-id",
];
const directories = ["secrets", "attachments", "providers"];
const stat = (path: string) => NodeFS.lstatSync(path, { throwIfNoEntry: false });

function canonicalDestination(path: string): string {
  const info = stat(path);
  if (info?.isSymbolicLink()) throw new Error(`Refusing linked destination: ${path}.`);
  if (info !== undefined) return NodeFS.realpathSync(path);
  const parent = NodePath.dirname(path);
  if (parent === path) return NodeFS.realpathSync(path);
  if (stat(parent) !== undefined)
    return NodePath.join(NodeFS.realpathSync(parent), NodePath.basename(path));
  return NodePath.join(canonicalDestination(parent), NodePath.basename(path));
}

const contains = (parent: string, child: string) => {
  const relative = NodePath.relative(parent, child);
  return (
    !NodePath.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${NodePath.sep}`)
  );
};

const userError = (cause: unknown) =>
  new CliError.UserError({
    cause,
    userMessage: cause instanceof Error ? cause.message : String(cause),
  });
const inspect = <A>(run: () => A) => Effect.try({ try: run, catch: userError });

const checkOffline = Effect.fn("migrateHome.checkOffline")(function* (base: string) {
  for (const directory of ["userdata", "dev"]) {
    const stateDir = NodePath.join(base, directory);
    const info = yield* inspect(() => stat(stateDir));
    if (info === undefined) continue;
    if (!info.isDirectory()) {
      return yield* userError(new Error(`Refusing non-directory or linked state at ${stateDir}.`));
    }
    const statePath = NodePath.join(stateDir, "server.json");
    const locked = yield* inspect(() => {
      for (const name of [
        "server.json",
        "server-owner.sqlite",
        "server-owner.sqlite-wal",
        "server-owner.sqlite-shm",
      ]) {
        const candidate = NodePath.join(stateDir, name);
        const info = stat(candidate);
        if (info !== undefined && (!info.isFile() || info.nlink !== 1)) {
          throw new Error(`Refusing linked or non-file runtime state at ${candidate}.`);
        }
      }
      return isServerOwnershipHeld(statePath);
    });
    const runtime = locked ? Option.none() : yield* readPersistedServerRuntimeState(statePath);
    if (locked || (Option.isSome(runtime) && isProcessAlive(runtime.value.pid))) {
      return yield* userError(
        new Error(`A server is using ${stateDir}. Stop the running server first.`),
      );
    }
  }
});

interface Entry {
  readonly path: string;
  readonly directory: boolean;
}

function collectEntries(root: string) {
  const entries: Entry[] = [];
  function visit(path: string, info: NodeFS.Stats, expected?: "file" | "directory") {
    const directory = info.isDirectory();
    const file = info.isFile() && info.nlink === 1;
    if (
      (!directory && !file) ||
      (expected === "file" && !file) ||
      (expected === "directory" && !directory)
    ) {
      throw new Error(
        `Refusing linked or unexpected source entry at ${NodePath.join(root, path)}.`,
      );
    }
    entries.push({ path, directory });
    if (directory) {
      for (const name of NodeFS.readdirSync(NodePath.join(root, path)).sort()) {
        const child = NodePath.join(path, name);
        visit(child, NodeFS.lstatSync(NodePath.join(root, child)));
      }
    }
  }
  for (const [names, expected] of [
    [files, "file"],
    [directories, "directory"],
  ] as const) {
    for (const name of names) {
      const info = stat(NodePath.join(root, name));
      if (info !== undefined) visit(name, info, expected);
    }
  }
  if (!entries.some(({ path }) => recognizable.includes(path))) {
    throw new Error(`No recognizable M3 Code or T3 Code state in ${root}.`);
  }
  return entries;
}

async function copyEntries(source: string, stage: string, entries: ReadonlyArray<Entry>) {
  const target = NodePath.join(stage, "userdata");
  await NodeFS.promises.mkdir(target, { mode: 0o700 });
  for (const { path, directory } of entries) {
    const from = NodePath.join(source, path);
    const to = NodePath.join(target, path);
    if (directory) {
      if (!NodeFS.lstatSync(from).isDirectory())
        throw new Error(`Source directory changed: ${from}.`);
      await NodeFS.promises.mkdir(to, { mode: 0o700 });
    } else {
      const file = await NodeFS.promises.open(
        from,
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
      );
      try {
        const info = await file.stat();
        if (!info.isFile() || info.nlink !== 1) throw new Error(`Source file changed: ${from}.`);
        await NodeStreamPromises.pipeline(
          file.createReadStream({ autoClose: false }),
          NodeFS.createWriteStream(to, { flags: "wx", mode: 0o600 }),
        );
      } finally {
        await file.close();
      }
    }
  }
}

const migrateHome = Effect.fn("migrateHome")(function* (input: {
  readonly from: string;
  readonly to: Option.Option<string>;
  readonly dryRun: boolean;
}) {
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const configuredHome = Option.getOrUndefined(input.to) ?? env.CANICODE_HOME;
  const rawFrom = yield* expandHomePath(input.from);
  const rawTo = configuredHome?.trim()
    ? yield* expandHomePath(configuredHome.trim())
    : NodePath.join(homeDirectory, resolveChannelIdentity(packageJson.version).homeDirectory);
  const { from, to } = yield* inspect(() => {
    const from = NodeFS.realpathSync(rawFrom);
    if (!NodeFS.lstatSync(from).isDirectory())
      throw new Error(`Source is not a directory: ${from}.`);
    const to = canonicalDestination(NodePath.resolve(rawTo));
    if (contains(from, to) || contains(to, from)) {
      throw new Error("Source and destination must not overlap.");
    }
    return { from, to };
  });
  const checkDestination = () => {
    ensureProductHome(to, { claim: false, homeDirectory });
    const info = stat(to);
    if (info !== undefined && (!info.isDirectory() || NodeFS.readdirSync(to).length !== 0)) {
      throw new Error(`Destination must be an empty directory or not exist: ${to}.`);
    }
  };
  yield* checkOffline(from);
  yield* checkOffline(to);
  yield* inspect(checkDestination);
  const source = NodePath.join(from, "userdata");
  const entries = yield* inspect(() => {
    if (!stat(source)?.isDirectory())
      throw new Error(`No M3 Code or T3 Code userdata at ${source}.`);
    return collectEntries(source);
  });
  if (!input.dryRun) {
    yield* Effect.acquireUseRelease(
      inspect(() => {
        const parent = NodePath.dirname(to);
        NodeFS.mkdirSync(parent, { recursive: true, mode: 0o700 });
        return NodeFS.mkdtempSync(NodePath.join(parent, ".canicode-migrate-"));
      }),
      (stage) =>
        Effect.gen(function* () {
          yield* Effect.tryPromise({
            try: () => copyEntries(source, stage, entries),
            catch: userError,
          }).pipe(Effect.uninterruptible);
          yield* checkOffline(from);
          yield* checkOffline(to);
          yield* inspect(() => {
            NodeFS.writeFileSync(NodePath.join(stage, PRODUCT_HOME_MARKER), `${PRODUCT_ID}\n`, {
              flag: "wx",
              mode: 0o600,
            });
            ensureProductHome(stage, { claim: false, homeDirectory });
            checkDestination();
            // A directory rename cannot replace a nonempty directory, even if a server starts here now.
            NodeFS.renameSync(stage, to);
            ensureProductHome(to, { claim: false, homeDirectory });
          });
        }),
      (stage) => Effect.sync(() => NodeFS.rmSync(stage, { recursive: true, force: true })),
    );
  }
  return {
    from,
    to,
    dryRun: input.dryRun,
    entries: entries.map(({ path }) => NodePath.join("userdata", path)),
  };
});

export const migrateHomeCommand = Command.make("migrate-home", {
  from: Flag.String("from").pipe(
    Flag.withDescription("Existing offline M3 Code or T3 Code base directory."),
  ),
  to: Flag.String("to").pipe(
    Flag.withDescription(
      "Empty Canicode base directory (default: CANICODE_HOME or the Canicode default).",
    ),
    Flag.optional,
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Validate and list entries without writing anything."),
    Flag.withDefault(false),
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print the result as JSON."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Copy durable state to a separate Canicode home. Keep both servers stopped until the copy finishes.",
  ),
  Command.withHandler((input) =>
    migrateHome(input).pipe(
      Effect.flatMap((result) =>
        Console.log(
          input.json
            ? JSON.stringify(result)
            : [
                `${result.dryRun ? "Would copy" : "Copied"} from ${result.from} to ${result.to}:`,
                ...result.entries.map((entry) => `  ${entry}`),
              ].join("\n"),
        ),
      ),
    ),
  ),
);
