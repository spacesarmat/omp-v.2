// Lazy poster rendering (mechanics TZ open question 7, decided 2026-12-11):
// the <img> is created only when the chip approaches the viewport, keeping
// the initial burst of image.tmdb.org requests and decoded bitmaps small
// (device test 2026-12-11: 160 concurrent posters coincided with one
// silent WebView process restart). IntersectionObserver exists since
// Chromium 51 (baseline 53); where it is missing the image renders
// immediately - the safe fallback.
//
// Chromium 53 baseline: no optional chaining, no spread.

import { useEffect, useRef, useState } from 'preact/hooks';

export interface LazyImageProps {
  src: string;
  alt: string;
  class: string;
}

export function LazyImage(props: LazyImageProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [near, setNear] = useState(
    () => typeof IntersectionObserver === 'undefined',
  );

  useEffect(() => {
    if (near) {
      return;
    }
    const el = ref.current;
    if (el === null || typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i];
          if (entry === undefined) {
            continue;
          }
          // Chromium 53's IntersectionObserverEntry has no isIntersecting
          // (the property landed in a later Chromium), so on the declared
          // baseline the old `entry.isIntersecting` check was always false
          // and posters never loaded. Prefer isIntersecting when present,
          // otherwise fall back to intersectionRatio, which the 53 baseline
          // does expose (CodeRabbit finding, PR #18).
          const intersecting =
            typeof entry.isIntersecting === 'boolean'
              ? entry.isIntersecting
              : entry.intersectionRatio > 0;
          if (intersecting) {
            setNear(true);
            io.disconnect();
          }
        }
      },
      // Start slightly before the chip is visible; one-shot per image.
      { rootMargin: '200px' },
    );
    io.observe(el);
    return () => {
      io.disconnect();
    };
  }, [near]);

  return (
    <div class="omp-catalog__poster-lazy" ref={ref}>
      {near ? (
        <img class={props.class} src={props.src} alt={props.alt} />
      ) : null}
    </div>
  );
}