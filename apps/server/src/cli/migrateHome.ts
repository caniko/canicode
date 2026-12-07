// @effect-diagnostics nodeBuiltinImport:off -- Migration needs lstat, no-follow opens, read-only SQLite inspection, and an atomic directory rename.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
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
const userdataFiles = [
  ...recognizable,
  "statev2.sqlite-wal",
  "statev2.sqlite-shm",
  "state.sqlite-wal",
  "state.sqlite-shm",
  "environment-id",
  "keybindings.json",
];
const userdataDirectories = ["secrets", "attachments", "providers", "themes"];
const baseDirectories = ["workflows"];
const managedWorkspaceDirectories = ["projects", "scratch"];
// Match CodexHomeLayout.ts: shadow homes link every non-private, non-local entry from sharedHomePath.
const codexPrivateEntries = new Set(["auth.json", "auth.lock", "models_cache.json"]);
const codexPartitionedModelsCache = /^models_cache\.[^.]+\.json$/;
const codexShadowLocalEntries = new Set(["log", "memories", "tmp", ".DS_Store"]);
const antigravityGeneratedLinks = new Set([
  "AGENTS.md",
  "GEMINI.md",
  "config/skills",
  "config/skills.json",
  "config/mcp_config.json",
  "antigravity-cli/skills",
]);
const stat = (path: string) => NodeFS.lstatSync(path, { throwIfNoEntry: false });

function expandTildeSync(raw: string, homeDirectory: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homeDirectory;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return NodePath.join(homeDirectory, trimmed.slice(2));
  }
  return trimmed;
}

function readCodexSharedHomes(fromBase: string, homeDirectory: string): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  const defaultShared = NodePath.resolve(NodePath.join(homeDirectory, ".codex"));
  map.set("__default__", defaultShared);
  const settingsPath = NodePath.join(fromBase, "userdata", "settings.json");
  const info = stat(settingsPath);
  if (!info?.isFile() || info.nlink !== 1) return map;
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8")) as {
      readonly providers?: { readonly codex?: { readonly homePath?: unknown } };
      readonly providerInstances?: Record<
        string,
        { readonly driver?: unknown; readonly config?: { readonly homePath?: unknown } }
      >;
    };
    const legacyHome = parsed.providers?.codex?.homePath;
    if (typeof legacyHome === "string" && legacyHome.trim().length > 0) {
      map.set("__default__", NodePath.resolve(expandTildeSync(legacyHome, homeDirectory)));
    }
    if (parsed.providerInstances && typeof parsed.providerInstances === "object") {
      for (const [instanceId, instance] of Object.entries(parsed.providerInstances)) {
        if (instance?.driver !== "codex" && instanceId !== "codex") continue;
        const customHome = instance?.config?.homePath;
        if (typeof customHome === "string" && customHome.trim().length > 0) {
          map.set(instanceId, NodePath.resolve(expandTildeSync(customHome, homeDirectory)));
        }
      }
    }
  } catch {
    // Ignore malformed settings here; fallback default shared home still applies.
  }
  return map;
}

function isManagedGeneratedLink(
  root: string,
  relativeUserdataPath: string,
  homeDirectory: string,
  codexSharedHomes: ReadonlyMap<string, string>,
): boolean {
  const parts = relativeUserdataPath.split(NodePath.sep);
  if (parts[0] !== "providers") return false;
  const fullPath = NodePath.join(root, relativeUserdataPath);
  const rawTarget = NodeFS.readlinkSync(fullPath);
  const resolvedTarget = NodePath.resolve(NodePath.dirname(fullPath), rawTarget);
  if (parts[1] === "codex" && parts.length === 5 && parts[3] === "shadow") {
    const instanceId = parts[2]!;
    const entryName = parts[4]!;
    if (
      codexPrivateEntries.has(entryName) ||
      codexPartitionedModelsCache.test(entryName) ||
      codexShadowLocalEntries.has(entryName)
    ) {
      return false;
    }
    const sharedHome = codexSharedHomes.get(instanceId) ?? codexSharedHomes.get("__default__")!;
    return resolvedTarget === NodePath.resolve(sharedHome, entryName);
  }
  if (parts[1] === "antigravity" && parts.length >= 4) {
    const relativeProfilePath = parts.slice(3).join("/");
    if (!antigravityGeneratedLinks.has(relativeProfilePath)) return false;
    const expectedTarget = NodePath.resolve(
      NodePath.join(homeDirectory, ".gemini", ...parts.slice(3)),
    );
    return resolvedTarget === expectedTarget;
  }
  return false;
}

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

function findManagedWorkspacesInSource(fromBase: string): ReadonlyArray<string> {
  const affected = new Set<string>();
  for (const dirName of managedWorkspaceDirectories) {
    const dirPath = NodePath.join(fromBase, dirName);
    const info = stat(dirPath);
    if (!info?.isDirectory()) continue;
    for (const child of NodeFS.readdirSync(dirPath).sort()) {
      affected.add(NodePath.join(dirPath, child));
    }
  }
  const dbPath = NodePath.join(fromBase, "userdata", "statev2.sqlite");
  const dbInfo = stat(dbPath);
  if (dbInfo?.isFile() && dbInfo.nlink === 1) {
    let db: NodeSqlite.DatabaseSync | undefined;
    try {
      db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      const rows = db
        .prepare("SELECT workspace_root FROM projection_projects WHERE deleted_at IS NULL")
        .all() as Array<{ readonly workspace_root?: unknown }>;
      for (const row of rows) {
        if (typeof row.workspace_root !== "string" || row.workspace_root.trim().length === 0) {
          continue;
        }
        const resolvedRoot = (() => {
          try {
            return canonicalDestination(NodePath.resolve(row.workspace_root));
          } catch {
            return NodePath.resolve(row.workspace_root);
          }
        })();
        if (contains(fromBase, resolvedRoot)) {
          affected.add(row.workspace_root);
        }
      }
    } catch {
      // Non-SQLite fixture or older schema without projection_projects: directory check still ran.
    } finally {
      db?.close();
    }
  }
  return [...affected].sort();
}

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

function collectTree(
  root: string,
  prefix: string,
  names: ReadonlyArray<readonly [ReadonlyArray<string>, "file" | "directory"]>,
  options?: {
    readonly allowManagedProviderLinks?: boolean;
    readonly homeDirectory?: string;
    readonly codexSharedHomes?: ReadonlyMap<string, string>;
  },
) {
  const entries: Entry[] = [];
  const skippedLinks: string[] = [];
  function visit(path: string, info: NodeFS.Stats, expected?: "file" | "directory") {
    if (
      options?.allowManagedProviderLinks &&
      options.homeDirectory !== undefined &&
      options.codexSharedHomes !== undefined &&
      info.isSymbolicLink() &&
      expected === undefined &&
      isManagedGeneratedLink(root, path, options.homeDirectory, options.codexSharedHomes)
    ) {
      skippedLinks.push(NodePath.join(prefix, path));
      return;
    }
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
    entries.push({ path: NodePath.join(prefix, path), directory });
    if (directory) {
      for (const name of NodeFS.readdirSync(NodePath.join(root, path)).sort()) {
        const child = NodePath.join(path, name);
        visit(child, NodeFS.lstatSync(NodePath.join(root, child)));
      }
    }
  }
  for (const [group, expected] of names) {
    for (const name of group) {
      const info = stat(NodePath.join(root, name));
      if (info !== undefined) visit(name, info, expected);
    }
  }
  return { entries, skippedLinks };
}

function collectEntries(fromBase: string, homeDirectory: string) {
  const userdataRoot = NodePath.join(fromBase, "userdata");
  if (!stat(userdataRoot)?.isDirectory()) {
    throw new Error(`No M3 Code or T3 Code userdata at ${userdataRoot}.`);
  }
  const managedWorkspaces = findManagedWorkspacesInSource(fromBase);
  if (managedWorkspaces.length > 0) {
    throw new Error(
      `Refusing cutover while managed project or scratch workspaces remain inside ${fromBase}. Relocate them before migrating: ${managedWorkspaces.join(", ")}.`,
    );
  }
  const codexSharedHomes = readCodexSharedHomes(fromBase, homeDirectory);
  const userdata = collectTree(
    userdataRoot,
    "userdata",
    [
      [userdataFiles, "file"],
      [userdataDirectories, "directory"],
    ],
    { allowManagedProviderLinks: true, homeDirectory, codexSharedHomes },
  );
  if (
    !userdata.entries.some(
      ({ path }) =>
        recognizable.includes(NodePath.basename(path)) && NodePath.dirname(path) === "userdata",
    )
  ) {
    throw new Error(`No recognizable M3 Code or T3 Code state in ${userdataRoot}.`);
  }
  const baseExtras = collectTree(fromBase, "", [[baseDirectories, "directory"]]);
  return {
    entries: [...userdata.entries, ...baseExtras.entries],
    skippedLinks: userdata.skippedLinks,
  };
}

async function copyEntries(fromBase: string, stage: string, entries: ReadonlyArray<Entry>) {
  await NodeFS.promises.mkdir(NodePath.join(stage, "userdata"), { mode: 0o700 });
  for (const { path, directory } of entries) {
    const from = NodePath.join(fromBase, path);
    const to = NodePath.join(stage, path);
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
  const { entries, skippedLinks } = yield* inspect(() => collectEntries(from, homeDirectory));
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
            try: () => copyEntries(from, stage, entries),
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
    entries: entries.map(({ path }) => path),
    skippedLinks,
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
                ...(result.skippedLinks.length === 0
                  ? []
                  : [
                      "Skipped managed provider symlinks (recreated on startup):",
                      ...result.skippedLinks.map((entry) => `  ${entry}`),
                    ]),
              ].join("\n"),
        ),
      ),
    ),
  ),
);
