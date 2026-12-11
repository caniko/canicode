import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class AgentScopeEnvHandoffError extends Schema.TaggedError<AgentScopeEnvHandoffError>()(
  "AgentScopeEnvHandoffError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const CGROUP_ROOT = "/sys/fs/cgroup";

export const readCgroupMemoryLimits = Effect.fn("readCgroupMemoryLimits")(function* (
  cgroup: string,
  readFile: (path: string) => Effect.Effect<string>,
) {
  const limits: Array<{ path: string; max: number; high: number }> = [];
  for (
    let path = cgroup;
    path === CGROUP_ROOT || path.startsWith(`${CGROUP_ROOT}/`);
    path = path.slice(0, path.lastIndexOf("/"))
  ) {
    const max = Number(
      /^(\d+)$/.exec((yield* readFile(`${path}/memory.max`)).trim())?.[1] ?? Infinity,
    );
    const high = Number(
      /^(\d+)$/.exec((yield* readFile(`${path}/memory.high`)).trim())?.[1] ?? Infinity,
    );
    if (Number.isFinite(max) || Number.isFinite(high)) limits.push({ path, max, high });
  }
  return limits;
});

/** False when any cgroup along `cgroup`'s ancestry prohibits swap via `memory.swap.max=0`. */
export const cgroupAllowsSwap = Effect.fn("cgroupAllowsSwap")(function* (
  cgroup: string,
  readFile: (path: string) => Effect.Effect<string>,
) {
  for (
    let path = cgroup;
    path === CGROUP_ROOT || path.startsWith(`${CGROUP_ROOT}/`);
    path = path.slice(0, path.lastIndexOf("/"))
  ) {
    const swapMax = /^(\d+)$/.exec((yield* readFile(`${path}/memory.swap.max`)).trim())?.[1];
    if (swapMax !== undefined && Number(swapMax) === 0) return false;
  }
  return true;
});

export interface AgentScopeShape {
  readonly wrap: (input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly name: string;
    readonly threadId?: string | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
    /** Terminals may survive restarts; agents must remain eligible for orphan cleanup. */
    readonly survivesRestart?: boolean | undefined;
    /**
     * Keep a shared process running after a tool OOM when supported.
     * Falls back to ordinary scope behavior on older systemd.
     * Shared processes are budgeted at the slice level, not per scope.
     */
    readonly shared?: boolean | undefined;
    /**
     * When true, defer updating the thread's tracked Force Stop/OOM scope until the caller runs
     * `commitScope` on atomic handoff.
     */
    readonly deferredTracking?: boolean | undefined;
  }) => Effect.Effect<AgentScopeCommand>;
  readonly oomKilled: (threadId: string) => Effect.Effect<boolean>;
  /**
   * Reaps processes left after the owning agent exits, including setsid
   * descendants outside its process group. Preserves systemd OOM diagnosis.
   */
  readonly stop: (unit: string) => Effect.Effect<void>;
  /**
   * SIGKILLs every process in the thread's own scope, which works even while
   * the kernel throttles them. Shared scopes serve other threads and are never
   * killed here. Succeeds with whether a scope was killed.
   */
  readonly kill: (threadId: string) => Effect.Effect<boolean>;
  /**
   * Where agents' memory can be read: the cgroup of the agents slice and of each
   * live agent scope, with the thread that owns it. Undefined without scopes.
   */
  readonly controlGroups: Effect.Effect<AgentControlGroups | undefined>;
  /**
   * Forgets the thread's scope. The session manager calls it before it opens
   * a provider session, so a scope only answers for the session that launched
   * it, even when the next session runs without one (Cursor, OpenCode).
   */
  readonly clear: (threadId: string) => Effect.Effect<void>;
}

export interface AgentControlGroups {
  /** Relative to the cgroup root, such as `/user.slice/.../app-t3code-agents.slice`. */
  readonly slice: string;
  readonly scopes: ReadonlyArray<{
    readonly path: string;
    /** Undefined for a process several threads share. */
    readonly threadId: string | undefined;
    /** What launched it, such as `claude` or `codex`. */
    readonly agent: string;
  }>;
}

export interface AgentScopePreparedSpawn {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly cleanup: () => void;
  /**
   * Synchronously adapts a pre-prepared async handoff to a final `targetEnv` + `extraArgs`
   * without touching the filesystem or leaking values onto argv.
   */
  readonly withEnvOverrides?: (
    targetEnv: NodeJS.ProcessEnv,
    extraArgs?: ReadonlyArray<string>,
  ) => AgentScopePreparedSpawn;
}

export interface AgentScopeCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** The systemd scope the command runs in, for `stop`. */
  readonly unit?: string | undefined;
  /** The POSIX shell that runs the launch script; hosts without /bin/sh resolve another. */
  readonly shell?: string | undefined;
  /**
   * Builds a spawn invocation whose outer scope wrapper (`/bin/sh`, `systemd-run`) runs with the
   * pinned host environment while handing off `childEnv` to the target executable after scope setup.
   */
  readonly prepareSpawn?: (
    childEnv: NodeJS.ProcessEnv,
    extraArgs?: ReadonlyArray<string>,
  ) => AgentScopePreparedSpawn;
  /**
   * Async variant of `prepareSpawn` that writes the private POSIX env handoff file without
   * blocking the Node event loop.
   */
  readonly prepareSpawnEffect?: (
    childEnv: NodeJS.ProcessEnv,
    extraArgs?: ReadonlyArray<string>,
  ) => Effect.Effect<AgentScopePreparedSpawn, AgentScopeEnvHandoffError>;
  /** Commits deferred thread-scope ownership when `deferredTracking: true` was requested. */
  readonly commitScope?: Effect.Effect<void> | undefined;
  /** Reaps an uncommitted deferred scope (including failed units) on rollback. */
  readonly discardScope?: Effect.Effect<void> | undefined;
}

export const AgentScope = Context.Reference<AgentScopeShape>("@t3tools/shared/AgentScope", {
  defaultValue: () => ({
    wrap: ({ command, args }) => Effect.succeed({ command, args }),
    oomKilled: () => Effect.succeed(false),
    stop: () => Effect.void,
    kill: () => Effect.succeed(false),
    controlGroups: Effect.undefined,
    clear: () => Effect.void,
  }),
});

export const AgentScopeThreadId = Context.Reference<string | undefined>(
  "@t3tools/shared/AgentScope/ThreadId",
  { defaultValue: () => undefined },
);

// Above the user manager's default (200) so agents die before the session, but close
// to it: jobs agents detach with `systemd-run --user` get that default, so a detached
// job using most of memory dies before an agent does.
export const AGENT_OOM_SCORE_ADJ = 300;

export const RAISE_OOM_SCORE_LINE = `{ echo ${AGENT_OOM_SCORE_ADJ} >/proc/self/oom_score_adj; } 2>/dev/null`;

const LAUNCH_SCRIPT = [RAISE_OOM_SCORE_LINE, 'exec "$@"'].join("\n");

// systemd-run needs XDG_RUNTIME_DIR to reach this user's manager.
const SCOPED_LAUNCH_SCRIPT = [
  RAISE_OOM_SCORE_LINE,
  ': "${XDG_RUNTIME_DIR:=$1}"',
  "export XDG_RUNTIME_DIR",
  "shift",
  'exec "$@"',
].join("\n");

export interface AgentSystemdScope {
  readonly systemdRun: string;
  readonly slice: string;
  readonly unit: string;
  readonly runtimeDir: string;
  readonly options: ReadonlyArray<string>;
}

const DEFAULT_SHELL = "/bin/sh";
const POSIX_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const quoteShell = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const ENV_HANDOFF_WITH_RM_PREFIX = [
  'exec 3<"$1"',
  'if "$2" -f -- "$1" 2>/dev/null; then',
  "  shift 2",
  "  . /proc/self/fd/3",
  "  exec 3<&-",
  "else",
  "  . /proc/self/fd/3",
  "  exec 3<&-",
  '  : > "$1" 2>/dev/null || true',
  "  shift 2",
  "fi",
].join("\n");

const ENV_HANDOFF_WITH_NODE_UNLINK_PREFIX = [
  'exec 3<"$1"',
  'if ELECTRON_RUN_AS_NODE=1 "$2" -e \'require("node:fs").unlinkSync(process.argv[1])\' -- "$1" 2>/dev/null; then',
  "  shift 2",
  "  . /proc/self/fd/3",
  "  exec 3<&-",
  "else",
  "  . /proc/self/fd/3",
  "  exec 3<&-",
  '  : > "$1" 2>/dev/null || true',
  "  shift 2",
  "fi",
].join("\n");

const ENV_HANDOFF_WITHOUT_RM_PREFIX = [
  'exec 3<"$1"',
  ". /proc/self/fd/3",
  "exec 3<&-",
  ': > "$1" 2>/dev/null || true',
  "shift",
].join("\n");

/**
 * Computes a zero-FS, argv-secret-free POSIX shell overlay transitioning `baseEnv` to `targetEnv`.
 * Modified/added values travel exclusively via uniquely named outer env vars that are copied into
 * place and immediately unset before `exec "$@"`, so outer `/bin/sh` and `systemd-run` never see
 * child variables and no values appear in process arguments.
 */
export function buildPosixEnvOverlay(
  baseEnv: NodeJS.ProcessEnv,
  targetEnv: NodeJS.ProcessEnv,
  nonce: string,
): { readonly script: string; readonly outerEnvOverrides: Record<string, string> } | null {
  const safeNonce = nonce.replace(/[^A-Za-z0-9_]/g, "");
  const lines: Array<string> = [];
  const outerEnvOverrides: Record<string, string> = {};
  let index = 0;
  for (const key of Object.keys(baseEnv)) {
    if (!POSIX_ENV_NAME.test(key)) continue;
    if (baseEnv[key] !== undefined && targetEnv[key] === undefined) {
      lines.push(`command unset ${key} 2>/dev/null || true`);
    }
  }
  for (const [key, value] of Object.entries(targetEnv)) {
    if (!POSIX_ENV_NAME.test(key) || value === undefined) continue;
    if (baseEnv[key] !== value) {
      const placeholder = `__T3_AGENT_OV_${safeNonce}_${index++}`;
      outerEnvOverrides[placeholder] = value;
      lines.push(
        `command export ${key}="$${placeholder}" 2>/dev/null || true`,
        `command unset ${placeholder} 2>/dev/null || true`,
      );
    }
  }
  return lines.length === 0 ? null : { script: lines.join("\n"), outerEnvOverrides };
}

/**
 * Builds a POSIX shell script that transitions from `hostEnv` to `childEnv` without putting
 * environment values on argv. Returns `null` when both environments have identical POSIX keys.
 */
export function buildPosixEnvHandoffScript(
  hostEnv: NodeJS.ProcessEnv,
  childEnv: NodeJS.ProcessEnv,
): string | null {
  // R56: Use `command unset` / `command export` so POSIX special-builtin error semantics never
  // abort the handoff shell when `/bin/sh` is Bash and `childEnv` touches a read-only shell
  // variable such as `PPID`, `UID`, `EUID`, `BASHOPTS`, or `SHELLOPTS`.
  const lines: Array<string> = [];
  for (const key of Object.keys(hostEnv)) {
    if (!POSIX_ENV_NAME.test(key)) continue;
    if (hostEnv[key] !== undefined && childEnv[key] === undefined) {
      lines.push(`command unset ${key} 2>/dev/null || true`);
    }
  }
  for (const [key, value] of Object.entries(childEnv)) {
    if (!POSIX_ENV_NAME.test(key) || value === undefined) continue;
    if (hostEnv[key] !== value) {
      lines.push(`command export ${key}=${quoteShell(value)} 2>/dev/null || true`);
    }
  }
  return lines.length === 0 ? null : `${lines.join("\n")}\n`;
}

/** Wraps a target command inside a POSIX shell step that loads `envFilePath` via fd 3 and execs it. */
export function agentScopeEnvHandoffArgs(input: {
  readonly shell: string;
  readonly envFilePath?: string | undefined;
  readonly rmPath?: string | undefined;
  readonly nodePath?: string | undefined;
  readonly overlayScript?: string | undefined;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}): { readonly command: string; readonly args: ReadonlyArray<string> } {
  const suffix =
    input.overlayScript !== undefined && input.overlayScript.length > 0
      ? `${input.overlayScript}\nexec "$@"`
      : 'exec "$@"';
  if (input.envFilePath === undefined) {
    return {
      command: input.shell,
      args: ["-c", suffix, "t3-agent-env", input.command, ...input.args],
    };
  }
  if (input.rmPath !== undefined) {
    return {
      command: input.shell,
      args: [
        "-c",
        `${ENV_HANDOFF_WITH_RM_PREFIX}\n${suffix}`,
        "t3-agent-env",
        input.envFilePath,
        input.rmPath,
        input.command,
        ...input.args,
      ],
    };
  }
  if (input.nodePath !== undefined) {
    return {
      command: input.shell,
      args: [
        "-c",
        `${ENV_HANDOFF_WITH_NODE_UNLINK_PREFIX}\n${suffix}`,
        "t3-agent-env",
        input.envFilePath,
        input.nodePath,
        input.command,
        ...input.args,
      ],
    };
  }
  return {
    command: input.shell,
    args: [
      "-c",
      `${ENV_HANDOFF_WITHOUT_RM_PREFIX}\n${suffix}`,
      "t3-agent-env",
      input.envFilePath,
      input.command,
      ...input.args,
    ],
  };
}

/** An executable file for launchers that take a path, not a command line, such as Playwright. */
export function agentScopeLauncherScript(launch: AgentScopeCommand): string {
  const command = [launch.command, ...launch.args].map(quoteShell).join(" ");
  const shell = launch.shell ?? DEFAULT_SHELL;
  const interpreter = shell.startsWith("/") && !/[\s\0]/.test(shell) ? shell : DEFAULT_SHELL;
  return `#!${interpreter}\nexec ${command} "$@"\n`;
}

/** Exec at every step preserves the agent PID, stdio, and signals; systemd-run places it and descendants in the scope. */
export function agentScopeCommand(input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly scope?: AgentSystemdScope | undefined;
  readonly shell?: string | undefined;
}): AgentScopeCommand {
  const { command, args, scope, shell = DEFAULT_SHELL } = input;
  if (scope === undefined) {
    return { command: shell, args: ["-c", LAUNCH_SCRIPT, "t3-agent", command, ...args], shell };
  }
  return {
    command: shell,
    args: [
      "-c",
      SCOPED_LAUNCH_SCRIPT,
      "t3-agent",
      scope.runtimeDir,
      scope.systemdRun,
      "--user",
      "--scope",
      "--quiet",
      `--slice=${scope.slice}`,
      `--unit=${scope.unit}`,
      ...scope.options,
      "--",
      command,
      ...args,
    ],
    shell,
  };
}
