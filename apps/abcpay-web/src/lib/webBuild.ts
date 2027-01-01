import { API_URL } from './api';

const BUNDLE_RE = /\/assets\/(index-[A-Za-z0-9_-]+\.js)/;

export type WebBuildStatus = 'current' | 'stale' | 'unavailable';
export type GitHubBuildStatus = 'match' | 'mismatch' | 'unavailable';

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

function parseSums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const match = line.match(/^([a-f0-9]{64}) [ *](.+)$/);
    if (!match) throw new Error('invalid SHA256SUMS');
    const relative = match[2];
    if (relative.startsWith('/') || relative.includes('..') || relative.includes('\\')) {
      throw new Error('unsafe path in SHA256SUMS');
    }
    sums.set(relative, match[1]);
  }
  if (sums.size === 0) throw new Error('SHA256SUMS is empty');
  return sums;
}

async function sha256Hex(bytes: BufferSource): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

async function fetchServedBytes(path: string): Promise<ArrayBuffer> {
  const url = path === 'index.html' ? `/?_hash=${Date.now()}` : `/${path}?_hash=${Date.now()}`;
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
  return await response.arrayBuffer();
}

export interface GitHubBuildCheck {
  status: GitHubBuildStatus;
  githubCommit?: string;
  serverHash?: string;
  githubHash?: string;
  mismatch?: { path: string; serverHash: string; githubHash: string };
}

function formatSums(sums: Map<string, string>): string {
  return [...sums.entries()].map(([relative, hash]) => `${hash}  ${relative}`).join('\n') + '\n';
}

/** Hash the files this origin serves and compare them with the latest GitHub main build. */
export async function checkServerAgainstGitHub(): Promise<GitHubBuildCheck> {
  if (!currentBundleName()) return { status: 'unavailable' };
  try {
    const manifestRes = await fetch(`${API_URL}/v1/web-integrity/`, { cache: 'no-store' });
    if (!manifestRes.ok) return { status: 'unavailable' };
    const manifest = (await manifestRes.json()) as { sums?: string; commit?: string };
    if (!manifest.sums) return { status: 'unavailable' };
    const expected = parseSums(manifest.sums);
    const served = new Map<string, string>();
    let mismatch: GitHubBuildCheck['mismatch'];
    for (const [relative, hash] of expected) {
      const live = await sha256Hex(await fetchServedBytes(relative));
      served.set(relative, live);
      if (!mismatch && live !== hash) {
        mismatch = { path: relative, serverHash: live, githubHash: hash };
      }
    }
    const encoder = new TextEncoder();
    return {
      status: mismatch ? 'mismatch' : 'match',
      githubCommit: manifest.commit,
      serverHash: await sha256Hex(encoder.encode(formatSums(served))),
      githubHash: await sha256Hex(encoder.encode(formatSums(expected))),
      mismatch
    };
  } catch {
    return { status: 'unavailable' };
  }
}
