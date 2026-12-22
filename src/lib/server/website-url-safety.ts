import { BlockList, isIP } from "node:net";

const PRIVATE_IPV4: [network: string, prefix: number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // shared carrier space, also used by Tailscale
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
];

const PRIVATE_IPV6: [network: string, prefix: number][] = [
  ["::", 96], // unspecified, loopback and the old IPv4-compatible form
  ["64:ff9b:1::", 48], // NAT64 inside one network
  ["100::", 64], // discard only
  ["2001::", 32], // Teredo, which hides an IPv4 address
  ["2001:db8::", 32],
  ["2002::", 16], // 6to4, which hides an IPv4 address
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
];

const blocked = new BlockList();
for (const [network, prefix] of PRIVATE_IPV4) {
  blocked.addSubnet(network, prefix, "ipv4");
  // The same address written as IPv6: IPv4-mapped, and through public NAT64.
  // NAT64 to a public address stays allowed, or an IPv6-only server could not
  // reach any IPv4 website.
  blocked.addSubnet(`::ffff:${network}`, 96 + prefix, "ipv6");
  blocked.addSubnet(`64:ff9b::${network}`, 96 + prefix, "ipv6");
}
for (const [network, prefix] of PRIVATE_IPV6) blocked.addSubnet(network, prefix, "ipv6");

/** True for any address the server must not be sent to, and for anything that is not an address. */
export function isPrivateOrReservedIp(address: string): boolean {
  const bare = address.split("%")[0];
  const version = isIP(bare);
  if (!version) return true;
  return blocked.check(bare, version === 4 ? "ipv4" : "ipv6");
}

export function validatePublicWebsiteUrl(url: URL) {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only HTTP and HTTPS website URLs are supported.");
  }
  if (url.username || url.password) {
    throw new Error("Website URLs cannot contain credentials.");
  }

  // A URL writes an IPv6 address in brackets, which isIP does not accept.
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "").replace(/^\[(.*)\]$/, "$1");
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost")) {
    throw new Error("Private network addresses are not supported.");
  }
  if (isIP(hostname) && isPrivateOrReservedIp(hostname)) {
    throw new Error("Private network addresses are not supported.");
  }
}
