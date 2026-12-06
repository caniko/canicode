#!/usr/bin/env node
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

// Standalone release tool: the aggregation job does not install workspace dependencies.
const { values } = NodeUtil.parseArgs({
  options: {
    version: { type: "string" },
    repository: { type: "string", default: "caniko/canicode" },
    checksums: { type: "string" },
    "output-dir": { type: "string" },
  },
});
const { version, repository, checksums, "output-dir": outputDir } = values;
if (
  !version ||
  !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(version) ||
  !/^[0-9A-Za-z_.-]+\/[0-9A-Za-z_.-]+$/.test(repository) ||
  !checksums ||
  !outputDir
) {
  throw new Error(
    "Usage: generate-manifests.mjs --version <version> [--repository <owner/repo>] --checksums <SHA256SUMS> --output-dir <directory>",
  );
}

const packageId = "Caniko.Canicode";
const repositoryUrl = `https://github.com/${repository}`;
const sums = (await NodeFSP.readFile(checksums, "utf8")).split(/\r?\n/);
const installers = ["x64", "arm64"].map((arch) => {
  const stem = `canicode-${version}-win32-${arch}`;
  const archive = `${stem}.zip`;
  const matches = sums.flatMap((line) => {
    const match = /^([a-fA-F0-9]{64}) [ *](.+)$/.exec(line);
    return match?.[2] === archive ? [match[1].toUpperCase()] : [];
  });
  if (matches.length !== 1) throw new Error(`Expected one SHA-256 entry for ${archive}`);
  return `  - Architecture: ${arch}
    InstallerUrl: ${repositoryUrl}/releases/download/v${version}/${archive}
    InstallerSha256: ${matches[0]}
    NestedInstallerFiles:
      - RelativeFilePath: ${stem}/canicode.exe
        PortableCommandAlias: canicode`;
});

const schemaVersion = "1.6.0";
const manifest = (type, fields) =>
  `# yaml-language-server: $schema=https://aka.ms/winget-manifest.${type}.${schemaVersion}.schema.json
PackageIdentifier: ${packageId}
PackageVersion: ${JSON.stringify(version)}
${fields}
ManifestType: ${type}
ManifestVersion: ${schemaVersion}
`;

await NodeFSP.mkdir(outputDir, { recursive: true });
await Promise.all([
  NodeFSP.writeFile(
    NodePath.join(outputDir, `${packageId}.yaml`),
    manifest("version", "DefaultLocale: en-US"),
  ),
  NodeFSP.writeFile(
    NodePath.join(outputDir, `${packageId}.installer.yaml`),
    manifest(
      "installer",
      `InstallerType: zip
NestedInstallerType: portable
Installers:
${installers.join("\n")}`,
    ),
  ),
  NodeFSP.writeFile(
    NodePath.join(outputDir, `${packageId}.locale.en-US.yaml`),
    manifest(
      "defaultLocale",
      `PackageLocale: en-US
Publisher: Caniko
PublisherUrl: https://github.com/caniko
PackageName: Canicode
PackageUrl: ${repositoryUrl}
License: MIT
LicenseUrl: ${repositoryUrl}/blob/v${version}/LICENSE
ShortDescription: Portable Canicode command-line interface`,
    ),
  ),
]);
