import { describe, expect, it } from 'vitest';
import { checkWebhookUrl, type Lookup } from '../../src/services/ssrf.js';

const dns = (table: Record<string, string[]>): Lookup => async (host) => {
  const found = table[host];
  if (!found) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  return found.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
};
const lookup = dns({ 'good.test': ['93.184.216.34'], 'mixed.test': ['93.184.216.34', '127.0.0.1'], 'v6.test': ['2606:4700::1111'], 'meta.test': ['169.254.169.254'] });

describe('H9 SSRF checks', () => {
  it('H9: rejects loopback, private, link-local, metadata, CGNAT, unspecified, multicast and mapped forms', async () => {
    for (const url of [
      'http://127.0.0.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://169.254.169.254/latest/meta-data',
      'http://2130706433/', 'http://0x7f.1/', 'http://0.0.0.0/', 'http://10.0.0.1/', 'http://100.64.0.1/',
      'http://192.168.1.1/', 'http://172.16.0.1/', 'http://224.0.0.1/', 'http://255.255.255.255/', 'http://[fd00::1]/',
      'http://[fe80::1]/', 'http://[64:ff9b::7f00:1]/', 'http://[::]/', 'http://mixed.test/', 'http://meta.test/',
      'http://nowhere.test/',
    ]) {
      await expect(checkWebhookUrl(url, [], lookup), url).rejects.toMatchObject({ code: 'validation_error' });
    }
  });

  it('H9: only http and https, and a parseable URL', async () => {
    for (const url of ['file:///etc/passwd', 'ftp://good.test/', 'gopher://good.test/', 'javascript:alert(1)', 'not a url', '//good.test/']) {
      await expect(checkWebhookUrl(url, [], lookup), url).rejects.toMatchObject({ code: 'validation_error' });
    }
  });

  it('H9: public hosts pass and pin the checked address', async () => {
    expect(await checkWebhookUrl('https://good.test/hook', [], lookup)).toEqual({ address: '93.184.216.34', family: 4 });
    expect(await checkWebhookUrl('http://v6.test:8080/x', [], lookup)).toEqual({ address: '2606:4700::1111', family: 6 });
    expect(await checkWebhookUrl('http://93.184.216.34/', [], lookup)).toEqual({ address: '93.184.216.34', family: 4 });
  });

  it('H9: a DNS answer that never comes is a 400 within the deadline, not a hang', async () => {
    const hang: Lookup = () => new Promise(() => {});
    const started = Date.now();
    await expect(checkWebhookUrl('http://slow.test/', [], hang, 100)).rejects.toMatchObject({ code: 'validation_error' });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('H9: WEBHOOK_ALLOWED_HOSTS is an exact, case-insensitive hostname match and skips the check', async () => {
    expect(await checkWebhookUrl('http://LocalHost:9999/hook', ['localhost'], lookup)).toBeNull();
    await expect(checkWebhookUrl('http://localhost.evil.test/', ['localhost'], lookup)).rejects.toMatchObject({ code: 'validation_error' });
    await expect(checkWebhookUrl('http://127.0.0.1/', ['localhost'], lookup)).rejects.toMatchObject({ code: 'validation_error' });
  });
});
