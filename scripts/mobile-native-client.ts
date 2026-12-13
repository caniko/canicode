import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isCommandAvailable, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { EXPO_APP_IDS, EXPO_SCHEME } from "./lib/mobile-identity.ts";

export type NativePlatform = "ios" | "android";
const NativeClientRecord = Schema.Struct({ fingerprint: Schema.String, binary: Schema.String });
const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(NativeClientRecord));
const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(NativeClientRecord));
const encodeOutput = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isNotLink = Schema.is(Schema.Struct({ code: Schema.Literal("EINVAL") }));
const decodeSimulators = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      devices: Schema.Record(
        Schema.String,
        Schema.Array(
          Schema.Struct({ udid: Schema.String, name: Schema.String, state: Schema.String }),
        ),
      ),
    }),
  ),
);
export type NativeClientRecord = typeof NativeClientRecord.Type;
export type NativeClientStatus = "compatible" | "missing" | "unknown" | "stale";
export class NativeClientError extends Schema.TaggedError<NativeClientError>()(
  "NativeClientError",
  { message: Schema.String },
) {}

export function clientStatus(
  fingerprint: string,
  binary: string | null,
  record: NativeClientRecord | null,
): NativeClientStatus {
  if (binary === null) return "missing";
  if (!record || record.binary !== binary) return "unknown";
  return record.fingerprint === fingerprint ? "compatible" : "stale";
}

type ArtifactSource = "local" | "build";

/** Keep native sources stable during ensure, as with a normal build; endpoint checks reject detected edits. */
export const ensureClient = Effect.fn("ensureClient")(function* <E, R, E2, R2>(operations: {
  fingerprint: Effect.Effect<string, E, R>;
  installedBinary: Effect.Effect<string | null, E, R>;
  readRecord: Effect.Effect<NativeClientRecord | null, E, R>;
  install: (fingerprint: string) => Effect.Effect<ArtifactSource, E, R>;
  saveRecord: (record: NativeClientRecord) => Effect.Effect<void, E2, R2>;
}) {
  const fingerprint = yield* operations.fingerprint;
  const status = clientStatus(
    fingerprint,
    yield* operations.installedBinary,
    yield* operations.readRecord,
  );
  if (status === "compatible") {
    return { status, installed: false, fingerprint };
  }
  const source = yield* operations.install(fingerprint);
  const binary = yield* operations.installedBinary;
  if (binary === null)
    return yield* new NativeClientError({
      message: "Install finished but the development client is not on the device.",
    });
  yield* operations.saveRecord({ fingerprint, binary });
  return { status: "compatible" as const, installed: true, source, fingerprint };
});

const digest = Effect.fn("nativeClient.digest")(function* (value: string | Uint8Array) {
  const crypto = yield* Digest.Digest;
  const bytes = yield* crypto.digest(
    Digest.sha256,
    typeof value === "string" ? new TextEncoder().encode(value) : value,
  );
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
});

/** Hash fixed-size chunks to bound memory, including resources and symlink targets. */
export const hashBundle = Effect.fn("hashBundle")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries: string[] = [];
  const visit = Effect.fn("mobile-native-client.visit")(function* (
    relative: string,
  ): Effect.fn.Return<void, FileSystemError, FileSystem.FileSystem | Digest.Digest> {
    const names = (yield* fs.readDirectory(path.join(root, relative))).sort((a, b) =>
      a.localeCompare(b, "en"),
    );
    for (const name of names) {
      const key = path.join(relative, name);
      const absolute = path.join(root, key);
      // FileSystem.stat follows links; readLink distinguishes them without following a cycle.
      const link = yield* fs.readLink(absolute).pipe(
        Effect.catchIf(
          (error) => isNotLink(error.reason.cause),
          () => Effect.succeed(null),
        ),
      );
      if (link !== null) {
        entries.push(`link:${key}:${link}`);
        continue;
      }
      const info = yield* fs.stat(absolute);
      if (info.type === "Directory") {
        entries.push(`directory:${key}`);
        yield* visit(key);
      } else {
        const chunks = yield* fs.stream(absolute, { chunkSize: 65536 }).pipe(
          Stream.mapEffect((chunk) => digest(chunk)),
          Stream.runCollect,
        );
        entries.push(`file:${key}:${yield* digest(chunks.join("\n"))}`);
      }
    }
  });
  yield* visit("");
  return yield* digest(entries.map((entry) => `${entry.length}:${entry}`).join(""));
});
type FileSystemError = import("effect/PlatformError").PlatformError;

/** The two mobile clients differ in where they live, what they build, and how they find Metro. */
interface ClientApp {
  readonly name: "expo" | "nitro";
  readonly directory: string;
  readonly bundleId: Record<NativePlatform, string>;
  readonly artifactNames: Record<NativePlatform, string>;
  /** Cache key segment; the fingerprint follows it. */
  readonly variant: string;
  readonly install: string;
  readonly next: string;
}
const clientApps = {
  expo: {
    name: "expo",
    directory: "apps/mobile",
    bundleId: { ios: EXPO_APP_IDS.development, android: EXPO_APP_IDS.development },
    artifactNames: { ios: "T3CodeDev.app", android: "app-debug.apk" },
    variant: "development",
    install: "vp run mobile:install",
    next: "start Metro with vp run dev:client",
  },
  nitro: {
    name: "nitro",
    directory: "apps/mobile-nitro",
    bundleId: { ios: "com.t3tools.nitrotrial.dev", android: "com.t3tools.nitrotrial" },
    artifactNames: { ios: "ReactNitro.app", android: "app-debug.apk" },
    variant: "nitro-development",
    install: "vp run mobile:install --app nitro",
    next: "run vp run start in apps/mobile-nitro and launch the app with -NitroUIDevServerURL http://localhost:8081 (Android: --es NitroUIDevServerURL)",
  },
} as const satisfies Record<string, ClientApp>;
const ClientApp = Context.Reference<ClientApp>("nativeClient/App", {
  defaultValue: () => clientApps.expo,
});

const roots = Effect.gen(function* () {
  const path = yield* Path.Path;
  const repo = yield* path.fromFileUrl(new URL("../", import.meta.url));
  return { repo, app: path.join(repo, (yield* ClientApp).directory) };
});
const clientKey = (app: ClientApp, platform: NativePlatform, abi: string | null, hash: string) =>
  `${platform}/${app.variant}${abi ? `-${abi}` : ""}/${hash}`;
const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (a, b) => a + b,
    ),
  );
/** Gradle needs the SDK location; fall back to Android Studio's default install like the device host does. */
export const androidSdk = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const home = environment.HOME ?? environment.USERPROFILE ?? "";
  const candidates = [
    environment.ANDROID_HOME?.trim(),
    environment.ANDROID_SDK_ROOT?.trim(),
    path.join(home, "Library", "Android", "sdk"),
    path.join(home, "Android", "Sdk"),
    path.join(environment.LOCALAPPDATA ?? path.join(home, "AppData", "Local"), "Android", "Sdk"),
  ];
  for (const sdk of candidates) {
    if (!sdk) continue;
    const platformTools = path.join(sdk, "platform-tools");
    if (yield* fs.exists(platformTools).pipe(Effect.orElseSucceed(() => false))) return sdk;
  }
  return undefined;
});

export const resolveAdb = Effect.gen(function* () {
  if (yield* isCommandAvailable("adb")) return "adb";
  const path = yield* Path.Path;
  const executable = (yield* HostProcess.Platform) === "win32" ? "adb.exe" : "adb";
  const sdk = yield* androidSdk;
  if (sdk) {
    const candidate = path.join(sdk, "platform-tools", executable);
    if (yield* isCommandAvailable(candidate)) return candidate;
  }
  return yield* new NativeClientError({
    message:
      "adb was not found on PATH, in ANDROID_HOME/ANDROID_SDK_ROOT, or in Android Studio's default SDK location. Install Android SDK platform-tools.",
  });
});

/** Build tool output goes to this file instead of the caller's terminal; null streams it. */
const BuildLog = Context.Reference<string | null>("nativeClient/BuildLog", {
  defaultValue: () => null,
});

const command = Effect.fn("nativeClient.command")(function* (
  program: string,
  args: string[],
  inherit = false,
  cwd?: string,
  withoutEnvironment: ReadonlyArray<string> = [],
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const environment = Object.fromEntries(
    Object.entries(yield* HostProcess.Environment).filter(
      ([name]) => !withoutEnvironment.includes(name),
    ),
  );
  const log = inherit ? yield* BuildLog : null;
  const spawn = yield* resolveSpawnCommand(program === "adb" ? yield* resolveAdb : program, args);
  const sdk = yield* androidSdk;
  const child = yield* spawner.spawn(
    ChildProcess.make(spawn.command, spawn.args, {
      shell: spawn.shell,
      cwd: cwd ?? (yield* roots).app,
      env: {
        ...environment,
        ...(sdk ? { ANDROID_HOME: sdk } : {}),
        APP_VARIANT: "development",
        MOBILE_VERSION_POLICY: "appVersion",
        T3CODE_IOS_PERSONAL_TEAM: "0",
        CI: "1",
        EXPO_NO_GIT_STATUS: "1",
        // macOS tar otherwise adds AppleDouble entries that change the extracted bundle.
        COPYFILE_DISABLE: "1",
      },
      stdin: "ignore",
      stdout: inherit && !log ? "inherit" : "pipe",
      stderr: inherit && !log ? "inherit" : "pipe",
    }),
  );
  if (log) {
    const fs = yield* FileSystem.FileSystem;
    const append = <E>(stream: Stream.Stream<Uint8Array, E>) =>
      stream.pipe(Stream.run(fs.sink(log, { flag: "a" })));
    const [, , code] = yield* Effect.all(
      [append(child.stdout), append(child.stderr), child.exitCode],
      { concurrency: "unbounded" },
    );
    if (code === 0) return "";
    const tail = (yield* fs.readFileString(log)).trimEnd().split("\n").slice(-40).join("\n");
    return yield* new NativeClientError({
      message: `${program} ${args[0]} failed (${code}). Last lines:\n${tail}\nFull log: ${log}`,
    });
  }
  const [stdout, stderr, code] = yield* Effect.all(
    [collect(child.stdout), collect(child.stderr), child.exitCode],
    { concurrency: "unbounded" },
  );
  if (code !== 0)
    return yield* new NativeClientError({
      message: `${program} ${args[0]} failed (${code}): ${stderr || "see build output"}`,
    });
  return stdout.trim();
}, Effect.scoped);

const fingerprint = Effect.fn("nativeClient.fingerprint")(function* (platform: NativePlatform) {
  if ((yield* ClientApp).name === "nitro") {
    const hash = yield* command(yield* HostProcess.ExecutablePath, [
      "scripts/native-fingerprint.ts",
      platform,
    ]);
    if (!/^[a-f0-9]{64}$/.test(hash))
      return yield* new NativeClientError({
        message: "Nitro did not return a native fingerprint.",
      });
    return hash;
  }
  const output = yield* command(yield* HostProcess.ExecutablePath, [
    "--eval",
    // Same hash on every machine: generated native projects and the config's `extra` (env-specific
    // values a dev client reads from Metro) stay out, so a Mac and a Linux VM share builds.
    `const f = require('expo/fingerprint'); f.createFingerprintAsync(process.cwd(), { platforms: [process.argv[1]], silent: true, ignorePaths: ['android/**', 'ios/**'], sourceSkips: f.DEFAULT_SOURCE_SKIPS | f.SourceSkips.ExpoConfigExtraSection }).then(fp => console.log('T3_NATIVE_FINGERPRINT=' + fp.hash)).catch(e => { console.error(e); process.exitCode = 1; });`,
    platform,
  ]);
  const hash = output
    .split("\n")
    .find((line) => line.startsWith("T3_NATIVE_FINGERPRINT="))
    ?.split("=")[1];
  if (!hash || !/^[a-f0-9]{40,64}$/.test(hash))
    return yield* new NativeClientError({ message: "Expo did not return a native fingerprint." });
  return hash;
});

const runtimeName = (runtime: string) =>
  runtime
    .replace(/^com\.apple\.CoreSimulator\.SimRuntime\./, "")
    .replace(/-(\d+)-(\d+)$/, " $1.$2");

/** Validate the named device, or pick the only booted one; otherwise list exact commands to choose from. */
const resolveDevice = Effect.fn("nativeClient.resolveDevice")(function* (
  platform: NativePlatform,
  requested: string | undefined,
) {
  const hint = (yield* ClientApp).install;
  const choose = (candidates: ReadonlyArray<{ id: string; label: string }>, problem: string) =>
    new NativeClientError({
      message: [
        problem,
        ...candidates.map(({ id, label }) => `  ${hint} ${platform} ${id}   # ${label}`),
      ].join("\n"),
    });
  if (platform === "ios") {
    if ((yield* HostProcess.Platform) !== "darwin")
      return yield* new NativeClientError({
        message: "Run iOS installs on the Mac that hosts the simulator.",
      });
    // The shared iOS client is an arm64 simulator build; Intel simulators cannot run it.
    if ((yield* HostProcess.Architecture) !== "arm64")
      return yield* new NativeClientError({
        message: "mobile:install needs an Apple silicon Mac. Use vp run ios:dev on Intel Macs.",
      });
    const listing = yield* decodeSimulators(
      yield* command("xcrun", ["simctl", "list", "devices", "available", "--json"]),
    );
    const simulators = Object.entries(listing.devices).flatMap(([runtime, devices]) =>
      devices.map((device) => ({ ...device, label: `${device.name} (${runtimeName(runtime)})` })),
    );
    const booted = simulators
      .filter((simulator) => simulator.state === "Booted")
      .map(({ udid, label }) => ({ id: udid, label }));
    if (requested === undefined) {
      if (booted.length === 1) return booted[0]!;
      return yield* booted.length === 0
        ? new NativeClientError({
            message:
              "No iOS simulator is booted. Open one with device_open, or boot one: xcrun simctl boot <udid>",
          })
        : choose(booted, "Several iOS simulators are booted. Pick one:");
    }
    const simulator = simulators.find((entry) => entry.udid === requested);
    if (!simulator)
      return yield* choose(booted, `No available iOS simulator with UDID ${requested}. Booted:`);
    if (simulator.state !== "Booted")
      return yield* new NativeClientError({
        message: `Boot the selected simulator first: xcrun simctl boot ${requested}`,
      });
    return { id: simulator.udid, label: simulator.label };
  }
  const attached = (yield* command("adb", ["devices", "-l"]))
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.length >= 2)
    .map(([id, state, ...details]) => ({
      id: id!,
      state: state!,
      label: details.find((detail) => detail.startsWith("model:"))?.slice(6) ?? id!,
    }));
  const ready = attached.filter((device) => device.state === "device");
  const device =
    requested === undefined ? ready : attached.filter((entry) => entry.id === requested);
  if (requested === undefined && ready.length !== 1)
    return yield* ready.length === 0
      ? new NativeClientError({
          message:
            "No Android emulator or phone is connected. Open one with device_open, or start an emulator.",
        })
      : choose(ready, "Several Android devices are connected. Pick one:");
  const selected = device[0];
  if (!selected)
    return yield* choose(ready, `Android device ${requested} is not connected. Ready:`);
  if (selected.state === "unauthorized")
    return yield* new NativeClientError({
      message: `Unlock ${selected.label} and accept the USB debugging prompt, then run this again.`,
    });
  if (selected.state !== "device")
    return yield* new NativeClientError({
      message: `Android device ${selected.id} is ${selected.state}, not ready.`,
    });
  // Emulators report a generic model; their AVD name is what users recognize.
  const avd = selected.id.startsWith("emulator-")
    ? yield* command("adb", ["-s", selected.id, "emu", "avd", "name"]).pipe(
        Effect.map((output) => output.split("\n")[0]?.trim()),
        Effect.orElseSucceed(() => undefined),
      )
    : undefined;
  return { id: selected.id, label: avd || selected.label };
});

export const installedBinary = Effect.fn("installedBinary")(function* (
  platform: NativePlatform,
  device: string,
  run: typeof command = command,
) {
  const bundleId = (yield* ClientApp).bundleId[platform];
  if (platform === "ios") {
    const apps = yield* run("xcrun", ["simctl", "listapps", device]);
    if (!apps.includes(`"${bundleId}"`)) return null;
    return yield* hashBundle(
      yield* run("xcrun", ["simctl", "get_app_container", device, bundleId, "app"]),
    );
  }
  const installed = yield* run("adb", ["-s", device, "shell", "pm", "list", "packages", bundleId]);
  if (!installed.split("\n").some((line) => line.trim() === `package:${bundleId}`)) return null;
  const packages = yield* run("adb", ["-s", device, "shell", "pm", "path", bundleId]);
  const apks = packages
    .split("\n")
    .filter((line) => line.startsWith("package:"))
    .map((line) => line.slice(8).trim())
    .sort();
  if (apks.length === 0) return null;
  const hashes = yield* Effect.forEach(apks, (apk) =>
    Effect.gen(function* () {
      if (!/^\/[\w/+=.~-]+\.apk$/.test(apk))
        return yield* new NativeClientError({ message: "Unexpected installed APK path." });
      const hash = (yield* run("adb", ["-s", device, "shell", "sha256sum", apk])).split(/\s/)[0];
      if (!hash || !/^[a-f0-9]{64}$/.test(hash))
        return yield* new NativeClientError({ message: "Could not hash installed APK." });
      return hash;
    }),
  );
  return yield* digest(hashes.sort().join("\n"));
});

/** Preserve input-invalidated Gradle/.cxx caches; exclude app/build because its tasks omit inputs. Ignore cache failures. */
export const prebuildAndroid = Effect.fn("nativeClient.prebuildAndroid")(function* <E, R>(
  mobile: string,
  prebuild: Effect.Effect<void, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const android = path.join(mobile, "android");
  // Sibling renames stay on one filesystem; interrupted runs leave this gitignored cache for next-run cleanup.
  const saved = path.join(mobile, ".android-cache");
  const caches = [".gradle", "app/.cxx"];
  const clear = fs.remove(saved, { recursive: true, force: true }).pipe(Effect.ignore);
  const move = (from: string, to: string) =>
    Effect.forEach(
      caches,
      (cache) =>
        Effect.gen(function* () {
          const source = path.join(from, cache);
          const target = path.join(to, cache);
          if (!(yield* fs.exists(source)) || (yield* fs.exists(target))) return;
          yield* fs.makeDirectory(path.dirname(target), { recursive: true });
          yield* fs.rename(source, target);
        }).pipe(Effect.ignore),
      { discard: true },
    );
  yield* Effect.acquireUseRelease(
    clear.pipe(Effect.andThen(move(android, saved))),
    () => prebuild,
    () => move(saved, android).pipe(Effect.andThen(clear)),
  );
});

const decodeEasBuilds = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ artifacts: Schema.Struct({ buildUrl: Schema.String }) })),
  ),
);
const publish = Effect.fn("nativeClient.publish")(function* (staging: string, target: string) {
  const fs = yield* FileSystem.FileSystem;
  // A concurrent ensure may have published the same fingerprint first; either copy is valid.
  if (yield* fs.exists(target)) return;
  yield* fs.rename(staging, target);
});

const easCli = "eas-cli@25.3.0";

/** Xcode builds iOS locally; without it (Linux, or a Mac with no Xcode) EAS builds in the cloud. */
const hasXcode = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "darwin") return false;
  return yield* command("xcrun", ["--find", "xcodebuild"]).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
});

/** Without Xcode, EAS builds the same simulator client from this checkout. */
const buildIosOnEas = Effect.fn("nativeClient.buildIosOnEas")(function* (staging: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Fail before any work when neither builder is available.
  yield* command("npx", ["-y", easCli, "whoami"]).pipe(
    Effect.mapError(
      () =>
        new NativeClientError({
          message:
            "iOS builds need Xcode on macOS, or an EAS login (`npx eas-cli login`, or EXPO_TOKEN) to build in the cloud.",
        }),
    ),
  );
  yield* Console.error("No Xcode here; building the iOS simulator client on EAS (10-30 min).");
  const [build] = yield* decodeEasBuilds(
    yield* command("npx", [
      "-y",
      easCli,
      "build",
      "--platform",
      "ios",
      "--profile",
      "development-simulator",
      "--non-interactive",
      "--wait",
      "--json",
    ]),
  );
  if (!build) return yield* new NativeClientError({ message: "EAS returned no build." });
  const archive = path.join(staging, "eas-build.tar.gz");
  yield* command("curl", ["-fsSL", "--retry", "3", "-o", archive, build.artifacts.buildUrl]);
  yield* command("tar", ["-xzf", archive, "-C", staging]);
  yield* fs.remove(archive);
  const app = (yield* fs.readDirectory(staging)).find((name) => name.endsWith(".app"));
  if (!app) return yield* new NativeClientError({ message: "The EAS build archive has no .app." });
  const { ios } = (yield* ClientApp).artifactNames;
  if (app !== ios) yield* fs.rename(path.join(staging, app), path.join(staging, ios));
});

const simulatorBuild = [
  "-configuration",
  "Debug",
  "-destination",
  "generic/platform=iOS Simulator",
];

const buildExpo = Effect.fn("nativeClient.buildExpo")(function* (
  platform: NativePlatform,
  abi: string | null,
  staging: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { repo, app } = yield* roots;
  const { artifactNames } = yield* ClientApp;
  const tracked = yield* command("git", ["ls-files", `apps/mobile/${platform}`], false, repo);
  if (tracked)
    return yield* new NativeClientError({
      message: "Native directory contains tracked files; clean prebuild would overwrite them.",
    });
  const prebuild = command(
    "vp",
    ["exec", "expo", "prebuild", "--clean", "--platform", platform, "--no-install"],
    true,
  ).pipe(Effect.asVoid);
  if (platform === "ios" && !(yield* hasXcode)) return yield* buildIosOnEas(staging);
  if (platform === "android") {
    yield* prebuildAndroid(app, prebuild);
    const android = path.join(app, "android");
    yield* command(
      path.join(android, (yield* HostProcess.Platform) === "win32" ? "gradlew.bat" : "gradlew"),
      ["app:assembleDebug", `-PreactNativeArchitectures=${abi}`],
      true,
      android,
    );
    return yield* fs.copyFile(
      path.join(android, "app/build/outputs/apk/debug", artifactNames.android),
      path.join(staging, artifactNames.android),
    );
  }
  yield* prebuild;
  const output = yield* fs.makeTempDirectoryScoped({ prefix: "t3-native-client-" });
  yield* command("pod", ["install"], true, path.join(app, "ios"));
  // One device-independent arm64 simulator build installs on every iPhone and iPad simulator.
  yield* command(
    "xcrun",
    [
      "xcodebuild",
      "-workspace",
      path.join(app, "ios/T3CodeDev.xcworkspace"),
      "-scheme",
      "T3CodeDev",
      ...simulatorBuild,
      "-derivedDataPath",
      output,
      "ARCHS=arm64",
      "ONLY_ACTIVE_ARCH=NO",
      "build",
    ],
    true,
  );
  yield* command("ditto", [
    path.join(output, "Build/Products/Debug-iphonesimulator", artifactNames.ios),
    path.join(staging, artifactNames.ios),
  ]);
});

/** The native projects are checked in, so there is no prebuild: prepare, then build what is there. */
const buildNitro = Effect.fn("nativeClient.buildNitro")(function* (
  platform: NativePlatform,
  abi: string | null,
  staging: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { app } = yield* roots;
  const { artifactNames } = yield* ClientApp;
  if (platform === "ios" && !(yield* hasXcode))
    return yield* new NativeClientError({
      message: "The Nitro iOS client builds with Xcode 27 on an Apple silicon Mac.",
    });
  yield* command("vp", ["run", "prepare:native"], true);
  if (platform === "android") {
    const android = path.join(app, "android");
    yield* command(
      path.join(android, (yield* HostProcess.Platform) === "win32" ? "gradlew.bat" : "gradlew"),
      [":app:assembleDebug", `-PnitroUIAbis=${abi}`],
      true,
      android,
    );
    return yield* fs.copyFile(
      path.join(android, "app/build/outputs/apk/debug", artifactNames.android),
      path.join(staging, artifactNames.android),
    );
  }
  // The CLI's own DerivedData, so a rebuild after a native edit is incremental.
  const output = path.join(app, ".nitro/build");
  yield* command(
    "xcrun",
    [
      "xcodebuild",
      "-project",
      path.join(app, "ios/ReactNitro.xcodeproj"),
      "-scheme",
      "ReactNitro",
      ...simulatorBuild,
      "-derivedDataPath",
      output,
      // Ad-hoc signing keeps the entitlements; without them Keychain reads fail with -34018.
      "CODE_SIGN_IDENTITY=-",
      "CODE_SIGNING_REQUIRED=NO",
      "build",
    ],
    true,
  );
  yield* command("ditto", [
    path.join(output, "Build/Products/Debug-iphonesimulator", artifactNames.ios),
    path.join(staging, artifactNames.ios),
  ]);
});

const build = Effect.fn("nativeClient.build")(function* (
  platform: NativePlatform,
  abi: string | null,
  target: string,
  expected: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const staging = yield* fs.makeTempDirectory({
    directory: path.dirname(target),
    prefix: ".build-",
  });
  yield* Effect.gen(function* () {
    yield* ((yield* ClientApp).name === "nitro" ? buildNitro : buildExpo)(platform, abi, staging);
    // Native edits during the build would publish this binary under a fingerprint it doesn't match.
    if ((yield* fingerprint(platform)) !== expected)
      return yield* new NativeClientError({
        message: "Native inputs changed during the build, so it was discarded. Run this again.",
      });
    yield* publish(staging, target);
  }).pipe(
    Effect.scoped,
    Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
  );
});

/** Keep the newest few fingerprints per platform; each artifact is a few hundred megabytes. */
const prune = Effect.fn("nativeClient.prune")(
  function* (parent: string, keep: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const entries = yield* Effect.forEach(
      (yield* fs.readDirectory(parent)).filter(
        (name) => !name.startsWith(".") && !name.endsWith(".json"),
      ),
      (name) =>
        fs.stat(path.join(parent, name)).pipe(
          Effect.map((info) => ({
            name,
            modified: Option.getOrUndefined(info.mtime)?.getTime() ?? 0,
          })),
        ),
    );
    const stale = entries
      .filter(({ name }) => name !== keep)
      .sort((a, b) => b.modified - a.modified)
      .slice(2);
    yield* Effect.forEach(
      stale,
      ({ name }) => fs.remove(path.join(parent, name), { recursive: true, force: true }),
      { discard: true },
    );
  },
  (effect) => Effect.ignore(effect),
);

const noBuildReason = Effect.fn("nativeClient.noBuildReason")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Keep the old opt-out effective on hosts that cannot afford native builds.
  const marker = ".config/t3-task-cache/remote-only";
  const exists = yield* fs.exists(path.join(home, marker)).pipe(Effect.orElseSucceed(() => null));
  if (exists !== false) return exists ? `~/${marker} exists` : `could not check ~/${marker}`;
  if ((yield* HostProcess.Environment).T3_NATIVE_CLIENT_BUILD === "remote")
    return "T3_NATIVE_CLIENT_BUILD=remote";
  return null;
});
export const resolveArtifact = Effect.fn("nativeClient.resolveArtifact")(function* (
  home: string,
  platform: NativePlatform,
  abi: string | null,
  fingerprint: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const app = yield* ClientApp;
  const key = clientKey(app, platform, abi, fingerprint);
  const directory = path.join(home, ".cache/t3code/native-clients/artifacts", key);
  const file = path.join(directory, app.artifactNames[platform]);
  if (yield* fs.exists(file)) {
    yield* Console.error(`Using cached client ${key}.`);
    // Pruning keeps the most recently used, so a client another checkout is installing stays.
    const now = yield* Clock.currentTimeMillis;
    yield* fs.utimes(directory, now / 1000, now / 1000).pipe(Effect.ignore);
    return { file, source: "local" as const };
  }
  const reason = yield* noBuildReason(home);
  if (reason !== null)
    return yield* new NativeClientError({
      message: `No native client for ${key}, and this machine never builds one (${reason}). Prepare it on a build host with ${app.install} ${platform} --prepare${abi ? ` --abi ${abi}` : ""}, then copy its artifact into ${directory}.`,
    });
  yield* fs.makeDirectory(path.dirname(directory), { recursive: true });
  const log = yield* BuildLog;
  yield* Console.error(
    `No cached client for ${key}. Building it (5-15 min)${log ? `. Log: ${log}` : ""}`,
  );
  yield* build(platform, abi, directory, fingerprint);
  yield* prune(path.dirname(directory), fingerprint);
  return { file, source: "build" as const };
});

const install = Effect.fn("nativeClient.install")(function* (
  platform: NativePlatform,
  device: string,
  file: string,
) {
  if (platform === "ios") {
    yield* command("xcrun", ["simctl", "install", device, file], true);
    return;
  }
  const bundleId = (yield* ClientApp).bundleId.android;
  yield* command("adb", ["-s", device, "install", "-r", "-d", file]).pipe(
    Effect.catchTags({
      NativeClientError: (error) =>
        Effect.fail(
          error.message.includes("INSTALL_FAILED_UPDATE_INCOMPATIBLE")
            ? new NativeClientError({
                message: `The installed client has a different signature. Remove it with adb -s ${device} uninstall ${bundleId} (this clears its pairings), then run ensure again.`,
              })
            : error,
        ),
    }),
  );
  // Emulators reach Metro through 10.0.2.2; a phone on USB needs the port forwarded.
  if ((yield* command("adb", ["-s", device, "shell", "getprop", "ro.kernel.qemu"])) !== "1")
    yield* command("adb", ["-s", device, "reverse", "tcp:8081", "tcp:8081"]).pipe(Effect.ignore);
});

/** Install into an agent-device session the caller already opened. */
const installIntoSession = Effect.fn("nativeClient.installIntoSession")(function* (
  home: string,
  platform: NativePlatform,
  session: string,
  abi: string,
  metro: string | undefined,
  config: string | undefined,
) {
  const started = yield* Clock.currentTimeMillis;
  const path = yield* Path.Path;
  const node = yield* HostProcess.ExecutablePath;
  const agentDevice = path.join(
    (yield* roots).repo,
    "scripts/node_modules/agent-device/bin/agent-device.mjs",
  );
  // agent-device scopes session ownership to the workspace (working directory) it runs in.
  const workspace = yield* HostProcess.WorkingDirectory;
  // A session behind a gateway (a device pool) is reachable only with the config that opened it.
  const target = ["--session", session, ...(config ? ["--config", config] : [])];
  // Daemon variables in the shell (a device-pool login) override the config and authenticate
  // as someone who does not hold this lease; T3 Code's own launcher drops them the same way.
  const agentDeviceEnvironment = config
    ? ["AGENT_DEVICE_DAEMON_BASE_URL", "AGENT_DEVICE_DAEMON_AUTH_TOKEN", "AGENT_DEVICE_CONFIG"]
    : [];
  const deviceAbi = platform === "android" ? abi : null;
  const current = yield* fingerprint(platform);
  const app = yield* ClientApp;
  const bundleId = app.bundleId[platform];
  const artifact = yield* resolveArtifact(home, platform, deviceAbi, current);
  yield* Console.error(`Installing into agent-device session ${session}...`);
  yield* command(
    node,
    [agentDevice, "install", bundleId, artifact.file, ...target],
    true,
    workspace,
    agentDeviceEnvironment,
  );
  if (metro) {
    const url = encodeURIComponent(metro);
    // Nitro's dev launcher reads its server from a launch argument, not a link.
    const server =
      platform === "ios" ? ["-NitroUIDevServerURL", metro] : ["--es", "NitroUIDevServerURL", metro];
    yield* command(
      node,
      [
        agentDevice,
        "open",
        bundleId,
        ...(app.name === "nitro"
          ? ["--relaunch", ...server.flatMap((argument) => ["--launch-args", argument])]
          : [
              `${EXPO_SCHEME}://expo-development-client/?url=${url}&disableOnboarding=1&disableFab=1&disableAutoLaunch=1`,
            ]),
        ...target,
      ],
      true,
      workspace,
      agentDeviceEnvironment,
    );
  }
  const seconds = Math.round(((yield* Clock.currentTimeMillis) - started) / 1000);
  yield* Console.error(
    `Installed into session ${session} in ${seconds}s (${artifact.source}).${metro ? "" : " Open it with Metro: --metro http://<this-machine>:8081."}`,
  );
  yield* Console.log(
    yield* encodeOutput({
      status: "installed",
      source: artifact.source,
      fingerprint: current,
      session,
      seconds,
    }),
  );
});

const main = Command.make(
  "mobile-native-client",
  {
    mode: Argument.Literals("mode", ["check", "ensure"]),
    platform: Argument.Literals("platform", ["ios", "android"]),
    device: Argument.String("device").pipe(Argument.optional),
    session: Flag.String("session").pipe(
      Flag.withDescription(
        "Install into this already-open agent-device session (a device pool, cloud, or remote host) instead of a local device.",
      ),
      Flag.optional,
    ),
    abi: Flag.Literals("abi", ["x86_64", "arm64-v8a"]).pipe(
      Flag.withDescription("Android ABI of the session's device (default x86_64)."),
      Flag.withDefault("x86_64" as const),
    ),
    metro: Flag.String("metro").pipe(
      Flag.withDescription("With --session, open the dev client against this Metro URL."),
      Flag.optional,
    ),
    config: Flag.String("config").pipe(
      Flag.withDescription(
        "With --session, the agent-device config the session was opened with (T3 Code's device_open returns it in targetArgs). Needed for a device pool behind a gateway.",
      ),
      Flag.optional,
    ),
    prepare: Flag.Boolean("prepare").pipe(
      Flag.withDescription(
        "Reuse or build the client for this checkout without a device (Android: for --abi). Run it before leasing a device: a build can outlast the lease.",
      ),
      Flag.withDefault(false),
    ),
    expectFingerprint: Flag.String("expect-fingerprint").pipe(
      Flag.withDescription(
        "With --prepare, fail before building unless the checkout's native fingerprint is this one.",
      ),
      Flag.optional,
    ),
    app: Flag.Literals("app", ["expo", "nitro"]).pipe(
      Flag.withDescription("Which client: apps/mobile (expo) or apps/mobile-nitro (nitro)."),
      Flag.withDefault("expo" as const),
    ),
  },
  Effect.fn("nativeClient.main")(function* ({
    mode,
    platform,
    device: requested,
    session,
    abi: sessionAbi,
    metro,
    config,
    prepare,
    expectFingerprint,
  }) {
    const started = yield* Clock.currentTimeMillis;
    if (prepare) {
      if (mode !== "ensure" || Option.isSome(requested) || Option.isSome(session))
        return yield* new NativeClientError({
          message: "--prepare needs no device; use it with ensure and no device id or --session.",
        });
      const environment = yield* HostProcess.Environment;
      const home = environment.HOME ?? environment.USERPROFILE;
      if (!home)
        return yield* new NativeClientError({ message: "HOME or USERPROFILE must be set." });
      const current = yield* fingerprint(platform);
      if (Option.isSome(expectFingerprint) && expectFingerprint.value !== current)
        return yield* new NativeClientError({
          message: `This checkout's ${platform} fingerprint is ${current}, not the expected ${expectFingerprint.value}: the caller has native changes this commit does not.`,
        });
      const artifact = yield* resolveArtifact(
        home,
        platform,
        platform === "android" ? sessionAbi : null,
        current,
      );
      yield* Console.error(
        `Client ready for ${platform} (${artifact.source}); lease a device and install.`,
      );
      return yield* Console.log(
        yield* encodeOutput({ status: "ready", source: artifact.source, fingerprint: current }),
      );
    }
    if (Option.isSome(session)) {
      if (mode !== "ensure" || Option.isSome(requested))
        return yield* new NativeClientError({
          message:
            "--session installs into an agent-device session; use it with ensure and no device id.",
        });
      const environment = yield* HostProcess.Environment;
      const home = environment.HOME ?? environment.USERPROFILE;
      if (!home)
        return yield* new NativeClientError({ message: "HOME or USERPROFILE must be set." });
      return yield* installIntoSession(
        home,
        platform,
        session.value,
        sessionAbi,
        Option.getOrUndefined(metro),
        Option.getOrUndefined(config),
      );
    }
    const target = yield* resolveDevice(platform, Option.getOrUndefined(requested));
    const device = target.id;
    yield* Console.error(`Device: ${target.label} (${device})`);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const environment = yield* HostProcess.Environment;
    const home = environment.HOME ?? environment.USERPROFILE;
    if (!home)
      return yield* new NativeClientError({
        message: "HOME or USERPROFILE must be set to store native client records.",
      });
    const cache = path.join(home, ".cache/t3code/native-clients");
    const app = yield* ClientApp;
    const records = app.name === "expo" ? platform : `${app.name}-${platform}`;
    const recordPath = path.join(cache, records, `${yield* digest(device)}.json`);
    // An iOS simulator build is arm64 for every device; an APK carries only the device's own ABI.
    const abi = Effect.gen(function* () {
      if (platform === "ios") return null;
      const value = yield* command("adb", ["-s", device, "shell", "getprop", "ro.product.cpu.abi"]);
      if (value !== "x86_64" && value !== "arm64-v8a")
        return yield* new NativeClientError({ message: `Unsupported Android ABI ${value}.` });
      return value;
    });
    const operations = {
      fingerprint: fingerprint(platform),
      installedBinary: installedBinary(platform, device),
      readRecord: fs.readFileString(recordPath).pipe(
        Effect.flatMap(decodeRecord),
        Effect.catchTags({ SchemaError: () => Effect.succeed(null) }),
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
      ),
      install: Effect.fn(function* (fingerprint: string) {
        const deviceAbi = yield* abi;
        const artifact = yield* resolveArtifact(home, platform, deviceAbi, fingerprint);
        yield* Console.error(`Installing on ${target.label}...`);
        yield* install(platform, device, artifact.file);
        return artifact.source;
      }),
      saveRecord: Effect.fn(function* (record: NativeClientRecord) {
        yield* fs.makeDirectory(path.dirname(recordPath), { recursive: true });
        yield* fs.writeFileString(recordPath, yield* encodeRecord(record));
      }),
    };
    if (mode === "check") {
      const current = yield* operations.fingerprint;
      const status = clientStatus(
        current,
        yield* operations.installedBinary,
        yield* operations.readRecord,
      );
      yield* Console.log(
        yield* encodeOutput({
          status,
          fingerprint: current,
          device,
          next:
            status === "compatible" ? `Next: ${app.next}` : `${app.install} ${platform} ${device}`,
        }),
      );
      process.exitCode = status === "compatible" ? 0 : 2;
      return;
    }
    const logs = path.join(cache, "logs");
    yield* fs.makeDirectory(logs, { recursive: true });
    yield* prune(logs, "");
    const stamp = DateTime.formatIso(DateTime.makeUnsafe(started)).replaceAll(":", "-");
    const log = path.join(logs, `${stamp}-${platform}.log`);
    const result = yield* ensureClient(operations).pipe(
      Effect.provideService(BuildLog, environment.T3_NATIVE_CLIENT_VERBOSE === "1" ? null : log),
    );
    const seconds = Math.round(((yield* Clock.currentTimeMillis) - started) / 1000);
    yield* Console.error(
      result.installed
        ? `Installed on ${target.label} in ${seconds}s (${result.source}). Next: ${app.next}.`
        : `${target.label} already has the client for this checkout. Next: ${app.next}.`,
    );
    yield* Console.log(yield* encodeOutput({ ...result, device, seconds }));
  }),
).pipe(Command.provideSync(ClientApp, ({ app }) => clientApps[app]));

if (import.meta.main) {
  Command.run(main, { version: "0.0.0" }).pipe(
    // Expected failures carry their next step; a stack trace only buries it.
    Effect.catchTags({
      NativeClientError: (error) =>
        Console.error(error.message).pipe(
          Effect.andThen(Effect.sync(() => (process.exitCode = 1))),
        ),
    }),
    Effect.scoped,
    Effect.provide([NodeServices.layer, NodeCrypto.layer]),
    NodeRuntime.runMain,
  );
}
