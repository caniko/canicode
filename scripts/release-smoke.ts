// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- Release smoke orchestrates child processes and temporary tarball staging.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as HostProcess from "@t3tools/shared/HostProcess";

const repoRoot = NodeURL.fileURLToPath(new URL("../", import.meta.url));
const workflowTests = NodeFS.globSync(".github/scripts/*.test.cjs", { cwd: repoRoot }).sort();
NodeAssert.ok(
  workflowTests.some((path) => NodePath.basename(path) === "workflow-credentials.test.cjs"),
);
NodeChildProcess.execFileSync(process.execPath, ["--test", ...workflowTests], {
  cwd: repoRoot,
  stdio: "inherit",
});

const cliRoot = new URL("../packages/cli/", import.meta.url);
const cli = JSON.parse(NodeFS.readFileSync(new URL("package.json", cliRoot), "utf8"));
NodeAssert.equal(cli.name, "@canicode/cli");
NodeAssert.equal(cli.publishConfig.access, "public");
NodeAssert.match(cli.version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/);
NodeAssert.deepEqual(cli.bin, { c2: "./bin/canicode.mjs", canicode: "./bin/canicode.mjs" });
NodeAssert.ok(cli.files.includes("bin"), "Published CLI must include the launcher");
const expectedOptionalDependencies = Object.fromEntries(
  ["darwin", "linux", "win32"].flatMap((platform) =>
    ["arm64", "x64"].map((arch) => [`@canicode/native-${platform}-${arch}`, cli.version]),
  ),
);
NodeAssert.deepEqual(cli.optionalDependencies, expectedOptionalDependencies);

const stageRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "canicode-release-smoke-"));
try {
  const outDir = NodePath.join(stageRoot, "out");
  NodeChildProcess.execFileSync(
    process.execPath,
    [
      NodeURL.fileURLToPath(new URL("./build-npm-launcher.ts", import.meta.url)),
      "--version",
      cli.version,
      "--output-dir",
      outDir,
    ],
    { cwd: repoRoot, stdio: "inherit" },
  );

  const tarball = NodePath.join(outDir, "canicode.tgz");
  const installedDir = NodePath.join(stageRoot, "installed");
  NodeFS.mkdirSync(installedDir, { recursive: true });
  NodeChildProcess.execFileSync("tar", ["-xzf", tarball, "-C", installedDir], { stdio: "inherit" });

  const packageDir = NodePath.join(installedDir, "package");
  const packagedManifest = JSON.parse(
    NodeFS.readFileSync(NodePath.join(packageDir, "package.json"), "utf8"),
  );
  NodeAssert.equal(packagedManifest.name, "@canicode/cli");
  NodeAssert.equal(packagedManifest.version, cli.version);
  NodeAssert.deepEqual(packagedManifest.bin, cli.bin);
  NodeAssert.equal(packagedManifest.devDependencies, undefined);
  NodeAssert.deepEqual(packagedManifest.optionalDependencies, expectedOptionalDependencies);
  NodeAssert.ok(
    typeof packagedManifest.t3code?.databaseMigration === "number" &&
      packagedManifest.t3code.databaseMigration > 0,
    "Packaged launcher must record the latest server database migration id",
  );
  for (const required of ["LICENSE", "NOTICE.md", "bin/canicode.mjs"]) {
    NodeAssert.ok(
      NodeFS.statSync(NodePath.join(packageDir, required)).isFile(),
      `Tarball missing ${required}`,
    );
  }

  const packagedLauncher = NodePath.join(packageDir, "bin/canicode.mjs");
  const platform = HostProcess.Platform.defaultValue();
  if (platform === "win32") {
    const declaredImports = Object.keys(packagedManifest.imports ?? {});
    NodeAssert.ok(declaredImports.length > 0, "Packaged launcher must declare subpath imports");
    NodeChildProcess.execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `for (const s of ${JSON.stringify(declaredImports)}) await import(s);`,
      ],
      { cwd: packageDir, stdio: "inherit" },
    );
    NodeChildProcess.execFileSync(process.execPath, ["--check", packagedLauncher], {
      stdio: "inherit",
    });
  } else {
    const nativeDir = NodePath.join(
      packageDir,
      "node_modules",
      `@canicode/native-${platform}-${HostProcess.Architecture.defaultValue()}`,
      "bin",
    );
    NodeFS.mkdirSync(nativeDir, { recursive: true });
    const stubBinary = NodePath.join(nativeDir, "canicode");
    NodeFS.writeFileSync(stubBinary, '#!/bin/sh\nprintf "smoke-ok:%s\\n" "$*"\n');
    NodeFS.chmodSync(stubBinary, 0o755);
    const out = NodeChildProcess.execFileSync(process.execPath, [packagedLauncher, "--version"], {
      cwd: stageRoot,
      env: { ...process.env, CANICODE_HOME: NodePath.join(stageRoot, "home") },
      encoding: "utf8",
    });
    NodeAssert.equal(out.trim(), "smoke-ok:--version");
  }
} finally {
  NodeFS.rmSync(stageRoot, { recursive: true, force: true });
}
console.log(
  `Canicode CLI ${cli.version}: build-npm-launcher tarball, packaged imports and native package versions passed.`,
);

const tauriRoot = new URL("../apps/desktop/src-tauri/", import.meta.url);
const desktop = JSON.parse(NodeFS.readFileSync(new URL("../package.json", tauriRoot), "utf8"));
const tauri = JSON.parse(NodeFS.readFileSync(new URL("tauri.conf.json", tauriRoot), "utf8"));
NodeAssert.equal(desktop.name, "@canicode/desktop");
NodeAssert.equal(tauri.version, desktop.version);
NodeAssert.equal(tauri.productName, "Canicode");
NodeAssert.equal(tauri.identifier, "dev.canicode.desktop");
NodeAssert.equal(tauri.bundle.active, true);
NodeAssert.ok(tauri.bundle.icon.length > 0, "Tauri bundle must declare at least one icon");
for (const icon of tauri.bundle.icon) {
  NodeAssert.ok(
    NodeFS.statSync(new URL(icon, tauriRoot)).isFile(),
    `Missing Tauri bundle icon: ${icon}`,
  );
}
NodeAssert.equal(
  new URL(tauri.build.frontendDist, tauriRoot).href,
  new URL("../apps/web/dist", import.meta.url).href,
);
NodeAssert.ok(tauri.plugins["deep-link"].desktop.schemes.includes("canicode"));
console.log(
  `Canicode Tauri ${tauri.version}: bundle identity, icons, frontend and deep link passed.`,
);
console.log("Release smoke checks passed.");
