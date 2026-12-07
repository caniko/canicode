// @effect-diagnostics nodeBuiltinImport:off
import * as NodeNet from "node:net";

export function canonicalizeIpLiteral(host: string): string | undefined {
  const ip = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const family = NodeNet.isIP(ip);
  if (family === 4) return ip;
  if (family !== 6 || ip.includes("%")) return undefined;
  const normalized = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/u.exec(normalized);
  if (!mapped) return normalized;
  const high = Number.parseInt(mapped[1]!, 16);
  const low = Number.parseInt(mapped[2]!, 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

export function canonicalLoopbackIp(host: string): string | undefined {
  if (host.toLowerCase() === "localhost") return "127.0.0.1";
  const ip = canonicalizeIpLiteral(host);
  return ip === "::1" || ip?.startsWith("127.") ? ip : undefined;
}

export const isCanonicalLoopbackHost = (host: string) => canonicalLoopbackIp(host) !== undefined;

export function parsePeerUrl(input: string): URL | null {
  const authority = /^https?:\/\/([^/?#\\\s]+)(?=[/?#]|$)/iu.exec(input)?.[1];
  if (!authority) return null;
  const host = /^(\[[^\]]+\]|[^:]+)(?::\d*)?$/u.exec(
    authority.slice(authority.lastIndexOf("@") + 1),
  )?.[1];
  const url = URL.parse(input);
  if (!host || !url) return null;
  // WHATWG URL parsing erases shortened, octal, hex, and escaped IPv4 spellings.
  if (NodeNet.isIP(url.hostname) === 4 && NodeNet.isIP(host) !== 4) return null;
  if (url.hostname === "localhost" && host.toLowerCase() !== "localhost") return null;
  return url;
}
