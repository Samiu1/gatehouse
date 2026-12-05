import { Resolver } from 'node:dns/promises';
import ipaddr from 'ipaddr.js';
import { AppError } from '../http/errors.js';

export type Lookup = (host: string) => Promise<{ address: string; family: number }[]>;
export interface PinnedAddress {
  address: string;
  family: number;
}

/** Whole-check budget for DNS. */
const DNS_DEADLINE_MS = 3000;
const resolver = new Resolver({ timeout: 1000, tries: 2 });

/**
 * D85: c-ares queries, not dns.lookup, so a hanging name server cannot occupy
 * libuv's 4 worker threads that password hashing also needs. IPv4 answers first.
 */
const systemLookup: Lookup = async (host) => {
  const [v4, v6] = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
  const found = [
    ...(v4.status === 'fulfilled' ? v4.value.map((address) => ({ address, family: 4 })) : []),
    ...(v6.status === 'fulfilled' ? v6.value.map((address) => ({ address, family: 6 })) : []),
  ];
  if (found.length === 0) throw new Error('ENOTFOUND');
  return found;
};

function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('DNS deadline')), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
const bad = (message: string) => new AppError('validation_error', message);

/** Cloud metadata endpoints that sit in ordinary unicast space (Azure wireserver). */
const METADATA = new Set(['168.63.129.16']);
const GLOBAL_V6 = ipaddr.parseCIDR('2000::/3');

/**
 * Only plain public unicast space. IPv4-mapped IPv6 is unwrapped first, so
 * ::ffff:127.0.0.1 is loopback. SEC-1: IPv6 must also be inside global unicast
 * 2000::/3, which excludes IPv4-compatible forms like ::127.0.0.1 (::7f00:1)
 * that ipaddr.js reports as unicast, and known metadata IPs are refused.
 */
function isPublic(address: string): boolean {
  try {
    const ip = ipaddr.process(address);
    if (ip.range() !== 'unicast') return false;
    if (ip.kind() === 'ipv6') return (ip as ipaddr.IPv6).match(GLOBAL_V6);
    return !METADATA.has(ip.toString());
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
export async function checkWebhookUrl(
  raw: string,
  allowedHosts: string[],
  lookup: Lookup = systemLookup,
  deadlineMs: number = DNS_DEADLINE_MS,
): Promise<PinnedAddress | null> {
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
      addresses = await withDeadline(lookup(literal), deadlineMs);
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
