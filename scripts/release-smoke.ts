// @effect-diagnostics nodeBuiltinImport:off -- Release smoke orchestrates child processes and temporary tarball staging.
import * as Assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const workflowTests = globSync(".github/scripts/*.test.cjs", { cwd: repoRoot }).sort();
Assert.ok(workflowTests.some((path) => basename(path) === "workflow-credentials.test.cjs"));
execFileSync(process.execPath, ["--test", ...workflowTests], { cwd: repoRoot, stdio: "inherit" });

const cliRoot = new URL("../packages/cli/", import.meta.url);
const cli = JSON.parse(readFileSync(new URL("package.json", cliRoot), "utf8"));
Assert.equal(cli.name, "@canicode/cli");
Assert.equal(cli.publishConfig.access, "public");
Assert.match(cli.version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/);
Assert.deepEqual(cli.bin, { c2: "./bin/canicode.mjs", canicode: "./bin/canicode.mjs" });
Assert.ok(cli.files.includes("bin"), "Published CLI must include the launcher");
const expectedOptionalDependencies = Object.fromEntries(
  ["darwin", "linux", "win32"].flatMap((platform) =>
    ["arm64", "x64"].map((arch) => [`@canicode/native-${platform}-${arch}`, cli.version]),
  ),
);
Assert.deepEqual(cli.optionalDependencies, expectedOptionalDependencies);

const stageRoot = mkdtempSync(join(tmpdir(), "canicode-release-smoke-"));
try {
  const outDir = join(stageRoot, "out");
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL("./build-npm-launcher.ts", import.meta.url)),
      "--version",
      cli.version,
      "--output-dir",
      outDir,
    ],
    { cwd: repoRoot, stdio: "inherit" },
  );

  const tarball = join(outDir, "canicode.tgz");
  const installedDir = join(stageRoot, "installed");
  mkdirSync(installedDir, { recursive: true });
  execFileSync("tar", ["-xzf", tarball, "-C", installedDir], { stdio: "inherit" });

  const packageDir = join(installedDir, "package");
  const packagedManifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  Assert.equal(packagedManifest.name, "@canicode/cli");
  Assert.equal(packagedManifest.version, cli.version);
  Assert.deepEqual(packagedManifest.bin, cli.bin);
  Assert.equal(packagedManifest.devDependencies, undefined);
  Assert.deepEqual(packagedManifest.optionalDependencies, expectedOptionalDependencies);
  Assert.ok(
    typeof packagedManifest.t3code?.databaseMigration === "number" &&
      packagedManifest.t3code.databaseMigration > 0,
    "Packaged launcher must record the latest server database migration id",
  );
  for (const required of ["LICENSE", "NOTICE.md", "bin/canicode.mjs"]) {
    Assert.ok(statSync(join(packageDir, required)).isFile(), `Tarball missing ${required}`);
  }

  const packagedLauncher = join(packageDir, "bin/canicode.mjs");
  if (process.platform === "win32") {
    const declaredImports = Object.keys(packagedManifest.imports ?? {});
    Assert.ok(declaredImports.length > 0, "Packaged launcher must declare subpath imports");
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `for (const s of ${JSON.stringify(declaredImports)}) await import(s);`,
      ],
      { cwd: packageDir, stdio: "inherit" },
    );
    execFileSync(process.execPath, ["--check", packagedLauncher], { stdio: "inherit" });
  } else {
    const nativeDir = join(
      packageDir,
      "node_modules",
      `@canicode/native-${process.platform}-${process.arch}`,
      "bin",
    );
    mkdirSync(nativeDir, { recursive: true });
    const stubBinary = join(nativeDir, "canicode");
    writeFileSync(stubBinary, '#!/bin/sh\nprintf "smoke-ok:%s\\n" "$*"\n');
    chmodSync(stubBinary, 0o755);
    const out = execFileSync(process.execPath, [packagedLauncher, "--version"], {
      cwd: stageRoot,
      env: { ...process.env, CANICODE_HOME: join(stageRoot, "home") },
      encoding: "utf8",
    });
    Assert.equal(out.trim(), "smoke-ok:--version");
  }
} finally {
  rmSync(stageRoot, { recursive: true, force: true });
}
console.log(
  `Canicode CLI ${cli.version}: build-npm-launcher tarball, packaged imports and native package versions passed.`,
);

const tauriRoot = new URL("../apps/desktop/src-tauri/", import.meta.url);
const desktop = JSON.parse(readFileSync(new URL("../package.json", tauriRoot), "utf8"));
const tauri = JSON.parse(readFileSync(new URL("tauri.conf.json", tauriRoot), "utf8"));
Assert.equal(desktop.name, "@canicode/desktop");
Assert.equal(tauri.version, desktop.version);
Assert.equal(tauri.productName, "Canicode");
Assert.equal(tauri.identifier, "dev.canicode.desktop");
Assert.equal(tauri.bundle.active, true);
Assert.ok(tauri.bundle.icon.length > 0, "Tauri bundle must declare at least one icon");
for (const icon of tauri.bundle.icon) {
  Assert.ok(statSync(new URL(icon, tauriRoot)).isFile(), `Missing Tauri bundle icon: ${icon}`);
}
Assert.equal(
  new URL(tauri.build.frontendDist, tauriRoot).href,
  new URL("../apps/web/dist", import.meta.url).href,
);
Assert.ok(tauri.plugins["deep-link"].desktop.schemes.includes("canicode"));
console.log(`Canicode Tauri ${tauri.version}: bundle identity, icons, frontend and deep link passed.`);
console.log("Release smoke checks passed.");
