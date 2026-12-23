# @fetch-doctor/core

Core fetch instrumentation engine and diagnostic overlay for [fetch-doctor](https://github.com/mmy-lana/fetch-doctor): intercepts `window.fetch`, flags zombie requests and missing `AbortSignal` hygiene, and exposes diagnostics without third-party runtime dependencies.

> Pre-1.0 (`0.0.x`): the API may change between minor releases.

## Install

```bash
pnpm add -D @fetch-doctor/core
# or: npm install -D @fetch-doctor/core
```

## Usage

```ts
import { initFetchDoctor, getDiagnostics, subscribeDiagnostics } from '@fetch-doctor/core';

initFetchDoctor({
  enableOverlay: true, // development overlay; auto-disabled in production builds
  rules: { slowThresholdMs: 2000, requireAbortSignal: true },
  onIssueDetected: (issue) => console.warn(`[fetch-doctor] ${issue.type}: ${issue.message}`),
});

subscribeDiagnostics((logs, summary) => {
  console.log('Health score:', summary.score);
});
```

The overlay is a development tool; production builds ignore `enableOverlay` unless `allowProductionOverlay()` is called first.

## Links

- [Repository](https://github.com/mmy-lana/fetch-doctor)
- [Web scanner](https://fetch-doctor.vercel.app)
- [Interactive playground](https://fetch-doctor-playground.vercel.app)
- [React bindings](https://www.npmjs.com/package/@fetch-doctor/react)

## License

MIT
