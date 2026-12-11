import { stripLeadingPrivateUse } from "@t3tools/provider-acp-registry/server/probe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

/** omp reserves the first line of every session file for a fixed-width title slot. */
export const OMP_TITLE_SLOT_BYTES = 256;
const FIRST_MESSAGE_PREFIX_BYTES = 16 * 1024;
const FIRST_MESSAGE_MAX_CHARS = 100;
const FILE_READ_CONCURRENCY = 8;
const SESSION_FILE_EXTENSION = ".jsonl";

type OmpTitleSource = "auto" | "user";

export interface OmpTitleSlot {
  readonly title: string;
  readonly source: OmpTitleSource | undefined;
  readonly updatedAt: string;
}

const utf8Encoder = new TextEncoder();
const byteLength = (value: string): number => utf8Encoder.encode(value).byteLength;

const slotLine = (title: string, source: OmpTitleSource, updatedAt: string, pad: string): string =>
  `${JSON.stringify({ type: "title", v: 1, title, source, updatedAt, pad })}\n`;

// Mirrors omp's truncateTitleForSlot: the longest code-point prefix that still fits unpadded.
const truncateTitleForSlot = (title: string, source: OmpTitleSource, updatedAt: string): string => {
  const codePoints = [...title];
  let low = 0;
  let high = codePoints.length;
  let best = "";
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const candidate = codePoints.slice(0, mid).join("");
    if (byteLength(slotLine(candidate, source, updatedAt, "")) <= OMP_TITLE_SLOT_BYTES) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
};

/** Mirrors omp's serializeTitleSlot: exactly 256 UTF-8 bytes including the newline. */
export const serializeOmpTitleSlot = (input: {
  readonly title: string;
  readonly source: OmpTitleSource;
  readonly updatedAt: string;
}): { readonly line: string; readonly title: string } => {
  const title = truncateTitleForSlot(input.title, input.source, input.updatedAt);
  const unpadded = slotLine(title, input.source, input.updatedAt, "");
  const padBytes = OMP_TITLE_SLOT_BYTES - byteLength(unpadded);
  if (padBytes < 0) throw new Error("Session title slot metadata exceeds fixed slot size");
  const line = slotLine(title, input.source, input.updatedAt, " ".repeat(padBytes));
  if (byteLength(line) !== OMP_TITLE_SLOT_BYTES) {
    throw new Error("Session title slot serialization failed to produce fixed-width output");
  }
  return { line, title };
};

/** Parses the first 256 bytes of a session file; undefined unless they are a valid v1 slot. */
export const parseOmpTitleSlot = (bytes: Uint8Array): OmpTitleSlot | undefined => {
  if (bytes.byteLength !== OMP_TITLE_SLOT_BYTES || bytes[OMP_TITLE_SLOT_BYTES - 1] !== 0x0a) {
    return undefined;
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(0, OMP_TITLE_SLOT_BYTES - 1),
    );
    const record: unknown = JSON.parse(text);
    if (typeof record !== "object" || record === null) return undefined;
    const slot = record as Record<string, unknown>;
    if (slot.type !== "title" || slot.v !== 1) return undefined;
    if (
      typeof slot.title !== "string" ||
      typeof slot.updatedAt !== "string" ||
      typeof slot.pad !== "string"
    ) {
      return undefined;
    }
    if (slot.source !== undefined && slot.source !== "auto" && slot.source !== "user") {
      return undefined;
    }
    return { title: slot.title, source: slot.source, updatedAt: slot.updatedAt };
  } catch {
    return undefined;
  }
};

// T3 sends `<t3_code_instructions>…<user_request>text</user_request>` and context handoffs
// end in `User message:\ntext`; the title is the user's own text.
const userRequestText = (value: string): string => {
  const request = /<user_request>\s*([\s\S]*?)(?:<\/user_request>|$)/.exec(value)?.[1];
  if (request !== undefined) return request;
  if (!value.startsWith("Context handoff (")) return value;
  const marker = value.lastIndexOf("\n\nUser message:\n");
  return marker === -1 ? value : value.slice(marker + "\n\nUser message:\n".length);
};

const singleLine = (value: string): string =>
  stripLeadingPrivateUse(
    (userRequestText(value).trim().split(/\r?\n/)[0] ?? "").replace(/[\x00-\x1F\x7F]/g, "").trim(),
  ).trim();

const messageText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part: unknown) => {
      const record =
        typeof part === "object" && part !== null ? (part as Record<string, unknown>) : {};
      return record.type === "text" && typeof record.text === "string" ? [record.text] : [];
    })
    .join("\n");
};

// A very long first message can cut the last line of the prefix window mid-JSON.
const truncatedUserText = (line: string): string | undefined => {
  const match = /"role":"user","content":(?:\[\{"type":"text","text":)?"((?:[^"\\]|\\.)*)/.exec(
    line,
  );
  if (match?.[1] === undefined) return undefined;
  let captured = match[1];
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return JSON.parse(`"${captured}"`) as string;
    } catch {
      captured = captured.replace(/\\(?:u[0-9a-fA-F]{0,3})?$/, "");
    }
  }
  return undefined;
};

/** First user prompt of an omp session, from the already-read file prefix. */
export const firstUserMessageFromPrefix = (
  prefix: string,
  complete: boolean,
): string | undefined => {
  const lines = prefix.split("\n");
  for (const [index, line] of lines.entries()) {
    if (line.length === 0 || !line.includes('"role":"user"')) continue;
    const isCutOff = !complete && index === lines.length - 1;
    let text: string | undefined;
    try {
      const entry: unknown = JSON.parse(line);
      const record =
        typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {};
      const message =
        typeof record.message === "object" && record.message !== null
          ? (record.message as Record<string, unknown>)
          : {};
      if (record.type !== "message" || message.role !== "user") continue;
      if (message.attribution !== undefined && message.attribution !== "user") continue;
      text = messageText(message.content);
    } catch {
      text = isCutOff ? truncatedUserText(line) : undefined;
    }
    const title =
      text === undefined ? "" : [...singleLine(text)].slice(0, FIRST_MESSAGE_MAX_CHARS).join("");
    if (title.length > 0) return title;
  }
  return undefined;
};

const envValue = (
  environment: Readonly<Record<string, string | undefined>>,
  name: string,
  isWindows: boolean,
): string | undefined =>
  isWindows
    ? environment[
        Object.keys(environment)
          .sort()
          .find((key) => key.toUpperCase() === name) ?? name
      ]
    : environment[name];

const OMP_PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const OMP_WINDOWS_RESERVED_BASENAME_RE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?$/i;

function normalizeOmpProfileName(profile: string | undefined): string | undefined {
  const normalized = profile?.trim();
  if (!normalized || normalized === "default") return undefined;
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.endsWith(".") ||
    !OMP_PROFILE_NAME_RE.test(normalized) ||
    OMP_WINDOWS_RESERVED_BASENAME_RE.test(normalized)
  ) {
    return undefined;
  }
  return normalized;
}

function xdgProfileCandidate(
  xdgHome: string | undefined,
  activeProfile: string | undefined,
  path: Path.Path | undefined,
  platform: NodeJS.Platform,
): string | undefined {
  if ((platform !== "linux" && platform !== "darwin") || !xdgHome || path === undefined) {
    return undefined;
  }
  const appRoot = path.join(xdgHome, "omp");
  return activeProfile ? path.join(appRoot, "profiles", activeProfile) : appRoot;
}

const resolveXdgProfilePath = Effect.fnUntraced(function* (
  xdgHome: string | undefined,
  activeProfile: string | undefined,
  path: Path.Path | undefined,
  platform: NodeJS.Platform,
  fileSystem: FileSystem.FileSystem | undefined,
) {
  const candidate = xdgProfileCandidate(xdgHome, activeProfile, path, platform);
  if (candidate === undefined || fileSystem === undefined) return undefined;
  return (yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false)))
    ? candidate
    : undefined;
});

export interface OmpPinnedProfile {
  readonly platform: NodeJS.Platform;
  readonly home: string | undefined;
  readonly baseConfigRoot: string | undefined;
  readonly activeProfile: string | undefined;
  readonly ompProfile: string | undefined;
  readonly piProfile: string | undefined;
  readonly piConfigDir: string | undefined;
  readonly explicitAgentDir: string | undefined;
  readonly agentDir: string | undefined;
  readonly sessionsDataRoot: string | undefined;
  readonly isDefault: boolean;
  readonly xdgDataHome: string | undefined;
  readonly xdgStateHome: string | undefined;
  readonly xdgCacheHome: string | undefined;
  readonly usesXdgData: boolean;
  readonly usesXdgState: boolean;
  readonly usesXdgCache: boolean;
  readonly usesXdg: boolean;
}

function resolveOmpProfileBase(
  environment: Readonly<Record<string, string | undefined>>,
  path: Path.Path | undefined,
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly isWindows?: boolean;
    readonly fallbackHome?: string | undefined;
  },
) {
  const platform =
    options?.platform ?? (options?.isWindows ? "win32" : HostProcess.Platform.defaultValue());
  const isWindows = options?.isWindows ?? platform === "win32";
  const ompProfile = envValue(environment, "OMP_PROFILE", isWindows);
  const piProfile = envValue(environment, "PI_PROFILE", isWindows);
  const activeProfile = normalizeOmpProfileName(ompProfile !== undefined ? ompProfile : piProfile);
  const bypassedPiProfile =
    activeProfile === undefined ? normalizeOmpProfileName(piProfile) : undefined;
  const piConfigDir = envValue(environment, "PI_CONFIG_DIR", isWindows);
  const configDirName = piConfigDir || ".omp";
  const home = isWindows
    ? (envValue(environment, "USERPROFILE", true) ??
      envValue(environment, "HOME", true) ??
      options?.fallbackHome)
    : (envValue(environment, "HOME", false) ?? options?.fallbackHome);
  const baseConfigRoot =
    home !== undefined && path !== undefined ? path.join(home, configDirName) : undefined;
  const profileConfigRoot =
    baseConfigRoot !== undefined
      ? activeProfile !== undefined
        ? path!.join(baseConfigRoot, "profiles", activeProfile)
        : baseConfigRoot
      : undefined;
  const defaultAgentDir =
    profileConfigRoot !== undefined && path !== undefined
      ? path.join(profileConfigRoot, "agent")
      : undefined;
  const rawAgentDir = envValue(environment, "PI_CODING_AGENT_DIR", isWindows);
  const bypassedDerivedAgentDir =
    bypassedPiProfile !== undefined && baseConfigRoot !== undefined && path !== undefined
      ? path.join(baseConfigRoot, "profiles", bypassedPiProfile, "agent")
      : undefined;
  const explicitAgentDir =
    activeProfile !== undefined || !rawAgentDir || rawAgentDir === bypassedDerivedAgentDir
      ? undefined
      : path !== undefined
        ? path.resolve(rawAgentDir)
        : rawAgentDir;
  const agentDir = explicitAgentDir ?? defaultAgentDir;
  const isDefault =
    agentDir !== undefined && defaultAgentDir !== undefined && agentDir === defaultAgentDir;
  return {
    platform,
    isWindows,
    home,
    baseConfigRoot,
    activeProfile,
    ompProfile,
    piProfile,
    piConfigDir,
    explicitAgentDir,
    agentDir,
    isDefault,
    xdgDataHome: envValue(environment, "XDG_DATA_HOME", isWindows),
    xdgStateHome: envValue(environment, "XDG_STATE_HOME", isWindows),
    xdgCacheHome: envValue(environment, "XDG_CACHE_HOME", isWindows),
  };
}

export const resolveOmpPinnedProfile = Effect.fnUntraced(function* (
  environment: Readonly<Record<string, string | undefined>>,
  path: Path.Path | undefined,
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly isWindows?: boolean;
    readonly fallbackHome?: string | undefined;
    readonly fileSystem?: FileSystem.FileSystem | undefined;
  },
): Effect.fn.Return<OmpPinnedProfile> {
  const base = resolveOmpProfileBase(environment, path, options);
  const xdgData = base.isDefault
    ? yield* resolveXdgProfilePath(
        base.xdgDataHome,
        base.activeProfile,
        path,
        base.platform,
        options?.fileSystem,
      )
    : undefined;
  const xdgState = base.isDefault
    ? yield* resolveXdgProfilePath(
        base.xdgStateHome,
        base.activeProfile,
        path,
        base.platform,
        options?.fileSystem,
      )
    : undefined;
  const xdgCache = base.isDefault
    ? yield* resolveXdgProfilePath(
        base.xdgCacheHome,
        base.activeProfile,
        path,
        base.platform,
        options?.fileSystem,
      )
    : undefined;
  const usesXdgData = xdgData !== undefined;
  const usesXdgState = xdgState !== undefined;
  const usesXdgCache = xdgCache !== undefined;
  return {
    platform: base.platform,
    home: base.home,
    baseConfigRoot: base.baseConfigRoot,
    activeProfile: base.activeProfile,
    ompProfile: base.ompProfile,
    piProfile: base.piProfile,
    piConfigDir: base.piConfigDir,
    explicitAgentDir: base.explicitAgentDir,
    agentDir: base.agentDir,
    sessionsDataRoot: xdgData ?? base.agentDir,
    isDefault: base.isDefault,
    xdgDataHome: base.xdgDataHome,
    xdgStateHome: base.xdgStateHome,
    xdgCacheHome: base.xdgCacheHome,
    usesXdgData,
    usesXdgState,
    usesXdgCache,
    usesXdg: usesXdgData || usesXdgState || usesXdgCache,
  };
});

const setOrDeleteOmpEnv = (
  env: NodeJS.ProcessEnv,
  name: string,
  value: string | undefined,
  isWindows: boolean,
) => {
  if (isWindows) {
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === name) delete env[key];
    }
  } else {
    delete env[name];
  }
  if (value !== undefined) env[name] = value;
};

export const applyOmpPinnedProfile = (
  env: NodeJS.ProcessEnv,
  profile: OmpPinnedProfile,
  isWindows: boolean,
  pinHostXdg = false,
): void => {
  setOrDeleteOmpEnv(env, "OMP_PROFILE", profile.ompProfile, isWindows);
  setOrDeleteOmpEnv(env, "PI_PROFILE", profile.piProfile, isWindows);
  setOrDeleteOmpEnv(env, "PI_CONFIG_DIR", profile.piConfigDir, isWindows);
  // Preserve an absent selector so OMP can apply its agent .env; pin HOME/USERPROFILE instead.
  setOrDeleteOmpEnv(env, "PI_CODING_AGENT_DIR", profile.explicitAgentDir, isWindows);
  if ((profile.explicitAgentDir === undefined || profile.usesXdg) && profile.home !== undefined) {
    setOrDeleteOmpEnv(env, isWindows ? "USERPROFILE" : "HOME", profile.home, isWindows);
  }
  if (pinHostXdg && profile.isDefault) {
    setOrDeleteOmpEnv(env, "XDG_DATA_HOME", profile.xdgDataHome, isWindows);
    setOrDeleteOmpEnv(env, "XDG_STATE_HOME", profile.xdgStateHome, isWindows);
    setOrDeleteOmpEnv(env, "XDG_CACHE_HOME", profile.xdgCacheHome, isWindows);
    return;
  }
  if (profile.usesXdgData) setOrDeleteOmpEnv(env, "XDG_DATA_HOME", profile.xdgDataHome, isWindows);
  if (profile.usesXdgState) {
    setOrDeleteOmpEnv(env, "XDG_STATE_HOME", profile.xdgStateHome, isWindows);
  }
  if (profile.usesXdgCache) {
    setOrDeleteOmpEnv(env, "XDG_CACHE_HOME", profile.xdgCacheHome, isWindows);
  }
};

export const applyOmpPinnedProfileEffect = Effect.fnUntraced(function* (
  env: NodeJS.ProcessEnv,
  profile: OmpPinnedProfile,
  path: Path.Path | undefined,
  fileSystem: FileSystem.FileSystem | undefined,
  isWindows: boolean,
) {
  applyOmpPinnedProfile(env, profile, isWindows, false);
  if (!profile.isDefault || fileSystem === undefined) return;
  for (const [name, hostValue, hostUsesXdg] of [
    ["XDG_DATA_HOME", profile.xdgDataHome, profile.usesXdgData],
    ["XDG_STATE_HOME", profile.xdgStateHome, profile.usesXdgState],
    ["XDG_CACHE_HOME", profile.xdgCacheHome, profile.usesXdgCache],
  ] as const) {
    if (hostUsesXdg) continue;
    const candidate = yield* resolveXdgProfilePath(
      envValue(env, name, isWindows),
      profile.activeProfile,
      path,
      profile.platform,
      fileSystem,
    );
    if (candidate !== undefined) {
      setOrDeleteOmpEnv(env, name, hostValue, isWindows);
    }
  }
});

export function makeOmpSessionFiles(input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly agentDir: string;
}) {
  const { fileSystem, path } = input;
  const sessionsRoot = path.join(input.agentDir, "sessions");

  // Session files are `<sessionsRoot>/<encoded cwd>/<stamp>_<sessionId>.jsonl`.
  const findSessionFiles = Effect.fn("OmpSessionFiles.find")(function* (
    sessionIds: ReadonlyArray<string>,
  ) {
    const wanted = new Map(
      sessionIds.map((sessionId) => [`_${sessionId}${SESSION_FILE_EXTENSION}`, sessionId]),
    );
    const found = new Map<string, string>();
    if (wanted.size === 0) return found;
    const projects = yield* fileSystem
      .readDirectory(sessionsRoot)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const project of projects) {
      const projectDir = path.join(sessionsRoot, project);
      const names = yield* fileSystem
        .readDirectory(projectDir)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      for (const name of names) {
        if (!name.endsWith(SESSION_FILE_EXTENSION)) continue;
        for (const [suffix, sessionId] of wanted) {
          if (name.endsWith(suffix) && !found.has(sessionId)) {
            found.set(sessionId, path.join(projectDir, name));
          }
        }
      }
      if (found.size === wanted.size) break;
    }
    return found;
  });

  const readPrefix = (file: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fileSystem.open(file, { flag: "r" });
        const bytes = Option.getOrUndefined(yield* handle.readAlloc(FIRST_MESSAGE_PREFIX_BYTES));
        return bytes === undefined
          ? undefined
          : {
              text: new TextDecoder().decode(bytes),
              complete: bytes.byteLength < FIRST_MESSAGE_PREFIX_BYTES,
            };
      }),
    );

  /** First user message per session id, for sessions omp has not titled. Best-effort. */
  const readFirstMessages = Effect.fn("OmpSessionFiles.readFirstMessages")(function* (
    sessionIds: ReadonlyArray<string>,
  ) {
    const files = yield* findSessionFiles(sessionIds);
    const messages = new Map<string, string>();
    yield* Effect.forEach(
      files,
      ([sessionId, file]) =>
        readPrefix(file).pipe(
          Effect.tap((prefix) =>
            Effect.sync(() => {
              const message =
                prefix === undefined
                  ? undefined
                  : firstUserMessageFromPrefix(prefix.text, prefix.complete);
              if (message !== undefined) messages.set(sessionId, message);
            }),
          ),
          Effect.ignore,
        ),
      { concurrency: FILE_READ_CONCURRENCY, discard: true },
    );
    return messages as ReadonlyMap<string, string>;
  });

  /**
   * Rewrites only omp's fixed-width title slot in place. Returns whether bytes were written;
   * a missing file, an unrecognized first line, or an unchanged title writes nothing.
   */
  const writeSessionTitle = Effect.fn("OmpSessionFiles.writeSessionTitle")(function* (request: {
    readonly sessionId: string;
    readonly title: string;
    readonly updatedAt: string;
  }) {
    const file = (yield* findSessionFiles([request.sessionId])).get(request.sessionId);
    if (file === undefined) return false;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fileSystem.open(file, { flag: "r+" });
        const head = Option.getOrUndefined(yield* handle.readAlloc(OMP_TITLE_SLOT_BYTES));
        const current = head === undefined ? undefined : parseOmpTitleSlot(head);
        if (current === undefined) return false;
        const next = serializeOmpTitleSlot({
          title: request.title,
          source: "user",
          updatedAt: request.updatedAt,
        });
        if (current.title === next.title || stripLeadingPrivateUse(current.title) === next.title) {
          return false;
        }
        yield* handle.seek(0n, "start");
        yield* handle.writeAll(utf8Encoder.encode(next.line));
        return true;
      }),
    );
  });

  return { readFirstMessages, writeSessionTitle };
}
