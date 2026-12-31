const BUNDLE_RE = /\/assets\/(index-[A-Za-z0-9_-]+\.js)/;

export type WebBuildStatus = 'current' | 'stale' | 'unavailable';

export function runningCommit(): string {
  return typeof __ABCPAY_COMMIT__ === 'string' ? __ABCPAY_COMMIT__ : '';
}

export function currentBundleName(): string | null {
  for (const script of document.scripts) {
    const match = script.src.match(BUNDLE_RE);
    if (match) return match[1];
  }
  return null;
}

/** Compare the running JS bundle with a no-cache fetch of the deployed HTML. */
export async function checkWebBuild(): Promise<WebBuildStatus> {
  const current = currentBundleName();
  if (!current) return 'unavailable';
  try {
    const res = await fetch(`/?_build=${Date.now()}`, {
      cache: 'no-store',
      headers: { Accept: 'text/html' }
    });
    if (!res.ok) return 'unavailable';
    const html = await res.text();
    const match = html.match(BUNDLE_RE);
    if (!match) return 'unavailable';
    return match[1] === current ? 'current' : 'stale';
  } catch {
    return 'unavailable';
  }
}

export async function requestServiceWorkerUpdate(): Promise<void> {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    await reg?.update();
  } catch {
    // A failed worker update should not block the reload.
  }
}

export function applyWebUpdate(): void {
  void requestServiceWorkerUpdate();
  window.location.reload();
}
