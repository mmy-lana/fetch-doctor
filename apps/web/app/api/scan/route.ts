import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';
import {
  checkScanAccess,
  isScanConfigured,
  isBlockedAddress,
  isPublicHost,
} from '../../../lib/ssrf-guard';
import puppeteer from 'puppeteer-core';
import chromium from '@sparticuz/chromium';
import {
  NetworkRequestLog,
  FetchDiagnosticIssue,
  PuppeteerAuditResult,
  generateRequestId,
} from '@fetch-doctor/shared';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const MAX_URL_LENGTH = 2048;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 45000;
const DEFAULT_TIMEOUT_MS = 15000;

// Best-effort abuse controls. This state is per serverless instance; it is not
// a distributed rate limiter. Scanning is fail-closed: SCAN_TOKEN must be set
// server-side and supplied in x-scan-token, otherwise the route stays disabled.
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_SCANS_PER_WINDOW = 5;
const MAX_CONCURRENT_SCANS = 2;
const rateBuckets = new Map<string, number[]>();
let activeScans = 0;

function clientKey(request: NextRequest): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  return request.headers.get('x-real-ip') || 'local';
}

function rateAllows(key: string): boolean {
  const now = Date.now();
  const bucket = (rateBuckets.get(key) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  if (bucket.length >= RATE_MAX_SCANS_PER_WINDOW) {
    rateBuckets.set(key, bucket);
    return false;
  }
  bucket.push(now);
  rateBuckets.set(key, bucket);
  return true;
}

function hostChromePath(): string {
  if (process.platform === 'darwin') {
    return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  }
  if (process.platform === 'win32') {
    return 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  }
  return '';
}

export function GET() {
  return NextResponse.json({ enabled: isScanConfigured(process.env.SCAN_TOKEN) });
}

export async function POST(request: NextRequest) {
  const access = checkScanAccess(
    process.env.SCAN_TOKEN,
    request.headers.get('x-scan-token') ?? undefined,
  );
  if (!access.ok) {
    return NextResponse.json({ error: access.error }, { status: access.status });
  }

  const key = clientKey(request);
  if (!rateAllows(key)) {
    return NextResponse.json({ error: 'Too many scan requests, please retry later' }, { status: 429 });
  }
  if (activeScans >= MAX_CONCURRENT_SCANS) {
    return NextResponse.json({ error: 'Scanner is busy, please retry later' }, { status: 503 });
  }

  let body: { url?: unknown; timeoutMs?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  const { url, timeoutMs } = body;

  if (!url || typeof url !== 'string' || url.length > MAX_URL_LENGTH) {
    return NextResponse.json({ error: 'Valid URL is required' }, { status: 400 });
  }

  const trimmedUrl = url.trim();
  const formattedUrl = trimmedUrl.startsWith('http://') || trimmedUrl.startsWith('https://') ? trimmedUrl : `https://${trimmedUrl}`;

  let target: URL;
  try {
    target = new URL(formattedUrl);
  } catch {
    return NextResponse.json({ error: 'Valid URL is required' }, { status: 400 });
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return NextResponse.json({ error: 'Only http(s) targets are supported' }, { status: 400 });
  }

  const dnsCache = new Map<string, boolean>();
  if (!(await isPublicHost(target.hostname, dnsCache))) {
    return NextResponse.json(
      { error: 'Target host is not allowed (resolves to a blocked address)' },
      { status: 400 }
    );
  }

  const parsedTimeout = Number(timeoutMs);
  const effectiveTimeoutMs = Number.isFinite(parsedTimeout)
    ? Math.min(Math.max(parsedTimeout, MIN_TIMEOUT_MS), MAX_TIMEOUT_MS)
    : DEFAULT_TIMEOUT_MS;

  activeScans++;
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | null = null;
  try {
    // Platform-aware browser selection: the sparticuz binary is Linux-only and
    // previously broke `next start` scans on macOS/Windows ("spawn ENOEXEC")
    // because the choice was keyed off NODE_ENV. CHROME_PATH wins everywhere.
    const useSparticuz = !process.env.CHROME_PATH && process.platform === 'linux';
    const executablePath = process.env.CHROME_PATH
      ? process.env.CHROME_PATH
      : useSparticuz
        ? await chromium.executablePath()
        : hostChromePath();

    if (!executablePath) {
      throw new Error(
        'No Chromium executable found for this platform; set CHROME_PATH to a local Chrome/Chromium binary'
      );
    }

    // Host Chrome needs the no-sandbox flags to launch reliably in this
    // environment (without them the browser process dies on startup).
    browser = await puppeteer.launch({
      args: useSparticuz ? chromium.args : ['--no-sandbox', '--disable-setuid-sandbox'],
      defaultViewport: { width: 1280, height: 800 },
      executablePath,
      headless: true,
    });

    const page = await browser.newPage();

    // Instrument the page's fetch() calls so AbortSignal hygiene is measured
    // instead of assumed (CDP does not expose AbortSignal usage).
    await page.evaluateOnNewDocument(() => {
      const audit: Array<{ url: string; signal: boolean }> = [];
      (window as unknown as Record<string, unknown>).__fetchDoctorSignalAudit = audit;
      const originalFetch = window.fetch.bind(window);
      window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        try {
          const url =
            typeof input === 'string'
              ? input
              : input instanceof URL
                ? input.toString()
                : (input as Request).url;
          audit.push({ url, signal: Boolean(init && init.signal) });
        } catch {
          // Never break the page under audit.
        }
        return originalFetch(input, init);
      }) as typeof window.fetch;
    });

    // Re-validate every navigation, redirect, and sub-resource against the
    // SSRF policy while the scan is in flight.
    await page.setRequestInterception(true);
    page.on('request', async (req) => {
      try {
        const reqUrl = new URL(req.url());
        const allowed =
          (reqUrl.protocol === 'http:' || reqUrl.protocol === 'https:') &&
          (await isPublicHost(reqUrl.hostname, dnsCache));
        if (allowed) {
          await req.continue();
        } else {
          await req.abort('blockedbyclient');
        }
      } catch {
        await req.abort('failed').catch(() => undefined);
      }
    });

    const client = await page.createCDPSession();

    await client.send('Network.enable');

    const rawRequests = new Map<
      string,
      {
        url: string;
        method: string;
        startTime: number;
        endTime?: number;
        status?: number;
        statusText?: string;
        bytes?: number;
        errorText?: string;
      }
    >();

    client.on('Network.requestWillBeSent', (params) => {
      if (params.request.url.startsWith('data:')) return;
      rawRequests.set(params.requestId, {
        url: params.request.url,
        method: params.request.method,
        startTime: params.timestamp * 1000,
      });
    });

    client.on('Network.responseReceived', (params) => {
      const req = rawRequests.get(params.requestId);
      if (req) {
        req.status = params.response.status;
        req.statusText = params.response.statusText;
        if (params.response.headers['content-length']) {
          req.bytes = parseInt(params.response.headers['content-length'], 10);
        }
      }
    });

    client.on('Network.loadingFinished', (params) => {
      const req = rawRequests.get(params.requestId);
      if (req) {
        req.endTime = params.timestamp * 1000;
        if (params.encodedDataLength) {
          req.bytes = params.encodedDataLength;
        }
      }
    });

    client.on('Network.loadingFailed', (params) => {
      const req = rawRequests.get(params.requestId);
      if (req) {
        req.endTime = params.timestamp * 1000;
        req.errorText = params.errorText;
      }
    });

    const scanStartTime = Date.now();

    try {
      await page.goto(formattedUrl, {
        waitUntil: 'networkidle2',
        timeout: effectiveTimeoutMs,
      });
    } catch {
      // Continue analyzing partial logs if page load hits execution timeout
    }

    await new Promise((resolve) => setTimeout(resolve, 2000));

    // Read the fetch() instrumentation and correlate entries to intercepted
    // requests by URL (in call order) so signalAttached reflects reality
    // instead of a hardcoded value.
    let fetchSignalAudit: Array<{ url: string; signal: boolean }> = [];
    try {
      fetchSignalAudit = await page.evaluate(() => {
        const w = window as unknown as Record<string, unknown>;
        return (w.__fetchDoctorSignalAudit as Array<{ url: string; signal: boolean }>) ?? [];
      });
    } catch {
      // Page context may be unavailable; leave the audit empty.
    }
    const signalByUrl = new Map<string, boolean[]>();
    for (const entry of fetchSignalAudit) {
      const queue = signalByUrl.get(entry.url) ?? [];
      queue.push(entry.signal);
      signalByUrl.set(entry.url, queue);
    }

    const logs: NetworkRequestLog[] = [];
    let zombieCount = 0;
    let slowCount = 0;
    let httpErrCount = 0;
    let totalBytes = 0;
    let missingSignalCount = 0;

    rawRequests.forEach((req) => {
      const duration = req.endTime ? Math.max(0, req.endTime - req.startTime) : 0;
      const issues: FetchDiagnosticIssue[] = [];

      if (req.bytes) {
        totalBytes += req.bytes;
      }

      if (duration > 2000) {
        slowCount++;
        const isDocument = req.url === formattedUrl || req.url === `${formattedUrl}/`;
        issues.push({
          id: generateRequestId(),
          type: 'SLOW_RESPONSE',
          severity: 'warning',
          message: `Slow response duration (${Math.round(duration)}ms) from ${req.url}`,
          url: req.url,
          method: req.method,
          timestamp: Date.now(),
          duration,
          recommendation: isDocument
            ? 'High TTFB detected on initial HTML document. Optimize DNS lookup, SSL negotiation, static hosting provider latency, or CDN edge distribution.'
            : 'Optimize asset compression, backend query execution, or utilize CDN edge caching.',
        });
      }

      if (req.status && req.status >= 400) {
        httpErrCount++;
        issues.push({
          id: generateRequestId(),
          type: 'UNHANDLED_HTTP_ERROR',
          severity: 'error',
          message: `HTTP ${req.status} ${req.statusText || ''} returned for ${req.url}`,
          url: req.url,
          method: req.method,
          timestamp: Date.now(),
          recommendation: 'Verify endpoint configuration, authentication headers, and server logs.',
        });
      }

      if (req.errorText) {
        // Ordinary cancellations (ERR_ABORTED) are normal browser behavior —
        // speculative/preload loads, media range requests, navigation races —
        // NOT zombie fetches. They are recorded via the `aborted` flag only and
        // create neither issues nor score penalties.
        const isAborted = req.errorText.includes('ERR_ABORTED');
        if (!isAborted) {
          httpErrCount++;
          issues.push({
            id: generateRequestId(),
            type: 'CORS_OR_NETWORK_ERROR',
            severity: 'error',
            message: `Network failure (${req.errorText}): ${req.url}`,
            url: req.url,
            method: req.method,
            timestamp: Date.now(),
            recommendation: 'Check server status, CORS policies, and network connectivity.',
          });
        }
      }

      const fetchSignal = signalByUrl.get(req.url)?.shift();
      if (fetchSignal === false) missingSignalCount++;

      logs.push({
        id: generateRequestId(),
        url: req.url,
        method: req.method,
        startTime: req.startTime,
        endTime: req.endTime,
        duration,
        status: req.status,
        statusText: req.statusText,
        aborted: Boolean(req.errorText && req.errorText.includes('ERR_ABORTED')),
        // Non-fetch sub-resources never carry an AbortSignal; only instrumented
        // fetch() calls can report a real value here.
        signalAttached: fetchSignal ?? false,
        bytesReceived: req.bytes,
        issues,
      });
    });

    const totalRequests = logs.length;
    const penalty = zombieCount * 25 + slowCount * 5 + httpErrCount * 15;
    const score = Math.max(0, 100 - penalty);

    const result: PuppeteerAuditResult = {
      targetUrl: formattedUrl,
      timestamp: Date.now(),
      totalRequests,
      totalBytes,
      durationMs: Date.now() - scanStartTime,
      logs,
      summary: {
        totalRequests,
        zombieFetches: zombieCount,
        missingAbortSignals: missingSignalCount,
        slowResponses: slowCount,
        httpErrors: httpErrCount,
        score,
        issues: logs.flatMap((l) => l.issues),
      },
    };

    return NextResponse.json(result);
  } catch (error) {
    // Do not leak internal error details (paths, spawn failures, stack hints)
    // to the client; log them server-side with a correlating incident id.
    const incidentId = randomUUID();
    console.error('[api/scan] scan failed', incidentId, error);
    return NextResponse.json(
      { error: 'Failed to scan target URL', incidentId },
      { status: 500 }
    );
  } finally {
    activeScans--;
    if (browser) {
      await browser.close().catch(() => undefined);
    }
  }
}
