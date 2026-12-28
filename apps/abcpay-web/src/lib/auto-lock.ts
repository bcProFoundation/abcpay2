export const AUTO_LOCK_PRESETS = [5, 15, 30, 0] as const;
export type AutoLockMinutes = (typeof AUTO_LOCK_PRESETS)[number];

export interface AutoLockMonitorOptions {
  getTimeoutMinutes: () => number;
  isUnlocked: () => boolean;
  onLock: () => void;
  onPageHide: () => void;
}

const ACTIVITY_EVENTS: Array<keyof WindowEventMap> = [
  'pointerdown',
  'keydown',
  'touchstart',
  'scroll'
];

export function startAutoLockMonitor(opts: AutoLockMonitorOptions): () => void {
  if (typeof window === 'undefined') return () => {};

  let lastActivityAt = Date.now();
  let lastThrottleAt = 0;

  const markActivity = () => {
    const now = Date.now();
    if (now - lastThrottleAt < 1000) return;
    lastThrottleAt = now;
    lastActivityAt = now;
  };

  const checkIdle = () => {
    if (!opts.isUnlocked()) {
      lastActivityAt = Date.now();
      return;
    }
    const minutes = opts.getTimeoutMinutes();
    if (!minutes || minutes <= 0) return;
    if (Date.now() - lastActivityAt >= minutes * 60_000) {
      opts.onLock();
    }
  };

  const handleVisibility = () => {
    if (document.visibilityState === 'visible') {
      checkIdle();
    }
  };

  const handlePageHide = () => {
    opts.onPageHide();
  };

  for (const eventName of ACTIVITY_EVENTS) {
    window.addEventListener(eventName, markActivity, { passive: true });
  }
  document.addEventListener('visibilitychange', handleVisibility);
  window.addEventListener('pagehide', handlePageHide);

  const timer = window.setInterval(checkIdle, 15_000);

  return () => {
    window.clearInterval(timer);
    for (const eventName of ACTIVITY_EVENTS) {
      window.removeEventListener(eventName, markActivity);
    }
    document.removeEventListener('visibilitychange', handleVisibility);
    window.removeEventListener('pagehide', handlePageHide);
  };
}
