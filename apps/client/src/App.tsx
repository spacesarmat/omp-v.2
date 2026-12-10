// App shell (plan Task 1.5): the splash overlay renders until its phase
// reaches 'ready' (Splash returns null then), leaving the minimal
// placeholder <main> as the shell. Client TZ screens replace the
// placeholder in later phases.

import { Splash } from './components/Splash';
import { APP_VERSION } from './version';

// Phase-2 initialization seam (plan Task 1.5, assistant decision): the
// real initialization (tokens/styles, auth, profile, TorrServer state -
// splash TZ section 3.1) is client TZ scope; the splash only provides
// the seam and does not depend on it. Scaffold for now: resolve after
// the first frame (requestAnimationFrame; Chromium 53 supports it).
function scaffoldInit(): Promise<void> {
  return new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      resolve();
    });
  });
}

export function App() {
  return (
    <>
      <Splash version={APP_VERSION} init={scaffoldInit} />
      {/* Minimal placeholder shell (plan Task 1.1); client TZ replaces it. */}
      <main />
    </>
  );
}