// @effect-diagnostics nodeBuiltinImport:off -- The standalone launcher checks ownership before loading Effect.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  DEV_HOME_DIRECTORY,
  PRODUCT_HOME_MARKER,
  PRODUCT_ID,
  isProductIdentity,
} from "./productIdentity.ts";

const missing = (cause: unknown) =>
  cause instanceof Error && "code" in cause && cause.code === "ENOENT";

/** Resolve existing ancestors, including a symlink above a path that does not exist yet. */
function canonicalProductPath(absolute: string): string {
  try {
    return NodeFS.realpathSync(absolute);
  } catch (cause) {
    const parent = NodePath.dirname(absolute);
    if (!missing(cause) || parent === absolute) throw cause;
    if (NodeFS.lstatSync(absolute, { throwIfNoEntry: false })?.isSymbolicLink()) throw cause;
    return NodePath.join(canonicalProductPath(parent), NodePath.basename(absolute));
  }
}

function canonicalUpstreamPath(absolute: string): string {
  try {
    return canonicalProductPath(absolute);
  } catch (cause) {
    if (!missing(cause)) throw cause;
    return absolute;
  }
}

const contains = (parent: string, child: string) => {
  const relative = NodePath.relative(parent, child);
  return (
    !NodePath.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${NodePath.sep}`)
  );
};

/** Runtime directories and their markers must not redirect to another installation. */
export function readProductRuntimeMarker(directory: string, marker: string): string | undefined {
  const dir = NodeFS.lstatSync(directory, { throwIfNoEntry: false });
  if (!dir?.isDirectory()) return undefined;
  const filename = NodePath.join(directory, marker);
  const info = NodeFS.lstatSync(filename, { throwIfNoEntry: false });
  return info?.isFile() && info.nlink === 1 ? NodeFS.readFileSync(filename, "utf8") : undefined;
}
const stateFiles = [
  "statev2.sqlite",
  "statev2.sqlite-wal",
  "statev2.sqlite-shm",
  "state.sqlite",
  "state.sqlite-wal",
  "state.sqlite-shm",
  "settings.json",
  "environment-id",
  "server.json",
  "server-owner.sqlite",
  "secrets",
  "attachments",
];
const statePaths = [
  "userdata",
  "dev",
  "runtime",
  "runtime/versions",
  "caches",
  ...["userdata", "dev"].flatMap((directory) => stateFiles.map((name) => `${directory}/${name}`)),
];

export function ensureProductHome(
  directory: string,
  {
    claim = false,
    homeDirectory = NodeOS.homedir(),
  }: {
    readonly claim?: boolean;
    readonly homeDirectory?: string;
  } = {},
): string {
  const home = canonicalProductPath(NodePath.resolve(homeDirectory));
  const absolute = NodePath.resolve(directory);
  const canonical = canonicalProductPath(absolute);
  if (contains(canonical, home)) throw new Error("Choose a dedicated CANICODE_HOME directory.");
  const upstream = NodePath.join(home, ".t3");
  const upstreamRoot = canonicalUpstreamPath(upstream);
  const isWorktreeHome =
    NodePath.basename(canonical) === DEV_HOME_DIRECTORY &&
    NodeFS.existsSync(NodePath.join(NodePath.dirname(canonical), ".git"));
  const underUpstream =
    contains(upstreamRoot, canonical) &&
    !(isWorktreeHome && contains(NodePath.join(upstreamRoot, "worktrees"), canonical));
  if (
    underUpstream ||
    contains(canonical, upstreamRoot) ||
    (!isWorktreeHome &&
      canonical.split(NodePath.sep).some((part) => part.toLowerCase() === ".t3")) ||
    ["userdata", "dev", "runtime", "caches"].some((name) => {
      const state = canonicalUpstreamPath(NodePath.join(upstreamRoot, name));
      return contains(state, canonical) || contains(canonical, state);
    })
  ) {
    throw new Error("Refusing upstream .t3 state. Choose a separate CANICODE_HOME.");
  }
  for (const name of statePaths) {
    const candidate = NodePath.join(canonical, name);
    const stat = NodeFS.lstatSync(candidate, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink() || (stat?.isFile() && stat.nlink !== 1)) {
      throw new Error(`Refusing linked state at ${candidate}.`);
    }
  }

  const marker = NodePath.join(canonical, PRODUCT_HOME_MARKER);
  const verifyMarker = () => {
    const stat = NodeFS.lstatSync(marker, { throwIfNoEntry: false });
    if (stat === undefined) return false;
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      !isProductIdentity(NodeFS.readFileSync(marker, "utf8"))
    ) {
      throw new Error(`Home ${directory} does not have a Canicode ownership marker.`);
    }
    return true;
  };
  if (verifyMarker()) return absolute;
  if (
    NodeFS.existsSync(canonical) &&
    NodeFS.readdirSync(canonical).some((name) => name !== PRODUCT_HOME_MARKER)
  ) {
    if (verifyMarker()) return absolute;
    throw new Error(
      `Cannot establish ownership of nonempty ${directory}. Point CANICODE_HOME or --base-dir at an initialized Canicode base or an empty directory, or migrate the existing data explicitly.`,
    );
  }
  if (!claim) return absolute;

  NodeFS.mkdirSync(canonical, { recursive: true, mode: 0o700 });
  try {
    NodeFS.writeFileSync(marker, `${PRODUCT_ID}\n`, { flag: "wx", mode: 0o600 });
  } catch (cause) {
    if (!(cause instanceof Error && "code" in cause && cause.code === "EEXIST")) throw cause;
    if (!verifyMarker()) throw cause;
  }
  return absolute;
}
