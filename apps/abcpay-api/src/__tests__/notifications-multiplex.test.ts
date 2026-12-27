import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NOTIFICATION_PATH } from '@bcpros/abcpay-models';
import { createCredentials, signRequest } from '@bcpros/abcpay-wallet-core';

const mockCopayers = vi.hoisted(() => new Map<string, { copayerId: string; walletId: string; requestPubKey: string }>());
const watchWalletMock = vi.hoisted(() => vi.fn(async (_walletId: string) => ({ watched: 1, chain: 'XEC' as const })));
const unwatchWalletMock = vi.hoisted(() => vi.fn(async (_walletId: string) => undefined));

vi.mock('../db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => {
          const rows = [...mockCopayers.values()];
          const query = Promise.resolve(rows) as Promise<typeof rows> & {
            limit: (n: number) => Promise<typeof rows>;
          };
          query.limit = async (n: number) => rows.slice(0, n);
          return query;
        }
      })
    })
  }
}));

vi.mock('../services/chain-watcher.service', () => ({
  chainWatcher: {
    watchWallet: watchWalletMock,
    unwatchWallet: unwatchWalletMock,
    addAddress: vi.fn(async () => true)
  }
}));

import { createApp } from '../routes';
import { notificationService } from '../services/notification.service';
import { config } from '../config';

const MNEMONIC_A = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const MNEMONIC_B = 'legal winner thank year wave sausage worth useful legal winner thank yellow';

const API_NOTIFICATIONS = `/cws/api${NOTIFICATION_PATH}`;

function signSub(creds: ReturnType<typeof createCredentials>, walletId: string) {
  return {
    walletId,
    copayerId: creds.copayerId,
    signature: signRequest(
      creds.requestPrivKey,
      'POST',
      NOTIFICATION_PATH,
      JSON.stringify({ walletId, copayerId: creds.copayerId })
    )
  };
}

async function readSseFrames(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  count: number
): Promise<Array<{ event: string; data: unknown }>> {
  const decoder = new TextDecoder();
  const frames: Array<{ event: string; data: unknown }> = [];
  let buffer = '';

  while (frames.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let sep: number;
    while ((sep = buffer.indexOf('\n\n')) >= 0) {
      const raw = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      let event = 'message';
      const dataLines: string[] = [];
      for (const line of raw.split('\n')) {
        if (line.startsWith(':')) continue;
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
      if (dataLines.length > 0) {
        frames.push({ event, data: JSON.parse(dataLines.join('\n')) });
      }
    }
  }
  return frames;
}

describe('POST /v1/notifications/ multiplexed SSE', () => {
  const prevRequireAuth = config.requireAuth;

  beforeEach(() => {
    config.requireAuth = true;
    mockCopayers.clear();
    notificationService.clear();
    watchWalletMock.mockClear();
    unwatchWalletMock.mockClear();
  });

  afterEach(() => {
    config.requireAuth = prevRequireAuth;
    notificationService.clear();
  });

  it('rejects empty subscriptions with 400', async () => {
    const app = createApp();
    const res = await app.request(API_NOTIFICATIONS, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscriptions: [] })
    });
    expect(res.status).toBe(400);
  });

  it('rejects unknown copayers, mismatched walletId, and bad signatures', async () => {
    const app = createApp();
    const credsA = createCredentials({ coin: 'xec', mnemonic: MNEMONIC_A });

    const unknownRes = await app.request(API_NOTIFICATIONS, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscriptions: [signSub(credsA, 'wallet-a')] })
    });
    expect(unknownRes.status).toBe(401);

    mockCopayers.set(credsA.copayerId, {
      copayerId: credsA.copayerId,
      walletId: 'wallet-a',
      requestPubKey: credsA.requestPubKey
    });

    const mismatchRes = await app.request(API_NOTIFICATIONS, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscriptions: [signSub(credsA, 'wallet-other')] })
    });
    expect(mismatchRes.status).toBe(403);

    const badSigRes = await app.request(API_NOTIFICATIONS, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subscriptions: [{ walletId: 'wallet-a', copayerId: credsA.copayerId, signature: '00'.repeat(32) }]
      })
    });
    expect(badSigRes.status).toBe(401);
  });

  it('multiplexes events from multiple wallets over one SSE stream and cleans up on cancel', async () => {
    const app = createApp();
    const credsA = createCredentials({ coin: 'xec', mnemonic: MNEMONIC_A });
    const credsB = createCredentials({ coin: 'xec', mnemonic: MNEMONIC_B });

    mockCopayers.set(credsA.copayerId, {
      copayerId: credsA.copayerId,
      walletId: 'wallet-a',
      requestPubKey: credsA.requestPubKey
    });
    mockCopayers.set(credsB.copayerId, {
      copayerId: credsB.copayerId,
      walletId: 'wallet-b',
      requestPubKey: credsB.requestPubKey
    });

    const res = await app.request(API_NOTIFICATIONS, {
      method: 'POST',
      headers: {
        Accept: 'text/event-stream',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        subscriptions: [signSub(credsA, 'wallet-a'), signSub(credsB, 'wallet-b')]
      })
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reader = res.body!.getReader();
    const [ready] = await readSseFrames(reader, 1);
    expect(ready.event).toBe('ready');
    expect(ready.data).toMatchObject({
      walletIds: ['wallet-a', 'wallet-b'],
      watching: 2
    });
    expect(watchWalletMock).toHaveBeenCalledTimes(2);

    // Unsubscribed wallet C must not appear on this stream.
    notificationService.publish({ type: 'wallet.activity', walletId: 'wallet-c', amount: 100 });
    notificationService.publish({ type: 'wallet.activity', walletId: 'wallet-a', amount: 500 });
    notificationService.publish({ type: 'proposal.created', walletId: 'wallet-b', proposalId: 'p-1' });

    const events = await readSseFrames(reader, 2);
    expect(events[0]).toMatchObject({
      event: 'wallet.activity',
      data: { walletId: 'wallet-a', amount: 500 }
    });
    expect(events[1]).toMatchObject({
      event: 'proposal.created',
      data: { walletId: 'wallet-b', proposalId: 'p-1' }
    });

    await reader.cancel();
    // Allow stream onAbort/finally microtasks to settle.
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(notificationService.subscriberCount('wallet-a')).toBe(0);
    expect(notificationService.subscriberCount('wallet-b')).toBe(0);
    expect(unwatchWalletMock).toHaveBeenCalledTimes(2);
    expect(unwatchWalletMock).toHaveBeenCalledWith('wallet-a');
    expect(unwatchWalletMock).toHaveBeenCalledWith('wallet-b');
  });

  it('keeps single-wallet GET /v1/notifications/ backwards compatible', async () => {
    const app = createApp();
    const credsA = createCredentials({ coin: 'xec', mnemonic: MNEMONIC_A });
    mockCopayers.set(credsA.copayerId, {
      copayerId: credsA.copayerId,
      walletId: 'wallet-a',
      requestPubKey: credsA.requestPubKey
    });

    const res = await app.request(API_NOTIFICATIONS, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        'x-wallet-id': 'wallet-a',
        'x-identity': credsA.copayerId,
        'x-copayer-id': credsA.copayerId,
        'x-signature': signRequest(credsA.requestPrivKey, 'GET', NOTIFICATION_PATH, '{}')
      }
    });

    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const [ready] = await readSseFrames(reader, 1);
    expect(ready.event).toBe('ready');
    expect(ready.data).toMatchObject({ walletId: 'wallet-a', watching: 1, chain: 'XEC' });

    await reader.cancel();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(unwatchWalletMock).toHaveBeenCalledTimes(1);
    expect(unwatchWalletMock).toHaveBeenCalledWith('wallet-a');
  });
});
