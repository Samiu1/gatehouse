import { lookup as dnsLookup } from 'node:dns/promises';
import ipaddr from 'ipaddr.js';
import { AppError } from '../http/errors.js';

export type Lookup = (host: string) => Promise<{ address: string; family: number }[]>;
export interface PinnedAddress {
  address: string;
  family: number;
}

const systemLookup: Lookup = (host) => dnsLookup(host, { all: true, verbatim: true });
const bad = (message: string) => new AppError('validation_error', message);

/** Only plain public unicast space. IPv4-mapped IPv6 is unwrapped first, so ::ffff:127.0.0.1 is loopback. */
function isPublic(address: string): boolean {
  try {
    return ipaddr.process(address).range() === 'unicast';
  } catch {
    return false;
  }
}

/**
 * H9 (D81): http or https only. A hostname listed in WEBHOOK_ALLOWED_HOSTS
 * (exact, case-insensitive) skips the check and returns null. Otherwise every
 * address the host resolves to (or the IP literal itself; WHATWG URL parsing
 * already turns 2130706433 and 0x7f.1 into 127.0.0.1) must be public unicast,
 * else 400. Returns the address to connect to, so delivery cannot be
 * re-pointed by a second DNS answer.
 */
export async function checkWebhookUrl(raw: string, allowedHosts: string[], lookup: Lookup = systemLookup): Promise<PinnedAddress | null> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw bad('url must be a valid http or https URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw bad('url must use http or https');
  const host = url.hostname.toLowerCase();
  if (host === '') throw bad('url must have a host');
  if (allowedHosts.includes(host)) return null;
  const literal = host.startsWith('[') ? host.slice(1, -1) : host;
  let addresses: { address: string; family: number }[];
  if (ipaddr.isValid(literal)) {
    addresses = [{ address: literal, family: literal.includes(':') ? 6 : 4 }];
  } else {
    try {
      addresses = await lookup(literal);
    } catch {
      throw bad('url host does not resolve');
    }
  }
  if (addresses.length === 0) throw bad('url host does not resolve');
  if (!addresses.every((a) => isPublic(a.address))) {
    throw bad('url must not point at a loopback, private, link-local or metadata address');
  }
  const first = addresses[0] as { address: string; family: number };
  return { address: first.address, family: first.family };
}
