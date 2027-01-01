import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: {}
}));

vi.mock('../services/chain-watcher.service', () => ({
  chainWatcher: {
    watchWallet: vi.fn(async () => ({ watched: 0, chain: 'XEC' })),
    unwatchWallet: vi.fn(async () => undefined),
    addAddress: vi.fn(async () => true)
  }
}));

import { createApp } from '../routes';

const COMMIT = '2ecf00201387505f7bba71154bf11ff97a8a4aa3';
const SUMS = `${'a'.repeat(64)}  index.html\n`;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('GET /v1/web-integrity/', () => {
  it('returns the GitHub SHA256SUMS for the requested commit without auth', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith('/SHA256SUMS')) return new Response(SUMS, { status: 200 });
        if (url.endsWith('/BUILDINFO.txt')) {
          return new Response(`commit=${COMMIT}\n`, { status: 200 });
        }
        return new Response('missing', { status: 404 });
      })
    );

    const app = createApp();
    const res = await app.request(`/cws/api/v1/web-integrity/?commit=${COMMIT}`);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      commit: COMMIT,
      sums: SUMS
    });
  });

  it('rejects a malformed commit', async () => {
    const app = createApp();
    const res = await app.request('/cws/api/v1/web-integrity/?commit=not-a-sha');
    expect(res.status).toBe(502);
  });
});
