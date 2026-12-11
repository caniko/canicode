// @effect-diagnostics nodeBuiltinImport:off -- The synchronous shell probe runs real commands with isolated config files.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { DesktopHostTelemetryMessage } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  anchorResolvedExecutablePath,
  applyShellEnvironment,
  canonicalWindowsCachePath,
  pathSetupCommand,
  CommandAvailability,
  CommandResolutionCache,
  makePathDirectoryListings,
  PathDirectoryListings,
  type CommandAvailabilityChecker,
  gitForWindowsBash,
  inspectPosixEnvNodeShebang,
  isCommandAvailable,
  listLoginShellCandidates,
  mergePathEntries,
  mergePathValues,
  npmShimExecutable,
  preserveWindowsVerbatimNamespace,
  readPosixEnvNodeShebangArgs,
  resolvePhysicalDirectoryPath,
  splitPhysicalPathRoot,
  preferGitForWindowsBinary,
  readEnvironmentFromLoginShell,
  readEnvironmentFromWindowsShell,
  resolveCommandPath,
  resolveNativeHostInterpreter,
  resolveSpawnCommand,
  resolveWindowsEnvironment,
  runsGitWithoutConsole,
  SpawnExecutableResolution,
  WindowsShellEnvironment,
  type WindowsShellEnvironmentReader,
  XcodeGitLocation,
} from "./shell.ts";

const nativePlatform = HostProcess.Platform.defaultValue();

const decodeDesktopHostMessage = Schema.decodeUnknownSync(DesktopHostTelemetryMessage);

const nativeProbe = vi.hoisted(() => ({
  execFile: vi.fn<typeof import("node:child_process").execFile>(),
  original: undefined as unknown as typeof import("node:child_process").execFile,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  nativeProbe.original = original.execFile;
  return { ...original, execFile: nativeProbe.execFile.mockImplementation(original.execFile) };
});

const withWindowsEnvironmentMocks = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  readEnvironment: (
    ...args: Parameters<WindowsShellEnvironmentReader>
  ) => Partial<Record<string, string>>,
  commandAvailable: CommandAvailabilityChecker,
) =>
  effect.pipe(
    Effect.provideService(WindowsShellEnvironment, (...args) =>
      Effect.sync(() => readEnvironment(...args)),
    ),
    Effect.provideService(CommandAvailability, commandAvailable),
  );

describe("readEnvironmentFromLoginShell", () => {
  it("extracts multiple environment variables from a login shell command", () => {
    const execFile = vi.fn<
      (
        file: string,
        args: ReadonlyArray<string>,
        options: { encoding: "utf8"; timeout: number },
      ) => string
    >(() =>
      [
        "__T3CODE_ENV_PATH_START__",
        "/a:/b",
        "__T3CODE_ENV_PATH_END__",
        "__T3CODE_ENV_SSH_AUTH_SOCK_START__",
        "/tmp/secretive.sock",
        "__T3CODE_ENV_SSH_AUTH_SOCK_END__",
      ].join("\n"),
    );

    expect(readEnvironmentFromLoginShell("/bin/zsh", ["PATH", "SSH_AUTH_SOCK"], execFile)).toEqual({
      PATH: "/a:/b",
      SSH_AUTH_SOCK: "/tmp/secretive.sock",
    });
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(execFile).toHaveBeenCalledWith("/bin/zsh", expect.any(Array), {
      encoding: "utf8",
      timeout: 5000,
      killSignal: "SIGKILL",
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
  });
});

describe("listLoginShellCandidates", () => {
  it("returns env shell, user shell, then the platform fallback without duplicates", () => {
    expect(listLoginShellCandidates("darwin", " /opt/homebrew/bin/nu ", "/bin/zsh")).toEqual([
      "/opt/homebrew/bin/nu",
      "/bin/zsh",
    ]);
  });
});

describe("mergePathEntries", () => {
  it("prefers login-shell PATH entries and keeps inherited extras", () => {
    expect(
      mergePathEntries("/opt/homebrew/bin:/usr/bin", "/Users/test/.local/bin:/usr/bin", "darwin"),
    ).toBe("/opt/homebrew/bin:/usr/bin:/Users/test/.local/bin");
    expect(mergePathEntries("/opt/bin :/opt/bin", "/opt/bin :/usr/bin", "linux")).toBe(
      "/opt/bin :/opt/bin:/usr/bin",
    );
  });
});

describe("readEnvironmentFromWindowsShell", () => {
  effectIt.effect("extracts environment variables from a PowerShell command", () =>
    Effect.gen(function* () {
      const execFile = vi.fn<
        (
          file: string,
          args: ReadonlyArray<string>,
          options: { encoding: "utf8"; timeout: number },
        ) => string
      >(
        () =>
          "__T3CODE_ENV_PATH_START__\nC:\\Users\\testuser\\AppData\\Roaming\\npm\n__T3CODE_ENV_PATH_END__\n",
      );

      expect(
        yield* readEnvironmentFromWindowsShell(["PATH"], {}, (...args) =>
          Effect.sync(() => Option.liftThrowable(execFile)(...args)),
        ),
      ).toEqual({
        PATH: "C:\\Users\\testuser\\AppData\\Roaming\\npm",
      });
      expect(execFile).toHaveBeenCalledWith(
        "pwsh.exe",
        expect.arrayContaining(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]),
        { encoding: "utf8", timeout: 5000 },
      );
      expect(execFile.mock.calls[0]?.[1].at(-1)).toContain(
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
      );
    }),
  );

  effectIt.effect("strips CRLF delimiters from captured PowerShell values", () =>
    Effect.gen(function* () {
      const execFile = vi.fn<
        (
          file: string,
          args: ReadonlyArray<string>,
          options: { encoding: "utf8"; timeout: number },
        ) => string
      >(
        () =>
          "__T3CODE_ENV_FNM_DIR_START__\r\nC:\\Users\\testuser\\AppData\\Roaming\\fnm\r\n__T3CODE_ENV_FNM_DIR_END__\r\n",
      );

      expect(
        yield* readEnvironmentFromWindowsShell(["FNM_DIR"], {}, (...args) =>
          Effect.sync(() => Option.liftThrowable(execFile)(...args)),
        ),
      ).toEqual({
        FNM_DIR: "C:\\Users\\testuser\\AppData\\Roaming\\fnm",
      });
    }),
  );

  effectIt.effect.runIf(HostProcess.Platform.defaultValue() === "win32")(
    "reads a non-ASCII value from the real shell",
    () =>
      Effect.gen(function* () {
        const name = "T3CODE_TEST_NON_ASCII_PATH";
        const value = "C:\\Users\\Jürgen\\Grüße";
        vi.stubEnv(name, value);
        try {
          expect(yield* readEnvironmentFromWindowsShell([name])).toEqual({ [name]: value });
        } finally {
          vi.unstubAllEnvs();
        }
      }),
  );

  effectIt.effect("falls back to Windows PowerShell when pwsh.exe is unavailable", () =>
    Effect.gen(function* () {
      const execFile = vi.fn<
        (
          file: string,
          args: ReadonlyArray<string>,
          options: { encoding: "utf8"; timeout: number },
        ) => string
      >((file) => {
        if (file === "pwsh.exe") {
          throw new Error("spawn pwsh.exe ENOENT");
        }
        return "__T3CODE_ENV_PATH_START__\nC:\\Tools\n__T3CODE_ENV_PATH_END__\n";
      });

      expect(
        yield* readEnvironmentFromWindowsShell(["PATH"], {}, (...args) =>
          Effect.sync(() => Option.liftThrowable(execFile)(...args)),
        ),
      ).toEqual({
        PATH: "C:\\Tools",
      });
      expect(execFile).toHaveBeenNthCalledWith(1, "pwsh.exe", expect.any(Array), {
        encoding: "utf8",
        timeout: 5000,
      });
      expect(execFile).toHaveBeenNthCalledWith(2, "powershell.exe", expect.any(Array), {
        encoding: "utf8",
        timeout: 5000,
      });
    }),
  );
});

describe("mergePathValues", () => {
  it("sanitizes and dedupes Windows entries while preserving preferred order", () => {
    expect(
      mergePathValues(
        'C:\\Users\\testuser\\AppData\\Roaming\\npm;"C:\\Program Files\\nodejs"',
        "c:\\users\\testuser\\appdata\\roaming\\npm;C:\\Windows\\System32",
        "win32",
      ),
    ).toBe(
      "C:\\Users\\testuser\\AppData\\Roaming\\npm;C:\\Program Files\\nodejs;C:\\Windows\\System32",
    );
  });
});

effectIt.layer(NodeServices.layer)("resolveCommandPath", (it) => {
  it.effect("returns the listed casing of a Windows executable found by case folding", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-listed-casing-" });
      const executable = path.join(cwd, "audit-command.cmd");
      yield* fs.writeFileString(executable, "@echo off\n");

      const resolved = yield* resolveCommandPath("audit-command", {
        env: { PATH: cwd, PATHEXT: ".CMD" },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
        Effect.provideServiceEffect(PathDirectoryListings, makePathDirectoryListings),
      );
      expect(resolved).toBe(executable);
    }),
  );

  // Seconds; the tests below run their clock a minute later, past the window in which a listing is not kept.
  const AGED_MTIME = 4_102_444_800;
  const afterAgedMtime = TestClock.setTime((AGED_MTIME + 60) * 1000);

  it.effect("reuses PATH listings across lookups until a directory changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const first = yield* fs.makeTempDirectoryScoped();
      const second = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(path.join(first, "cursor.CMD"), "");
      yield* fs.writeFileString(path.join(first, "MyToolLongName.cmd"), "");
      yield* fs.writeFileString(path.join(second, "cursor.EXE"), "");
      yield* fs.utimes(first, AGED_MTIME, AGED_MTIME);
      yield* fs.utimes(second, AGED_MTIME, AGED_MTIME);
      yield* afterAgedMtime;
      const env = { PATH: `${first};${second}`, PATHEXT: ".EXE;.CMD" };
      // Windows resolves an 8.3 alias that a directory listing never names.
      const alias = path.join(first, "MYTOOL~1.CMD");
      const probed: Array<string> = [];
      const listed: Array<string> = [];
      yield* Effect.gen(function* () {
        expect(yield* resolveCommandPath("cursor", { env })).toBe(path.join(first, "cursor.CMD"));
        expect(yield* isCommandAvailable("absent", { env })).toBe(false);
        expect(yield* isCommandAvailable("also-absent", { env })).toBe(false);
        expect(yield* resolveCommandPath("MYTOOL~1", { env })).toBe(alias);
        expect(listed).toEqual([first, second]);
        yield* fs.writeFileString(path.join(second, "late.EXE"), "");
        yield* fs.utimes(second, AGED_MTIME + 30, AGED_MTIME + 30);
        expect(yield* resolveCommandPath("late", { env })).toBe(path.join(second, "late.EXE"));
        expect(listed).toEqual([first, second, second]);
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          stat: (file) => {
            if (file !== first && file !== second) probed.push(file);
            return fs.stat(file === alias ? path.join(first, "MyToolLongName.cmd") : file);
          },
          readDirectory: (directory, options) => {
            listed.push(directory);
            return fs.readDirectory(directory, options);
          },
        }),
      );
      expect(probed).toEqual([
        path.join(first, "cursor.CMD"),
        path.join(first, "MYTOOL~1.EXE"),
        path.join(first, "MYTOOL~1.exe"),
        alias,
        path.join(second, "late.EXE"),
      ]);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(CommandResolutionCache, new Map()),
      Effect.provideServiceEffect(PathDirectoryListings, makePathDirectoryListings),
    ),
  );
});

describe("runsGitWithoutConsole", () => {
  const git = "C:\\Program Files\\Git\\ucrt64\\bin\\git.exe";

  it.each([
    [["rev-parse", "--git-path", "index"], true],
    [["--git-dir", "C:\\repo\\.git", "symbolic-ref", "refs/remotes/origin/HEAD"], true],
    [["rev-parse", "HEAD"], false],
    [["config", "--get", "--edit"], false],
  ])("Git for Windows %j without a console: %s", (args, expected) => {
    expect(runsGitWithoutConsole("win32", git, args)).toBe(expected);
  });

  it.each([
    ["win32", "C:\\Program Files\\Git\\cmd\\git.exe"],
    ["linux", git],
  ] as const)("keeps the console on %s for %s", (platform, executable) => {
    expect(runsGitWithoutConsole(platform, executable, ["rev-parse", "--show-toplevel"])).toBe(
      false,
    );
  });
});

describe("preferGitForWindowsBinary", () => {
  const files =
    (...paths: Array<string>) =>
    (filePath: string) =>
      paths.includes(filePath);

  it("runs the git.exe Git for Windows' launcher would start", () => {
    expect(
      preferGitForWindowsBinary(
        "C:\\Program Files\\Git\\cmd\\git.EXE",
        {},
        files(
          "C:\\Program Files\\Git\\ucrt64\\bin\\git.exe",
          "C:\\Program Files\\Git\\mingw64\\bin\\git.exe",
        ),
      ),
    ).toBe("C:\\Program Files\\Git\\ucrt64\\bin\\git.exe");
    expect(
      preferGitForWindowsBinary(
        "D:\\PortableGit\\bin\\git.exe",
        {},
        files("D:\\PortableGit\\mingw64\\bin\\git.exe"),
      ),
    ).toBe("D:\\PortableGit\\mingw64\\bin\\git.exe");
    expect(
      preferGitForWindowsBinary(
        "C:\\Program Files\\Git\\cmd\\git.exe",
        {},
        files("C:\\Program Files\\Git\\clangarm64\\bin\\git.exe"),
      ),
    ).toBe("C:\\Program Files\\Git\\clangarm64\\bin\\git.exe");
  });
});

describe("gitForWindowsBash", () => {
  const bash = "C:\\Program Files\\Git\\bin\\bash.exe";
  const isBash = (filePath: string) => filePath === bash;

  it.each([
    "C:\\Program Files\\Git\\cmd\\git.exe",
    "C:\\Program Files\\Git\\mingw64\\bin\\git.exe",
  ])("finds Git Bash from %s", (git) => {
    expect(gitForWindowsBash(git, isBash)).toBe(bash);
  });
});

// Byte for byte what `npm install -g opencode-ai` writes as `opencode.cmd`.
const NPM_OPENCODE_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  '"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe"   %*',
  "",
].join("\r\n");

describe("npmShimExecutable", () => {
  const shimPath = "C:\\Users\\me\\AppData\\Roaming\\npm\\opencode.cmd";
  const executable =
    "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe";
  const exists = (filePath: string) => filePath === executable;

  it("finds the executable npm's shim runs", () => {
    expect(npmShimExecutable(shimPath, () => NPM_OPENCODE_SHIM, exists)).toBe(executable);
    expect(
      npmShimExecutable(shimPath.replace(".cmd", ".CMD"), () => NPM_OPENCODE_SHIM, exists),
    ).toBe(executable);
  });

  it("keeps a shim that does more than run the executable", () => {
    const withSetting = NPM_OPENCODE_SHIM.replace(
      "SETLOCAL",
      "SETLOCAL\r\nSET OPENCODE_CONFIG=C:\\x",
    );
    expect(npmShimExecutable(shimPath, () => withSetting, exists)).toBeUndefined();
    const nodeScript = NPM_OPENCODE_SHIM.replace(
      '"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe"   %*',
      '"%_prog%"  "%dp0%\\node_modules\\opencode-ai\\bin\\opencode.js" %*',
    );
    expect(
      npmShimExecutable(
        shimPath,
        () => nodeScript,
        () => true,
      ),
    ).toBeUndefined();
  });
});

effectIt.layer(NodeServices.layer)("resolveSpawnCommand", (it) => {
  it.effect("preserves PATH and PATHEXT order and discovers executables after a miss", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-spawn-" });
        const fixture = NodePath.join(directory, "tool.EXE");
        yield* fs.writeFileString(fixture, "");
        const stat = yield* Effect.promise(() => NodeFS.promises.stat(fixture));
        const files = new Set<string>();
        using _stat = vi.spyOn(NodeFS.promises, "stat").mockImplementation(async (candidate) => {
          if (!files.has(String(candidate))) throw new Error("not found");
          return stat;
        });
        const lookup = resolveSpawnCommand("tool", ["status"], {
          env: { PATH: "C:\\first;C:\\later", PATHEXT: ".EXE;.CMD" },
        });
        expect((yield* lookup).command).toBe("tool");
        files.add("C:\\first\\tool.CMD");
        files.add("C:\\first\\tool.EXE");
        files.add("C:\\later\\tool.EXE");
        expect(yield* lookup).toEqual({
          command: "C:\\first\\tool.EXE",
          args: ["status"],
          shell: false,
        });
        files.delete("C:\\first\\tool.EXE");
        expect((yield* lookup).command).toBe("C:\\first\\tool.EXE");
        expect(
          yield* Effect.promise(async () =>
            SpawnExecutableResolution.defaultValue()("tool", "win32", {
              PATH: "C:\\first;C:\\later",
              PATHEXT: ".EXE;.CMD",
            }),
          ),
        ).toBe("C:\\first\\tool.CMD");
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
      ),
    ),
  );

  it.effect("runs Windows executables directly without a shell", () =>
    Effect.gen(function* () {
      const command = yield* resolveSpawnCommand("node.exe", ["script.js", "hello & goodbye"], {
        env: { PATH: "", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
      );

      expect(command).toEqual({
        command: "node.exe",
        args: ["script.js", "hello & goodbye"],
        shell: false,
      });
    }),
  );

  it.effect("builds one escaped cmd.exe line for Windows command shims", () =>
    Effect.gen(function* () {
      const command = yield* resolveSpawnCommand(
        "vp",
        [
          "run",
          "value & calc",
          "%PATH%",
          'quote"value',
          "C:\\dir with space\\",
          'slash\\"quote',
          "x|y<z>^",
        ],
        { env: { PATH: "", PATHEXT: ".COM;.EXE;.BAT;.CMD" } },
      ).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
        Effect.provideService(
          SpawnExecutableResolution,
          () => "C:\\Program Files\\npm & tools\\vp.cmd",
        ),
      );

      // No args alongside `shell: true`: Node prints DEP0190 for that pairing.
      expect(command).toEqual({
        command: [
          String.raw`^"C:\Program^ Files\npm^ ^&^ tools\vp.cmd^"`,
          String.raw`^"run^"`,
          String.raw`^"value^ ^&^ calc^"`,
          String.raw`^"^%PATH^%^"`,
          String.raw`^"quote\^"value^"`,
          String.raw`^"C:\dir^ with^ space\\^"`,
          String.raw`^"slash\\\^"quote^"`,
          String.raw`^"x^|y^<z^>^^^"`,
        ].join(" "),
        args: [],
        shell: true,
      });
    }),
  );

  it.effect("resolves against the effective environment when extending host env", () =>
    Effect.gen(function* () {
      let resolvedEnvironment: NodeJS.ProcessEnv | undefined;
      yield* resolveSpawnCommand("codex", ["app-server"], {
        env: { CODEX_HOME: "C:\\Users\\tester\\.codex" },
        extendEnv: true,
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
        Effect.provideService(HostProcess.Environment, {
          PATH: "C:\\Users\\tester\\AppData\\Roaming\\npm",
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        }),
        Effect.provideService(SpawnExecutableResolution, (_command, _platform, env) => {
          resolvedEnvironment = env;
          return "C:\\Users\\tester\\AppData\\Roaming\\npm\\codex.cmd";
        }),
      );

      expect(resolvedEnvironment).toEqual({
        PATH: "C:\\Users\\tester\\AppData\\Roaming\\npm",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        CODEX_HOME: "C:\\Users\\tester\\.codex",
      });
    }),
  );

  describe("macOS git", () => {
    // Files that exist, the git first on PATH, and what `xcrun --find git` prints.
    const setup = (options: {
      readonly platform?: NodeJS.Platform;
      readonly gitOnPath: string;
      readonly xcrunGit: string | undefined;
    }) => {
      const files = new Set([options.gitOnPath, ...(options.xcrunGit ? [options.xcrunGit] : [])]);
      const host = { xcrunGit: options.xcrunGit, xcrunCalls: 0 };
      const resolve = resolveSpawnCommand("git", ["status"], { env: { PATH: "/fake/bin" } }).pipe(
        Effect.map((resolved) => resolved.command),
        Effect.provideService(HostProcess.Platform, options.platform ?? "darwin"),
        Effect.provideService(SpawnExecutableResolution, (command) =>
          command === "git" ? options.gitOnPath : files.has(command) ? command : undefined,
        ),
        Effect.provideService(XcodeGitLocation, () => {
          host.xcrunCalls += 1;
          return host.xcrunGit;
        }),
      );
      return { files, host, resolve };
    };

    const XCODE_GIT = "/Applications/Xcode.app/Contents/Developer/usr/bin/git";

    it.effect("runs the git behind the xcrun shim and looks it up once", () =>
      Effect.gen(function* () {
        const { host, resolve } = setup({ gitOnPath: "/usr/bin/git", xcrunGit: XCODE_GIT });
        expect(yield* resolve).toBe(XCODE_GIT);
        expect(yield* resolve).toBe(XCODE_GIT);
        expect(host.xcrunCalls).toBe(1);
      }).pipe(Effect.provideService(CommandResolutionCache, new Map())),
    );

    it.effect("keeps git when PATH has another git or the host is not macOS", () =>
      Effect.gen(function* () {
        const homebrew = setup({ gitOnPath: "/opt/homebrew/bin/git", xcrunGit: XCODE_GIT });
        expect(yield* homebrew.resolve).toBe("git");
        expect(homebrew.host.xcrunCalls).toBe(0);

        const linux = setup({ platform: "linux", gitOnPath: "/usr/bin/git", xcrunGit: XCODE_GIT });
        expect(yield* linux.resolve).toBe("git");
      }).pipe(Effect.provideService(CommandResolutionCache, new Map())),
    );
  });

  it.effect("does not fall back to a shell for unresolved Windows commands", () =>
    Effect.gen(function* () {
      const command = yield* resolveSpawnCommand("missing & calc", ["unsafe & value"], {
        env: { PATH: "", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
      );

      expect(command).toEqual({
        command: "missing & calc",
        args: ["unsafe & value"],
        shell: false,
      });
    }),
  );
});

effectIt.layer(NodeServices.layer)("resolveWindowsEnvironment", (it) => {
  it.effect("uses known CLI directories as a fallback without changing shell PATH priority", () =>
    Effect.gen(function* () {
      const readEnvironment = vi.fn(
        (_names: ReadonlyArray<string>, options?: { loadProfile?: boolean }) =>
          options?.loadProfile
            ? { PATH: "C:\\Profile\\Bin" }
            : { PATH: "C:\\Shell\\Bin;C:\\Windows\\System32" },
      );
      const commandAvailable = vi.fn(() => Effect.succeed(true));

      expect(
        yield* withWindowsEnvironmentMocks(
          resolveWindowsEnvironment({
            PATH: "C:\\Windows\\System32",
            APPDATA: "C:\\Users\\testuser\\AppData\\Roaming",
            LOCALAPPDATA: "C:\\Users\\testuser\\AppData\\Local",
            USERPROFILE: "C:\\Users\\testuser",
          }),
          readEnvironment,
          commandAvailable,
        ),
      ).toEqual({
        PATH: [
          "C:\\Shell\\Bin",
          "C:\\Windows\\System32",
          "C:\\Users\\testuser\\AppData\\Roaming\\npm",
          "C:\\Users\\testuser\\AppData\\Local\\Programs\\nodejs",
          "C:\\Users\\testuser\\AppData\\Local\\Volta\\bin",
          "C:\\Users\\testuser\\AppData\\Local\\pnpm",
          "C:\\Users\\testuser\\.local\\bin",
          "C:\\Users\\testuser\\.bun\\bin",
          "C:\\Users\\testuser\\scoop\\shims",
        ].join(";"),
      });
      expect(readEnvironment).toHaveBeenCalledTimes(1);
      expect(readEnvironment).toHaveBeenCalledWith(["PATH"], { loadProfile: false });
      expect(commandAvailable).toHaveBeenCalledWith(
        "node",
        expect.objectContaining({ env: expect.any(Object) }),
      );
    }),
  );

  it.effect("loads the PowerShell profile when baseline env cannot resolve node", () =>
    Effect.gen(function* () {
      const readEnvironment = vi.fn(
        (_names: ReadonlyArray<string>, options?: { loadProfile?: boolean }) =>
          options?.loadProfile
            ? {
                PATH: "C:\\Profile\\Node;C:\\Windows\\System32",
                FNM_DIR: "C:\\Users\\testuser\\AppData\\Roaming\\fnm",
                FNM_MULTISHELL_PATH: "C:\\Users\\testuser\\AppData\\Local\\fnm_multishells\\123",
              }
            : { PATH: "C:\\Shell\\Bin;C:\\Windows\\System32" },
      );
      const commandAvailable = vi.fn(() => Effect.succeed(false));

      expect(
        yield* withWindowsEnvironmentMocks(
          resolveWindowsEnvironment({
            PATH: "C:\\Windows\\System32",
            APPDATA: "C:\\Users\\testuser\\AppData\\Roaming",
            LOCALAPPDATA: "C:\\Users\\testuser\\AppData\\Local",
            USERPROFILE: "C:\\Users\\testuser",
          }),
          readEnvironment,
          commandAvailable,
        ),
      ).toEqual({
        PATH: [
          "C:\\Profile\\Node",
          "C:\\Windows\\System32",
          "C:\\Shell\\Bin",
          "C:\\Users\\testuser\\AppData\\Roaming\\npm",
          "C:\\Users\\testuser\\AppData\\Local\\Programs\\nodejs",
          "C:\\Users\\testuser\\AppData\\Local\\Volta\\bin",
          "C:\\Users\\testuser\\AppData\\Local\\pnpm",
          "C:\\Users\\testuser\\.local\\bin",
          "C:\\Users\\testuser\\.bun\\bin",
          "C:\\Users\\testuser\\scoop\\shims",
        ].join(";"),
        FNM_DIR: "C:\\Users\\testuser\\AppData\\Roaming\\fnm",
        FNM_MULTISHELL_PATH: "C:\\Users\\testuser\\AppData\\Local\\fnm_multishells\\123",
      });
      expect(readEnvironment).toHaveBeenNthCalledWith(1, ["PATH"], { loadProfile: false });
      expect(readEnvironment).toHaveBeenNthCalledWith(
        2,
        ["PATH", "FNM_DIR", "FNM_MULTISHELL_PATH"],
        {
          loadProfile: true,
        },
      );
      expect(commandAvailable).toHaveBeenCalledTimes(1);
    }),
  );
});

describe("desktop shell environment updates", () => {
  it.each(["win32", "linux"] as const)(
    "applies shell updates with %s PATH semantics",
    (platform) => {
      const message = decodeDesktopHostMessage({
        version: 1,
        type: "shellEnvironment",
        discovered: true,
        platform,
        environment: {
          PATH: "C:\\fresh",
          FNM_DIR: null,
          __MISE_DIFF: null,
          SSH_AUTH_SOCK: "/current.sock",
          NODE_OPTIONS: "--bad",
        },
      });
      expect(message.type).toBe("shellEnvironment");
      if (message.type !== "shellEnvironment") throw new Error("Expected shell environment update");
      const env: NodeJS.ProcessEnv = {
        Path: "C:\\stale",
        FNM_DIR: "stale",
        __MISE_DIFF: "stale",
        UNRELATED: "keep",
      };
      applyShellEnvironment(env, message.environment, platform);
      expect(env).toEqual({
        PATH: "C:\\fresh",
        ...(platform === "win32" ? {} : { Path: "C:\\stale" }),
        SSH_AUTH_SOCK: "/current.sock",
        UNRELATED: "keep",
      });
      env.Path = "C:\\stale";
      env.path = "C:\\other";
      applyShellEnvironment(env, { PATH: null, SSH_AUTH_SOCK: null }, platform);
      expect(env).toEqual({
        ...(platform === "win32" ? {} : { Path: "C:\\stale", path: "C:\\other" }),
        UNRELATED: "keep",
      });
    },
  );
});

describe("pathSetupCommand", () => {
  // Undefined where a pasted line could break things: Windows (it would flatten %VAR% entries in
  // the registry PATH), macOS bash (several startup files), other shells, and unsafe paths.
  it.each([
    [
      "/home/theo/.local/bin",
      "/bin/bash",
      "linux",
      `printf '\\n%s\\n' 'export PATH="$PATH:/home/theo/.local/bin"' >> ~/.bashrc`,
    ],
    [
      "/Users/theo/.local/bin",
      "/usr/bin/fish",
      "linux",
      `mkdir -p ~/.config/fish && printf '\\n%s\\n' 'fish_add_path --append --path $HOME/.local/bin' >> ~/.config/fish/config.fish`,
    ],
    [
      "/opt/t3/bin",
      "/bin/zsh",
      "linux",
      `printf '\\n%s\\n' 'export PATH="$PATH:/opt/t3/bin"' >> ~/.zshrc`,
    ],
    ["C:\\Users\\theo\\.local\\bin", "pwsh", "win32", undefined],
    ["/Users/theo/it's here", "/bin/zsh", "darwin", undefined],
  ] as const)("%s with %s on %s", (directory, shell, platform, expected) => {
    expect(pathSetupCommand({ directory, home: "/Users/theo", shell, platform })).toBe(expected);
  });
});

describe("anchorResolvedExecutablePath and physical PATH preservation (S16/S22/S24)", () => {
  it("anchors POSIX and Windows root-relative/drive-relative hits without folding POSIX symlink/..", () => {
    expect(anchorResolvedExecutablePath("/opt/bin/pi", "linux", "/srv/app")).toBe("/opt/bin/pi");
    expect(anchorResolvedExecutablePath("symlink/../bin/pi", "linux", "/srv/app")).toBe(
      "/srv/app/symlink/../bin/pi",
    );
    expect(anchorResolvedExecutablePath("C:\\tools\\claude.exe", "win32", "C:\\server")).toBe(
      "C:\\tools\\claude.exe",
    );
    expect(anchorResolvedExecutablePath("\\\\srv\\share\\claude.exe", "win32", "C:\\server")).toBe(
      "\\\\srv\\share\\claude.exe",
    );
    expect(anchorResolvedExecutablePath("\\bin\\claude.exe", "win32", "C:\\server")).toBe(
      "C:\\bin\\claude.exe",
    );
    expect(
      anchorResolvedExecutablePath("\\claude-config", "win32", "\\\\server\\share\\workspace"),
    ).toBe("\\\\server\\share\\claude-config");
    expect(
      anchorResolvedExecutablePath("/claude-config", "win32", "//server/share/workspace"),
    ).toBe("\\\\server\\share\\claude-config");
    expect(anchorResolvedExecutablePath("\\claude-config", "win32", "\\\\server\\share")).toBe(
      "\\\\server\\share\\claude-config",
    );
    expect(
      anchorResolvedExecutablePath(
        "\\claude-config",
        "win32",
        "\\\\?\\UNC\\server\\share\\workspace",
      ),
    ).toBe("\\\\?\\UNC\\server\\share\\claude-config");
    expect(anchorResolvedExecutablePath("\\claude-config", "win32", "\\\\?\\C:\\workspace")).toBe(
      "\\\\?\\C:\\claude-config",
    );
    expect(anchorResolvedExecutablePath("C:bin\\claude.exe", "win32", "C:\\server")).toBe(
      "C:\\server\\bin\\claude.exe",
    );
    expect(anchorResolvedExecutablePath("D:bin\\claude.exe", "win32", "C:\\server")).toBe(
      nativePlatform === "win32"
        ? NodePath.win32.resolve("D:bin\\claude.exe")
        : "D:bin\\claude.exe",
    );
    expect(anchorResolvedExecutablePath("bin\\claude.exe", "win32", "C:\\server")).toBe(
      "C:\\server\\bin\\claude.exe",
    );
  });

  effectIt.layer(NodeServices.layer)(
    "resolves POSIX symlink/.. physically and Windows mixed-case pAtH",
    (it) => {
      it.effect.skipIf(nativePlatform === "win32")(
        "preserves symlink/.. PATH segments without lexical folding before probing (S24)",
        () =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-shell-s24-" });
            const realParent = NodePath.join(root, "real-parent");
            const realNested = NodePath.join(realParent, "nested");
            const decoy = NodePath.join(root, "decoy");
            yield* fs.makeDirectory(realNested, { recursive: true });
            yield* fs.makeDirectory(decoy, { recursive: true });
            const linkPath = NodePath.join(decoy, "link");
            yield* fs.symlink(realNested, linkPath);
            const realTool = NodePath.join(realParent, "mytool");
            yield* fs.writeFileString(realTool, "#!/bin/sh\nexit 0\n");
            yield* fs.chmod(realTool, 0o755);

            // Lexical folding of `${decoy}/link/..` would probe `${decoy}/mytool` (missing),
            // while physical traversal reaches `${realParent}/mytool`.
            const pathEntry = `${linkPath}/..`;
            const foundCommandPath = yield* resolveCommandPath("mytool", {
              env: { PATH: pathEntry },
            }).pipe(Effect.provideService(HostProcess.Platform, "linux"));
            expect(foundCommandPath).toBe(`${pathEntry}/mytool`);

            const defaultResolver = SpawnExecutableResolution.defaultValue();
            const foundSpawn = yield* Effect.promise(() =>
              Promise.resolve(defaultResolver("mytool", "linux", { PATH: pathEntry })),
            );
            expect(foundSpawn).toBe(`${pathEntry}/mytool`);
          }),
      );

      it.effect("reads arbitrary Windows PATH casing such as pAtH (S22)", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const binDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-shell-win-path-case-" });
          const exePath = NodePath.join(binDir, "mytool.exe");
          yield* fs.writeFileString(exePath, "");
          const resolved = yield* resolveCommandPath("mytool", {
            env: { pAtH: binDir, PATHEXT: ".EXE" },
          }).pipe(Effect.provideService(HostProcess.Platform, "win32"));
          expect(resolved).not.toBeNull();
          expect(resolved?.toLowerCase().endsWith("mytool.exe")).toBe(true);
        }),
      );

      it.effect(
        "preserves bare Windows drive PATH entry C: as C:pi.exe rather than C:\\pi.exe (S31)",
        () =>
          Effect.gen(function* () {
            const baseFs = yield* FileSystem.FileSystem;
            const probedPaths: string[] = [];
            const fakeFs = FileSystem.makeNoop({
              readDirectory: (dir) =>
                dir === "C:" ? Effect.succeed(["pi.exe"]) : baseFs.readDirectory(dir),
              stat: (filePath) =>
                Effect.suspend(() => {
                  probedPaths.push(filePath);
                  if (filePath === "C:") {
                    return Effect.succeed({
                      type: "Directory",
                      mtime: Option.none(),
                    } as FileSystem.File.Info);
                  }
                  return filePath === "C:pi.exe"
                    ? Effect.succeed({ type: "File" } as FileSystem.File.Info)
                    : baseFs.stat(filePath);
                }),
            });
            const resolved = yield* resolveCommandPath("pi", {
              env: { PATH: "C:", PATHEXT: ".EXE" },
            }).pipe(
              Effect.provideService(HostProcess.Platform, "win32"),
              Effect.provideService(FileSystem.FileSystem, fakeFs),
              Effect.provideService(CommandResolutionCache, new Map()),
            );
            expect(resolved).toBe("C:pi.exe");
            expect(probedPaths).toContain("C:pi.exe");
            expect(probedPaths).not.toContain("C:\\pi.exe");
          }),
      );

      it.effect.skipIf(nativePlatform === "win32")(
        "distinguishes explicit POSIX PATH='' (probes host cwd) from absent PATH (S37)",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              const tmpCwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-shell-s37-" });
              const realTmpCwd = yield* fs.realPath(tmpCwd);
              const toolPath = NodePath.join(realTmpCwd, "s37-cwd-tool");
              yield* fs.writeFileString(toolPath, "#!/bin/sh\nexit 0\n");
              yield* fs.chmod(toolPath, 0o755);

              const previousCwd = process.cwd();
              yield* Effect.acquireRelease(
                Effect.sync(() => process.chdir(realTmpCwd)),
                () => Effect.sync(() => process.chdir(previousCwd)),
              );

              const foundEmpty = yield* resolveCommandPath("s37-cwd-tool", {
                env: { PATH: "" },
              }).pipe(
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(CommandResolutionCache, new Map()),
              );
              expect(foundEmpty).toBe(toolPath);

              const defaultResolver = SpawnExecutableResolution.defaultValue();
              const foundSpawnEmpty = yield* Effect.promise(() =>
                Promise.resolve(defaultResolver("s37-cwd-tool", "linux", { PATH: "" })),
              );
              expect(foundSpawnEmpty).toBe(toolPath);

              const foundAbsent = yield* resolveCommandPath("s37-cwd-tool", {
                env: {},
              }).pipe(
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(CommandResolutionCache, new Map()),
              );
              expect(foundAbsent).toBeNull();

              const foundSpawnAbsent = yield* Effect.promise(() =>
                Promise.resolve(defaultResolver("s37-cwd-tool", "linux", {})),
              );
              expect(foundSpawnAbsent).toBeUndefined();

              // S47: POSIX exec ignores lowercase Path/path when uppercase PATH is absent.
              const foundLowerPath = yield* resolveCommandPath("s37-cwd-tool", {
                env: { Path: "" },
              }).pipe(
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(CommandResolutionCache, new Map()),
              );
              expect(foundLowerPath).toBeNull();
              const foundSpawnLowerPath = yield* Effect.promise(() =>
                Promise.resolve(defaultResolver("s37-cwd-tool", "linux", { Path: "" })),
              );
              expect(foundSpawnLowerPath).toBeUndefined();
            }),
          ),
      );

      it.effect(
        "starts extended UNC cwd walks at \\\\?\\UNC\\server\\share\\ and clamps .. at share root (S114)",
        () =>
          Effect.gen(function* () {
            expect(splitPhysicalPathRoot("\\\\?\\UNC\\server\\share\\workspace", true)).toEqual({
              root: "\\\\?\\UNC\\server\\share\\",
              remainder: "workspace",
            });
            expect(splitPhysicalPathRoot("\\\\?\\C:\\workspace", true)).toEqual({
              root: "\\\\?\\C:\\",
              remainder: "workspace",
            });

            const stated: string[] = [];
            const validDirs = new Set([
              "\\\\?\\UNC\\server\\share\\",
              "\\\\?\\UNC\\server\\share\\workspace",
              "\\\\?\\UNC\\server\\share\\other",
            ]);
            const fakeFs = FileSystem.makeNoop({
              stat: (filePath) =>
                Effect.suspend(() => {
                  stated.push(filePath);
                  return validDirs.has(filePath)
                    ? Effect.succeed({ type: "Directory" } as FileSystem.File.Info)
                    : Effect.fail(new Error(`ENOENT: ${filePath}`) as never);
                }),
              realPath: (filePath) => Effect.succeed(filePath),
            });

            const direct = yield* resolvePhysicalDirectoryPath(
              "\\\\?\\UNC\\server\\share\\workspace",
              true,
            ).pipe(Effect.provideService(FileSystem.FileSystem, fakeFs));
            expect(direct).toBe("\\\\?\\UNC\\server\\share\\workspace");
            expect(stated).not.toContain("\\\\?\\UNC\\server");

            // S124: verbatim `\\?\` paths skip Win32 normalization, so `..` is NOT folded into a
            // valid sibling; invalid verbatim paths return undefined while ordinary UNC paths clamp
            // `..` at the share root.
            stated.length = 0;
            const verbatimDots = yield* resolvePhysicalDirectoryPath(
              "\\\\?\\UNC\\server\\share\\workspace\\..\\..\\other",
              true,
            ).pipe(Effect.provideService(FileSystem.FileSystem, fakeFs));
            expect(verbatimDots).toBeUndefined();
            expect(stated).toEqual(["\\\\?\\UNC\\server\\share\\workspace\\..\\..\\other"]);

            // S125: preserve the verbatim namespace if native realPath (libuv on Windows) strips it.
            expect(
              preserveWindowsVerbatimNamespace("\\\\?\\C:\\work\\repo.", "C:\\work\\repo."),
            ).toBe("\\\\?\\C:\\work\\repo.");
            expect(
              preserveWindowsVerbatimNamespace(
                "\\\\?\\UNC\\server\\share\\repo.",
                "\\\\server\\share\\repo.",
              ),
            ).toBe("\\\\?\\UNC\\server\\share\\repo.");
            const libuvStrippingFs = FileSystem.makeNoop({
              stat: (filePath) =>
                filePath === "\\\\?\\C:\\work\\repo."
                  ? Effect.succeed({ type: "Directory" } as FileSystem.File.Info)
                  : Effect.fail(new Error(`ENOENT: ${filePath}`) as never),
              realPath: () => Effect.succeed("C:\\work\\repo."),
            });
            const preservedVerbatim = yield* resolvePhysicalDirectoryPath(
              "\\\\?\\C:\\work\\repo.",
              true,
            ).pipe(Effect.provideService(FileSystem.FileSystem, libuvStrippingFs));
            expect(preservedVerbatim).toBe("\\\\?\\C:\\work\\repo.");

            const uncStated: string[] = [];
            const uncFs = FileSystem.makeNoop({
              stat: (filePath) =>
                Effect.suspend(() => {
                  uncStated.push(filePath);
                  return filePath === "\\\\server\\share\\other"
                    ? Effect.succeed({ type: "Directory" } as FileSystem.File.Info)
                    : Effect.fail(new Error(`ENOENT: ${filePath}`) as never);
                }),
              realPath: (filePath) => Effect.succeed(filePath),
            });
            const clampedUnc = yield* resolvePhysicalDirectoryPath(
              "\\\\server\\share\\workspace\\..\\..\\other",
              true,
            ).pipe(Effect.provideService(FileSystem.FileSystem, uncFs));
            expect(clampedUnc).toBe("\\\\server\\share\\other");
            expect(uncStated).toEqual(["\\\\server\\share\\other"]);

            // S117: ordinary Win32 normalization folds `..` lexically before touching junctions,
            // so `C:\work\link\..\repo` resolves to `C:\work\repo` even if `C:\work\link` targets
            // `D:\other\sub`.
            const winStated: string[] = [];
            const winFs = FileSystem.makeNoop({
              stat: (filePath) =>
                Effect.suspend(() => {
                  winStated.push(filePath);
                  if (
                    filePath === "C:\\work" ||
                    filePath === "C:\\work\\link" ||
                    filePath === "C:\\work\\repo" ||
                    filePath === "D:\\other\\sub" ||
                    filePath === "D:\\other\\repo"
                  ) {
                    return Effect.succeed({ type: "Directory" } as FileSystem.File.Info);
                  }
                  return Effect.fail(new Error(`ENOENT: ${filePath}`) as never);
                }),
              realPath: (filePath) =>
                Effect.succeed(filePath === "C:\\work\\link" ? "D:\\other\\sub" : filePath),
            });
            const winNormalized = yield* resolvePhysicalDirectoryPath(
              "C:\\work\\link\\..\\repo",
              true,
            ).pipe(Effect.provideService(FileSystem.FileSystem, winFs));
            expect(winNormalized).toBe("C:\\work\\repo");
            expect(winStated).toEqual(["C:\\work\\repo"]);

            // S135 + S150 + S151: an ordinary Windows alias/junction whose realPath resolves to a
            // trailing-dot or reserved DOS device target (including superscript COM¹–COM³ / LPT¹–LPT³)
            // gets the verbatim namespace restored, while canonicalWindowsCachePath collapses
            // redundant \\?\ prefixes only for ordinary paths so cache keys/invalidation match.
            expect(preserveWindowsVerbatimNamespace("C:\\work\\alias", "C:\\work\\repo.")).toBe(
              "\\\\?\\C:\\work\\repo.",
            );
            expect(preserveWindowsVerbatimNamespace("C:\\work\\alias", "C:\\work\\COM\u00B9")).toBe(
              "\\\\?\\C:\\work\\COM\u00B9",
            );
            expect(
              preserveWindowsVerbatimNamespace("C:\\work\\alias", "C:\\work\\LPT\u00B3.txt"),
            ).toBe("\\\\?\\C:\\work\\LPT\u00B3.txt");
            expect(preserveWindowsVerbatimNamespace("C:\\work\\alias", "C:\\work\\normal")).toBe(
              "C:\\work\\normal",
            );
            expect(canonicalWindowsCachePath("\\\\?\\C:\\work\\repo")).toBe("C:\\work\\repo");
            expect(canonicalWindowsCachePath("\\\\?\\UNC\\server\\share\\repo")).toBe(
              "\\\\server\\share\\repo",
            );
            expect(canonicalWindowsCachePath("\\\\?\\C:\\work\\repo.")).toBe(
              "\\\\?\\C:\\work\\repo.",
            );
            expect(canonicalWindowsCachePath("\\\\?\\C:\\work\\COM\u00B9")).toBe(
              "\\\\?\\C:\\work\\COM\u00B9",
            );
            expect(canonicalWindowsCachePath("\\\\?\\UNC\\server\\share\\repo.")).toBe(
              "\\\\?\\UNC\\server\\share\\repo.",
            );
            expect(canonicalWindowsCachePath("\\\\?\\Volume{1234}\\repo")).toBe(
              "\\\\?\\Volume{1234}\\repo",
            );
            // S156: Windows directories at or above MAX_PATH (248 chars) always retain `\\?\`
            // so `preserveWindowsVerbatimNamespace` and `canonicalWindowsCachePath` stay identical.
            const longWinDir = `C:\\work\\${"a".repeat(250)}`;
            expect(preserveWindowsVerbatimNamespace(longWinDir, longWinDir)).toBe(
              `\\\\?\\${longWinDir}`,
            );
            expect(canonicalWindowsCachePath(`\\\\?\\${longWinDir}`)).toBe(`\\\\?\\${longWinDir}`);
            const junctionToVerbatimFs = FileSystem.makeNoop({
              stat: (filePath) =>
                filePath === "C:\\work\\alias"
                  ? Effect.succeed({ type: "Directory" } as FileSystem.File.Info)
                  : Effect.fail(new Error(`ENOENT: ${filePath}`) as never),
              realPath: () => Effect.succeed("C:\\work\\repo."),
            });
            const aliasResolved = yield* resolvePhysicalDirectoryPath("C:\\work\\alias", true).pipe(
              Effect.provideService(FileSystem.FileSystem, junctionToVerbatimFs),
            );
            expect(aliasResolved).toBe("\\\\?\\C:\\work\\repo.");
          }),
      );

      it.effect("resolves explicit node.exe independently of Windows PATHEXT=.CMD (S132)", () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const binDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-shell-s132-" });
            const nodeExe = NodePath.join(binDir, "node.exe");
            const decoyCmd = NodePath.join(binDir, "node.exe.cmd");
            yield* fs.writeFileString(nodeExe, "");
            yield* fs.writeFileString(decoyCmd, "@echo off\r\n");

            const foundCommand = yield* resolveCommandPath("node.exe", {
              env: { PATH: binDir, PATHEXT: ".CMD" },
            }).pipe(
              Effect.provideService(HostProcess.Platform, "win32"),
              Effect.provideService(CommandResolutionCache, new Map()),
            );
            expect(foundCommand?.toLowerCase().endsWith("node.exe")).toBe(true);
            expect(foundCommand?.toLowerCase().endsWith("node.exe.cmd")).toBe(false);

            const previousCwd = process.cwd();
            yield* Effect.acquireRelease(
              Effect.sync(() => process.chdir(binDir)),
              () => Effect.sync(() => process.chdir(previousCwd)),
            );
            const defaultResolver = SpawnExecutableResolution.defaultValue();
            const foundSpawn = yield* Effect.promise(() =>
              Promise.resolve(defaultResolver("node.exe", "win32", { PATH: ".", PATHEXT: ".CMD" })),
            );
            expect(foundSpawn?.toLowerCase().endsWith("node.exe")).toBe(true);
            expect(foundSpawn?.toLowerCase().endsWith("node.exe.cmd")).toBe(false);
          }),
        ),
      );

      it.effect.skipIf(nativePlatform === "win32")(
        "respects macOS 512-byte shebang limit, rejects partial lines (S137), and splits according to host kernel semantics (S138)",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-shell-s137-s138-" });

              // S137: macOS reads up to 512 bytes (longer than Linux's 256-byte buffer), and
              // rejects any line that exceeds the platform buffer without a newline.
              const longModulePath = `/opt/modules/${"a".repeat(290)}.js`;
              const macLongScript = NodePath.join(dir, "mac-long.js");
              yield* fs.writeFileString(
                macLongScript,
                `#!/usr/bin/env -S node --require=${longModulePath}\nconsole.log(1);\n`,
              );
              yield* fs.chmod(macLongScript, 0o755);
              expect(
                yield* Effect.promise(() => readPosixEnvNodeShebangArgs(macLongScript, "darwin")),
              ).toEqual([`--require=${longModulePath}`]);
              expect(
                yield* Effect.promise(() => readPosixEnvNodeShebangArgs(macLongScript, "linux")),
              ).toBeUndefined();
              // S143: Linux executes truncated `/usr/bin/env` lines rather than returning ENOEXEC,
              // so inspection classifies it as unsupported-env instead of silently falling back.
              expect(
                (yield* Effect.promise(() => inspectPosixEnvNodeShebang(macLongScript, "linux")))
                  .kind,
              ).toBe("unsupported-env");

              const overMacLimitScript = NodePath.join(dir, "over-mac-limit.js");
              yield* fs.writeFileString(
                overMacLimitScript,
                `#!/usr/bin/env -S node --require=/${"b".repeat(520)}.js`,
              );
              yield* fs.chmod(overMacLimitScript, 0o755);
              expect(
                yield* Effect.promise(() =>
                  readPosixEnvNodeShebangArgs(overMacLimitScript, "darwin"),
                ),
              ).toBeUndefined();
              expect(
                (yield* Effect.promise(() =>
                  inspectPosixEnvNodeShebang(overMacLimitScript, "darwin"),
                )).kind,
              ).toBe("none");

              // S144 + S153: XNU scans for `\n` and `#` in a single pass up to 512 bytes, so `#`
              // inside 512 bytes terminates the shebang even when `\n` appears beyond 512 bytes.
              const darwinCommentScript = NodePath.join(dir, "darwin-comment.js");
              yield* fs.writeFileString(
                darwinCommentScript,
                "#!/usr/bin/env node --no-warnings # trailing comment\nconsole.log(1);\n",
              );
              yield* fs.chmod(darwinCommentScript, 0o755);
              expect(
                yield* Effect.promise(() =>
                  readPosixEnvNodeShebangArgs(darwinCommentScript, "darwin"),
                ),
              ).toEqual(["--no-warnings"]);

              const darwinLongCommentScript = NodePath.join(dir, "darwin-long-comment.js");
              yield* fs.writeFileString(
                darwinLongCommentScript,
                `#!/usr/bin/env node --no-warnings # ${"x".repeat(600)}\nconsole.log(1);\n`,
              );
              yield* fs.chmod(darwinLongCommentScript, 0o755);
              expect(
                yield* Effect.promise(() =>
                  readPosixEnvNodeShebangArgs(darwinLongCommentScript, "darwin"),
                ),
              ).toEqual(["--no-warnings"]);

              // S145: platform byte limits apply to raw UTF-8 bytes, not UTF-16 code units.
              // 130 `é` characters = 260 UTF-8 bytes (> 256 Linux limit) but < 256 UTF-16 code units.
              const utf8OverLinuxScript = NodePath.join(dir, "utf8-over-linux.js");
              yield* fs.writeFileString(
                utf8OverLinuxScript,
                `#!/usr/bin/env -S node --title=${"é".repeat(130)}\nconsole.log(1);\n`,
              );
              yield* fs.chmod(utf8OverLinuxScript, 0o755);
              expect(
                (yield* Effect.promise(() =>
                  inspectPosixEnvNodeShebang(utf8OverLinuxScript, "linux"),
                )).kind,
              ).toBe("unsupported-env");
              expect(
                yield* Effect.promise(() =>
                  readPosixEnvNodeShebangArgs(utf8OverLinuxScript, "darwin"),
                ),
              ).toEqual([`--title=${"é".repeat(130)}`]);

              // 260 `é` characters = 520 UTF-8 bytes (> 512 macOS limit) but < 512 UTF-16 code units.
              const utf8OverDarwinScript = NodePath.join(dir, "utf8-over-darwin.js");
              yield* fs.writeFileString(
                utf8OverDarwinScript,
                `#!/usr/bin/env -S node --title=${"é".repeat(260)}\nconsole.log(1);\n`,
              );
              yield* fs.chmod(utf8OverDarwinScript, 0o755);
              expect(
                (yield* Effect.promise(() =>
                  inspectPosixEnvNodeShebang(utf8OverDarwinScript, "darwin"),
                )).kind,
              ).toBe("none");

              // S143 + S152: strict allowlist rejects valid braced GNU `${VAR}` expansions,
              // grouped short options (`-iS`), vertical-tab whitespace (`\v`), and env flags so
              // host pinning fails closed rather than falling through to workspace PATH.
              for (const [name, header] of [
                ["env-braced-expansion.js", "#!/usr/bin/env -S node --title=${MY_TITLE}\n"],
                ["env-grouped-short.js", "#!/usr/bin/env -iS node --no-warnings\n"],
                ["env-vtab.js", "#!/usr/bin/env -S\vnode\n"],
                ["env-flag-node.js", "#!/usr/bin/env -S -u FOO node\n"],
                ["env-alt-path.js", "#!/bin/env -iS node\n"],
              ] as const) {
                const scriptPath = NodePath.join(dir, name);
                yield* fs.writeFileString(scriptPath, header);
                yield* fs.chmod(scriptPath, 0o755);
                expect(
                  (yield* Effect.promise(() => inspectPosixEnvNodeShebang(scriptPath, "linux")))
                    .kind,
                ).toBe("unsupported-env");
              }

              // S138: XNU splits on whitespace before Apple env sees `-S`, so `env node --no-warnings`
              // works on darwin (rejected on linux), and `env -S node --title="my pi"` passes the
              // quoted fragments separately on darwin while collapsing them on linux.
              const darwinPlainArgs = NodePath.join(dir, "darwin-plain-args.js");
              yield* fs.writeFileString(
                darwinPlainArgs,
                "#!/usr/bin/env node --no-warnings\nconsole.log(1);\n",
              );
              yield* fs.chmod(darwinPlainArgs, 0o755);
              expect(
                yield* Effect.promise(() => readPosixEnvNodeShebangArgs(darwinPlainArgs, "darwin")),
              ).toEqual(["--no-warnings"]);
              expect(
                yield* Effect.promise(() => readPosixEnvNodeShebangArgs(darwinPlainArgs, "linux")),
              ).toBeUndefined();

              const splitTitleScript = NodePath.join(dir, "split-title.js");
              yield* fs.writeFileString(
                splitTitleScript,
                '#!/usr/bin/env -S node --title="my pi"\nconsole.log(1);\n',
              );
              yield* fs.chmod(splitTitleScript, 0o755);
              expect(
                yield* Effect.promise(() =>
                  readPosixEnvNodeShebangArgs(splitTitleScript, "darwin"),
                ),
              ).toEqual(['--title="my', 'pi"']);
              expect(
                yield* Effect.promise(() => readPosixEnvNodeShebangArgs(splitTitleScript, "linux")),
              ).toEqual(["--title=my pi"]);

              // S165 + S194: POSIX shebang interpreter parsing uses ASCII whitespace (`[ \t\r\v\f]`),
              // NOT JS `\s` (Unicode NBSP `\u00a0` is a path byte, not a separator), AND rewrites
              // are restricted to verified executable system `env` paths (`/usr/bin/env`, `/bin/env`);
              // custom or missing `.../env` wrappers fail closed with `unsupported-env`.
              const nbspDirEnvScript = NodePath.join(dir, "nbsp-dir-env.js");
              yield* fs.writeFileString(
                nbspDirEnvScript,
                "#!/opt/my\u00a0dir/env -S node --no-warnings\nconsole.log(1);\n",
              );
              yield* fs.chmod(nbspDirEnvScript, 0o755);
              expect(
                (yield* Effect.promise(() => inspectPosixEnvNodeShebang(nbspDirEnvScript, "linux")))
                  .kind,
              ).toBe("unsupported-env");

              const missingEnvScript = NodePath.join(dir, "missing-env.js");
              yield* fs.writeFileString(
                missingEnvScript,
                "#!/nonexistent/bin/env node\nconsole.log(1);\n",
              );
              yield* fs.chmod(missingEnvScript, 0o755);
              expect(
                (yield* Effect.promise(() => inspectPosixEnvNodeShebang(missingEnvScript, "linux")))
                  .kind,
              ).toBe("unsupported-env");

              // S213: POSIX shell wrappers (`#!/bin/sh`, `#!/bin/bash`) fail closed when opaque
              // (so they cannot resolve `node` from workspace PATH), while verified 2-line
              // `exec node "$(dirname "$0")/<file>" "$@"` shims unwrap directly to `{ kind: "node", scriptPath }`.
              const opaqueShShim = NodePath.join(dir, "opaque-shim");
              yield* fs.writeFileString(opaqueShShim, '#!/bin/sh\nexec node "$0.js" "$@"\n');
              yield* fs.chmod(opaqueShShim, 0o755);
              expect(
                (yield* Effect.promise(() => inspectPosixEnvNodeShebang(opaqueShShim, "linux")))
                  .kind,
              ).toBe("unsupported-env");

              const relInterpreter = NodePath.join(dir, "rel-interpreter");
              yield* fs.writeFileString(relInterpreter, "#!./node\nconsole.log(1);\n");
              yield* fs.chmod(relInterpreter, 0o755);
              expect(
                (yield* Effect.promise(() => inspectPosixEnvNodeShebang(relInterpreter, "linux")))
                  .kind,
              ).toBe("unsupported-env");

              const verifiedShShim = NodePath.join(dir, "verified-shim");
              yield* fs.writeFileString(
                verifiedShShim,
                ["#!/bin/sh", 'exec node "$(dirname "$0")/claude-stub.mjs" "$@"', ""].join("\n"),
              );
              yield* fs.chmod(verifiedShShim, 0o755);
              expect(
                yield* Effect.promise(() => inspectPosixEnvNodeShebang(verifiedShShim, "linux")),
              ).toEqual({
                kind: "node",
                args: [],
                scriptPath: NodePath.posix.join(dir, "claude-stub.mjs"),
              });

              const nbspMergedEnvScript = NodePath.join(dir, "nbsp-merged-env.js");
              yield* fs.writeFileString(
                nbspMergedEnvScript,
                "#!/usr/bin/env\u00a0node\nconsole.log(1);\n",
              );
              yield* fs.chmod(nbspMergedEnvScript, 0o755);
              expect(
                (yield* Effect.promise(() =>
                  inspectPosixEnvNodeShebang(nbspMergedEnvScript, "linux"),
                )).kind,
              ).toBe("none");

              // S195: Windows DOS device names including `CONIN$`, `CONOUT$`, and space-before-dot
              // spellings (`NUL .txt`) require preserving the verbatim namespace prefix.
              for (const deviceTarget of [
                "C:\\work\\NUL .txt",
                "C:\\work\\CONIN$",
                "C:\\work\\CONOUT$",
                "C:\\work\\CON .log",
              ]) {
                expect(preserveWindowsVerbatimNamespace("C:\\work\\alias", deviceTarget)).toBe(
                  `\\\\?\\${deviceTarget}`,
                );
                expect(canonicalWindowsCachePath(`\\\\?\\${deviceTarget}`)).toBe(
                  `\\\\?\\${deviceTarget}`,
                );
              }

              // S178: XNU requires `\n` or `#` even on short files (< 512 bytes).
              const darwinNoNewlineShort = NodePath.join(dir, "darwin-no-newline-short.js");
              yield* fs.writeFileString(darwinNoNewlineShort, "#!/usr/bin/env node");
              yield* fs.chmod(darwinNoNewlineShort, 0o755);
              expect(
                (yield* Effect.promise(() =>
                  inspectPosixEnvNodeShebang(darwinNoNewlineShort, "darwin"),
                )).kind,
              ).toBe("none");
              expect(
                (yield* Effect.promise(() =>
                  inspectPosixEnvNodeShebang(darwinNoNewlineShort, "linux"),
                )).kind,
              ).toBe("node");

              // S166: Execute-only (`0111`) files are executable but unreadable; fail closed with
              // `unsupported-env` instead of returning `{ kind: "none" }`.
              if (process.getuid?.() !== 0) {
                const execOnlyScript = NodePath.join(dir, "exec-only.js");
                yield* fs.writeFileString(execOnlyScript, "#!/usr/bin/env node\nconsole.log(1);\n");
                yield* fs.chmod(execOnlyScript, 0o111);
                try {
                  expect(
                    (yield* Effect.promise(() =>
                      inspectPosixEnvNodeShebang(execOnlyScript, "linux"),
                    )).kind,
                  ).toBe("unsupported-env");
                } finally {
                  yield* fs.chmod(execOnlyScript, 0o755).pipe(Effect.ignore);
                }
              }

              // S294: On Windows, `resolveNativeHostInterpreter` restricts PATHEXT to native
              // executables (.EXE/.COM) and rejects .cmd/.bat shims that shadow `node.exe`.
              const seenPathexts: Array<string | undefined> = [];
              const s294Resolved = yield* Effect.promise(() =>
                resolveNativeHostInterpreter(
                  "node",
                  "win32",
                  { PATH: "C:\\shims;C:\\node", PATHEXT: ".CMD;.EXE;.BAT" },
                  async (_cmd, _plat, env) => {
                    seenPathexts.push(env.PATHEXT);
                    return env.PATHEXT?.toUpperCase().includes(".CMD")
                      ? "C:\\shims\\node.cmd"
                      : "C:\\node\\node.exe";
                  },
                ),
              );
              expect(s294Resolved).toBe("C:\\node\\node.exe");
              expect(seenPathexts).toEqual([".EXE"]);
              const s294ShimOnly = yield* Effect.promise(() =>
                resolveNativeHostInterpreter(
                  "node",
                  "win32",
                  { PATH: "C:\\shims", PATHEXT: ".CMD;.BAT" },
                  async () => "C:\\shims\\node.cmd",
                ),
              );
              expect(s294ShimOnly).toBeUndefined();

              // S312: POSIX `exec node "$(dirname "$0")/../lib/cli.js" "$@"` shim preserves the
              // literal `symlink/..` path without lexical normalization so the kernel resolves
              // the symlink's real parent identically to the original shell shim.
              const s312RealPkg = NodePath.join(dir, "s312-pkg");
              const s312RealBin = NodePath.join(s312RealPkg, "bin");
              const s312RealLib = NodePath.join(s312RealPkg, "lib");
              const s312LinkParent = NodePath.join(dir, "s312-links");
              const s312SymlinkBin = NodePath.join(s312LinkParent, "bin-link");
              yield* fs.makeDirectory(s312RealBin, { recursive: true });
              yield* fs.makeDirectory(s312RealLib, { recursive: true });
              yield* fs.makeDirectory(s312LinkParent, { recursive: true });
              const s312Shim = NodePath.join(s312RealBin, "claude");
              yield* fs.writeFileString(
                s312Shim,
                '#!/bin/sh\nexec node "$(dirname "$0")/../lib/cli.js" "$@"\n',
              );
              yield* fs.chmod(s312Shim, 0o755);
              yield* fs.symlink(s312RealBin, s312SymlinkBin);
              const s312ViaSymlink = NodePath.join(s312SymlinkBin, "claude");
              const s312Inspected = yield* Effect.promise(() =>
                inspectPosixEnvNodeShebang(s312ViaSymlink, "linux"),
              );
              expect(s312Inspected).toEqual({
                kind: "node",
                args: [],
                scriptPath: `${s312SymlinkBin}/../lib/cli.js`,
              });

              // S379: `resolveNativeHostInterpreter` rejects POSIX shell/env shims on disk, and
              // `inspectPosixEnvNodeShebang` flags cwd-relative shebangs with `cwdRelative: true`.
              const s379ShellShimNode = NodePath.join(dir, "s379-node-shim");
              yield* fs.writeFileString(s379ShellShimNode, '#!/bin/sh\nexec /usr/bin/node "$@"\n');
              yield* fs.chmod(s379ShellShimNode, 0o755);
              expect(
                yield* Effect.promise(() =>
                  resolveNativeHostInterpreter(
                    "node",
                    "linux",
                    { PATH: dir },
                    async () => s379ShellShimNode,
                  ),
                ),
              ).toBeUndefined();

              const s379NativeNode = NodePath.join(dir, "s379-node-native");
              yield* fs.writeFileString(s379NativeNode, "\x7fELFfake-native-node");
              yield* fs.chmod(s379NativeNode, 0o755);
              expect(
                yield* Effect.promise(() =>
                  resolveNativeHostInterpreter(
                    "node",
                    "linux",
                    { PATH: dir },
                    async () => s379NativeNode,
                  ),
                ),
              ).toBe(s379NativeNode);

              const s379RelShebang = NodePath.join(dir, "s379-rel-shebang");
              yield* fs.writeFileString(s379RelShebang, "#!./workspace-node\nconsole.log(1)\n");
              yield* fs.chmod(s379RelShebang, 0o755);
              const s379RelInspected = yield* Effect.promise(() =>
                inspectPosixEnvNodeShebang(s379RelShebang, "linux"),
              );
              expect(s379RelInspected.kind).toBe("unsupported-env");
              if (s379RelInspected.kind === "unsupported-env") {
                expect(s379RelInspected.cwdRelative).toBe(true);
              }

              // R35 #5 + R36 #4: absolute `/usr/bin/env` with a cwd-relative command, attached
              // `-SdirS/tool`, relative `-C` dir, or inline relative `PATH=` must set
              // `cwdRelative: true`, while non-relative `env python3` / absolute `PATH=` do not.
              for (const [name, header, expectedCwdRelative] of [
                ["r35-env-rel-cmd", "#!/usr/bin/env ./node\n", true],
                ["r35-env-s-rel-cmd", "#!/usr/bin/env -S ./node --flag\n", true],
                ["r35-env-s-chdir-rel", "#!/usr/bin/env -S -C ./sub node\n", true],
                ["r36-env-s-attached-dir-s", "#!/usr/bin/env -SdirS/tool\n", true],
                ["r36-env-s-rel-path-assign", "#!/usr/bin/env -S PATH=.:/usr/bin node\n", true],
                [
                  "r36-env-s-abs-path-assign",
                  "#!/usr/bin/env -S PATH=/opt/bin:/usr/bin node\n",
                  undefined,
                ],
                ["r35-env-bare-python", "#!/usr/bin/env python3\n", undefined],
              ] as const) {
                const scriptPath = NodePath.join(dir, name);
                yield* fs.writeFileString(scriptPath, header);
                yield* fs.chmod(scriptPath, 0o755);
                const inspected = yield* Effect.promise(() =>
                  inspectPosixEnvNodeShebang(scriptPath, "linux"),
                );
                expect(inspected.kind).toBe("unsupported-env");
                if (inspected.kind === "unsupported-env") {
                  expect(inspected.cwdRelative).toBe(expectedCwdRelative);
                }
              }
            }),
          ),
      );
    },
  );
});
