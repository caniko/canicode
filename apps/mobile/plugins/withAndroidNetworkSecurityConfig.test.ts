import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";

const require = NodeModule.createRequire(import.meta.url);
const { compileModsAsync } = require("expo/config-plugins");
const withAndroidNetworkSecurityConfig = require("./withAndroidNetworkSecurityConfig.cjs");

describe("Android network security", () => {
  it("generates a deny-by-default manifest resource with user and system CAs", async () => {
    const projectRoot = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "canicode-network-test-"),
    );
    const main = NodePath.join(projectRoot, "android", "app", "src", "main");
    vi.stubEnv("CANICODE_ANDROID_CLEARTEXT_IPS", "10.20.30.40, 100.127.255.254\n192.168.1.5");
    try {
      await NodeFSP.mkdir(main, { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(main, "AndroidManifest.xml"),
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:name=".MainApplication" /></manifest>',
      );
      await compileModsAsync(
        withAndroidNetworkSecurityConfig({ name: "Canicode", slug: "canicode" }),
        {
          projectRoot,
          platforms: ["android"],
        },
      );
      const manifest = await NodeFSP.readFile(NodePath.join(main, "AndroidManifest.xml"), "utf8");
      expect(manifest).toContain('android:networkSecurityConfig="@xml/network_security_config"');
      expect(manifest).not.toContain('android:usesCleartextTraffic="true"');
      const policy = await NodeFSP.readFile(
        NodePath.join(main, "res/xml/network_security_config.xml"),
        "utf8",
      );
      expect(policy).toContain('<base-config cleartextTrafficPermitted="false">');
      expect(policy).toContain('<certificates src="system" />');
      expect(policy).toContain('<certificates src="user" />');
      expect(policy).toContain('<domain-config cleartextTrafficPermitted="true">');
      const domains = [
        ...policy.matchAll(/<domain includeSubdomains="(true|false)">([^<]+)<\/domain>/g),
      ];
      const hosts = (subdomains: string) =>
        domains.filter((match) => match[1] === subdomains).map((match) => match[2]);
      expect(hosts("true")).toEqual(["local", "internal", "lan", "wg"]);
      expect(hosts("false")).toEqual([
        "localhost",
        "127.0.0.1",
        "10.0.2.2",
        "10.20.30.40",
        "100.127.255.254",
        "192.168.1.5",
      ]);
    } finally {
      vi.unstubAllEnvs();
      await NodeFSP.rm(projectRoot, { recursive: true, force: true });
    }
  });

  it.each(["10.0.0.0/8", "8.8.8.8", "100.128.0.1", "172.32.0.1", "10.*", "public.example.com"])(
    "rejects a non-private IPv4 entry (%s) before generating resources",
    (address) => {
      vi.stubEnv("CANICODE_ANDROID_CLEARTEXT_IPS", address);
      try {
        expect(() =>
          withAndroidNetworkSecurityConfig({ name: "Canicode", slug: "canicode" }),
        ).toThrow("requires individual private IPv4 addresses");
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
});
