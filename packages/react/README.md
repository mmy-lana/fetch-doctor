# @fetch-doctor/react

React lifecycle hooks for [fetch-doctor](https://github.com/mmy-lana/fetch-doctor): attach the fetch interceptor, read diagnostics, and automatically abort component-scoped requests on unmount.

> Pre-1.0 (`0.0.x`): the API may change between minor releases.

## Install

```bash
pnpm add -D @fetch-doctor/react
# or: npm install -D @fetch-doctor/react
```

Peer dependencies: `react >=18` and `react-dom >=18`.

## Usage

```tsx
import { useFetchDoctor, useFetchDoctorDiagnostics, useTrackFetch } from '@fetch-doctor/react';

export default function App() {
  useFetchDoctor({ enableOverlay: true }); // dev overlay; auto-disabled in production
  const { summary, logs } = useFetchDoctorDiagnostics();
  return <h1>Health score: {summary.score}/100</h1>;
}

function UserProfile() {
  const trackedFetch = useTrackFetch();

  const loadData = async () => {
    // Aborted automatically when UserProfile unmounts.
    const res = await trackedFetch('/api/user');
    return res.json();
  };

  return <button onClick={loadData}>Load profile</button>;
}
```

`@fetch-doctor/react` re-exports the core engine and shared types.

## Links

- [Repository](https://github.com/mmy-lana/fetch-doctor)
- [Web scanner](https://fetch-doctor.vercel.app)
- [Interactive playground](https://fetch-doctor-playground.vercel.app)
- [Core engine](https://www.npmjs.com/package/@fetch-doctor/core)

## License

MIT
