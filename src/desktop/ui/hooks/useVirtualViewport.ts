import { useLayoutEffect, useRef, useState } from 'react';

// Measure scroll relative to the list, excluding any headers above it.
export function useVirtualViewport(enabled = true) {
  const ref = useRef<HTMLDivElement>(null);
  const [geometry, setGeometry] = useState({
    width: 0,
    viewportWidth: 1024,
    scroll: 0,
    viewport: 800,
  });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!enabled || !element) return;
    const main = element.closest('main');
    const host: HTMLElement | Window = main || window;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const rect = element.getBoundingClientRect();
      const hostTop = main?.getBoundingClientRect().top || 0;
      setGeometry({
        width: rect.width,
        viewportWidth: window.innerWidth,
        scroll: Math.max(0, hostTop - rect.top),
        viewport: main?.clientHeight || window.innerHeight,
      });
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    if (main) observer.observe(main);
    host.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule, { passive: true });
    measure();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      host.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, [enabled]);
  return { ref, ...geometry };
}
