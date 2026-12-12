const fs = require("node:fs");
const { isIPv4 } = require("node:net");
const path = require("node:path");
const { withAndroidManifest, withDangerousMod } = require("expo/config-plugins");

function privateIpv4(address) {
  if (!isIPv4(address)) return false;
  const [first, second] = address.split(".").map(Number);
  return (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 100 && second >= 64 && second <= 127)
  );
}

function networkSecurityConfig(cleartextIps) {
  const addresses = cleartextIps?.split(/[\s,]+/).filter(Boolean) ?? [];
  for (const address of addresses) {
    if (!privateIpv4(address)) {
      throw new Error(
        `CANICODE_ANDROID_CLEARTEXT_IPS requires individual private IPv4 addresses: ${address}`,
      );
    }
  }
  const exactHosts = new Set(["localhost", "127.0.0.1", "10.0.2.2", ...addresses]);
  // Android matches host text, not IP ranges or DNS answers. Other numeric addresses need TLS
  // unless this build lists them explicitly; suffixes are local DNS conventions, not IP checks.
  return `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <base-config cleartextTrafficPermitted="false">
    <trust-anchors>
      <certificates src="system" />
      <certificates src="user" />
    </trust-anchors>
  </base-config>
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="true">local</domain>
    <domain includeSubdomains="true">internal</domain>
    <domain includeSubdomains="true">lan</domain>
    <domain includeSubdomains="true">wg</domain>
${Array.from(exactHosts, (host) => `    <domain includeSubdomains="false">${host}</domain>`).join("\n")}
  </domain-config>
</network-security-config>
`;
}

function withNetworkSecurityConfigManifest(config) {
  return withAndroidManifest(config, (nextConfig) => {
    const application = nextConfig.modResults.manifest.application?.[0];

    if (application == null) {
      throw new Error(
        "AndroidManifest.xml is missing the application element required for network security configuration.",
      );
    }

    application.$ ??= {};
    application.$["android:networkSecurityConfig"] = "@xml/network_security_config";

    return nextConfig;
  });
}

function withNetworkSecurityConfigResource(config, xml) {
  return withDangerousMod(config, [
    "android",
    async (config) => {
      const xmlDir = path.join(
        config.modRequest.platformProjectRoot,
        "app",
        "src",
        "main",
        "res",
        "xml",
      );
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(path.join(xmlDir, "network_security_config.xml"), xml);
      return config;
    },
  ]);
}

module.exports = function withAndroidNetworkSecurityConfig(config) {
  return withNetworkSecurityConfigResource(
    withNetworkSecurityConfigManifest(config),
    networkSecurityConfig(process.env.CANICODE_ANDROID_CLEARTEXT_IPS),
  );
};
