import { lookup } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";

const nonPublicIPv4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const)
  nonPublicIPv4.addSubnet(address, prefix);

const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");
const nonPublicIPv6 = new BlockList();
for (const [address, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  nonPublicIPv6.addSubnet(address, prefix, "ipv6");

export function isPublicRelayAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !nonPublicIPv4.check(address);
  return (
    family === 6 &&
    !address.includes("%") &&
    globalIPv6.check(address, "ipv6") &&
    !nonPublicIPv6.check(address, "ipv6")
  );
}

export function nonPublicRelayError() {
  return new Error("Discovered relay requires a public IP address");
}

/** Return only checked IPs to the socket, so it cannot resolve the name again. */
export const publicRelayLookup: LookupFunction = (hostname, options, done) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return done(error, "");
    const allowed = addresses.filter(({ address }) =>
      isPublicRelayAddress(address),
    );
    if (!allowed.length) return done(nonPublicRelayError(), "");
    const first = allowed[0];
    return options.all
      ? done(null, allowed)
      : done(null, first.address, first.family);
  });
};
