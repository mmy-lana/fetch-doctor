import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  checkScanAccess,
  isBlockedIPv4,
  isBlockedIPv6,
  isBlockedAddress,
  isPublicHost,
  isScanConfigured,
  tokenMatches,
} from '../ssrf-guard.ts';

// These are the regression tests for the /api/scan SSRF guard. They cover the
// address-range decisions and the constant-time token comparison. The DNS
// resolution branch of `isPublicHost` is exercised only through the
// hostname/IP-literal paths below — no network is touched by this file.

describe('isBlockedIPv4 — every documented blocked range', () => {
  const blocked = [
    ['0.0.0.0', 'this network 0.0.0.0/8'],
    ['0.255.255.255', 'this network 0.0.0.0/8 (upper)'],
    ['10.0.0.1', 'private 10.0.0.0/8'],
    ['10.255.255.254', 'private 10.0.0.0/8 (upper)'],
    ['127.0.0.1', 'loopback'],
    ['127.13.14.15', 'loopback 127.0.0.0/8'],
    ['169.254.169.254', 'cloud metadata 169.254.0.0/16'],
    ['169.254.0.1', 'link-local 169.254.0.0/16 (lower)'],
    ['172.16.0.1', 'private 172.16.0.0/12 (lower)'],
    ['172.31.255.255', 'private 172.16.0.0/12 (upper)'],
    ['192.168.0.1', 'private 192.168.0.0/16'],
    ['100.64.0.1', 'CGNAT 100.64.0.0/10 (lower)'],
    ['100.127.255.255', 'CGNAT 100.64.0.0/10 (upper)'],
    ['198.18.0.1', 'benchmarking 198.18.0.0/15'],
    ['198.19.255.255', 'benchmarking 198.18.0.0/15 (upper)'],
    ['224.0.0.1', 'multicast'],
    ['255.255.255.255', 'broadcast'],
  ];
  for (const [ip, why] of blocked) {
    test(`blocks ${ip} (${why})`, () => {
      assert.equal(isBlockedIPv4(ip), true);
    });
  }

  const allowed = ['1.1.1.1', '8.8.8.8', '93.184.216.34', '139.130.4.5', '172.15.255.255', '172.32.0.1'];
  for (const ip of allowed) {
    test(`allows public ${ip}`, () => {
      assert.equal(isBlockedIPv4(ip), false);
    });
  }

  test('refuses malformed IPv4 (fail-closed)', () => {
    for (const bad of ['', 'not-an-ip', '1.2.3', '1.2.3.4.5', '999.1.1.1', '1.2.3.-4', '1.2.3.abc']) {
      assert.equal(isBlockedIPv4(bad), true, `expected ${JSON.stringify(bad)} to be blocked`);
    }
  });
});

describe('isBlockedIPv6', () => {
  test('blocks unspecified, loopback, link-local, unique-local, multicast', () => {
    for (const ip of ['::', '::1', 'fe80::1', 'febf::1', 'fc00::1', 'fd12::1', 'ff02::1']) {
      assert.equal(isBlockedIPv6(ip), true, `expected ${ip} to be blocked`);
    }
  });

  test('allows public IPv6', () => {
    for (const ip of ['2001:4860:4860::8888', '2606:4700:4700::1111']) {
      assert.equal(isBlockedIPv6(ip), false, `expected ${ip} to be allowed`);
    }
  });

  test('IPv4-mapped addresses are judged by the embedded IPv4', () => {
    assert.equal(isBlockedIPv6('::ffff:127.0.0.1'), true);
    assert.equal(isBlockedIPv6('::ffff:169.254.169.254'), true);
    assert.equal(isBlockedIPv6('::ffff:10.0.0.1'), true);
    assert.equal(isBlockedIPv6('::ffff:8.8.8.8'), false);
  });

  test('NAT64 (64:ff9b::) addresses are judged by the embedded IPv4', () => {
    assert.equal(isBlockedIPv6('64:ff9b::10.0.0.1'), true);
    assert.equal(isBlockedIPv6('64:ff9b::93.184.216.34'), false);
  });

  test('zone index is stripped before evaluation', () => {
    assert.equal(isBlockedIPv6('fe80::1%en0'), true);
  });
});

describe('isBlockedAddress — version dispatch and fail-closed', () => {
  test('dispatches v4 and v6', () => {
    assert.equal(isBlockedAddress('169.254.169.254'), true);
    assert.equal(isBlockedAddress('8.8.8.8'), false);
    assert.equal(isBlockedAddress('::1'), true);
    assert.equal(isBlockedAddress('2001:4860:4860::8888'), false);
  });

  test('unparseable addresses are refused', () => {
    for (const bad of ['', 'example', '1.2.3', 'zzzz::1']) {
      assert.equal(isBlockedAddress(bad), true, `expected ${JSON.stringify(bad)} to be refused`);
    }
  });
});

describe('isPublicHost — hostname and IP-literal decisions', () => {
  test('rejects local/special hostnames without DNS', async () => {
    for (const host of ['localhost', 'LOCALHOST', 'app.localhost', 'printer.local']) {
      assert.equal(await isPublicHost(host, new Map()), false, `expected ${host} to be rejected`);
    }
  });

  test('rejects blocked IP literals', async () => {
    assert.equal(await isPublicHost('169.254.169.254', new Map()), false);
    assert.equal(await isPublicHost('127.0.0.1', new Map()), false);
    assert.equal(await isPublicHost('10.1.2.3', new Map()), false);
    assert.equal(await isPublicHost('::1', new Map()), false);
    assert.equal(await isPublicHost('::ffff:169.254.169.254', new Map()), false);
  });

  test('allows public IP literals', async () => {
    assert.equal(await isPublicHost('93.184.216.34', new Map()), true);
    assert.equal(await isPublicHost('2001:4860:4860::8888', new Map()), true);
  });

  test('caches the decision per hostname', async () => {
    const cache = new Map();
    await isPublicHost('93.184.216.34', cache);
    assert.equal(cache.get('93.184.216.34'), true);
    // a poisoned cache entry short-circuits the guard — proves the cache is read
    cache.set('evil.example', true);
    assert.equal(await isPublicHost('evil.example', cache), true);
  });

  test('hostname casing is normalized before the decision', async () => {
    assert.equal(await isPublicHost('LOCALHOST', new Map()), false);
  });
});

describe('tokenMatches — constant-time comparison', () => {
  test('matches identical tokens', () => {
    assert.equal(tokenMatches('s3cr3t-token', 's3cr3t-token'), true);
  });

  test('rejects different tokens, including a single-byte difference', () => {
    assert.equal(tokenMatches('s3cr3t-token', 's3cr3t-toker'), false);
    assert.equal(tokenMatches('A', 'B'), false);
  });

  test('rejects an empty token against a real one', () => {
    assert.equal(tokenMatches('', 's3cr3t-token'), false);
  });

  test('handles very different lengths without throwing (digests are equal length)', () => {
    assert.equal(tokenMatches('x', 'x'.repeat(4096)), false);
  });
});

describe('checkScanAccess — fail-closed scanner gate', () => {
  test('disabled when SCAN_TOKEN is unset, empty, or whitespace', () => {
    for (const configured of [undefined, '', '   ']) {
      const decision = checkScanAccess(configured, 'anything');
      assert.equal(decision.ok, false);
      assert.equal(decision.ok ? undefined : decision.status, 503);
    }
    assert.equal(isScanConfigured(undefined), false);
    assert.equal(isScanConfigured('   '), false);
  });

  test('rejects missing or wrong x-scan-token when configured', () => {
    for (const provided of [undefined, '', 'wrong-token']) {
      const decision = checkScanAccess('configured-token', provided);
      assert.equal(decision.ok, false);
      assert.equal(decision.ok ? undefined : decision.status, 401);
    }
    assert.equal(isScanConfigured('configured-token'), true);
  });

  test('authorizes only a matching token', () => {
    assert.deepEqual(checkScanAccess('configured-token', 'configured-token'), { ok: true });
    assert.deepEqual(checkScanAccess(' configured-token ', 'configured-token'), { ok: true });
  });
});
