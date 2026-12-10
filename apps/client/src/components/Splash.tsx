// Splash component (splash TZ sections 3-5, plan Task 1.4).
//
// Static render only: no fetch/XHR/IndexedDB/user-data access anywhere in
// this file (TZ section 5.2, acceptance criterion 5). The only non-brand
// element is the build version, passed in as a prop.
//
// All styling lives in styles.css (mobile TZ section 5.1); zero inline
// styles, zero hex literals (TZ splash section 4: every logo color goes
// through a Penpot token). The logo is inline SVG markup, not a Vite asset
// import: SVG inside <img> cannot read page CSS variables (owner decision,
// 2026-12-10). Geometry is 1:1 with apps/client/src/assets/logo.svg (the
// owner brand asset stays in the repo as the source of truth); colors come
// from the Penpot tokens color.logo and color.logoAccent, whose values
// equal the asset literals, so rendering is unchanged (hex values live
// only in tokens.css - this file stays hex-free for the criterion-4 grep).

import { useEffect, useRef, useState } from 'preact/hooks';
import { createSplashPhase } from '../splash/phase';
import type { SplashPhase, SplashPhaseState } from '../splash/phase';

export interface SplashProps {
  // Formatted build version ("v{semver}", version.ts); rendered
  // aria-hidden (TZ section 5.1: the version must not disturb the
  // announcement).
  version: string;
  // Phase-2 initialization, injected (plan Task 1.5: scaffoldInit; real
  // initialization is client TZ scope).
  init: () => Promise<void>;
}

export function Splash({ version, init }: SplashProps) {
  const [state, setState] = useState<SplashPhaseState>('initializing');
  const phaseRef = useRef<SplashPhase>(null);
  const retryRef = useRef<HTMLButtonElement>(null);

  if (phaseRef.current === null) {
    // The phase captures init and onStateChange once; both props are
    // stable for the splash lifetime (plan Task 1.5).
    phaseRef.current = createSplashPhase({
      init,
      onStateChange: setState,
    });
  }

  useEffect(() => {
    const phase = phaseRef.current;
    if (phase !== null) phase.start();
    return () => {
      if (phase !== null) phase.dispose();
    };
  }, []);

  useEffect(() => {
    // TZ section 5.1: on entering the error state, focus moves
    // automatically to "Повторить" (TV: D-pad via the focus ring;
    // desktop: Tab).
    if (state === 'error' && retryRef.current !== null) {
      retryRef.current.focus();
    }
  }, [state]);

  if (state === 'ready') {
    // Splash fully dismissed; the App placeholder shell becomes visible.
    return null;
  }

  const classes = ['omp-splash'];
  if (state === 'error') classes.push('omp-splash--error');
  if (state === 'leaving') classes.push('omp-splash--hiding');

  return (
    <div class={classes.join(' ')} role="status" aria-label="OMP. Загрузка">
      <svg
        class="omp-splash__logo"
        viewBox="0 0 100 100"
        aria-hidden="true"
        focusable="false"
      >
        <rect
          class="omp-splash__logo-frame"
          x="14"
          y="22"
          width="72"
          height="56"
          rx="10"
          stroke-width="7"
        />
        <g class="omp-splash__logo-perf">
          <rect x="23" y="29" width="6" height="5" rx="1.5" />
          <rect x="35" y="29" width="6" height="5" rx="1.5" />
          <rect x="47" y="29" width="6" height="5" rx="1.5" />
          <rect x="59" y="29" width="6" height="5" rx="1.5" />
          <rect x="71" y="29" width="6" height="5" rx="1.5" />
          <rect x="23" y="66" width="6" height="5" rx="1.5" />
          <rect x="35" y="66" width="6" height="5" rx="1.5" />
          <rect x="47" y="66" width="6" height="5" rx="1.5" />
          <rect x="59" y="66" width="6" height="5" rx="1.5" />
          <rect x="71" y="66" width="6" height="5" rx="1.5" />
        </g>
        <path
          class="omp-splash__logo-play"
          d="M44 41 L59 50 L44 59 Z"
          stroke-width="4"
          stroke-linejoin="round"
        />
      </svg>
      <h1 class="omp-splash__title">OMP</h1>
      {/* TZ section 3: owner wording; hyphen, not em dash. */}
      <p class="omp-splash__tagline">Домашний кинотеатр. Пульт - ваш телефон.</p>
      <div class="omp-splash__progress" aria-hidden="true" />
      <p class="omp-splash__error">Не удалось загрузить данные</p>
      <button
        type="button"
        class="omp-splash__retry"
        ref={retryRef}
        onClick={() => {
          // TZ section 3.1 / acceptance criterion 8: "Повторить" restarts
          // initialization (phase.retry clears timers and re-runs init).
          const phase = phaseRef.current;
          if (phase !== null) phase.retry();
        }}
      >
        Повторить
      </button>
      <p class="omp-splash__version" aria-hidden="true">
        {version}
      </p>
    </div>
  );
}
