import { describe, expect, it } from 'vitest';
import { checkWebhookUrl, type Lookup } from '../../src/services/ssrf.js';

const lookup: Lookup = async (host) => {
  const table: Record<string, string[]> = { 'compat.test': ['::7f00:1'], 'azure.test': ['168.63.129.16'] };
  const found = table[host];
  if (!found) throw new Error('ENOTFOUND');
  return found.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
};

describe('SEC-1 SSRF: IPv4-compatible IPv6 and cloud metadata addresses', () => {
  it('SEC-1: rejects IPv4-compatible IPv6 forms of loopback and metadata, non-global IPv6, and Azure metadata', async () => {
    for (const url of [
      'http://[::127.0.0.1]/', 'http://[::127.0.0.1]:8080/x', 'http://[::169.254.169.254]/', 'http://[::7f00:1]/',
      'http://[::a00:1]/', 'http://[3fff::1]/', 'http://[2001:db8::1]/', 'http://168.63.129.16/', 'http://compat.test/',
      'http://azure.test/',
    ]) {
      await expect(checkWebhookUrl(url, [], lookup), url).rejects.toMatchObject({ code: 'validation_error' });
    }
  });

  it('SEC-1: global IPv6 and public IPv4 are still accepted', async () => {
    expect(await checkWebhookUrl('http://[2606:4700:4700::1111]/', [], lookup)).toEqual({ address: '2606:4700:4700::1111', family: 6 });
    expect(await checkWebhookUrl('http://1.1.1.1/', [], lookup)).toEqual({ address: '1.1.1.1', family: 4 });
  });
});
