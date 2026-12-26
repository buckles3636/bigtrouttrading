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

  /** Shows another page without a history entry, dropping whatever the address held. */
  const replaceRoute = useCallback((next: string) => {
    history.replaceState(null, '', location.pathname + location.search);
    setRoute(next);
  }, []);
  // A link's token must not stay in the address bar or the history.
  useEffect(() => {
    if (/^#(reset|verify)\//.test(route)) replaceRoute(route);
  }, [route]);

  return { route, replaceRoute, tickerOpen, openTicker, closeTicker };
}
