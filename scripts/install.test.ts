// @effect-diagnostics nodeBuiltinImport:off - Drives the real shell installer against a local GitHub fixture.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

/** The launcher install.sh, `canicode install`, and `canicode update` write; exec by absolute path. */
const launcherScript = (executable: string) =>
  `#!/bin/sh\nexec '${executable.replaceAll("'", "'\\''")}' "$@"\n`;

const nightlies = Array.from({ length: 100 }, (_, index) => ({
  tag_name: `v1.2.4-nightly.20261020.${200 - index}`,
}));
const hostPath = process.env.PATH ?? "/usr/bin:/bin";

const seedInstalled = async (home: string, version: string) => {
  const target = NodePath.join(home, "runtime", "versions", version);
  await NodeFSP.mkdir(target, { recursive: true });
  await NodeFSP.writeFile(NodePath.join(home, ".product-identity"), "canicode\n");
  await NodeFSP.writeFile(NodePath.join(target, ".install-product"), "canicode\n");
  await NodeFSP.writeFile(NodePath.join(target, ".install-complete"), `${version}\n`);
  const executable = HostProcess.Platform.defaultValue() === "win32" ? "canicode.exe" : "canicode";
  await NodeFSP.writeFile(NodePath.join(target, executable), "", { mode: 0o755 });
  return target;
};

// regression: #22490
describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("installer channel lookup", () => {
  it.each([
    // regression: #32897
    ["stable", "1.2.3", 1],
    ["preview", "1.2.4-preview.20261019.50", 0],
  ])("finds %s %s behind nightlies and %i HTTP 504s", async (channel, version, failures) => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "canicode-install-index-"));
    const server = NodeHttp.createServer((request, response) => {
      if (failures-- > 0) return response.writeHead(504).end();
      const url = new URL(request.url ?? "/", "http://fixture");
      const body =
        url.pathname === "/caniko/canicode/releases/latest" &&
        request.headers.accept === "application/json"
          ? { tag_name: "v1.2.3" }
          : url.pathname === "/repos/caniko/canicode/releases"
            ? { "1": nightlies, "2": [{ tag_name: `v${version}` }, { tag_name: "v1.2.3" }] }[
                url.searchParams.get("page") ?? ""
              ]
            : undefined;
      if (body === undefined) response.statusCode = 404;
      // The API pretty-prints and the installer reads it line by line.
      response.end(JSON.stringify(body ?? [], null, 2));
    });
    try {
      // An existing completed install isolates release resolution from archive downloads.
      await seedInstalled(NodePath.join(root, "home"), version);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
      const origin = `http://127.0.0.1:${address.port}`;
      const source = await NodeFSP.readFile(
        NodePath.resolve(import.meta.dirname, "install.sh"),
        "utf8",
      );
      const installer = NodePath.join(root, "install.sh");
      await NodeFSP.writeFile(installer, source.replace(/https:\/\/(api\.)?github\.com/g, origin));
      const { code, output } = await new Promise<{ code: number | null; output: string }>(
        (resolve, reject) => {
          const child = NodeChildProcess.spawn("sh", [installer], {
            env: {
              ...process.env,
              CANICODE_VERSION: "",
              CANICODE_CHANNEL: channel,
              CANICODE_HOME: NodePath.join(root, "home"),
              CANICODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
              // A wrong version must fail here instead of downloading a real release.
              CANICODE_RELEASE_BASE_URL: origin,
            },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let output = "";
          child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, output }));
        },
      );
      expect(code, output).toBe(0);
      expect(output).toContain(`Installed Canicode ${version}`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

/** Runs an installer for a version that is already unpacked, so only the canicode command step runs. */
async function installOver(input: {
  readonly script: "install.sh" | "install.ps1";
  readonly home: string;
  readonly binDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}) {
  const target = await seedInstalled(input.home, "1.2.3");
  const installer = NodePath.resolve(import.meta.dirname, input.script);
  const [command, args] =
    input.script === "install.sh"
      ? ["sh", [installer]]
      : ["powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installer]];
  const result = NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    env: {
      ...process.env,
      CANICODE_CHANNEL: "",
      CANICODE_VERSION: "1.2.3",
      CANICODE_HOME: input.home,
      CANICODE_INSTALL_BIN_DIR: input.binDir,
      CANICODE_RELEASE_BASE_URL: "http://127.0.0.1:9",
      ...input.env,
    },
  });
  return { code: result.status, output: `${result.stdout}${result.stderr}`, target };
}

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "install.sh canicode command",
  () => {
    it("replaces only this home's own launchers and prints a PATH command", async () => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "canicode-install-link-"));
      try {
        const home = NodePath.join(root, "home");
        const binDir = NodePath.join(root, "bin");
        const link = NodePath.join(binDir, "canicode");
        await NodeFSP.mkdir(binDir, { recursive: true });

        await NodeFSP.writeFile(link, "#!/bin/sh\necho mine\n");
        const foreign = await installOver({ script: "install.sh", home, binDir });
        expect(foreign.code).not.toBe(0);
        expect(foreign.output).toContain(`another canicode is already at ${link}`);
        expect(await NodeFSP.readFile(link, "utf8")).toBe("#!/bin/sh\necho mine\n");
        // Not even from inside the versions folder, where `.` would resolve into it.
        const fromVersions = await installOver({
          script: "install.sh",
          home,
          binDir,
          cwd: foreign.target,
        });
        expect(fromVersions.code).not.toBe(0);
        expect(await NodeFSP.readFile(link, "utf8")).toBe("#!/bin/sh\necho mine\n");

        // A link that only looks like it points into versions (join() would normalize the ..).
        await NodeFSP.rm(link);
        await NodeFSP.mkdir(NodePath.join(home, "other"), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(home, "other/canicode"), "#!/bin/sh\n");
        await NodeFSP.symlink(`${home}/runtime/versions/../../other/canicode`, link);
        const climbing = await installOver({ script: "install.sh", home, binDir });
        expect(climbing.code).not.toBe(0);
        expect(await NodeFSP.readlink(link)).toBe(`${home}/runtime/versions/../../other/canicode`);

        // Only `<version>/canicode` counts, not another program inside a version.
        await NodeFSP.rm(link);
        await NodeFSP.symlink(NodePath.join(home, "runtime/versions/1.0.0/helper"), link);
        const sibling = await installOver({ script: "install.sh", home, binDir });
        expect(sibling.code).not.toBe(0);
        expect(await NodeFSP.readlink(link)).toBe(
          NodePath.join(home, "runtime/versions/1.0.0/helper"),
        );

        // An upgrade over an older version's link, written through a symlinked T3 home.
        await NodeFSP.rm(link);
        await NodeFSP.symlink(NodePath.join(home, "runtime/versions/1.0.0/canicode"), link);
        await NodeFSP.symlink(home, NodePath.join(root, "alias"));
        const upgrade = await installOver({
          script: "install.sh",
          home: NodePath.join(root, "alias"),
          binDir,
          env: { HOME: root, SHELL: "/bin/zsh", PATH: hostPath },
        });
        expect(upgrade.code, upgrade.output).toBe(0);
        expect(await NodeFSP.readFile(link, "utf8")).toBe(
          launcherScript(NodePath.join(root, "alias/runtime/versions/1.2.3/canicode")),
        );
        expect(upgrade.output).toContain(
          `printf '\\n%s\\n' 'export PATH="$PATH:$HOME/bin"' >> ~/.zshrc`,
        );

        // Containers and CI often have no SHELL; `set -u` must not stop the installer there.
        const noShell = await installOver({
          script: "install.sh",
          home,
          binDir,
          env: { HOME: root, SHELL: undefined, PATH: hostPath },
        });
        expect(noShell.code, noShell.output).toBe(0);
        expect(noShell.output).toContain(`Add ${binDir} to your PATH`);

        // Its folder on PATH with a trailing slash is still this canicode, not another one.
        const slashed = await installOver({
          script: "install.sh",
          home,
          binDir,
          env: { HOME: root, PATH: `${binDir}/:${hostPath}` },
        });
        expect(slashed.code, slashed.output).toBe(0);
        expect(slashed.output).toContain("Run canicode to use Canicode here");

        // A relative folder is made absolute, so the PATH command never follows the working directory.
        const relative = await installOver({
          script: "install.sh",
          home,
          binDir: "bin",
          cwd: root,
          env: { HOME: root, SHELL: "/bin/zsh", PATH: hostPath },
        });
        expect(relative.code, relative.output).toBe(0);
        expect(relative.output).toContain(`'export PATH="$PATH:$HOME/bin"'`);

        // A launcher script someone edited is theirs now.
        const edited = `${launcherScript(NodePath.join(home, "runtime/versions/1.2.3/canicode"))}# mine\n`;
        await NodeFSP.writeFile(link, edited);
        const overEdited = await installOver({ script: "install.sh", home, binDir });
        expect(overEdited.code).not.toBe(0);
        expect(await NodeFSP.readFile(link, "utf8")).toBe(edited);

        await NodeFSP.rm(link);
        await NodeFSP.symlink(NodePath.join(home, "bin/canicode"), link);
        const overDesktop = await installOver({
          script: "install.sh",
          home: `${home}//`,
          binDir: `${binDir}/`,
        });
        expect(overDesktop.code, overDesktop.output).toBe(0);
        expect(await NodeFSP.readFile(link, "utf8")).toBe(
          launcherScript(NodePath.join(home, "runtime/versions/1.2.3/canicode")),
        );
      } finally {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    });
  },
);

describe.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "install.ps1 canicode command",
  () => {
    it("replaces only its own canicode.cmd, also in non-ASCII and bracketed paths", async () => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "canicode-install-ps1-"));
      try {
        // Windows PowerShell 5.1 reads files as ANSI by default and expands wildcards in paths.
        const home = NodePath.join(root, "José", ".canicode-v2");
        const binDir = NodePath.join(root, "bin[canicode]");
        const shim = NodePath.join(binDir, "canicode.cmd");
        await NodeFSP.mkdir(binDir, { recursive: true });

        const desktopShim = '@echo off\r\n"C:\\Program Files\\Canicode\\Canicode.exe" "x" %*\r\n';
        await NodeFSP.writeFile(shim, desktopShim);
        const foreign = await installOver({ script: "install.ps1", home, binDir });
        expect(foreign.code).not.toBe(0);
        expect(foreign.output).toContain("another canicode is already at");
        expect(await NodeFSP.readFile(shim, "utf8")).toBe(desktopShim);

        // A hand-edited wrapper may set its own environment; replacing it would drop that.
        const edited = `@echo off\r\nset "CANICODE_HOME=D:\\other"\r\n"${NodePath.join(home, "runtime", "versions", "1.0.0", "canicode.exe")}" %*`;
        await NodeFSP.writeFile(shim, edited, "utf8");
        const wrapper = await installOver({ script: "install.ps1", home, binDir });
        expect(wrapper.code).not.toBe(0);
        expect(await NodeFSP.readFile(shim, "utf8")).toBe(edited);

        const climbing = `@echo off\r\n"${NodePath.join(home, "runtime", "versions")}\\..\\other\\canicode.exe" %*`;
        await NodeFSP.writeFile(shim, climbing, "utf8");
        const outside = await installOver({ script: "install.ps1", home, binDir });
        expect(outside.code).not.toBe(0);
        expect(await NodeFSP.readFile(shim, "utf8")).toBe(climbing);

        const older = NodePath.join(home, "runtime", "versions", "1.0.0", "canicode.exe");
        await NodeFSP.writeFile(shim, `@echo off\r\n"${older}" %*`, "utf8");
        const upgrade = await installOver({ script: "install.ps1", home, binDir });
        expect(upgrade.code, upgrade.output).toBe(0);
        expect(await NodeFSP.readFile(shim, "utf8")).toContain(
          NodePath.join(upgrade.target, "canicode.exe"),
        );

        const again = await installOver({ script: "install.ps1", home, binDir });
        expect(again.code, again.output).toBe(0);

        // Another canicode first on PATH still runs, so the installer names this one in full.
        const otherBin = NodePath.join(root, "other");
        await NodeFSP.mkdir(otherBin);
        await NodeFSP.writeFile(NodePath.join(otherBin, "canicode.cmd"), "@echo off\r\n");
        // Windows spells it Path; a second PATH key would be ambiguous.
        const pathKey =
          Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
        const shadowed = await installOver({
          script: "install.ps1",
          home,
          binDir,
          env: { [pathKey]: `${otherBin};${process.env[pathKey] ?? ""}` },
        });
        expect(shadowed.code, shadowed.output).toBe(0);
        expect(shadowed.output).toContain(
          `Another canicode at ${NodePath.join(otherBin, "canicode.cmd")} runs first`,
        );

        // Its own folder on PATH with a trailing separator is already on PATH.
        const slashed = await installOver({
          script: "install.ps1",
          home,
          binDir,
          env: { [pathKey]: `${binDir}\\;${process.env[pathKey] ?? ""}` },
        });
        expect(slashed.code, slashed.output).toBe(0);
        expect(slashed.output).toContain("to use Canicode here");
        // The same when the install folder itself is given with a trailing separator.
        const bothSlashed = await installOver({
          script: "install.ps1",
          home,
          binDir: `${binDir}\\`,
          env: { [pathKey]: `${binDir}\\;${process.env[pathKey] ?? ""}` },
        });
        expect(bothSlashed.code, bothSlashed.output).toBe(0);
        expect(bothSlashed.output).toContain("to use Canicode here");
      } finally {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    });
  },
);

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("installer checksum", () => {
  it.each(
    ["home\\data", "home\ndata"].flatMap((homeName) =>
      [true, false].map((validChecksum) => ({ homeName, validChecksum })),
    ),
  )(
    "verifies home $homeName with valid checksum $validChecksum",
    async ({ homeName, validChecksum }) => {
      const availableTools = ["sha256sum", "shasum"].filter(
        (tool) =>
          NodeChildProcess.spawnSync("sh", ["-c", 'command -v "$1"', "sh", tool]).status === 0,
      );
      expect(availableTools.length).toBeGreaterThan(0);
      for (const checksumTool of availableTools) {
        const root = await NodeFSP.mkdtemp(
          NodePath.join(NodeOS.tmpdir(), "canicode-install-checksum-"),
        );
        const home = NodePath.join(root, homeName);
        const version = "1.2.3";
        const stem = `canicode-${version}-linux-${HostProcess.Architecture.defaultValue()}`;
        const archiveName = `${stem}.tar.gz`;
        const server = NodeHttp.createServer();
        try {
          const tools = NodePath.join(root, "tools");
          await NodeFSP.mkdir(tools);
          for (const command of [
            "sh",
            "uname",
            "tar",
            "gzip",
            "cut",
            "curl",
            "grep",
            "mkdir",
            "mktemp",
            "rm",
            "mv",
            "ln",
            "chmod",
            "sed",
            "ls",
            "cat",
            "dirname",
            "tr",
            checksumTool,
          ]) {
            const executable = NodeChildProcess.execFileSync(
              "sh",
              ["-c", 'command -v "$1"', "sh", command],
              { encoding: "utf8" },
            ).trim();
            await NodeFSP.symlink(executable, NodePath.join(tools, command));
          }
          await NodeFSP.mkdir(NodePath.join(root, stem));
          await NodeFSP.writeFile(
            NodePath.join(root, stem, "canicode"),
            "#!/bin/sh\necho 'canicode v1.2.3'\n",
            { mode: 0o755 },
          );
          const archivePath = NodePath.join(root, archiveName);
          NodeChildProcess.execFileSync("tar", ["-czf", archivePath, "-C", root, stem]);
          const archive = await NodeFSP.readFile(archivePath);
          const digest = NodeCrypto.createHash("sha256").update(archive).digest("hex");
          server.on("request", (request, response) => {
            response.end(
              request.url?.endsWith("/SHA256SUMS")
                ? `${validChecksum ? digest : "0".repeat(64)}  ${archiveName}\n`
                : archive,
            );
          });
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          const address = server.address();
          if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
          const { code, output } = await new Promise<{ code: number | null; output: string }>(
            (resolve, reject) => {
              const child = NodeChildProcess.spawn(
                "sh",
                [NodePath.resolve(import.meta.dirname, "install.sh")],
                {
                  env: {
                    ...process.env,
                    PATH: tools,
                    CANICODE_VERSION: version,
                    CANICODE_HOME: home,
                    CANICODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
                    CANICODE_RELEASE_BASE_URL: `http://127.0.0.1:${address.port}`,
                  },
                  stdio: ["ignore", "pipe", "pipe"],
                },
              );
              let output = "";
              child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
              child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
              child.on("error", reject);
              child.on("close", (code) => resolve({ code, output }));
            },
          );
          const versions = NodePath.join(home, "runtime/versions");
          if (validChecksum) {
            expect(code, `${checksumTool}: ${output}`).toBe(0);
            expect(
              await NodeFSP.readFile(NodePath.join(versions, version, ".install-complete"), "utf8"),
            ).toBe("1.2.3\n");
            expect(
              NodeChildProcess.execFileSync(NodePath.join(root, "bin/canicode"), ["--version"], {
                encoding: "utf8",
              }).trim(),
            ).toBe("canicode v1.2.3");
          } else {
            expect(code).not.toBe(0);
            expect(output).toContain("checksum mismatch");
            expect(output).not.toContain("Installed Canicode");
            expect(await NodeFSP.readdir(versions)).toEqual([]);
          }
        } finally {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
          await NodeFSP.rm(root, { recursive: true, force: true });
        }
      }
    },
  );
});
