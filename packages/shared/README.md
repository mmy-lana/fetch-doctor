# @fetch-doctor/shared

Shared types, formatters, and URL helpers used by [fetch-doctor](https://github.com/mmy-lana/fetch-doctor) packages and its web scanner.

> Pre-1.0 (`0.0.x`): the API may change between minor releases.

## Install

```bash
pnpm add @fetch-doctor/shared
# or: npm install @fetch-doctor/shared
```

## Contents

- Diagnostics and audit types: `FetchDiagnosticIssue`, `NetworkRequestLog`, `DiagnosticSummary`, `PuppeteerAuditOptions`, `PuppeteerAuditResult`
- Config types: `FetchDoctorConfig`, `RuleThresholds`
- Utilities: `formatBytes`, `formatDuration`, `generateRequestId`, `isUrlIgnored`
- ANSI color helpers for terminal output

This package has no external runtime dependencies.

## Links

- [Repository](https://github.com/mmy-lana/fetch-doctor)
- [Web scanner](https://fetch-doctor.vercel.app)
- [Core engine](https://www.npmjs.com/package/@fetch-doctor/core)

## License

MIT
