// One in-flight request; hidden tabs stop and resume immediately on visibility.
export function visiblePoll(work: () => Promise<void>, interval = 15000) {
  let stopped = false,
    running = false,
    timer: ReturnType<typeof setTimeout> | undefined;
  const run = async () => {
    if (stopped || running || document.hidden) return;
    if (timer) clearTimeout(timer);
    running = true;
    try {
      await work();
    } finally {
      running = false;
      if (!stopped && !document.hidden) timer = setTimeout(() => void run(), interval);
    }
  };
  const change = () => {
    if (timer) clearTimeout(timer);
    if (!document.hidden) void run();
  };
  document.addEventListener('visibilitychange', change);
  void run();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    document.removeEventListener('visibilitychange', change);
  };
}
