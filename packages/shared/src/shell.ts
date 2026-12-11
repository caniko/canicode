// @effect-diagnostics nodeBuiltinImport:off
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type { ShellEnvironmentPatch } from "@t3tools/contracts";
import * as HostProcess from "./HostProcess.ts";
import * as Context from "effect/Context";
import { routineSpan } from "./observability.ts";
const SHELL_ENV_NAME_PATTERN = /^[A-Z0-9_]+$/;
const WINDOWS_PATH_DELIMITER = ";";
const POSIX_PATH_DELIMITER = ":";
const WINDOWS_SHELL_CANDIDATES = ["pwsh.exe", "powershell.exe"] as const;
const WINDOWS_SHELL_PROBE_TIMEOUT_MS = 5000;
// A shell stuck in the kernel survives the kill and holds stdout, so execFile's callback never fires.
const WINDOWS_SHELL_PROBE_DEADLINE = Duration.millis(WINDOWS_SHELL_PROBE_TIMEOUT_MS + 1000);

type ExecFileSyncLike = (
  file: string,
  args: ReadonlyArray<string>,
  options: {
    encoding: "utf8";
    timeout: number;
    killSignal?: NodeJS.Signals | number;
    detached?: true;
    stdio?: ["ignore", "pipe", "ignore"];
  },
) => string;

function canExecuteFile(filePath: string): boolean {
  try {
    NodeFS.accessSync(filePath, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface CommandAvailabilityOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly extendEnv?: boolean;
}

export type CommandAvailabilityChecker = (
  command: string,
  options?: CommandAvailabilityOptions,
) => Effect.Effect<boolean, never, FileSystem.FileSystem | Path.Path>;

const WINDOWS_SHELL_META_CHARS = /([()\][%!^"`<>&|;, *?])/g;

// Escape dynamic arguments for both cmd.exe and the target's CommandLineToArgvW parsing.
function escapeWindowsShellArg(arg: string): string {
  let escaped = arg.replace(/(\\*)"/g, '$1$1\\"');
  // Double up trailing backslashes so the closing quote is not escaped away.
  escaped = escaped.replace(/(\\*)$/, "$1$1");
  escaped = `"${escaped}"`;
  return escaped.replace(WINDOWS_SHELL_META_CHARS, "^$1");
}

export interface ResolvedSpawnCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly shell: boolean;
}

export type SpawnExecutableResolver = (
  command: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
) => string | undefined | Promise<string | undefined>;

function isExplicitCommandPath(command: string, platform: NodeJS.Platform): boolean {
  return command.includes("/") || (platform === "win32" && command.includes("\\"));
}

function joinRawPathEntry(
  directory: string,
  component: string,
  platform: NodeJS.Platform,
  path: Pick<typeof NodePath.posix, "join">,
): string {
  if (platform === "win32") {
    // Preserve bare drive prefixes ("C:") as drive-relative ("C:pi.exe"); win32.join would
    // insert a backslash and turn them into drive-root ("C:\pi.exe").
    if (/^[a-zA-Z]:$/.test(directory)) {
      return `${directory}${component}`;
    }
    return path.join(directory, component);
  }
  // Keep raw POSIX PATH entries intact so `symlink/..` is traversed physically by the kernel
  // rather than folded lexically before probing.
  return directory.endsWith("/") ? `${directory}${component}` : `${directory}/${component}`;
}

function windowsRootPrefix(cwd: string): string | null {
  const extendedUncMatch = /^([\\/]{2}[?.][\\/])UNC[\\/]([^\\/]+)[\\/]([^\\/]+)/i.exec(cwd);
  if (extendedUncMatch !== null) {
    return `${extendedUncMatch[1]!.replaceAll("/", "\\")}UNC\\${extendedUncMatch[2]!}\\${extendedUncMatch[3]!}`;
  }
  const extendedDriveMatch = /^([\\/]{2}[?.][\\/])([a-zA-Z]:)/.exec(cwd);
  if (extendedDriveMatch !== null) {
    return `${extendedDriveMatch[1]!.replaceAll("/", "\\")}${extendedDriveMatch[2]!}`;
  }
  if (/^[\\/]{2}[?.][\\/]UNC(?:[\\/]|$)/i.test(cwd)) {
    return null;
  }
  const uncMatch = /^[\\/]{2}([^\\/]+)[\\/]([^\\/]+)/.exec(cwd);
  if (uncMatch !== null) {
    return `\\\\${uncMatch[1]!}\\${uncMatch[2]!}`;
  }
  const driveMatch = /^([a-zA-Z]:)/.exec(cwd);
  return driveMatch !== null ? driveMatch[1]! : null;
}

/**
 * Splits a path into its physical root (including full `\\server\share\` and
 * `\\?\UNC\server\share\` share roots on Windows, which `path.win32.parse` truncates to
 * `\\?\UNC\`) and the remaining relative segments.
 */
export function splitPhysicalPathRoot(
  filePath: string,
  isWindows: boolean,
): { readonly root: string; readonly remainder: string } {
  if (!isWindows) {
    if (filePath.startsWith("/")) {
      return { root: "/", remainder: filePath.slice(1) };
    }
    return { root: "/", remainder: filePath };
  }
  const extendedUncMatch = /^([\\/]{2}[?.][\\/])UNC[\\/]([^\\/]+)[\\/]([^\\/]+)([\\/]?)/i.exec(
    filePath,
  );
  if (extendedUncMatch !== null) {
    return {
      root: `${extendedUncMatch[1]!.replaceAll("/", "\\")}UNC\\${extendedUncMatch[2]!}\\${extendedUncMatch[3]!}\\`,
      remainder: filePath.slice(extendedUncMatch[0]!.length),
    };
  }
  const extendedDriveMatch = /^([\\/]{2}[?.][\\/])([a-zA-Z]:)([\\/]?)/.exec(filePath);
  if (extendedDriveMatch !== null) {
    return {
      root: `${extendedDriveMatch[1]!.replaceAll("/", "\\")}${extendedDriveMatch[2]!}\\`,
      remainder: filePath.slice(extendedDriveMatch[0]!.length),
    };
  }
  if (!/^[\\/]{2}[?.][\\/]UNC(?:[\\/]|$)/i.test(filePath)) {
    const uncMatch = /^[\\/]{2}([^\\/]+)[\\/]([^\\/]+)([\\/]?)/.exec(filePath);
    if (uncMatch !== null) {
      return {
        root: `\\\\${uncMatch[1]!}\\${uncMatch[2]!}\\`,
        remainder: filePath.slice(uncMatch[0]!.length),
      };
    }
  }
  const driveMatch = /^([a-zA-Z]:)([\\/]?)/.exec(filePath);
  if (driveMatch !== null) {
    return {
      root: `${driveMatch[1]!}\\`,
      remainder: filePath.slice(driveMatch[0]!.length),
    };
  }
  const parsedRoot = NodePath.win32.parse(filePath).root || "\\";
  return { root: parsedRoot, remainder: filePath.slice(parsedRoot.length) };
}

const WINDOWS_DOS_DEVICE_NAME =
  /^(?:CONIN\$|CONOUT\$|CON|PRN|AUX|NUL|(?:COM|LPT)[1-9\u00B9\u00B2\u00B3])(?:[ ]*\..*|[ ]*$)/i;
const WINDOWS_MAX_DIR_PATH = 248;

function windowsPathRequiresVerbatimNamespace(filePath: string): boolean {
  if (filePath.length >= WINDOWS_MAX_DIR_PATH) return true;
  const { remainder } = splitPhysicalPathRoot(filePath, true);
  if (remainder.length === 0) return false;
  for (const segment of remainder.split("\\")) {
    if (segment.length === 0) continue;
    if (
      segment === "." ||
      segment === ".." ||
      /[ .]$/.test(segment) ||
      WINDOWS_DOS_DEVICE_NAME.test(segment)
    ) {
      return true;
    }
  }
  return false;
}

// Restore the namespace if realpath strips it and Win32 would normalize the resolved spelling.
export function preserveWindowsVerbatimNamespace(requested: string, resolved: string): string {
  if (resolved.startsWith("\\\\?\\") || resolved.startsWith("\\\\.\\")) return resolved;
  const isUnc = resolved.startsWith("\\\\");
  const isDrive = !isUnc && /^[a-zA-Z]:\\/.test(resolved);
  if (!isUnc && !isDrive) return resolved;
  const requestedExtended = requested.startsWith("\\\\?\\");
  const requestedDevice = !requestedExtended && requested.startsWith("\\\\.\\");
  if (!requestedExtended && !requestedDevice && !windowsPathRequiresVerbatimNamespace(resolved)) {
    return resolved;
  }
  const prefix = requestedDevice ? "\\\\.\\" : "\\\\?\\";
  return isUnc ? `${prefix}UNC\\${resolved.slice(2)}` : `${prefix}${resolved}`;
}

/**
 * Normalizes a Windows path for cache-slot identity by stripping redundant `\\?\` / `\\.\`
 * prefixes when the underlying path does not require the verbatim namespace (ordinary drive or
 * UNC paths), while keeping verbatim-required spellings (trailing dot/space, `.`/`..`, DOS device
 * names, or volume GUID paths) distinct.
 */
export function canonicalWindowsCachePath(filePath: string): string {
  if (filePath.startsWith("\\\\?\\UNC\\") || filePath.startsWith("\\\\.\\UNC\\")) {
    const stripped = `\\\\${filePath.slice(8)}`;
    return windowsPathRequiresVerbatimNamespace(stripped) ? filePath : stripped;
  }
  if (filePath.startsWith("\\\\?\\") || filePath.startsWith("\\\\.\\")) {
    const stripped = filePath.slice(4);
    if (/^[a-zA-Z]:\\/.test(stripped) && !windowsPathRequiresVerbatimNamespace(stripped)) {
      return stripped;
    }
  }
  return filePath;
}

// POSIX traverses symlinks before folding `..`; Win32 folds first unless the path is verbatim.
export type PhysicalDirectoryPathOutcome =
  | { readonly kind: "ok"; readonly path: string }
  | { readonly kind: "missing" }
  | { readonly kind: "error" };

function isDirectoryMissingFsError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const reason = (
    error as { readonly reason?: { readonly _tag?: unknown; readonly cause?: unknown } }
  ).reason;
  if (reason?._tag === "NotFound") return true;
  const cause = reason?.cause ?? (error as { readonly cause?: unknown }).cause;
  const code =
    typeof cause === "object" && cause !== null
      ? (cause as { readonly code?: unknown }).code
      : (error as { readonly code?: unknown }).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export function usesWindowsPhysicalPathSemantics(
  isWindows: boolean,
  targetPath: string,
  baseDir?: string,
): boolean {
  if (!isWindows) return false;
  if (HostProcess.Platform.defaultValue() === "win32") return true;
  if (/^[a-zA-Z]:|^[\\/]{2}/.test(targetPath) || targetPath.includes("\\")) return true;
  if (baseDir !== undefined && (/^[a-zA-Z]:|^[\\/]{2}/.test(baseDir) || baseDir.includes("\\"))) {
    return true;
  }
  return false;
}

export const resolvePhysicalDirectoryPathDetailed = Effect.fnUntraced(function* (
  targetCwd: string,
  isWindows: boolean,
  cwd: string = process.cwd(),
): Effect.fn.Return<PhysicalDirectoryPathOutcome, never, FileSystem.FileSystem> {
  const fileSystem = yield* FileSystem.FileSystem;
  const usesWindowsPathSemantics = usesWindowsPhysicalPathSemantics(isWindows, targetCwd, cwd);
  const pathApi = usesWindowsPathSemantics ? NodePath.win32 : NodePath.posix;
  const rawTarget = anchorResolvedExecutablePath(
    targetCwd,
    usesWindowsPathSemantics ? "win32" : "linux",
    cwd,
  );
  const statDir = (candidate: string) =>
    fileSystem.stat(candidate).pipe(
      Effect.map((info) =>
        info.type === "Directory"
          ? ({ kind: "ok" as const } as const)
          : ({ kind: "missing" as const } as const),
      ),
      Effect.catch((error) =>
        Effect.succeed(
          isDirectoryMissingFsError(error)
            ? ({ kind: "missing" as const } as const)
            : ({ kind: "error" as const } as const),
        ),
      ),
    );
  const realPathDir = (candidate: string) =>
    fileSystem.realPath(candidate).pipe(
      Effect.map((resolved) => ({ kind: "ok" as const, path: resolved }) as const),
      Effect.catch((error) =>
        Effect.succeed(
          isDirectoryMissingFsError(error)
            ? ({ kind: "missing" as const } as const)
            : ({ kind: "error" as const } as const),
        ),
      ),
    );
  if (usesWindowsPathSemantics) {
    if (rawTarget.startsWith("\\\\?\\") || rawTarget.startsWith("\\\\.\\")) {
      const info = yield* statDir(rawTarget);
      if (info.kind !== "ok") return info;
      const resolved = yield* realPathDir(rawTarget);
      if (resolved.kind !== "ok") return resolved;
      return {
        kind: "ok",
        path: preserveWindowsVerbatimNamespace(rawTarget, resolved.path),
      };
    }
    const { root, remainder } = splitPhysicalPathRoot(rawTarget, true);
    const parts = remainder.split(/[\\/]+/);
    const normalizedParts: Array<string> = [];
    for (const part of parts) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (normalizedParts.length > 0) normalizedParts.pop();
        continue;
      }
      normalizedParts.push(part);
    }
    const candidate = normalizedParts.length === 0 ? root : `${root}${normalizedParts.join("\\")}`;
    const info = yield* statDir(candidate);
    if (info.kind !== "ok") return info;
    const resolved = yield* realPathDir(candidate);
    if (resolved.kind !== "ok") return resolved;
    return {
      kind: "ok",
      path: preserveWindowsVerbatimNamespace(candidate, resolved.path),
    };
  }
  const { root, remainder } = splitPhysicalPathRoot(rawTarget, false);
  const parts = remainder.split("/");
  let current = root;
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      current = pathApi.dirname(current);
      continue;
    }
    const candidate = pathApi.join(current, part);
    const info = yield* statDir(candidate);
    if (info.kind !== "ok") return info;
    const resolved = yield* realPathDir(candidate);
    if (resolved.kind !== "ok") return resolved;
    current = resolved.path;
  }
  const finalInfo = yield* statDir(current);
  if (finalInfo.kind !== "ok") return finalInfo;
  return { kind: "ok", path: current };
});

export const resolvePhysicalDirectoryPath = Effect.fnUntraced(function* (
  targetCwd: string,
  isWindows: boolean,
  cwd: string = process.cwd(),
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem> {
  const outcome = yield* resolvePhysicalDirectoryPathDetailed(targetCwd, isWindows, cwd);
  return outcome.kind === "ok" ? outcome.path : undefined;
});

export interface PhysicalDirectorySnapshot {
  readonly physical: string;
  readonly identity: string;
}

// Runs after chdir. Use the entered directory and a system stat, not PWD or workspace PATH.
export const POSIX_VERIFY_ENTERED_DIRECTORY = [
  'if [ -n "$1" ]; then',
  "  for stat in /usr/bin/stat /bin/stat /run/current-system/sw/bin/stat; do",
  '    [ -x "$stat" ] && break',
  "  done",
  '  identity=$("$stat" -c "%d:%i" . 2>/dev/null || "$stat" -f "%d:%i" . 2>/dev/null) || exit 125',
  '  if [ "inode:$identity" != "$1" ]; then',
  '    printf "%s\\n" "Workspace directory changed before launch." >&2',
  "    exit 125",
  "  fi",
  "fi",
  "shift",
].join("\n");

export function samePhysicalDirectorySnapshot(
  left: PhysicalDirectorySnapshot | undefined,
  right: PhysicalDirectorySnapshot | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.physical === right.physical && left.identity === right.identity;
}

/**
 * Resolves a workspace directory both to its physical path AND its filesystem identity (`dev:ino`
 * on POSIX) so rename-and-replace directory swaps at the same pathname are detected as workspace
 * changes alongside symlink retargets.
 */
export const resolvePhysicalDirectorySnapshot = Effect.fnUntraced(function* (
  rawTarget: string,
  isWindows: boolean,
): Effect.fn.Return<
  PhysicalDirectorySnapshot | undefined,
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const physical = yield* resolvePhysicalDirectoryPath(rawTarget, isWindows);
  if (physical === undefined) return undefined;
  const stats = yield* fileSystem.stat(physical).pipe(Effect.orElseSucceed(() => undefined));
  if (stats === undefined || stats.type !== "Directory") {
    return undefined;
  }
  const identity =
    !isWindows && Option.isSome(stats.ino) && stats.ino.value > 0n
      ? `inode:${stats.dev}:${stats.ino.value}`
      : `path:${physical}`;
  return { physical, identity };
});

/**
 * Anchors a resolved executable hit against the server's current working directory so a child
 * launched in another cwd cannot re-resolve it. Preserves POSIX `symlink/..` segments without
 * lexical folding and handles Windows root-relative (`\bin\foo`, including UNC share roots) and
 * drive-relative (`C:bin\foo`) hits using Windows path semantics.
 */
export function anchorResolvedExecutablePath(
  filePath: string,
  platform: NodeJS.Platform,
  cwd: string = process.cwd(),
): string {
  if (platform !== "win32") {
    if (filePath.startsWith("/")) return filePath;
    return cwd.endsWith("/") ? `${cwd}${filePath}` : `${cwd}/${filePath}`;
  }
  if (/^[a-zA-Z]:[\\/]/.test(filePath) || /^[\\/]{2}/.test(filePath)) {
    return filePath;
  }
  if (/^[\\/]/.test(filePath)) {
    const rootPrefix = windowsRootPrefix(cwd);
    if (rootPrefix !== null) {
      return `${rootPrefix}${filePath.replaceAll("/", "\\")}`;
    }
    if (HostProcess.Platform.defaultValue() === "win32" && cwd === process.cwd()) {
      return NodePath.win32.resolve(filePath);
    }
    return filePath;
  }
  const driveRelativeMatch = /^([a-zA-Z]):(.*)$/.exec(filePath);
  if (driveRelativeMatch !== null) {
    const [, drive, rest] = driveRelativeMatch;
    const baseDrive = /^(?:[\\/]{2}[?.][\\/])?([a-zA-Z]):/.exec(cwd)?.[1];
    if (baseDrive !== undefined && baseDrive.toUpperCase() === drive!.toUpperCase()) {
      return NodePath.win32.resolve(cwd, rest!);
    }
    if (HostProcess.Platform.defaultValue() === "win32") {
      // Cross-drive relative paths (`D:bin\tool.exe` while cwd is on `C:`) resolve against the
      // OS per-drive current directory (`=D:`), not `D:\`.
      return NodePath.win32.resolve(filePath);
    }
    return filePath;
  }
  return cwd.endsWith("\\") || cwd.endsWith("/") ? `${cwd}${filePath}` : `${cwd}\\${filePath}`;
}

/**
 * Tokenizes the operand of `env -S` using the strict allowlist shared by GNU coreutils and
 * Apple/FreeBSD `env -S` (`\\` -> `\`, `\'` -> `'` inside single quotes; any other `\X` preserved
 * literally in single quotes; ASCII space/tab separators only). Any construct outside this
 * verified subset returns `undefined` so the caller fails closed under host pinning.
 */
function parseEnvSplitString(input: string): ReadonlyArray<string> | undefined {
  const tokens: Array<string> = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    // Reject non-space/tab C whitespace (`\r`, `\v`, `\f`) and NUL so GNU `c_isspace()` forms
    // outside our verified allowlist never fall through unpinned.
    if (ch === "\r" || ch === "\v" || ch === "\f" || ch === "\0") {
      return undefined;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else if (ch === "\\") {
        const next = input[i + 1];
        if (next === "\\" || next === "'") {
          current += next;
          i += 1;
        } else {
          // Both GNU `env -S` and Apple/FreeBSD `env -S` preserve any other `\X` inside single quotes literally.
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "$") return undefined;
      if (ch === "\\") {
        if (i + 1 >= input.length) return undefined;
        const next = input[i + 1]!;
        if (next === '"' || next === "\\" || next === "$" || next === "#") {
          current += next;
          i += 1;
          continue;
        }
        return undefined;
      }
      current += ch;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    if (ch === "#") {
      if (!inToken) break;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "$") return undefined;
    if (ch === "\\") {
      if (i + 1 >= input.length) return undefined;
      const next = input[i + 1]!;
      if (next === "\\" || next === "'" || next === '"' || next === "#") {
        current += next;
        inToken = true;
        i += 1;
        continue;
      }
      return undefined;
    }
    current += ch;
    inToken = true;
  }
  if (quote !== null) return undefined;
  if (inToken) tokens.push(current);
  return tokens;
}

export type PosixEnvNodeShebangInspection =
  | { readonly kind: "none" }
  | { readonly kind: "node"; readonly args: ReadonlyArray<string>; readonly scriptPath?: string }
  | { readonly kind: "unsupported-env"; readonly reason: string; readonly cwdRelative?: true };

const POSIX_SHELL_INTERPRETERS = new Set([
  "sh",
  "bash",
  "dash",
  "ash",
  "zsh",
  "ksh",
  "mksh",
  "csh",
  "tcsh",
  "fish",
]);

const POSIX_SH_EXEC_NODE_SHIM =
  /^#![ \t]*\/[^ \t\r\v\f\0\n]+\nexec[ \t]+node[ \t]+"(?:\$\(dirname "\$0"\)\/([^"'\\$`\r\n;|&<>]+)|(\/[^"'\\$`\r\n;|&<>]+))"[ \t]+"\$@"\n?$/;

// Unsupported env arguments must fail closed instead of falling back to workspace PATH.
const isPosixRelativePathOperand = (token: string): boolean =>
  token.length > 0 && token.includes("/") && !token.startsWith("/");

const hasRelativePathEntry = (pathValue: string): boolean =>
  pathValue.split(":").some((entry) => entry.length === 0 || !entry.startsWith("/"));

/**
 * Inspects tokenized `env` arguments to determine whether `env` itself will resolve a command or
 * working/search directory relative to the child process cwd (e.g. `./node`, `bin/tool`,
 * `-C ./sub`, `--chdir=sub`, or `-P ./bin`).
 */
function hasCwdRelativeEnvOperand(tokens: ReadonlyArray<string>): boolean {
  let index = 0;
  let endOfOptions = false;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (!endOfOptions) {
      if (token === "--") {
        endOfOptions = true;
        index += 1;
        continue;
      }
      if (token.startsWith("--chdir=")) {
        const dir = token.slice("--chdir=".length);
        if (!dir.startsWith("/")) return true;
        index += 1;
        continue;
      }
      if (token === "--chdir" || token === "-C") {
        const dir = tokens[index + 1];
        if (dir !== undefined && !dir.startsWith("/")) return true;
        index += 2;
        continue;
      }
      if (token === "-P") {
        const altPath = tokens[index + 1];
        if (altPath !== undefined && hasRelativePathEntry(altPath)) return true;
        index += 2;
        continue;
      }
      if (
        token.startsWith("--unset=") ||
        token.startsWith("--block-signal=") ||
        token.startsWith("--default-signal=") ||
        token.startsWith("--ignore-signal=")
      ) {
        index += 1;
        continue;
      }
      if (token === "-u" || token === "--unset") {
        index += 2;
        continue;
      }
      if (token.startsWith("--")) {
        index += 1;
        continue;
      }
      if (token.startsWith("-") && token.length > 1) {
        let consumedNext = false;
        for (let charIdx = 1; charIdx < token.length; charIdx += 1) {
          const ch = token[charIdx]!;
          if (ch === "C") {
            const attached = token.slice(charIdx + 1);
            const dir = attached.length > 0 ? attached : tokens[index + 1];
            if (dir !== undefined && !dir.startsWith("/")) return true;
            if (attached.length === 0) consumedNext = true;
            break;
          }
          if (ch === "P") {
            const attached = token.slice(charIdx + 1);
            const altPath = attached.length > 0 ? attached : tokens[index + 1];
            if (altPath !== undefined && hasRelativePathEntry(altPath)) return true;
            if (attached.length === 0) consumedNext = true;
            break;
          }
          if (ch === "u") {
            if (charIdx + 1 === token.length) consumedNext = true;
            break;
          }
        }
        index += consumedNext ? 2 : 1;
        continue;
      }
    }
    const eqIndex = token.indexOf("=");
    if (eqIndex > 0 && !token.slice(0, eqIndex).includes("/")) {
      const envName = token.slice(0, eqIndex);
      const envValue = token.slice(eqIndex + 1);
      if (envName === "PATH" && hasRelativePathEntry(envValue)) {
        return true;
      }
      index += 1;
      continue;
    }
    return isPosixRelativePathOperand(token);
  }
  return false;
}

function isEnvShebangCwdRelative(rest: string, platform: NodeJS.Platform): boolean {
  const trimmed = rest.replace(/^[ \t]+|[ \t]+$/g, "");
  if (trimmed.length === 0) return false;
  const fallbackTokenIsCwdRelative = (token: string): boolean => {
    const cleaned = token.replace(/^['"]|['"]$/g, "");
    if (cleaned.startsWith("PATH=") && hasRelativePathEntry(cleaned.slice("PATH=".length))) {
      return true;
    }
    return isPosixRelativePathOperand(cleaned);
  };
  if (platform === "darwin") {
    const rawTokens = trimmed.split(/[ \t]+/);
    const first = rawTokens[0]!;
    if (first === "-S") {
      if (rawTokens.length < 2) return false;
      const splitOperand = parseEnvSplitString(rawTokens[1]!);
      if (splitOperand === undefined) {
        return rawTokens.slice(1).some(fallbackTokenIsCwdRelative);
      }
      return hasCwdRelativeEnvOperand([...splitOperand, ...rawTokens.slice(2)]);
    }
    if (first.startsWith("-") && first.length > 2 && first.includes("S")) {
      const sIndex = first.indexOf("S");
      const beforeS = first.slice(0, sIndex);
      const afterS = first.slice(sIndex + 1);
      const splitOperand = parseEnvSplitString(afterS);
      const prefix = beforeS.length > 1 ? [beforeS] : [];
      if (splitOperand === undefined) {
        return [afterS, ...rawTokens.slice(1)].some(fallbackTokenIsCwdRelative);
      }
      return hasCwdRelativeEnvOperand([...prefix, ...splitOperand, ...rawTokens.slice(1)]);
    }
    return hasCwdRelativeEnvOperand(rawTokens);
  }
  // Linux passes the entire trimmed remainder as one argv[1] to `env`, unless `-S` / `--split-string` splits it.
  // Use a non-greedy short-option prefix before `S` so `-SdirS/tool` keeps `dirS/tool` as the payload.
  const longSplitMatch = /^--split-string(?:[ \t]+|=)(.+)$/.exec(trimmed);
  const shortSplitMatch =
    longSplitMatch === null ? /^(-[a-zA-Z0-9]*?S)(?:[ \t]+(.+)|(.+))$/.exec(trimmed) : null;
  if (longSplitMatch !== null || shortSplitMatch !== null) {
    const flagPart = longSplitMatch !== null ? "--split-string" : shortSplitMatch![1]!;
    const payload =
      longSplitMatch !== null ? longSplitMatch[1]! : (shortSplitMatch![2] ?? shortSplitMatch![3]!);
    const prefix =
      flagPart.startsWith("-") && !flagPart.startsWith("--") && flagPart.length > 2
        ? [flagPart.slice(0, -1)]
        : [];
    const splitTokens = parseEnvSplitString(payload);
    if (splitTokens === undefined) {
      return payload.split(/[ \t]+/).some(fallbackTokenIsCwdRelative);
    }
    return hasCwdRelativeEnvOperand([...prefix, ...splitTokens]);
  }
  return hasCwdRelativeEnvOperand([trimmed]);
}

function inspectPosixEnvNodeShebangArgs(
  rest: string,
  platform: NodeJS.Platform,
): PosixEnvNodeShebangInspection {
  const unsupportedReason = "Unsupported POSIX env launcher shebang cannot be safely host-pinned.";
  const unsupported = (cwdRelative?: boolean): PosixEnvNodeShebangInspection =>
    cwdRelative === true
      ? {
          kind: "unsupported-env",
          reason:
            "POSIX env launcher invokes a cwd-relative command and cannot be safely host-pinned.",
          cwdRelative: true,
        }
      : { kind: "unsupported-env", reason: unsupportedReason };
  if (/[\r\v\f\0]/.test(rest)) {
    return unsupported(isEnvShebangCwdRelative(rest.replace(/[\r\v\f\0]/g, " "), platform));
  }
  const trimmed = rest.replace(/^[ \t]+|[ \t]+$/g, "");
  if (trimmed.length === 0) {
    return unsupported();
  }
  const cwdRelative = isEnvShebangCwdRelative(trimmed, platform);
  if (platform === "darwin") {
    const rawTokens = trimmed.split(/[ \t]+/);
    const first = rawTokens[0]!;
    if (first === "node") {
      return { kind: "node", args: rawTokens.slice(1) };
    }
    if (first === "-S") {
      if (rawTokens.length < 2) {
        return unsupported(cwdRelative);
      }
      const splitOperand = parseEnvSplitString(rawTokens[1]!);
      if (splitOperand === undefined) {
        return unsupported(cwdRelative);
      }
      const combined = [...splitOperand, ...rawTokens.slice(2)];
      return combined[0] === "node"
        ? { kind: "node", args: combined.slice(1) }
        : unsupported(cwdRelative);
    }
    if (first.startsWith("-S") && first.length > 2) {
      const splitOperand = parseEnvSplitString(first.slice(2));
      if (splitOperand === undefined) {
        return unsupported(cwdRelative);
      }
      const combined = [...splitOperand, ...rawTokens.slice(1)];
      return combined[0] === "node"
        ? { kind: "node", args: combined.slice(1) }
        : unsupported(cwdRelative);
    }
    return unsupported(cwdRelative);
  }
  if (trimmed === "node") return { kind: "node", args: [] };
  const splitMatch = /^-S(?:[ \t]+(.+)|(.+))$/.exec(trimmed);
  if (splitMatch === null) {
    return unsupported(cwdRelative);
  }
  const tokens = parseEnvSplitString(splitMatch[1] ?? splitMatch[2]!);
  if (tokens === undefined || tokens[0] !== "node") {
    return unsupported(cwdRelative);
  }
  return { kind: "node", args: tokens.slice(1) };
}

/**
 * Inspects an executable POSIX file to detect `#!/usr/bin/env node` (or `#!/usr/bin/env -S node ...`)
 * launcher scripts and unsupported `env` launchers (such as Linux kernel-truncated shebangs,
 * grouped short options, or env flags/expansions) that would resolve an interpreter through the
 * child workspace `PATH` if spawned directly.
 */
export async function inspectPosixEnvNodeShebang(
  filePath: string,
  platform: NodeJS.Platform,
): Promise<PosixEnvNodeShebangInspection> {
  if (platform === "win32") return { kind: "none" };
  try {
    const stat = await NodeFS.promises.stat(filePath);
    if (!stat.isFile()) return { kind: "none" };
    await NodeFS.promises.access(filePath, NodeFS.constants.X_OK);
  } catch {
    return { kind: "none" };
  }
  let handle: NodeFS.promises.FileHandle | undefined;
  try {
    handle = await NodeFS.promises.open(filePath, "r");
    // XNU (`bsd/kern/kern_exec.c`) scans up to IMG_SHSIZE (512 bytes) in a single pass stopping at
    // `\n` or `#` (not NUL) and returns ENOEXEC if neither appears (even for shorter files).
    // Linux (`fs/binfmt_script.c`) uses BINPRM_BUF_SIZE (256 bytes): it writes NUL at byte 255 and
    // still executes the interpreter with the truncated argument.
    const maxShebangBytes = platform === "darwin" ? 512 : 256;
    const buffer = Buffer.alloc(maxShebangBytes);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead < 2 || buffer[0] !== 0x23 || buffer[1] !== 0x21) {
      return { kind: "none" };
    }
    let terminatorByte = -1;
    for (let i = 2; i < bytesRead; i += 1) {
      const byte = buffer[i]!;
      if (platform === "darwin" ? byte === 0x0a || byte === 0x23 : byte === 0x0a || byte === 0x00) {
        terminatorByte = i;
        break;
      }
    }
    let rawLine: Buffer;
    let truncated = false;
    if (terminatorByte !== -1) {
      rawLine = buffer.subarray(0, terminatorByte);
    } else if (platform === "darwin") {
      // XNU returns ENOEXEC whenever neither `\n` nor `#` appears within IMG_SHSIZE, including
      // files shorter than 512 bytes.
      return { kind: "none" };
    } else if (bytesRead >= maxShebangBytes) {
      // Linux `fs/binfmt_script.c` NUL-terminates at index 255 and executes the truncated line.
      rawLine = buffer.subarray(0, maxShebangBytes - 1);
      truncated = true;
    } else {
      rawLine = buffer.subarray(0, bytesRead);
    }
    const firstLine = rawLine.toString("utf8");
    // Linux and XNU delimit the interpreter path on ASCII space/tab only (never Unicode whitespace).
    const match = /^#![ \t]*([^ \t\r\v\f\0]+)(?:([ \t]+)([\s\S]*)|([\r\v\f\0][\s\S]*))?$/.exec(
      firstLine,
    );
    if (match === null) {
      return { kind: "none" };
    }
    const interpreter = match[1]!;
    if (!interpreter.startsWith("/")) {
      return {
        kind: "unsupported-env",
        reason: `POSIX launcher uses cwd-relative interpreter "${interpreter}" and cannot be safely host-pinned.`,
        cwdRelative: true,
      };
    }
    const interpreterBase = NodePath.posix.basename(interpreter);
    if (POSIX_SHELL_INTERPRETERS.has(interpreterBase)) {
      if (!truncated && match[4] === undefined && (match[3] ?? "").trim().length === 0) {
        const shimBuf = Buffer.alloc(4096);
        const { bytesRead: shimBytes } = await handle.read(shimBuf, 0, shimBuf.length, 0);
        if (shimBytes < shimBuf.length) {
          const shimText = shimBuf.subarray(0, shimBytes).toString("utf8");
          const shimMatch = POSIX_SH_EXEC_NODE_SHIM.exec(shimText);
          if (shimMatch !== null) {
            const relScript = shimMatch[1];
            const absScript = shimMatch[2];
            // S312: Preserve POSIX `$(dirname "$0")/...` literally without lexical `..` collapse
            // so symlink parents resolve through the kernel identically to the original shell shim.
            const rawDir = NodePath.posix.dirname(filePath);
            const scriptPath = absScript ?? `${rawDir === "/" ? "" : rawDir}/${relScript!}`;
            return { kind: "node", args: [], scriptPath };
          }
        }
      }
      return {
        kind: "unsupported-env",
        reason: `POSIX shell wrapper ("${interpreter}") cannot be safely host-pinned under a workspace environment.`,
      };
    }
    if (interpreterBase !== "env") {
      return { kind: "none" };
    }
    const envRest = match[3] ?? "";
    const envCwdRelative = isEnvShebangCwdRelative(
      match[4] !== undefined ? `${envRest}${match[4]}`.replace(/[\r\v\f\0]/g, " ") : envRest,
      platform,
    );
    if (interpreter !== "/usr/bin/env" && interpreter !== "/bin/env") {
      return {
        kind: "unsupported-env",
        reason: `POSIX env launcher uses unverified interpreter "${interpreter}" and cannot be safely host-pinned.`,
        ...(envCwdRelative ? { cwdRelative: true } : {}),
      };
    }
    if (HostProcess.Platform.defaultValue() !== "win32") {
      try {
        await NodeFS.promises.access(interpreter, NodeFS.constants.X_OK);
      } catch {
        return {
          kind: "unsupported-env",
          reason: `POSIX env launcher interpreter "${interpreter}" is not executable on this host.`,
          ...(envCwdRelative ? { cwdRelative: true } : {}),
        };
      }
    }
    if (truncated) {
      return {
        kind: "unsupported-env",
        reason:
          "POSIX env launcher shebang exceeds the 256-byte Linux kernel buffer and cannot be safely host-pinned.",
        ...(envCwdRelative ? { cwdRelative: true } : {}),
      };
    }
    if (match[4] !== undefined) {
      return {
        kind: "unsupported-env",
        reason: "Unsupported POSIX env launcher shebang cannot be safely host-pinned.",
        ...(envCwdRelative ? { cwdRelative: true } : {}),
      };
    }
    return inspectPosixEnvNodeShebangArgs(envRest, platform);
  } catch {
    // Existing executable regular file could not be read (e.g. mode 0111); fail closed rather than
    // assuming it is not a `#!/.../env` launcher.
    return {
      kind: "unsupported-env",
      reason: "Executable file could not be read to verify whether it is a POSIX env launcher.",
    };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Detects executable POSIX `#!/usr/bin/env node` (or `#!/usr/bin/env -S node ...`) launcher scripts
 * (such as npm CLI shims), which would otherwise resolve `node` through the child workspace `PATH`
 * even when the launcher path itself is absolute.
 */
export async function readPosixEnvNodeShebangArgs(
  filePath: string,
  platform: NodeJS.Platform,
): Promise<ReadonlyArray<string> | undefined> {
  const inspection = await inspectPosixEnvNodeShebang(filePath, platform);
  return inspection.kind === "node" ? inspection.args : undefined;
}

const NPM_CMD_SHIM_SCRIPT = '([^"\\r\\n%]+\\.(?:[cm]?js))';
const NPM_CMD_SHIM_PATHEXT =
  'set[ \\t]+(?:"pathext=%pathext:;\\.js;=;%"|pathext=%pathext:;\\.js;=;%)';
// In an unquoted `set PATHEXT=%PATHEXT:;.JS;=;% &` command, cmd.exe includes the whitespace
// before `&` in the assigned value; capture it so rewrites preserve the exact child PATHEXT.
const NPM_CMD_SHIM_INLINE_PATHEXT =
  '(?:(@?set[ \\t]+(?:"pathext=%pathext:;\\.js;=;%"|pathext=%pathext:;\\.js;=;%([ \\t]*)))[ \\t]*&[ \\t]*)?';
const NPM_CMD_SHIM_IF_PROG_BLOCK = [
  '@?if[ \\t]+exist[ \\t]+"%dp0%\\\\?node\\.exe"[ \\t]*\\(\\n',
  '@?set[ \\t]+(?:"_prog=%dp0%\\\\?node\\.exe"|_prog=%dp0%\\\\?node\\.exe)\\n',
  "\\)[ \\t]*else[ \\t]*\\(\\n",
  '@?set[ \\t]+(?:"_prog=(node(?:\\.exe)?)"|_prog=(node(?:\\.exe)?))\\n',
  `(?:(@?${NPM_CMD_SHIM_PATHEXT})\\n)?`,
  "\\)\\n",
].join("");

const NPM_CMD_SHIM_V4_TEMPLATE = new RegExp(
  [
    "^(?:@?echo[ \\t]+off\\n)?",
    "@?goto[ \\t]+start\\n",
    ":find_dp0\\n",
    '@?set[ \\t]+(?:"dp0=%~dp0"|dp0=%~dp0)\\n',
    "@?exit[ \\t]+\\/b(?:[ \\t]+0)?\\n",
    ":start\\n",
    "@?setlocal\\n",
    "@?call[ \\t]+:find_dp0\\n",
    NPM_CMD_SHIM_IF_PROG_BLOCK,
    "@?endlocal[ \\t]*&[ \\t]*goto[ \\t]+#_undefined_#[ \\t]+2>nul[ \\t]*\\|\\|[ \\t]*title[ \\t]+%comspec%[ \\t]*&[ \\t]*",
    NPM_CMD_SHIM_INLINE_PATHEXT,
    `@?"%_prog%"[ \\t]+"%dp0%\\\\?${NPM_CMD_SHIM_SCRIPT}"[ \\t]+%\\*$`,
  ].join(""),
  "i",
);

const NPM_CMD_SHIM_V3_TEMPLATE = new RegExp(
  [
    "^(?:@?echo[ \\t]+off\\n)?",
    "@?setlocal\\n",
    "@?call[ \\t]+:find_dp0\\n",
    NPM_CMD_SHIM_IF_PROG_BLOCK,
    `@?"%_prog%"[ \\t]+"%dp0%\\\\?${NPM_CMD_SHIM_SCRIPT}"[ \\t]+%\\*\\n`,
    "@?endlocal\\n",
    "@?exit[ \\t]+\\/b[ \\t]+%errorlevel%\\n",
    ":find_dp0\\n",
    '@?set[ \\t]+(?:"dp0=%~dp0"|dp0=%~dp0)\\n',
    "@?exit[ \\t]+\\/b(?:[ \\t]+0)?$",
  ].join(""),
  "i",
);

const NPM_CMD_SHIM_V2_TEMPLATE = new RegExp(
  [
    "^(?:@?echo[ \\t]+off\\n)?",
    '@?if[ \\t]+exist[ \\t]+"%~dp0\\\\?node\\.exe"[ \\t]*\\(\\n',
    `@?"%~dp0\\\\?node\\.exe"[ \\t]+"%~dp0\\\\?${NPM_CMD_SHIM_SCRIPT}"[ \\t]+%\\*\\n`,
    "\\)[ \\t]*else[ \\t]*\\(\\n",
    "(?:@?setlocal\\n)?",
    `(?:(@?${NPM_CMD_SHIM_PATHEXT})\\n)?`,
    `@?(?:"(node(?:\\.exe)?)"|(node(?:\\.exe)?))[ \\t]+"%~dp0\\\\?${NPM_CMD_SHIM_SCRIPT}"[ \\t]+%\\*\\n`,
    "\\)$",
  ].join(""),
  "i",
);

const NPM_CMD_SHIM_DIRECT_TEMPLATE = new RegExp(
  `^(?:@?echo[ \\t]+off\\n)?@?(?:"(node(?:\\.exe)?)"|(node(?:\\.exe)?))[ \\t]+"%~dp0\\\\?${NPM_CMD_SHIM_SCRIPT}"[ \\t]+%\\*$`,
  "i",
);

function normalizeShimNodeExecutable(raw: string): "node" | "node.exe" {
  return raw.toLowerCase() === "node.exe" ? "node.exe" : "node";
}

export function applyWindowsPathExtTransform(
  env: NodeJS.ProcessEnv,
  trailingWhitespace: string,
): NodeJS.ProcessEnv {
  const existingKey =
    env.PATHEXT !== undefined
      ? "PATHEXT"
      : Object.keys(env).find((key) => key.toUpperCase() === "PATHEXT" && env[key] !== undefined);
  if (existingKey === undefined) return env;
  const existingValue = env[existingKey]!;
  const updated = `${existingValue.replace(/;\.js;/gi, ";")}${trailingWhitespace}`;
  if (updated === existingValue) return env;
  return { ...env, [existingKey]: updated };
}

/**
 * Resolves a JS runtime interpreter (`node`, `bun`, `deno`) against `lookupEnv` for native
 * no-shell execution. On Windows, filters `PATHEXT` to native binaries (`.EXE`/`.COM`) so an
 * earlier `node.cmd`/`node.bat` shim on PATH never shadows `node.exe` or breaks no-shell spawn (S294).
 */
export async function resolveNativeHostInterpreter(
  candidate: string,
  platform: NodeJS.Platform,
  lookupEnv: Readonly<Record<string, string | undefined>>,
  resolveExecutable: (
    command: string,
    platform: NodeJS.Platform,
    env: Readonly<Record<string, string | undefined>>,
  ) => string | undefined | Promise<string | undefined>,
): Promise<string | undefined> {
  let effectiveLookupEnv = lookupEnv;
  if (platform === "win32") {
    const filtered: Record<string, string | undefined> = {};
    let rawPathExt: string | undefined;
    for (const [key, value] of Object.entries(lookupEnv)) {
      if (key.toUpperCase() === "PATHEXT") {
        if (rawPathExt === undefined && typeof value === "string") rawPathExt = value;
        continue;
      }
      filtered[key] = value;
    }
    const nativeExts = (rawPathExt ?? ".COM;.EXE;.BAT;.CMD")
      .split(";")
      .map((entry) => entry.trim())
      .filter((entry) => {
        const upper = entry.toUpperCase();
        return upper === ".EXE" || upper === ".COM";
      });
    filtered.PATHEXT = nativeExts.length > 0 ? nativeExts.join(";") : ".EXE;.COM";
    effectiveLookupEnv = filtered;
  }
  const resolved = await resolveExecutable(candidate, platform, effectiveLookupEnv);
  if (resolved === undefined) return undefined;
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(resolved)) {
    return undefined;
  }
  const anchored = anchorResolvedExecutablePath(resolved, platform);
  // S379: On POSIX, verify the resolved interpreter itself is not an env/shell/cwd-relative shim
  // that would perform a second PATH or cwd lookup under the untrusted child environment.
  if (platform !== "win32") {
    const shebang = await inspectPosixEnvNodeShebang(anchored, platform);
    if (shebang.kind !== "none") {
      return undefined;
    }
  }
  return anchored;
}

export interface ParsedWindowsNpmNodeShim {
  readonly bundledNode?: string;
  readonly scriptPath: string;
  readonly nodeExecutable: "node" | "node.exe";
  readonly stripJsFromPathExt: boolean;
  readonly pathExtTrailingWhitespace: string;
}

/**
 * Detects pure, side-effect-free Windows npm Node `.cmd` shims (`"%_prog%" "%dp0%\...\cli.js" %*`),
 * which would otherwise look up `node` in the child workspace `PATH` when executed through `cmd.exe`.
 * Recognizes only complete, ordered upstream `cmd-shim` templates (v2, v3.0.3, v4–v9) and minimal
 * direct `node "%~dp0\..." %*` wrappers without stripping trailing whitespace on batch lines.
 */
export async function readWindowsNpmNodeShim(
  shimPath: string,
  isFile: (filePath: string) => Promise<boolean> = async (filePath) => {
    try {
      return (await NodeFS.promises.stat(filePath)).isFile();
    } catch {
      return false;
    }
  },
): Promise<ParsedWindowsNpmNodeShim | undefined> {
  if (NodePath.win32.extname(shimPath).toLowerCase() !== ".cmd") return undefined;
  let content: string;
  try {
    content = await NodeFS.promises.readFile(shimPath, "utf8");
  } catch {
    return undefined;
  }
  const normalized = content
    .split(/\r?\n/)
    .map((line) => line.replace(/^[ \t]+/, ""))
    .filter((line) => line.length > 0)
    .join("\n");
  if (normalized.length === 0) return undefined;

  let relativeScript: string | undefined;
  let checksSiblingNode = false;
  let nodeExecutable: "node" | "node.exe" = "node";
  let stripJsWhenBundled = false;
  let stripJsWhenFallback = false;
  let pathExtTrailingWhitespace = "";

  const v4Match = NPM_CMD_SHIM_V4_TEMPLATE.exec(normalized);
  if (v4Match !== null) {
    nodeExecutable = normalizeShimNodeExecutable((v4Match[1] ?? v4Match[2])!);
    const hasInlinePathExt = v4Match[4] !== undefined;
    pathExtTrailingWhitespace = v4Match[5] ?? "";
    relativeScript = v4Match[6]!;
    checksSiblingNode = true;
    stripJsWhenBundled = hasInlinePathExt;
    stripJsWhenFallback = hasInlinePathExt;
  } else {
    const v3Match = NPM_CMD_SHIM_V3_TEMPLATE.exec(normalized);
    if (v3Match !== null) {
      nodeExecutable = normalizeShimNodeExecutable((v3Match[1] ?? v3Match[2])!);
      const hasElsePathExt = v3Match[3] !== undefined;
      relativeScript = v3Match[4]!;
      checksSiblingNode = true;
      stripJsWhenBundled = false;
      stripJsWhenFallback = hasElsePathExt;
    } else {
      const v2Match = NPM_CMD_SHIM_V2_TEMPLATE.exec(normalized);
      if (v2Match !== null && v2Match[1] === v2Match[5]) {
        const hasElsePathExt = v2Match[2] !== undefined;
        nodeExecutable = normalizeShimNodeExecutable((v2Match[3] ?? v2Match[4])!);
        relativeScript = v2Match[1]!;
        checksSiblingNode = true;
        stripJsWhenBundled = false;
        stripJsWhenFallback = hasElsePathExt;
      } else {
        const directMatch = NPM_CMD_SHIM_DIRECT_TEMPLATE.exec(normalized);
        if (directMatch !== null) {
          nodeExecutable = normalizeShimNodeExecutable((directMatch[1] ?? directMatch[2])!);
          relativeScript = directMatch[3]!;
          checksSiblingNode = false;
        }
      }
    }
  }
  if (relativeScript === undefined) return undefined;
  const shimDir = NodePath.win32.dirname(shimPath);
  const scriptPath = NodePath.win32.join(shimDir, relativeScript);
  if (checksSiblingNode) {
    const bundledNodeCandidate = NodePath.win32.join(shimDir, "node.exe");
    if (await isFile(bundledNodeCandidate)) {
      return {
        bundledNode: bundledNodeCandidate,
        scriptPath,
        nodeExecutable,
        stripJsFromPathExt: stripJsWhenBundled,
        pathExtTrailingWhitespace: stripJsWhenBundled ? pathExtTrailingWhitespace : "",
      };
    }
  }
  return {
    scriptPath,
    nodeExecutable,
    stripJsFromPathExt: stripJsWhenFallback,
    pathExtTrailingWhitespace: stripJsWhenFallback ? pathExtTrailingWhitespace : "",
  };
}

async function resolveSpawnExecutableWithNode(
  command: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const path = platform === "win32" ? NodePath.win32 : NodePath.posix;
  const windowsPathExtensions = platform === "win32" ? resolveWindowsPathExtensions(env) : [];
  const candidates = resolveCommandCandidates(
    command,
    platform,
    windowsPathExtensions,
    path.extname,
  );
  const isExecutable = async (candidate: string) => {
    try {
      if (!(await NodeFS.promises.stat(candidate)).isFile()) return false;
      if (platform === "win32") {
        const upper = path.extname(candidate).toUpperCase();
        return upper === ".EXE" || windowsPathExtensions.includes(upper);
      }
      await NodeFS.promises.access(candidate, NodeFS.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  if (isExplicitCommandPath(command, platform)) {
    const prefix = platform === "win32" ? explicitPathPrefix(command) : undefined;
    let listing: Promise<ResolverPathDirectoryListing | undefined> | undefined;
    for (const [index, candidate] of candidates.entries()) {
      if (await isExecutable(candidate)) return candidate;
      if (prefix === undefined || !endsSpellingGroup(candidates, index)) continue;
      listing ??= listResolverPathDirectory(path.dirname(command), path.isAbsolute);
      const casedNames = (await listing)?.casedNames;
      for (const listed of listedExplicitSpellings(prefix, candidates, index, casedNames)) {
        if (await isExecutable(listed)) return listed;
      }
    }
    return undefined;
  }

  const rawPath = readEnvPath(env, platform);
  if (rawPath === undefined) {
    return undefined;
  }
  for (const pathEntry of rawPath.split(pathDelimiterForPlatform(platform))) {
    // On POSIX, an explicit empty PATH ("") or any empty PATH component is the current directory.
    const emptyComponent = pathEntry === "" && platform !== "win32";
    const normalizedPathEntry = emptyComponent ? "." : normalizePathEntry(pathEntry, platform);
    if (normalizedPathEntry.length === 0) continue;
    const listing =
      platform === "win32"
        ? await listResolverPathDirectory(normalizedPathEntry, path.isAbsolute)
        : undefined;
    for (const candidate of candidateProbeOrder(candidates, listing?.casedNames)) {
      if (isAbsentFromListing(listing?.names, candidate)) continue;
      const candidatePath = joinRawPathEntry(normalizedPathEntry, candidate, platform, path);
      // Anchored before the probe: callers may launch it from another cwd or through a wrapper,
      // and the cwd can change while the probe waits.
      let probePath = candidatePath;
      if (emptyComponent) {
        try {
          probePath = joinRawPathEntry(process.cwd(), candidate, platform, path);
        } catch {
          continue;
        }
      }
      if (await isExecutable(probePath)) {
        const cased = listedCandidateName(listing?.casedNames, candidate);
        return cased === candidate
          ? probePath
          : joinRawPathEntry(normalizedPathEntry, cased, platform, path);
      }
    }
  }
  return undefined;
}

export const SpawnExecutableResolution = Context.Reference<SpawnExecutableResolver>(
  "@t3tools/shared/shell/SpawnExecutableResolution",
  {
    defaultValue: () => resolveSpawnExecutableWithNode,
  },
);

export interface WindowsEnvironmentProbeOptions {
  readonly loadProfile?: boolean;
}

function trimNonEmpty(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function readUserLoginShell(): string | undefined {
  try {
    return trimNonEmpty(NodeOS.userInfo().shell);
  } catch {
    return undefined;
  }
}

export function listLoginShellCandidates(
  platform: NodeJS.Platform,
  shell: string | undefined,
  userShell = readUserLoginShell(),
): ReadonlyArray<string> {
  const fallbackShell =
    platform === "darwin" ? "/bin/zsh" : platform === "linux" ? "/bin/bash" : undefined;
  const seen = new Set<string>();
  const candidates: string[] = [];

  for (const candidate of [trimNonEmpty(shell), trimNonEmpty(userShell), fallbackShell]) {
    if (!candidate || seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    candidates.push(candidate);
  }

  return candidates;
}

export function readPathFromLaunchctl(
  execFile: ExecFileSyncLike = NodeChildProcess.execFileSync,
): string | undefined {
  try {
    return trimNonEmpty(
      execFile("/bin/launchctl", ["getenv", "PATH"], {
        encoding: "utf8",
        timeout: 2000,
      }),
    );
  } catch {
    return undefined;
  }
}

export function mergePathEntries(
  preferredPath: string | undefined,
  inheritedPath: string | undefined,
  platform: NodeJS.Platform,
): string | undefined {
  const delimiter = platform === "win32" ? ";" : ":";
  const merged: string[] = [];
  const seen = new Set<string>();

  for (const pathValue of [preferredPath, inheritedPath]) {
    if (!pathValue) continue;
    for (const entry of pathValue.split(delimiter)) {
      const trimmedEntry = trimPathEntry(entry, platform);
      if (!trimmedEntry || seen.has(trimmedEntry)) {
        continue;
      }
      seen.add(trimmedEntry);
      merged.push(trimmedEntry);
    }
  }

  return merged.length > 0 ? merged.join(delimiter) : undefined;
}

function isDirectory(dirPath: string): boolean {
  try {
    return NodeFS.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

// Last resort when no PATH probe answers: a slow profile trips the login-shell
// timeout, and `launchctl getenv PATH` is unset on recent macOS, which leaves a
// Finder launch on the bare `/usr/bin:/bin:/usr/sbin:/sbin` PATH. Callers append
// these after the inherited PATH so a caller-chosen nvm/mise/fnm binary still wins.
export function listExistingPosixCliDirs(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): ReadonlyArray<string> {
  const home = trimNonEmpty(env.HOME);
  return [
    platform === "darwin" ? "/opt/homebrew/bin" : "/home/linuxbrew/.linuxbrew/bin",
    "/usr/local/bin",
    ...(home ? [`${home}/.local/bin`] : []),
  ].filter(isDirectory);
}

function envCaptureStart(name: string): string {
  return `__T3CODE_ENV_${name}_START__`;
}

function envCaptureEnd(name: string): string {
  return `__T3CODE_ENV_${name}_END__`;
}

const DEBUG_TRAP_SHELLS = new Set(["bash", "zsh", "sh", "ksh", "ksh93"]);
const POSIX_CAPTURE_SYNTAX = { assignment: "__T3CODE_PRINTENV=$(", orElse: " || " };
const PRINTENV_CAPTURE_SYNTAX = new Map(
  [...DEBUG_TRAP_SHELLS, "dash", "ash"].map((shell) => [shell, POSIX_CAPTURE_SYNTAX] as const),
).set("fish", { assignment: "set -l __T3CODE_PRINTENV (", orElse: "; or " });
// Network PATH entries must be probed inside the shell's deadline, away from the desktop thread.
const PRINTENV_LOOKUP_COMMAND = `/bin/sh -c 'command -v printenv || { [ -n "$1" ] && PATH="$1" command -v printenv; } || printf %s /usr/bin/printenv' t3`;

export function buildEnvironmentCaptureCommand(
  shell: string,
  names: ReadonlyArray<string>,
): string {
  const executableName = NodePath.basename(shell).toLowerCase();
  const isNushell = executableName.startsWith("nu");
  const syntax = PRINTENV_CAPTURE_SYNTAX.get(executableName);
  const supportsFallback = syntax !== undefined;
  const inheritedPath = resolvePathEnvironmentVariable(process.env)
    .split(POSIX_PATH_DELIMITER)
    .filter(Boolean)
    .map((entry) => NodePath.posix.resolve(entry))
    .join(POSIX_PATH_DELIMITER);
  const escapedPath =
    executableName === "fish"
      ? inheritedPath.replaceAll("\\", "\\\\").replaceAll("'", "\\'")
      : inheritedPath.replaceAll("'", "'\\''");
  const lookupPrintenv = `${PRINTENV_LOOKUP_COMMAND} '${escapedPath}'`;
  const { assignment, orElse } = syntax ?? POSIX_CAPTURE_SYNTAX;
  const resolvePrintenv = `${assignment}${lookupPrintenv}); `;

  const capture = names
    .map((name) => {
      if (!SHELL_ENV_NAME_PATTERN.test(name)) {
        throw new Error(`Unsupported environment variable name: ${name}`);
      }

      if (isNushell) {
        // Without a configured conversion, Nu expands home paths only in a list PATH.
        const defaultValue =
          name === "PATH"
            ? "if ($env.PATH? | describe | str starts-with 'list') { " +
              "$env.PATH | each {|p| if ($p | str starts-with '~') { " +
              "$p | path expand --no-symlink } else { $p } } | str join (char esep) " +
              "} else { $env.PATH? | default '' }"
            : `$env.${name}? | default ''`;
        const value =
          `if $env.${name}? == null { '' } else if ` +
          `$env.ENV_CONVERSIONS?.${name}?.to_string? != null { ` +
          `$env.${name} | do $env.ENV_CONVERSIONS.${name}.to_string $env.${name} ` +
          `} else { ${defaultValue} }`;
        return [
          `print '${envCaptureStart(name)}'`,
          `print (${value})`,
          `print '${envCaptureEnd(name)}'`,
        ].join("; ");
      }

      return [
        `printf '%s\\n' '${envCaptureStart(name)}'`,
        supportsFallback
          ? `printenv ${name}${orElse}"$__T3CODE_PRINTENV" ${name}${orElse}true`
          : `printenv ${name} || true`,
        `printf '%s\\n' '${envCaptureEnd(name)}'`,
      ].join("; ");
    })
    .join("; ");

  // A DEBUG trap that echoes each command (e.g. into the terminal title) would print the markers.
  // OpenBSD ksh (also its /bin/sh) exits on `trap - DEBUG`, so try it in a subshell first.
  const command = supportsFallback ? resolvePrintenv + capture : capture;
  return DEBUG_TRAP_SHELLS.has(executableName)
    ? `(trap - DEBUG) 2>/dev/null && trap - DEBUG; ${command}`
    : command;
}

// Process first so profile prepends win; User and Machine add dirs missing from the launch snapshot.
export function windowsEnvironmentValueCommand(name: string): string {
  if (name === "PATH") {
    return (
      "$value = (@(" +
      "[Environment]::GetEnvironmentVariable('PATH','Process')," +
      "[Environment]::GetEnvironmentVariable('PATH','Machine')," +
      "[Environment]::GetEnvironmentVariable('PATH','User')" +
      ") | Where-Object { $_ }) -join ';'"
    );
  }
  // A variable saved after this process started is only in the User or Machine registry scope.
  return (
    "$value = @(" +
    `[Environment]::GetEnvironmentVariable('${name}','Process'),` +
    `[Environment]::GetEnvironmentVariable('${name}','User'),` +
    `[Environment]::GetEnvironmentVariable('${name}','Machine')` +
    ") | Where-Object { $_ } | Select-Object -First 1"
  );
}

function buildWindowsEnvironmentCaptureCommand(names: ReadonlyArray<string>): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    // Redirected PowerShell output uses the console code page, which mangles non-ASCII paths.
    "try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}",
    ...names.flatMap((name) => {
      if (!SHELL_ENV_NAME_PATTERN.test(name)) {
        throw new Error(`Unsupported environment variable name: ${name}`);
      }

      return [
        `Write-Output '${envCaptureStart(name)}'`,
        windowsEnvironmentValueCommand(name),
        "if ($null -ne $value -and $value.Length -gt 0) { Write-Output $value }",
        `Write-Output '${envCaptureEnd(name)}'`,
      ];
    }),
  ].join("; ");
}

function extractEnvironmentValue(output: string, name: string): string | undefined {
  const startMarker = envCaptureStart(name);
  const endMarker = envCaptureEnd(name);
  const startIndex = output.indexOf(startMarker);
  if (startIndex === -1) return undefined;

  const valueStartIndex = startIndex + startMarker.length;
  // The end marker is only a framing line; the same text may appear inside the value.
  const endLine = new RegExp(`\\r?\\n${endMarker}(?=\\r?\\n|$)`, "g");
  endLine.lastIndex = valueStartIndex;
  const endMatch = endLine.exec(output);
  if (endMatch === null) return undefined;

  const value = output.slice(valueStartIndex, endMatch.index).replace(/^\r?\n/, "");

  return value.length > 0 ? value : undefined;
}

/** Reads the values `buildEnvironmentCaptureCommand` printed; unset or empty names are omitted. */
export function extractEnvironmentValues(
  output: string,
  names: ReadonlyArray<string>,
): Partial<Record<string, string>> {
  const environment: Partial<Record<string, string>> = {};
  for (const name of names) {
    const value = extractEnvironmentValue(output, name);
    if (value !== undefined) {
      environment[name] = value;
    }
  }
  return environment;
}

export type ShellEnvironmentReader = (
  shell: string,
  names: ReadonlyArray<string>,
  execFile?: ExecFileSyncLike,
) => Partial<Record<string, string>>;

export const readEnvironmentFromLoginShell: ShellEnvironmentReader = (
  shell,
  names,
  execFile = NodeChildProcess.execFileSync,
) => {
  if (names.length === 0) {
    return {};
  }

  // Interactive startup loads PATH entries; detaching prevents job control on an
  // inherited controlling TTY from stopping the probe while the parent waits.
  const output = execFile(shell, ["-ilc", buildEnvironmentCaptureCommand(shell, names)], {
    encoding: "utf8",
    timeout: 5000,
    killSignal: "SIGKILL",
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });

  return extractEnvironmentValues(output, names);
};

export type WindowsShellEnvironmentReader = (
  names: ReadonlyArray<string>,
  options?: WindowsEnvironmentProbeOptions,
) => Effect.Effect<Partial<Record<string, string>>>;

export const WindowsShellEnvironment = Context.Reference<WindowsShellEnvironmentReader>(
  "@t3tools/shared/shell/WindowsShellEnvironment",
  {
    defaultValue: () => readEnvironmentFromWindowsShell,
  },
);

export const CommandAvailability = Context.Reference<CommandAvailabilityChecker>(
  "@t3tools/shared/shell/CommandAvailability",
  {
    defaultValue: () => isCommandAvailable,
  },
);

const execWindowsEnvironmentProbe = (
  file: string,
  args: ReadonlyArray<string>,
  options: { encoding: "utf8"; timeout: number },
) =>
  Effect.callback<Option.Option<string>>((resume) => {
    let child: NodeChildProcess.ChildProcess;
    try {
      child = NodeChildProcess.execFile(
        file,
        args,
        { ...options, windowsHide: true },
        (error, stdout) => {
          resume(Effect.succeed(error ? Option.none() : Option.some(stdout)));
        },
      );
    } catch {
      resume(Effect.succeedNone);
      return;
    }
    return Effect.sync(() => {
      child.kill();
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    });
  });

export const readEnvironmentFromWindowsShell = Effect.fn("shell.readEnvironmentFromWindowsShell")(
  function* (
    names: ReadonlyArray<string>,
    options: WindowsEnvironmentProbeOptions = {},
    execFile: typeof execWindowsEnvironmentProbe = execWindowsEnvironmentProbe,
  ) {
    if (names.length === 0) return {};

    const command = buildWindowsEnvironmentCaptureCommand(names);
    const args = [
      "-NoLogo",
      ...(options.loadProfile ? ([] as const) : (["-NoProfile"] as const)),
      "-NonInteractive",
      "-Command",
      command,
    ];
    for (const shell of WINDOWS_SHELL_CANDIDATES) {
      const output = yield* execFile(shell, args, {
        encoding: "utf8",
        timeout: WINDOWS_SHELL_PROBE_TIMEOUT_MS,
      }).pipe(Effect.timeoutOption(WINDOWS_SHELL_PROBE_DEADLINE), Effect.map(Option.flatten));
      if (Option.isNone(output)) continue;

      const environment: Partial<Record<string, string>> = {};
      for (const name of names) {
        const value = extractEnvironmentValue(output.value, name);
        if (value !== undefined) environment[name] = value;
      }
      return environment;
    }

    return {};
  },
);

function trimPathEntry(entry: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? entry.trim() : entry;
}

// POSIX PATH entries are literal: whitespace and quotes are part of the directory name.
function normalizePathEntry(entry: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? entry.trim().replace(/^"+|"+$/g, "") : entry;
}

function pathDelimiterForPlatform(platform: NodeJS.Platform): string {
  return platform === "win32" ? WINDOWS_PATH_DELIMITER : POSIX_PATH_DELIMITER;
}

function normalizePathEntryForComparison(entry: string, platform: NodeJS.Platform): string {
  const normalized = normalizePathEntry(entry, platform);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

function sanitizePathEntry(entry: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? entry.replaceAll('"', "") : entry;
}

export function mergePathValues(
  preferredPath: string | undefined,
  inheritedPath: string | undefined,
  platform: NodeJS.Platform,
): string | undefined {
  const delimiter = pathDelimiterForPlatform(platform);
  const merged: string[] = [];
  const seen = new Set<string>();

  for (const rawValue of [preferredPath, inheritedPath]) {
    if (!rawValue) continue;

    for (const entry of rawValue.split(delimiter)) {
      const sanitized = sanitizePathEntry(trimPathEntry(entry, platform), platform);
      if (sanitized.length === 0) continue;

      const normalized = normalizePathEntryForComparison(sanitized, platform);
      if (normalized.length === 0 || seen.has(normalized)) continue;

      seen.add(normalized);
      merged.push(sanitized);
    }
  }

  return merged.length > 0 ? merged.join(delimiter) : undefined;
}

function readEnvPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): string | undefined {
  // POSIX exec only inspects uppercase PATH; case-insensitive lookup applies to Windows only.
  if (platform !== "win32") return env.PATH;
  const matched = Object.keys(env)
    .sort()
    .find((key) => key.toUpperCase() === "PATH" && env[key] !== undefined);
  return matched === undefined ? undefined : env[matched];
}

function resolvePathEnvironmentVariable(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): string {
  return readEnvPath(env, platform) ?? "";
}

function resolveWindowsPathExtensions(env: NodeJS.ProcessEnv): ReadonlyArray<string> {
  const rawValue =
    env.PATHEXT ??
    Object.entries(env).find(
      ([key, value]) => key.toUpperCase() === "PATHEXT" && value !== undefined,
    )?.[1];
  const fallback = [".COM", ".EXE", ".BAT", ".CMD"];
  if (!rawValue) return fallback;

  const parsed: string[] = [];
  for (const entry of rawValue.split(";")) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    parsed.push(trimmed.startsWith(".") ? trimmed.toUpperCase() : `.${trimmed.toUpperCase()}`);
  }
  return parsed.length > 0 ? Array.from(new Set(parsed)) : fallback;
}

function resolveCommandCandidates(
  command: string,
  platform: NodeJS.Platform,
  windowsPathExtensions: ReadonlyArray<string>,
  extname: (path: string) => string,
): ReadonlyArray<string> {
  if (platform !== "win32") return [command];
  const extension = extname(command);
  const normalizedExtension = extension.toUpperCase();

  if (
    extension.length > 0 &&
    (normalizedExtension === ".EXE" || windowsPathExtensions.includes(normalizedExtension))
  ) {
    const commandWithoutExtension = command.slice(0, -extension.length);
    return Array.from(
      new Set([
        command,
        `${commandWithoutExtension}${normalizedExtension}`,
        `${commandWithoutExtension}${normalizedExtension.toLowerCase()}`,
      ]),
    );
  }

  const candidates: string[] = [];
  for (const candidateExtension of windowsPathExtensions) {
    candidates.push(`${command}${candidateExtension}`);
    candidates.push(`${command}${candidateExtension.toLowerCase()}`);
  }
  return Array.from(new Set(candidates));
}

// Explicit paths bypass the cache for new installs; cached misses can otherwise hide binaries for 30 seconds.
const COMMAND_RESOLUTION_CACHE_TTL_NANOS = 30_000_000_000n;
const COMMAND_RESOLUTION_CACHE_MAX_ENTRIES = 512;
const COMMAND_RESOLUTION_CACHE_KEY_SEPARATOR = String.fromCharCode(0);

interface CommandResolutionCacheEntry {
  readonly resolvedPath: string | null;
  readonly expiresAtNanos: bigint;
}

export const CommandResolutionCache = Context.Reference<Map<string, CommandResolutionCacheEntry>>(
  "@t3tools/shared/shell/CommandResolutionCache",
  {
    defaultValue: () => new Map(),
  },
);

interface PathDirectoryListing {
  readonly modified: number | null | undefined;
  /** Lowercased entry names; undefined when the directory cannot be listed. */
  readonly names: ReadonlySet<string> | undefined;
  /** Entry names as the directory spells them; undefined with `names`. */
  readonly casedNames: ReadonlySet<string> | undefined;
  readonly reusable: boolean;
}

const PATH_DIRECTORY_LISTINGS_MAX_ENTRIES = 1024;
// A directory changed within a coarse filesystem's timestamp step (FAT: 2 s) can change again
// without moving its mtime, so its listing serves the lookups waiting on it but is not kept.
const PATH_DIRECTORY_SETTLE_MS = 2_000;
const NO_DIRECTORY_NAMES: ReadonlySet<string> = new Set();

// A listing only speaks for names Windows matches by ASCII case folding. It omits 8.3 aliases
// (`~`), Windows trims a trailing dot or space, and other characters fold differently than in JS.
const LISTED_NAME_PATTERN = /^[\w.+ ()-]*[\w+()-]$/;

function isAbsentFromListing(names: ReadonlySet<string> | undefined, candidate: string): boolean {
  return (
    names !== undefined &&
    LISTED_NAME_PATTERN.test(candidate) &&
    !names.has(candidate.toLowerCase())
  );
}

// A case-folded probe can succeed under a spelling the directory does not hold.
function listedCandidateName(
  casedNames: ReadonlySet<string> | undefined,
  candidate: string,
): string {
  if (!casedNames || casedNames.has(candidate) || !LISTED_NAME_PATTERN.test(candidate)) {
    return candidate;
  }
  for (const entry of casedNames) {
    if (LISTED_NAME_PATTERN.test(entry) && entry.toLowerCase() === candidate.toLowerCase()) {
      return entry;
    }
  }
  return candidate;
}

// A case-sensitive directory holds only its own spelling, such as `code.Cmd`. After the generated
// spellings of a name, also probe the listed ones.
function candidateProbeOrder(
  candidates: ReadonlyArray<string>,
  casedNames: ReadonlySet<string> | undefined,
): ReadonlyArray<string> {
  if (!casedNames) return candidates;
  return candidates.flatMap((candidate, index) => [
    candidate,
    ...listedSpellings(candidates, index, casedNames),
  ]);
}

// The listed spellings of a candidate the generated ones miss, once its last generated one is probed.
function listedSpellings(
  candidates: ReadonlyArray<string>,
  index: number,
  casedNames: ReadonlySet<string>,
): ReadonlyArray<string> {
  const candidate = candidates[index]!;
  const folded = candidate.toLowerCase();
  if (candidates[index + 1]?.toLowerCase() === folded) return [];
  if (!LISTED_NAME_PATTERN.test(candidate)) return [];
  return [...casedNames].filter(
    (entry) =>
      LISTED_NAME_PATTERN.test(entry) &&
      entry.toLowerCase() === folded &&
      !candidates.includes(entry),
  );
}

// An explicit Windows path's candidates share its directory, which may be case-sensitive. The
// directory is listed only once a candidate's generated spellings miss.
function explicitPathPrefix(command: string): string | undefined {
  const name = NodePath.win32.basename(command);
  return name.length > 0 && command.endsWith(name) ? command.slice(0, -name.length) : undefined;
}

function listedExplicitSpellings(
  prefix: string,
  candidates: ReadonlyArray<string>,
  index: number,
  casedNames: ReadonlySet<string> | undefined,
): ReadonlyArray<string> {
  if (!casedNames) return [];
  const names = candidates.map((candidate) => candidate.slice(prefix.length));
  return listedSpellings(names, index, casedNames).map((name) => `${prefix}${name}`);
}

function endsSpellingGroup(candidates: ReadonlyArray<string>, index: number): boolean {
  return candidates[index + 1]?.toLowerCase() !== candidates[index]!.toLowerCase();
}

// The listing must start after the mtime's timestamp step has passed, and a relative entry
// names another directory once the working directory changes.
function isReusableListing(
  directory: string,
  modified: number,
  listedAtMs: number,
  isAbsolute: (path: string) => boolean,
): boolean {
  return isAbsolute(directory) && listedAtMs - modified >= PATH_DIRECTORY_SETTLE_MS;
}

const directoryMtime = (directory: string) =>
  FileSystem.FileSystem.use((fileSystem) => fileSystem.stat(directory)).pipe(
    Effect.map((info) =>
      info.type === "Directory" ? Option.getOrUndefined(info.mtime)?.getTime() : undefined,
    ),
    Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound" ? null : undefined)),
  );

// Timestamp before reading so concurrent additions change the next mtime check; missing listings fall back to direct probes.
const listPathDirectory = Effect.fnUntraced(function* (
  directory: string,
): Effect.fn.Return<PathDirectoryListing, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const modified = yield* directoryMtime(directory);
  if (modified === null) {
    return {
      modified,
      names: NO_DIRECTORY_NAMES,
      casedNames: NO_DIRECTORY_NAMES,
      reusable: path.isAbsolute(directory),
    };
  }
  if (modified === undefined) {
    return { modified, names: undefined, casedNames: undefined, reusable: false };
  }
  const listedAtMs = yield* Clock.currentTimeMillis;
  const entries = yield* FileSystem.FileSystem.use((fileSystem) =>
    fileSystem.readDirectory(directory),
  ).pipe(Effect.orElseSucceed(() => undefined));
  return {
    modified,
    names: entries && new Set(entries.map((entry) => entry.toLowerCase())),
    casedNames: entries && new Set(entries),
    reusable:
      entries !== undefined && isReusableListing(directory, modified, listedAtMs, path.isAbsolute),
  };
});

export const makePathDirectoryListings = Cache.makeWith(listPathDirectory, {
  capacity: PATH_DIRECTORY_LISTINGS_MAX_ENTRIES,
  timeToLive: (exit) =>
    Exit.isSuccess(exit) && exit.value.reusable ? Duration.infinity : Duration.zero,
  requireServicesAt: "lookup",
});

/** Windows PATH directory listings for the process; each use rechecks the directory's mtime. */
export const PathDirectoryListings = Context.Reference(
  "@t3tools/shared/shell/PathDirectoryListings",
  { defaultValue: () => Effect.runSync(makePathDirectoryListings) },
);

interface ResolverPathDirectoryListing {
  readonly names: ReadonlySet<string>;
  readonly casedNames: ReadonlySet<string>;
}

const resolverPathDirectoryListings = new Map<
  string,
  { readonly modified: number; readonly listing: ResolverPathDirectoryListing }
>();

// The spawn resolver's counterpart of `PathDirectoryListings`, under the same rules.
async function listResolverPathDirectory(
  directory: string,
  isAbsolute: (path: string) => boolean,
): Promise<ResolverPathDirectoryListing | undefined> {
  let modified: number;
  try {
    const stats = await NodeFS.promises.stat(directory);
    if (!stats.isDirectory()) return undefined;
    modified = stats.mtimeMs;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { names: NO_DIRECTORY_NAMES, casedNames: NO_DIRECTORY_NAMES }
      : undefined;
  }
  const cached = resolverPathDirectoryListings.get(directory);
  if (cached?.modified === modified) return cached.listing;
  resolverPathDirectoryListings.delete(directory);
  // This resolver runs outside Effect, so it has no Clock to read.
  // @effect-diagnostics-next-line globalDate:off
  const listedAtMs = Date.now();
  let listing: ResolverPathDirectoryListing;
  try {
    const entries = await NodeFS.promises.readdir(directory);
    listing = {
      names: new Set(entries.map((entry) => entry.toLowerCase())),
      casedNames: new Set(entries),
    };
  } catch {
    return undefined;
  }
  if (isReusableListing(directory, modified, listedAtMs, isAbsolute)) {
    if (resolverPathDirectoryListings.size >= PATH_DIRECTORY_LISTINGS_MAX_ENTRIES) {
      const oldest = resolverPathDirectoryListings.keys().next().value;
      if (oldest !== undefined) resolverPathDirectoryListings.delete(oldest);
    }
    resolverPathDirectoryListings.set(directory, { modified, listing });
  }
  return listing;
}

// An injected resolver or locator may answer differently for the same search, so its
// entries are kept apart from every other resolver's.
let spawnResolverCacheIdCount = 0;
const spawnResolverCacheIds = new WeakMap<SpawnExecutableResolver | XcodeGitLocator, number>();
function spawnResolverCacheId(resolver: SpawnExecutableResolver | XcodeGitLocator): number {
  const known = spawnResolverCacheIds.get(resolver);
  if (known !== undefined) return known;
  const id = spawnResolverCacheIdCount++;
  spawnResolverCacheIds.set(resolver, id);
  return id;
}

function cacheCommandResolution(
  cache: Map<string, CommandResolutionCacheEntry>,
  cacheKey: string,
  resolvedPath: string | null,
  nowNanos: bigint,
): void {
  if (cache.size >= COMMAND_RESOLUTION_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(cacheKey, {
    resolvedPath,
    expiresAtNanos: nowNanos + COMMAND_RESOLUTION_CACHE_TTL_NANOS,
  });
}

const isExecutableFile = Effect.fnUntraced(function* (
  filePath: string,
  platform: NodeJS.Platform,
  windowsPathExtensions: ReadonlyArray<string>,
): Effect.fn.Return<boolean, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stat = yield* fileSystem.stat(filePath).pipe(Effect.orElseSucceed(() => null));
  if (stat === null || stat.type !== "File") return false;

  if (platform === "win32") {
    const extension = path.extname(filePath);
    if (extension.length === 0) return false;
    const upper = extension.toUpperCase();
    return upper === ".EXE" || windowsPathExtensions.includes(upper);
  }

  return canExecuteFile(filePath);
});

// Keep case variants: Windows can make PATH directories case-sensitive.
function pathEntriesForPlatform(
  pathValue: string | undefined,
  platform: NodeJS.Platform,
): string[] {
  if (pathValue === undefined) return [];
  const pathEntries: string[] = [];
  const seenPathEntries = new Set<string>();
  for (const entry of pathValue.split(pathDelimiterForPlatform(platform))) {
    // On POSIX, an explicit empty PATH ("") or any empty component is the current directory.
    const pathEntry =
      entry === "" && platform !== "win32" ? "." : normalizePathEntry(entry, platform);
    if (pathEntry.length === 0 || seenPathEntries.has(pathEntry)) continue;

    seenPathEntries.add(pathEntry);
    pathEntries.push(pathEntry);
  }
  return pathEntries;
}

// Relative POSIX PATH entries resolve against the working directory, so caches keyed by them include it.
// null: a relative entry is present but the working directory cannot be read, so nothing is cached.
function pathSearchCwd(
  pathValue: string | undefined,
  platform: NodeJS.Platform,
): string | null | undefined {
  if (platform === "win32") return undefined;
  if (
    pathEntriesForPlatform(pathValue, platform).every((entry) => NodePath.posix.isAbsolute(entry))
  ) {
    return undefined;
  }
  try {
    return process.cwd();
  } catch {
    return null;
  }
}

const currentPathListing = Effect.fnUntraced(function* (
  listings: Effect.Success<typeof makePathDirectoryListings>,
  directory: string,
) {
  const listing = yield* Cache.get(listings, directory);
  if (!listing.names || listing.modified === (yield* directoryMtime(directory))) return listing;
  yield* Cache.invalidate(listings, directory);
  return yield* Cache.get(listings, directory);
});

// Called within the traced command resolvers.
const findOnPath = Effect.fnUntraced(function* (
  pathValue: string,
  commandCandidates: ReadonlyArray<string>,
  platform: NodeJS.Platform,
  windowsPathExtensions: ReadonlyArray<string>,
  isLast: (match: string) => boolean,
  // The caller's snapshot, so a cache key and the search it stores agree on the directory.
  cwd: string | null | undefined,
): Effect.fn.Return<ReadonlyArray<string>, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const pathEntries = pathEntriesForPlatform(pathValue, platform);

  // A match through an empty component is anchored: callers may launch it from another cwd or
  // through a wrapper. A literal "." keeps its relative spelling; the first of the two wins, as
  // in the deduplicated walk.
  const anchorsCwd =
    typeof cwd === "string" &&
    pathValue
      .split(pathDelimiterForPlatform(platform))
      .find((entry) => entry === "" || entry === ".") === "";

  // Only Windows multiplies the candidates per directory; elsewhere a listing saves no probe.
  const listings = platform === "win32" ? yield* PathDirectoryListings : undefined;
  const matches: string[] = [];
  for (const pathEntry of pathEntries) {
    const listing = listings && (yield* currentPathListing(listings, pathEntry));
    for (const candidate of candidateProbeOrder(commandCandidates, listing?.casedNames)) {
      if (isAbsentFromListing(listing?.names, candidate)) continue;
      // Probe what is returned: other relative entries stay relative, since the cached cwd
      // spelling goes stale when the directory is renamed.
      const match =
        anchorsCwd && pathEntry === "."
          ? joinRawPathEntry(cwd, candidate, platform, path)
          : joinRawPathEntry(pathEntry, candidate, platform, path);
      if (yield* isExecutableFile(match, platform, windowsPathExtensions)) {
        const cased = listedCandidateName(listing?.casedNames, candidate);
        const returned =
          cased === candidate
            ? match
            : anchorsCwd && pathEntry === "."
              ? joinRawPathEntry(cwd, cased, platform, path)
              : joinRawPathEntry(pathEntry, cased, platform, path);
        matches.push(returned);
        if (isLast(returned)) return matches;
        break;
      }
    }
  }
  return matches;
});

const resolveCommandPathForPlatform = Effect.fn("shell.resolveCommandPathForPlatform", {
  attributes: routineSpan,
})(function* (
  command: string,
  options: CommandAvailabilityOptions & { readonly platform: NodeJS.Platform },
): Effect.fn.Return<string | null, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const platform = options.platform;
  const env = options.env ?? process.env;
  const windowsPathExtensions = platform === "win32" ? resolveWindowsPathExtensions(env) : [];
  const commandCandidates = resolveCommandCandidates(
    command,
    platform,
    windowsPathExtensions,
    path.extname,
  );

  if (isExplicitCommandPath(command, platform)) {
    const prefix = platform === "win32" ? explicitPathPrefix(command) : undefined;
    let casedNames: ReadonlySet<string> | undefined;
    let listed = false;
    for (const [index, candidate] of commandCandidates.entries()) {
      if (yield* isExecutableFile(candidate, platform, windowsPathExtensions)) {
        return candidate;
      }
      if (prefix === undefined || !endsSpellingGroup(commandCandidates, index)) continue;
      if (!listed) {
        listed = true;
        const listings = yield* PathDirectoryListings;
        casedNames = (yield* currentPathListing(listings, NodePath.win32.dirname(command)))
          .casedNames;
      }
      for (const spelling of listedExplicitSpellings(
        prefix,
        commandCandidates,
        index,
        casedNames,
      )) {
        if (yield* isExecutableFile(spelling, platform, windowsPathExtensions)) return spelling;
      }
    }
    return null;
  }

  const pathValue = readEnvPath(env, platform);
  if (pathValue === undefined || (platform === "win32" && pathValue.length === 0)) {
    return null;
  }

  const cwd = pathSearchCwd(pathValue, platform);
  const cacheKey = [
    platform,
    pathValue,
    windowsPathExtensions.join(";"),
    command,
    ...(cwd === undefined ? [] : [cwd]),
  ].join(COMMAND_RESOLUTION_CACHE_KEY_SEPARATOR);
  const cache = yield* CommandResolutionCache;
  const nowNanos = yield* Clock.monotonicTimeNanos;
  const cached = cwd === null ? undefined : cache.get(cacheKey);
  if (cached !== undefined && cached.expiresAtNanos > nowNanos) {
    return cached.resolvedPath;
  }

  const [resolvedPath = null] = yield* findOnPath(
    pathValue,
    commandCandidates,
    platform,
    windowsPathExtensions,
    () => true,
    cwd,
  );
  if (cwd !== null) cacheCommandResolution(cache, cacheKey, resolvedPath, nowNanos);
  return resolvedPath;
});

export const resolveCommandPath = Effect.fn("shell.resolveCommandPath", {
  attributes: routineSpan,
})(function* (command: string, options: CommandAvailabilityOptions = {}) {
  return yield* resolveCommandPathForPlatform(command, {
    env: options.env ?? (yield* HostProcess.Environment),
    platform: yield* HostProcess.Platform,
  });
});

// Matches for a bare command in PATH order, up to the first one `until` accepts; not cached.
export const resolveCommandPaths = Effect.fn("shell.resolveCommandPaths", {
  attributes: routineSpan,
})(function* (
  command: string,
  options: CommandAvailabilityOptions & { readonly until: (match: string) => boolean },
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const env = options.env ?? (yield* HostProcess.Environment);
  const windowsPathExtensions = platform === "win32" ? resolveWindowsPathExtensions(env) : [];
  const pathValue = readEnvPath(env, platform);
  if (pathValue === undefined) {
    return [];
  }
  return yield* findOnPath(
    pathValue,
    resolveCommandCandidates(command, platform, windowsPathExtensions, path.extname),
    platform,
    windowsPathExtensions,
    options.until,
    pathSearchCwd(pathValue, platform),
  );
});

// Git 2.56 x64 uses ucrt64; ARM64 uses clangarm64; older x64/32-bit builds use mingw64/mingw32.
const GIT_FOR_WINDOWS_BUILDS = ["ucrt64", "clangarm64", "mingw64", "mingw32"] as const;

function isFileSync(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** Bypass the launcher's extra process and kernel-token leak. Retain it when MSYSTEM is set, or git.exe omits hook/helper PATH entries. */
export function preferGitForWindowsBinary(
  executable: string,
  env: NodeJS.ProcessEnv,
  isFile: (filePath: string) => boolean = isFileSync,
): string {
  if (env.MSYSTEM) return executable;
  const path = NodePath.win32;
  if (path.basename(executable).toLowerCase() !== "git.exe") return executable;
  const launcherDirectory = path.dirname(executable);
  const launcherFolder = path.basename(launcherDirectory).toLowerCase();
  if (launcherFolder !== "cmd" && launcherFolder !== "bin") return executable;
  const installRoot = path.dirname(launcherDirectory);
  for (const build of GIT_FOR_WINDOWS_BUILDS) {
    const candidate = path.join(installRoot, build, "bin", "git.exe");
    if (isFile(candidate)) return candidate;
  }
  return executable;
}

/** Git for Windows' bash beside a git.exe from its install, never WSL's System32 bash.exe. */
export function gitForWindowsBash(
  gitExecutable: string,
  isFile: (filePath: string) => boolean = isFileSync,
): string | undefined {
  const path = NodePath.win32;
  if (path.basename(gitExecutable).toLowerCase() !== "git.exe") return undefined;
  // git.exe lives in <root>\cmd, <root>\bin, or <root>\<build>\bin.
  const launcherRoot = path.dirname(path.dirname(gitExecutable));
  return [launcherRoot, path.dirname(launcherRoot)]
    .map((root) => path.join(root, "bin", "bash.exe"))
    .find(isFile);
}

// npm cmd-shim format for native executables.
const NPM_EXECUTABLE_SHIM_PREFIX = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
];
const NPM_EXECUTABLE_SHIM_RUN = /^"%dp0%\\([^"%]+\.exe)" +%\*$/;

function readFileSyncOrUndefined(filePath: string): string | undefined {
  try {
    return NodeFS.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function parseNpmShimExecutableTarget(
  shimPath: string,
  content: string | undefined,
): string | undefined {
  const path = NodePath.win32;
  // Match exactly because preserved SET whitespace can select a different file.
  const lines = content?.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines?.length !== NPM_EXECUTABLE_SHIM_PREFIX.length + 1) return undefined;
  if (NPM_EXECUTABLE_SHIM_PREFIX.some((expected, index) => lines[index] !== expected)) {
    return undefined;
  }
  const target = NPM_EXECUTABLE_SHIM_RUN.exec(lines.at(-1)!)?.[1];
  return target === undefined ? undefined : path.join(path.dirname(shimPath), target);
}

/** Resolve shims that only launch native executables so direct spawning keeps them in libuv's kill-on-close job. */
export function npmShimExecutable(
  shimPath: string,
  readFile: (filePath: string) => string | undefined = readFileSyncOrUndefined,
  isFile: (filePath: string) => boolean = isFileSync,
): string | undefined {
  const path = NodePath.win32;
  if (path.extname(shimPath).toLowerCase() !== ".cmd") return undefined;
  const executable = parseNpmShimExecutableTarget(shimPath, readFile(shimPath));
  return executable !== undefined && isFile(executable) ? executable : undefined;
}

/** Async counterpart to `npmShimExecutable` so Windows launcher preflight never blocks the event loop. */
export async function npmShimExecutableAsync(
  shimPath: string,
  readFile: (filePath: string) => Promise<string | undefined> = async (filePath) => {
    try {
      return await NodeFS.promises.readFile(filePath, "utf8");
    } catch {
      return undefined;
    }
  },
  isFile: (filePath: string) => Promise<boolean> = async (filePath) => {
    try {
      return (await NodeFS.promises.stat(filePath)).isFile();
    } catch {
      return false;
    }
  },
): Promise<string | undefined> {
  const path = NodePath.win32;
  if (path.extname(shimPath).toLowerCase() !== ".cmd") return undefined;
  const executable = parseNpmShimExecutableTarget(shimPath, await readFile(shimPath));
  return executable !== undefined && (await isFile(executable)) ? executable : undefined;
}

export type XcodeGitLocator = (env: NodeJS.ProcessEnv) => string | undefined;

// xcrun honors DEVELOPER_DIR and the `xcode-select` choice, as the shim does.
function locateXcodeGitWithXcrun(env: NodeJS.ProcessEnv): string | undefined {
  try {
    const located = NodeChildProcess.execFileSync("/usr/bin/xcrun", ["--find", "git"], {
      encoding: "utf8",
      env,
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return NodePath.isAbsolute(located) ? located : undefined;
  } catch {
    return undefined;
  }
}

export const XcodeGitLocation = Context.Reference<XcodeGitLocator>(
  "@t3tools/shared/shell/XcodeGitLocation",
  { defaultValue: () => locateXcodeGitWithXcrun },
);

const MACOS_GIT_SHIM = "/usr/bin/git";

/**
 * Skip the xcrun shim's per-spawn lookup only when git resolves to /usr/bin/git.
 * User-selected git on PATH still wins, children keep PATH, and lookup failures use `git`.
 */
const resolveMacosGit = Effect.fnUntraced(function* (
  env: NodeJS.ProcessEnv,
  resolveExecutable: SpawnExecutableResolver,
) {
  const locateXcodeGit = yield* XcodeGitLocation;
  const cache = yield* CommandResolutionCache;
  const pathValue = resolvePathEnvironmentVariable(env);
  const nowNanos = yield* Clock.currentTimeNanos;
  // Read after the clock, so the lookup below starts in the directory the key names.
  const cwd = pathSearchCwd(pathValue, "darwin");
  const cacheKey = [
    "xcode-git",
    String(spawnResolverCacheId(resolveExecutable)),
    String(spawnResolverCacheId(locateXcodeGit)),
    pathValue,
    env.DEVELOPER_DIR ?? "",
    ...(cwd === undefined ? [] : [cwd]),
  ].join(COMMAND_RESOLUTION_CACHE_KEY_SEPARATOR);
  const cached = cwd === null ? undefined : cache.get(cacheKey);
  // An Xcode update or removal deletes the binary; look again instead of failing the spawn.
  if (cached !== undefined && cached.expiresAtNanos > nowNanos) {
    const cachedPath = cached.resolvedPath;
    if (
      cachedPath === null ||
      (yield* Effect.promise(async () => resolveExecutable(cachedPath, "darwin", env))) !==
        undefined
    ) {
      return cachedPath ?? "git";
    }
  }
  const pathGit = yield* Effect.promise(async () => resolveExecutable("git", "darwin", env));
  const located = pathGit === MACOS_GIT_SHIM ? locateXcodeGit(env) : undefined;
  const realGit =
    located !== undefined &&
    (yield* Effect.promise(async () => resolveExecutable(located, "darwin", env))) !== undefined
      ? located
      : // A match anchored to the cwd came through an empty PATH entry, which a child would search
        // again from its own cwd; launch the file that was checked instead of bare `git`.
        typeof cwd === "string" && pathGit === NodePath.posix.join(cwd, "git")
        ? pathGit
        : null;
  // The lookups above await and the cwd can move meanwhile; cache only what the key's cwd found.
  if (cwd !== null && pathSearchCwd(pathValue, "darwin") === cwd) {
    cacheCommandResolution(cache, cacheKey, realGit, nowNanos);
  }
  return realGit ?? "git";
});

export interface SpawnCommandOptions extends CommandAvailabilityOptions {
  /** Bypass npm cmd-shims; see npmShimExecutable for process-lifetime semantics. */
  readonly bypassNpmShim?: boolean;
}

// `*` is one argument that is not an option. These forms read refs or config
// only, so git starts no hook, helper, pager, editor or lazy fetch for them.
const CONSOLE_FREE_GIT_READS = [
  "rev-parse --git-path index",
  "rev-parse --git-common-dir",
  "rev-parse --show-toplevel",
  "rev-parse --git-common-dir --show-toplevel",
  "rev-parse --path-format=absolute --git-path index --git-common-dir --show-toplevel",
  "rev-parse --symbolic-full-name HEAD",
  "rev-parse --abbrev-ref --symbolic-full-name @{upstream}",
  "symbolic-ref --quiet HEAD",
  "symbolic-ref *",
  "remote",
  "remote get-url *",
  "remote get-url -- *",
  "config --get *",
].map((form) => form.split(" "));

export function runsGitWithoutConsole(
  platform: NodeJS.Platform,
  executable: string,
  args: ReadonlyArray<string>,
): boolean {
  if (platform !== "win32") return false;
  const { basename, dirname } = NodePath.win32;
  const bin = dirname(executable);
  const build = basename(dirname(bin)).toLowerCase();
  if (basename(executable).toLowerCase() !== "git.exe" || basename(bin).toLowerCase() !== "bin") {
    return false;
  }
  if (!GIT_FOR_WINDOWS_BUILDS.some((candidate) => candidate === build)) return false;
  const rest =
    args[0] === "--git-dir" && args[1] !== undefined && !args[1].startsWith("-")
      ? args.slice(2)
      : args;
  return CONSOLE_FREE_GIT_READS.some(
    (form) =>
      form.length === rest.length &&
      form.every((part, i) => part === rest[i] || (part === "*" && !rest[i]!.startsWith("-"))),
  );
}

export const resolveSpawnCommand = Effect.fnUntraced(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: SpawnCommandOptions = {},
): Effect.fn.Return<ResolvedSpawnCommand> {
  const platform = yield* HostProcess.Platform;
  const isMacosGit = platform === "darwin" && command === "git";
  if (platform !== "win32" && !isMacosGit) {
    return { command, args: [...args], shell: false };
  }

  const hostEnvironment = yield* HostProcess.Environment;
  const env =
    options.env === undefined
      ? hostEnvironment
      : options.extendEnv
        ? { ...hostEnvironment, ...options.env }
        : options.env;
  const resolveExecutable = yield* SpawnExecutableResolution;
  if (isMacosGit) {
    return {
      command: yield* resolveMacosGit(env, resolveExecutable),
      args: [...args],
      shell: false,
    };
  }
  // Cache successful PATH lookups. Explicit paths and misses stay uncached so
  // newly installed executables are discoverable immediately.
  const explicitPath = isExplicitCommandPath(command, platform);
  const cache = yield* CommandResolutionCache;
  const cacheKey = [
    "spawn",
    String(spawnResolverCacheId(resolveExecutable)),
    platform,
    resolvePathEnvironmentVariable(env, platform),
    resolveWindowsPathExtensions(env).join(";"),
    env.MSYSTEM ? "msystem" : "",
    command,
  ].join(COMMAND_RESOLUTION_CACHE_KEY_SEPARATOR);
  const nowNanos = yield* Clock.currentTimeNanos;
  const cached = explicitPath ? undefined : cache.get(cacheKey);
  let resolvedExecutable: string | null;
  if (cached !== undefined && cached.expiresAtNanos > nowNanos) {
    resolvedExecutable = cached.resolvedPath;
  } else {
    const found = yield* Effect.promise(async () => resolveExecutable(command, platform, env));
    resolvedExecutable = found === undefined ? null : preferGitForWindowsBinary(found, env);
    if (!explicitPath && resolvedExecutable !== null) {
      cacheCommandResolution(cache, cacheKey, resolvedExecutable, nowNanos);
    }
  }
  const resolvedCommand = resolvedExecutable ?? command;
  const extension = NodePath.win32.extname(resolvedCommand).toLowerCase();
  if (extension !== ".cmd" && extension !== ".bat") {
    return { command: resolvedCommand, args: [...args], shell: false };
  }
  const shimExecutable = options.bypassNpmShim ? npmShimExecutable(resolvedCommand) : undefined;
  if (shimExecutable !== undefined) {
    return { command: shimExecutable, args: [...args], shell: false };
  }

  // Build the escaped command line without separate args to avoid Node DEP0190 with shell:true.
  return {
    command: [resolvedCommand, ...args].map(escapeWindowsShellArg).join(" "),
    args: [],
    shell: true,
  };
});

export const isCommandAvailable = Effect.fn("shell.isCommandAvailable")(function* (
  command: string,
  options: CommandAvailabilityOptions = {},
) {
  return (yield* resolveCommandPath(command, options)) !== null;
});

function resolveKnownWindowsCliDirs(env: NodeJS.ProcessEnv): ReadonlyArray<string> {
  const appData = env.APPDATA?.trim();
  const localAppData = env.LOCALAPPDATA?.trim();
  const userProfile = env.USERPROFILE?.trim();

  return [
    ...(appData ? [`${appData}\\npm`] : []),
    ...(localAppData ? [`${localAppData}\\Programs\\nodejs`, `${localAppData}\\Volta\\bin`] : []),
    ...(localAppData ? [`${localAppData}\\pnpm`] : []),
    ...(userProfile
      ? [`${userProfile}\\.local\\bin`, `${userProfile}\\.bun\\bin`, `${userProfile}\\scoop\\shims`]
      : []),
  ];
}

/** Keep one PATH spelling in copied Windows environment records. */
export function setWindowsPath(env: NodeJS.ProcessEnv, value: string | null): void {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "PATH") {
      delete env[key];
    }
  }
  if (value !== null) env.PATH = value;
}

function mergeWindowsEnv(
  currentEnv: NodeJS.ProcessEnv,
  patch: Partial<Record<string, string>>,
): NodeJS.ProcessEnv {
  const nextEnv: NodeJS.ProcessEnv = { ...currentEnv };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (key === "PATH") {
      setWindowsPath(nextEnv, value);
    } else {
      nextEnv[key] = value;
    }
  }
  return nextEnv;
}

export const resolveWindowsEnvironment = Effect.fn("shell.resolveWindowsEnvironment")(function* (
  env: NodeJS.ProcessEnv,
): Effect.fn.Return<Partial<NodeJS.ProcessEnv>, never, FileSystem.FileSystem | Path.Path> {
  const readEnvironment = yield* WindowsShellEnvironment;
  const commandAvailable = yield* CommandAvailability;
  const inheritedPath = readEnvPath(env, "win32");
  const shellPath = (yield* readEnvironment(["PATH"], { loadProfile: false })).PATH;
  const mergedPath = mergePathValues(shellPath, inheritedPath, "win32");
  const knownCliPath = resolveKnownWindowsCliDirs(env).join(WINDOWS_PATH_DELIMITER);
  const baselinePath = mergePathValues(mergedPath, knownCliPath, "win32");
  const baselinePatch: Partial<NodeJS.ProcessEnv> = baselinePath ? { PATH: baselinePath } : {};
  const baselineEnv = mergeWindowsEnv(env, baselinePatch);

  if (yield* commandAvailable("node", { env: baselineEnv })) {
    return baselinePatch;
  }

  const profiledEnvironment = yield* readEnvironment(["PATH", "FNM_DIR", "FNM_MULTISHELL_PATH"], {
    loadProfile: true,
  });
  const profiledPath = mergePathValues(profiledEnvironment.PATH, baselinePath, "win32");
  const profiledPatch: Partial<NodeJS.ProcessEnv> = {
    ...(profiledPath ? { PATH: profiledPath } : {}),
    ...(profiledEnvironment.FNM_DIR ? { FNM_DIR: profiledEnvironment.FNM_DIR } : {}),
    ...(profiledEnvironment.FNM_MULTISHELL_PATH
      ? { FNM_MULTISHELL_PATH: profiledEnvironment.FNM_MULTISHELL_PATH }
      : {}),
  };
  return Object.keys(profiledPatch).length > 0
    ? { ...baselinePatch, ...profiledPatch }
    : baselinePatch;
});

export function applyShellEnvironment(
  env: NodeJS.ProcessEnv,
  patch: ShellEnvironmentPatch,
  platform: NodeJS.Platform,
): void {
  for (const [key, value] of Object.entries(patch)) {
    if (key === "PATH" && platform === "win32") setWindowsPath(env, value);
    else if (value === null) delete env[key];
    else env[key] = value;
  }
}

interface PathSetupInput {
  readonly directory: string;
  readonly home: string;
  readonly shell: string | undefined;
  readonly platform: NodeJS.Platform;
  /** `XDG_CONFIG_HOME`, where fish reads its startup file when set. */
  readonly configHome?: string | undefined;
  /** `ZDOTDIR`, where zsh reads `.zshrc` when set. */
  readonly zdotdir?: string | undefined;
}

/**
 * The startup file (`~/...`, or absolute under `configHome`) and line that put `directory` last on
 * PATH for new zsh, bash, or fish terminals, so it never shadows another `t3`. Undefined on Windows (writing PATH there would flatten the registry's
 * `%VAR%` entries), for other shells, macOS bash, or unsafe paths.
 */
export function pathSetup(
  input: PathSetupInput,
): { readonly file: string; readonly line: string } | undefined {
  // A relative folder on PATH would follow the working directory into any checkout.
  if (input.platform === "win32" || !input.directory.startsWith("/")) return undefined;
  const underHome = input.directory.startsWith(`${input.home}/`);
  const rest = underHome ? input.directory.slice(input.home.length) : input.directory;
  if (!/^[\w./-]+$/.test(rest)) return undefined;
  const directory = underHome ? `$HOME${rest}` : rest;
  const shell = input.shell?.split("/").pop();
  // A set folder the shell reads from replaces the default; one unsafe to write means no setup,
  // since the default file would never be read.
  const readFrom = (value: string | undefined, fallback: string) =>
    !value ? fallback : value.startsWith("/") && /^[\w./-]+$/.test(value) ? value : undefined;
  if (shell === "fish") {
    const configHome = readFrom(input.configHome, "~/.config");
    if (configHome === undefined) return undefined;
    // --path changes $PATH itself; fish_user_paths would go ahead of the system folders.
    return {
      file: `${configHome}/fish/config.fish`,
      line: `fish_add_path --append --path ${directory}`,
    };
  }
  // macOS bash reads only the first of .bash_profile, .bash_login, and .profile; no file is safe.
  const zdotdir = readFrom(input.zdotdir, "~");
  const file =
    shell === "zsh"
      ? zdotdir && `${zdotdir}/.zshrc`
      : shell === "bash" && input.platform !== "darwin"
        ? "~/.bashrc"
        : undefined;
  return file === undefined ? undefined : { file, line: `export PATH="$PATH:${directory}"` };
}

/** A command to paste that does what {@link pathSetup} describes. */
export function pathSetupCommand(input: PathSetupInput): string | undefined {
  const setup = pathSetup(input);
  if (!setup) return undefined;
  // The leading newline keeps the line out of a final comment with no newline after it.
  const append = `printf '\\n%s\\n' '${setup.line}' >> ${setup.file}`;
  // fish's config folder may not exist yet; `&&` works in fish 3 too.
  return setup.file.endsWith(".fish")
    ? `mkdir -p ${setup.file.slice(0, setup.file.lastIndexOf("/"))} && ${append}`
    : append;
}

export type BoundedRegularFileReadResult =
  | { readonly status: "ok"; readonly content: string }
  | { readonly status: "not-found"; readonly cause: unknown }
  | { readonly status: "not-regular"; readonly cause: Error }
  | { readonly status: "too-large"; readonly cause: Error }
  | { readonly status: "error"; readonly cause: unknown };

/**
 * Opens `filePath` without blocking on POSIX FIFOs (`O_RDONLY | O_NONBLOCK`), verifies via `fstat`
 * on the opened handle that it is a regular file within `maxBytes`, and reads at most `maxBytes + 1`
 * bytes, returning a structured status distinguishing missing, non-regular, oversized, and I/O errors.
 */
export async function readBoundedRegularFileDetailed(
  filePath: string,
  maxBytes: number,
): Promise<BoundedRegularFileReadResult> {
  const openFlags =
    NodeFS.constants.O_RDONLY |
    (HostProcess.Platform.defaultValue() !== "win32" &&
    typeof NodeFS.constants.O_NONBLOCK === "number"
      ? NodeFS.constants.O_NONBLOCK
      : 0);
  let handle: NodeFS.promises.FileHandle | undefined;
  try {
    handle = await NodeFS.promises.open(filePath, openFlags);
    const stats = await handle.stat();
    if (!stats.isFile()) {
      return {
        status: "not-regular",
        cause: new Error(`Expected a regular file: ${filePath}`),
      };
    }
    if (stats.size > maxBytes) {
      return {
        status: "too-large",
        cause: new Error(`File exceeds maximum size of ${maxBytes} bytes: ${filePath}`),
      };
    }
    const limit = maxBytes + 1;
    const buffer = Buffer.allocUnsafe(limit);
    let total = 0;
    while (total < limit) {
      const { bytesRead } = await handle.read(buffer, total, limit - total, null);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > maxBytes) {
      return {
        status: "too-large",
        cause: new Error(`File exceeds maximum size of ${maxBytes} bytes: ${filePath}`),
      };
    }
    return { status: "ok", content: buffer.subarray(0, total).toString("utf8") };
  } catch (cause) {
    if (
      typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      (cause as { code?: unknown }).code === "ENOENT"
    ) {
      return { status: "not-found", cause };
    }
    return { status: "error", cause };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Opens `filePath` without blocking on POSIX FIFOs (`O_RDONLY | O_NONBLOCK`), verifies via `fstat`
 * on the opened handle that it is a regular file within `maxBytes`, and reads at most `maxBytes + 1`
 * bytes. Returns `undefined` when missing, non-regular, unreadable, or larger than `maxBytes`.
 */
export async function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
): Promise<string | undefined> {
  const result = await readBoundedRegularFileDetailed(filePath, maxBytes);
  return result.status === "ok" ? result.content : undefined;
}
