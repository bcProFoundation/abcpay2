import { useEffect, useState } from 'react';

function isStandaloneDisplay(): boolean {
  return (
    window.matchMedia?.('(display-mode: standalone)').matches ||
    Boolean((window.navigator as Navigator & { standalone?: boolean }).standalone)
  );
}

function topSafeAreaPx(): number {
  const probe = document.createElement('div');
  probe.style.cssText =
    'position:absolute;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top, 0px)';
  document.body.appendChild(probe);
  const inset = Number.parseFloat(getComputedStyle(probe).paddingTop) || 0;
  probe.remove();
  return inset;
}

/**
 * iOS captures the status-bar mode when the Home Screen icon is added.
 * An older install still draws under the status bar, and that mode keeps the
 * header blur even after the page itself is updated.
 */
export function IosHomeScreenNotice() {
  const [legacyInstall, setLegacyInstall] = useState(false);

  useEffect(() => {
    if (!isStandaloneDisplay()) return;
    setLegacyInstall(topSafeAreaPx() >= 20);
  }, []);

  if (!legacyInstall) return null;

  return (
    <p className="mx-4 mt-3 text-xs leading-5 text-[var(--abcpay-muted)]">
      This Home Screen icon still draws under the status bar, which keeps the header blurred on
      iOS. Export a backup in Settings, then remove the icon and add this site to the Home Screen
      again.
    </p>
  );
}
