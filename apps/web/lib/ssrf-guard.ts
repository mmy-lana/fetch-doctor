/**
 * SSRF guard primitives for the `/api/scan` route.
 *
 * These functions were previously module-private inside
 * `app/api/scan/route.ts`. They are pure (node:crypto / node:net / node:dns
 * only) and were moved here so they can be unit-tested without importing the
 * route's heavy dependencies (`next/server`, `puppeteer-core`,
 * `@sparticuz/chromium`). **No logic changed in the move** — the bodies are
 * byte-for-byte the same as they were in the route file.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export function isBlockedIPv4(ip: string): boolean {
  const octets = ip.split('.').map(Number);
  if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
    return true;
  }
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local incl. cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
}

export function isBlockedIPv6(ip: string): boolean {
  const lower = ip.toLowerCase().split('%')[0];
  if (lower === '::' || lower === '::1') return true; // unspecified + loopback
  if (/^fe[89ab]/.test(lower)) return true; // fe80::/10 link-local
  if (/^f[cd]/.test(lower)) return true; // fc00::/7 unique-local
  if (lower.startsWith('ff')) return true; // multicast
  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::a.b.c.d): judge the embedded IPv4.
  const mapped = lower.match(/^(?:::ffff:|64:ff9b::)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (mapped) return isBlockedIPv4(mapped[1]);
  return false;
}

export function isBlockedAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isBlockedIPv4(ip);
  if (version === 6) return isBlockedIPv6(ip);
  return true; // unparseable addresses are refused
}

/**
 * SSRF guard: a target is allowed only when its hostname is not a local/special
 * name and DNS resolution yields exclusively public addresses. Results are
 * cached per scan. Redirects and sub-resources are re-validated through request
 * interception so a public first hop cannot pivot to an internal address.
 */
export async function isPublicHost(hostname: string, cache: Map<string, boolean>): Promise<boolean> {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false;
  const cached = cache.get(host);
  if (cached !== undefined) return cached;

  let allowed = false;
  if (isIP(host) !== 0) {
    allowed = !isBlockedAddress(host);
  } else {
    try {
      const records = await lookup(host, { all: true, verbatim: true });
      allowed = records.length > 0 && records.every((r) => !isBlockedAddress(r.address));
    } catch {
      allowed = false;
    }
  }
  cache.set(host, allowed);
  return allowed;
}

export function tokenMatches(provided: string, expected: string): boolean {
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/** True only when an operator has configured a non-empty SCAN_TOKEN server-side. */
export function isScanConfigured(configuredToken: string | undefined): boolean {
  return typeof configuredToken === 'string' && configuredToken.trim().length > 0;
}

export type ScanAccessDecision =
  | { ok: true }
  | { ok: false; status: 401 | 503; error: string };

/**
 * Fail-closed gate for POST /api/scan. Scanning is disabled unless SCAN_TOKEN is
 * configured server-side; when configured, a matching x-scan-token header is
 * required. The token is never sent to the browser by the server.
 */
export function checkScanAccess(
  configuredToken: string | undefined,
  providedToken: string | undefined,
): ScanAccessDecision {
  const expected = configuredToken?.trim() ?? '';
  if (!expected) {
    return {
      ok: false,
      status: 503,
      error: 'Scanning is disabled on this deployment (SCAN_TOKEN is not configured)',
    };
  }
  if (!providedToken || !tokenMatches(providedToken, expected)) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }
  return { ok: true };
}
