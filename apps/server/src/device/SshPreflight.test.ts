// @effect-diagnostics-next-line nodeBuiltinImport:off - Exercise the Fragpipe stdin and receipt boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { DevicePlatformUnavailableError, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Net from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { makeWithHosts } from "./DeviceService.ts";
import { inventoryRevisionLayer } from "./InventoryRevision.testkit.ts";
import * as SshDeviceHost from "./SshDeviceHost.ts";

// Run the actual probe from SSH stdin. Only hub/daemon startup is simulated;
// it must reuse the probe's platforms, not declare the host ready itself.
const bootstrap = `#!${process.execPath}
const fs = require('node:fs');
const script = fs.readFileSync(0, 'utf8');
const mode = /const mode = "([^"]+)"/.exec(script)[1];
if (mode === 'probe') {
  const result = require('node:child_process').execFileSync(process.execPath, [], { input: script });
  fs.writeFileSync('probe.json', result);
  process.stdout.write(result);
} else if (mode === 'start' || mode === 'agent-start') {
  const owner = /const owner = "([a-f0-9]+)"/.exec(script)[1];
  fs.mkdirSync('.t3/device/hosts/' + owner, { recursive: true });
  console.log(JSON.stringify({ ...JSON.parse(fs.readFileSync('probe.json', 'utf8')),
    hubPort: 1234, hubToken: 'hub', helpers: { serveSimAxSettings: null, serveSimCli: null },
    ...(mode === 'agent-start' && { daemonPort: 1235, token: 'agent', entryPath: '/agent' }) }));
} else if (!mode.startsWith('stop')) process.exit(1);`;

// Even a policy that selects a device from an incomplete snapshot must not get a lease.
const decide = `const fs = require('node:fs');
const input = fs.readFileSync(0, 'utf8');
fs.writeFileSync('inventory.json', input);
const { hostId, revision, devices } = JSON.parse(input);
const running = devices.find(device => device.state === 'running');
console.log(JSON.stringify({ schema: 1, action: running ? 'use' : 'boot', hostId, revision,
  deviceId: running?.id ?? 'Pixel', resourceId: 'avd:' + hostId + ':Pixel', bootTimeoutSeconds: 30 }));`;

const removeProfilesAndHold = `const fs = require('node:fs');
fs.unlinkSync(process.argv[1]);
console.log(JSON.stringify({ schema: 1, status: 'acquired', resourceId: 'avd:lab:Pixel', pid: process.pid }));
process.stdin.on('end', () => fs.writeFileSync('released', 'yes'));
process.stdin.resume();`;

it.live.each([
  "23.0",
  "latest",
  "PATH",
  "PATH SDK with empty default",
  "legacy",
  "adb sibling",
  "emulator sibling",
  ".backup",
  "avdmanager removed during lease",
  "missing avdmanager",
  "invalid cmdline-tools",
  "platform-tools only",
  "missing adb",
])("SSH Android preflight through openSelected: %s", (layout) =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "ssh-preflight-" });
    const sdk = `${home}/SDK with 'quotes'`;
    const loseProfiles = layout === "avdmanager removed during lease";
    const bin = `${home}/.local/bin`;
    const pathSdk = layout === "PATH SDK with empty default";
    if (pathSdk) yield* fs.makeDirectory(`${home}/Android/Sdk`, { recursive: true });
    const executable = Effect.fnUntraced(function* (dir: string, name: string, body: string) {
      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.writeFileString(`${dir}/${name}`, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    });
    yield* executable(bin, "npm", "echo 10.0.0");
    yield* executable(bin, "hostname", "echo lab");
    yield* fs.writeFileString(`${bin}/node`, bootstrap, { mode: 0o755 });
    if (layout !== "missing adb") {
      yield* executable(
        `${sdk}/platform-tools`,
        "adb",
        `echo "$*" >> "$HOME/adb.log"
case "$*" in
  version) echo 'Android Debug Bridge';;
  'devices -l') echo 'List of devices attached'
    ${loseProfiles ? "echo 'emulator-5562 device transport_id:7'" : ""};;
  '-t 7 shell getprop') echo '[ro.kernel.qemu]: [1]
[ro.product.model]: [Pixel]
[ro.product.cpu.abi]: [x86_64]';;
  '-s emulator-5562 emu avd name') echo Pixel;;
  *) exit 1;;
esac`,
      );
    }
    if (layout !== "platform-tools only") {
      // An empty emulator list must not mask a missing profile tool.
      yield* executable(
        `${sdk}/emulator`,
        "emulator",
        layout === ".backup" || loseProfiles ? "exit 0" : "echo Pixel",
      );
    }
    const profile = `[ "$*" = 'list avd' ] || exit 1
echo 'Name: Pixel
Device: pixel_7
Tag/ABI: default/x86_64'`;
    const sibling = layout === "adb sibling" || layout === "emulator sibling";
    if (sibling) {
      const tool = layout === "adb sibling" ? "platform-tools/adb" : "emulator/emulator";
      yield* fs.makeDirectory(`${home}/other/${tool.split("/")[0]}`, { recursive: true });
      yield* fs.rename(`${sdk}/${tool}`, `${home}/other/${tool}`);
      yield* fs.symlink(`${home}/other/${tool}`, `${sdk}/${tool}`);
    }
    if (layout === "PATH") yield* executable(bin, "avdmanager", profile);
    else if (layout === "legacy") yield* executable(`${sdk}/tools/bin`, "avdmanager", profile);
    else if (layout === "invalid cmdline-tools")
      yield* fs.writeFileString(`${sdk}/cmdline-tools`, "");
    else if (layout !== "missing avdmanager" && layout !== "platform-tools only") {
      const root = sibling ? `${home}/other` : sdk;
      const version =
        sibling || pathSdk || loseProfiles || layout === "missing adb" ? "23.0" : layout;
      yield* executable(`${root}/cmdline-tools/${version}/bin`, "avdmanager", profile);
    }
    if (layout === ".backup") {
      yield* executable(`${sdk}/cmdline-tools/23.0.backup/bin`, "avdmanager", profile);
      yield* executable(home, "avdmanager", profile); // Relative PATH entries are not SDK roots.
    }

    const env = {
      HOME: home,
      JAVA_HOME: home,
      PATH: pathSdk ? `${sdk}/platform-tools:${sdk}/emulator` : ".",
      ANDROID_HOME: pathSdk ? "" : sdk,
    };
    const local = yield* ChildProcessSpawner.ChildProcessSpawner;
    const ssh = ChildProcessSpawner.make((cmd) => {
      if (cmd._tag !== "StandardCommand" || cmd.command !== "ssh") return Effect.die(cmd);
      // Like ssh, join the remote argv for the login shell. Exclude host-installed SDKs.
      const remote = cmd.args.slice(-3).join(" ").replace(":/opt/homebrew/bin:/usr/local/bin", "");
      const tunnel = cmd.args.includes("-L");
      return local.spawn(
        ChildProcess.make("/bin/sh", ["-c", `/bin/${remote}`], {
          ...cmd.options,
          cwd: home,
          extendEnv: tunnel,
          env: tunnel ? {} : env,
        }),
      );
    });
    const host = yield* SshDeviceHost.make({
      kind: "ssh",
      id: "test",
      label: "Test",
      target: "test.example",
    }).pipe(
      Effect.provide(Layer.mergeAll(ServerConfig.layerTest(home, home), Net.layer)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, ssh),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((req) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(req, Response.json({ simulators: [], emulators: [] })),
          ),
        ),
      ),
    );
    const calls: string[] = [];
    const service = yield* makeWithHosts(
      new Map([[host.id, host]]),
      undefined,
      undefined,
      undefined,
      undefined,
      {
        fragpipeBin: `/nix/store/${"a".repeat(32)}-fragpipe-1/bin/fragpipe`,
        start: (_, [command], { cwd }) => {
          calls.push(command!);
          if (loseProfiles && command === "mobile-lease") {
            return NodeChildProcess.spawn(
              process.execPath,
              ["-e", removeProfilesAndHold, `${sdk}/cmdline-tools/23.0/bin/avdmanager`],
              { cwd: home },
            );
          }
          const busy = `console.log(JSON.stringify({ schema: 1, status: 'error', code: 'device_busy' }))`;
          return NodeChildProcess.spawn(
            process.execPath,
            ["-e", command === "mobile-target" ? decide : busy],
            { cwd },
          );
        },
      },
    );
    const error = yield* service
      .openSelected({
        threadId: ThreadId.make("one"),
        hostId: host.id,
        platform: "android",
        selection: { policy: "fragpipe" },
        workspaceRoot: home,
      })
      .pipe(Effect.flip);
    if (layout === "missing adb") {
      expect(error).toBeInstanceOf(DevicePlatformUnavailableError);
      expect(error).toMatchObject({ reason: expect.stringContaining("Platform-Tools") });
      expect(calls).toEqual([]);
      return;
    }
    const adbLog = yield* fs.readFileString(`${home}/adb.log`);
    const inventory = JSON.parse(yield* fs.readFileString(`${home}/inventory.json`));
    if (loseProfiles) {
      expect(inventory).toMatchObject({
        complete: true,
        devices: [{ state: "running", id: "emulator-5562" }],
      });
      expect(calls).toEqual(["mobile-target", "mobile-lease"]);
      expect(adbLog).toContain("emu avd name\nversion\n");
      expect(error).toMatchObject({ mobile: { code: "inventory_incomplete" } });
      expect(yield* fs.readFileString(`${home}/released`)).toBe("yes");
      expect((yield* service.state).sessions).toEqual([]);
      return;
    }
    expect(adbLog).toMatch(/^(version\n)+devices -l\n$/);
    if (
      [".backup", "missing avdmanager", "invalid cmdline-tools", "platform-tools only"].includes(
        layout,
      )
    ) {
      expect(inventory).toMatchObject({ complete: false, devices: [] });
      expect(error).toMatchObject({ mobile: { code: "inventory_incomplete" } });
      expect(calls).toEqual(["mobile-target"]);
    } else {
      expect(inventory).toMatchObject({
        complete: true,
        devices: [{ state: "stopped", avd: "Pixel", model: "pixel_7", abi: "x86_64" }],
      });
      expect(calls).toEqual(["mobile-target", "mobile-lease"]);
      expect(error).toMatchObject({ mobile: { code: "device_busy" } });
    }
  }).pipe(
    Effect.provide(inventoryRevisionLayer),
    Effect.provideService(ServerSettingsService, {
      getSettings: Effect.succeed({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
    } as unknown as typeof ServerSettingsService.Service),
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);
