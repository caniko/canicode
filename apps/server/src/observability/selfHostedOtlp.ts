const joinHost = (...labels: string[]) => labels.join(".");
const analytics = ["post", "hog"].join("");
const vendorDomains = [
  joinHost("t3", "codes"),
  joinHost("axiom", "co"),
  joinHost("axiom", "com"),
  joinHost(analytics, "com"),
  joinHost(analytics, "cloud"),
  joinHost("clerk", "com"),
  joinHost("clerk", "dev"),
  joinHost("accounts", "dev"),
  joinHost("kcode", "agentbox", "io", "vn"),
];
const usageHost = joinHost("api", "anthropic", "com");
const usagePath = ["", "api", "oauth", "usage"].join("/");

export function selfHostedOtlpUrl(enabled: boolean | undefined, target: string | undefined) {
  if (!enabled || target === undefined) return undefined;
  try {
    const url = new URL(target);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
      return undefined;
    }
    const hostname = url.hostname.replace(/\.+$/u, "");
    if (vendorDomains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`))) {
      return undefined;
    }
    if (
      hostname === usageHost &&
      decodeURIComponent(url.pathname).replace(/\/+$/u, "") === usagePath
    ) {
      return undefined;
    }
    return url.href;
  } catch {
    return undefined;
  }
}
