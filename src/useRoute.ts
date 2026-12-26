import { useCallback, useEffect, useState } from 'react';

const leaveFullscreen = () => {
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
};

/** The hash route, and whether the fullscreen ticker (`#ticker`) is showing. */
export function useRoute() {
  const [route, setRoute] = useState(location.hash);
  const [tickerOpen, setTickerOpen] = useState(location.hash === '#ticker');

  const closeTicker = useCallback(() => {
    setTickerOpen(false);
    history.replaceState(null, '', location.pathname + location.search);
    leaveFullscreen();
    requestAnimationFrame(() => document.getElementById('open-ticker')?.focus());
  }, []);

  function openTicker() {
    location.hash = 'ticker';
    setTickerOpen(true);
    if (document.documentElement.requestFullscreen)
      void document.documentElement.requestFullscreen().catch(() => {});
  }

  useEffect(() => {
    const change = () => {
      if (!document.fullscreenElement && location.hash === '#ticker') closeTicker();
    };
    document.addEventListener('fullscreenchange', change);
    return () => document.removeEventListener('fullscreenchange', change);
  }, []);
  useEffect(() => {
    const change = () => {
      setRoute(location.hash);
      setTickerOpen(location.hash === '#ticker');
      if (location.hash !== '#ticker') leaveFullscreen();
    };
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, []);

  return { route, tickerOpen, openTicker, closeTicker };
}
