import { describe, expect, it } from "vite-plus/test";

import {
  CLI_ARCHIVE_PLATFORM_KEYS,
  cliArchiveFileName,
  cliArchiveTarCommand,
  cliReleaseAssetUrl,
  newestCliReleaseVersion,
  parseChecksums,
} from "./cliRelease.ts";

describe("cliRelease", () => {
  it("uses the Canicode Harbor names for every release target", () => {
    expect(CLI_ARCHIVE_PLATFORM_KEYS.map((key) => cliArchiveFileName("1.2.3", key))).toEqual([
      "canicode-1.2.3-darwin-arm64.tar.gz",
      "canicode-1.2.3-darwin-x64.tar.gz",
      "canicode-1.2.3-linux-arm64.tar.gz",
      "canicode-1.2.3-linux-x64.tar.gz",
      "canicode-1.2.3-windows-arm64.zip",
      "canicode-1.2.3-windows-x64.zip",
    ]);
    expect(cliReleaseAssetUrl("1.2.3", cliArchiveFileName("1.2.3", "win32-x64"))).toBe(
      "https://github.com/caniko/canicode/releases/download/v1.2.3/canicode-1.2.3-windows-x64.zip",
    );
  });

  it("parses sha256sum output including binary-mode markers", () => {
    const checksums = parseChecksums(
      [
        `${"a".repeat(64)}  t3-1.2.3-linux-x64.tar.gz`,
        `${"B".repeat(64)} *t3-1.2.3-win32-x64.zip`,
        "not a checksum line",
        "",
      ].join("\n"),
    );
    expect(checksums.get("t3-1.2.3-linux-x64.tar.gz")).toBe("a".repeat(64));
    expect(checksums.get("t3-1.2.3-win32-x64.zip")).toBe("b".repeat(64));
    expect(checksums.size).toBe(2);
  });

  it("extracts with the System32 bsdtar on Windows and plain tar elsewhere", () => {
    expect(cliArchiveTarCommand("linux", {})).toBe("tar");
    expect(cliArchiveTarCommand("win32", { SystemRoot: "D:\\Win" })).toBe(
      "D:\\Win\\System32\\tar.exe",
    );
    expect(cliArchiveTarCommand("win32", {})).toBe("C:\\Windows\\System32\\tar.exe");
  });

  it("picks the newest non-draft release on the requested channel", () => {
    const releases = [
      { tag_name: "v1.2.4-preview.20260912.9", draft: true },
      { tag_name: "v1.2.4-preview.20260912.8" },
      { tag_name: "v1.2.4-nightly.20260912.7" },
      { tag_name: "desktop-preview" },
      { tag_name: "v1.2.3" },
      { tag_name: "v1.2.3-nightly.20260911.2" },
    ];
    expect(newestCliReleaseVersion(releases, "preview")).toBe("1.2.4-preview.20260912.8");
    expect(newestCliReleaseVersion(releases, "preview", { includeDrafts: true })).toBe(
      "1.2.4-preview.20260912.9",
    );
    expect(newestCliReleaseVersion(releases, "nightly")).toBe("1.2.4-nightly.20260912.7");
    expect(newestCliReleaseVersion(releases, "stable")).toBe("1.2.3");
    expect(newestCliReleaseVersion([{ tag_name: "v1.2.3" }], "preview")).toBeUndefined();
  });
});
