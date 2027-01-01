import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import {
  BACKUP_MAX_ENVELOPE_BYTES,
  BACKUP_MAX_WRAPS,
  createWalletRequestSchema,
  joinWalletRequestSchema,
  createTxProposalRequestSchema,
  ENVELOPE_NOTIFICATION_PATH,
  NOTIFICATION_PATH,
  type NotificationEvent
} from '@bcpros/abcpay-models';
import {
  getFeeEstimate,
  chainFromCoin,
  listLotusPaymentCodeNotifications,
  listXecPaymentCodeNotifications
} from '@bcpros/abcpay-wallet-core';
import { walletService } from './services/wallet.service';
import { fetchGitHubWebBuild } from './services/web-integrity.service';
import { COPAYER_NOT_IN_WALLET, txProposalService } from './services/tx-proposal.service';
import { psbtService } from './services/psbt.service';
import { envelopeService, EnvelopeError } from './services/envelope.service';
import { backupService, BackupError } from './services/backup.service';
import { addressService } from './services/address.service';
import { fiatService } from './services/fiat.service';
import { notificationService } from './services/notification.service';
import { chainWatcher } from './services/chain-watcher.service';
import { authMiddleware, verifyNotificationSubscriptions } from './middleware/auth';
import { config } from './config';

const SSE_HEARTBEAT_MS = 20000;

export function createApp() {
  const app = new Hono<{
    Variables: { copayerId: string; walletId: string; backupAuthPubKey: string };
  }>();

  app.use('*', cors());
  app.use('*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
  });
  app.use('*', authMiddleware);

  const proposalError = (c: Context, err: unknown) => {
    if ((err as Error).message === COPAYER_NOT_IN_WALLET) {
      return c.json({ code: 'FORBIDDEN', message: (err as Error).message }, 403);
    }
    return c.json({ code: 'BAD_REQUEST', message: (err as Error).message }, 400);
  };

  app.get('/health', c => c.json({ status: 'ok', version: '0.2.0', coins: ['xec', 'doge', 'xpi'] }));

  app.get('/v1/web-integrity/', async c => {
    try {
      const build = await fetchGitHubWebBuild(c.req.query('commit'));
      return c.json(build);
    } catch (err) {
      return c.json({ code: 'BAD_GATEWAY', message: (err as Error).message }, 502);
    }
  });

  app.get('/v5/node-info', c =>
    c.json(
      {
        name: 'cws',
        version: '0.3.0',
        chain: ['XEC', 'DOGE', 'XPI'],
        features: {
          notifications: true,
          psbt: true,
          envelopes: true,
          encryptedBackups: true,
          payjoin: 'single-sig',
          paidEnvelopes: false
        },
        limits: {
          maxEnvelopeBytes: 16384,
          maxPsbtEnvelopeBytes: 65536,
          envelopeTtlSeconds: 604800,
          envelopesPerHour: 60,
          maxPendingPerIdentity: 200,
          maxPendingTotal: 10000,
          maxBackupEnvelopeBytes: BACKUP_MAX_ENVELOPE_BYTES,
          maxBackupWraps: BACKUP_MAX_WRAPS
        }
      },
      200,
      { 'Cache-Control': 'public, max-age=300' }
    )
  );

  const handleCreateWallet = async (c: { req: { json: () => Promise<unknown> }; json: (body: unknown, status?: number) => Response }) => {
    try {
      const body = createWalletRequestSchema.parse(await c.req.json());
      const result = await walletService.createWallet(body);
      return c.json({ walletId: result.walletId }, 201);
    } catch (err) {
      return c.json({ code: 'BAD_REQUEST', message: (err as Error).message }, 400);
    }
  };

  app.post('/v1/wallets/', handleCreateWallet);
  app.post('/v2/wallets/', handleCreateWallet);

  const handleJoinWallet = async (c: { req: { param: (k: string) => string; json: () => Promise<unknown> }; json: (body: unknown, status?: number) => Response }) => {
    try {
      const walletId = c.req.param('id');
      const raw = await c.req.json();
      const body = joinWalletRequestSchema.parse({ ...(raw as object), walletId });
      const result = await walletService.joinWallet(walletId, body);
      return c.json(result);
    } catch (err) {
      return c.json({ code: 'BAD_REQUEST', message: (err as Error).message }, 400);
    }
  };

  app.post('/v1/wallets/:id/copayers/', handleJoinWallet);
  app.post('/v2/wallets/:id/copayers', handleJoinWallet);
  app.post('/v2/wallets/:id/copayers/', handleJoinWallet);

  app.get('/v1/wallets/:id/info', async c => {
    const wallet = await walletService.getWallet(c.req.param('id'));
    if (!wallet) return c.json({ code: 'NOT_FOUND', message: 'Wallet not found' }, 404);
    return c.json({ id: wallet.id, m: wallet.m, n: wallet.n, coin: wallet.coin, status: wallet.status });
  });

  app.get('/v1/wallets/:id/join-info/', async c => {
    const info = await walletService.getJoinInfo(c.req.param('id'));
    if (!info) return c.json({ code: 'NOT_FOUND', message: 'Wallet not found' }, 404);
    return c.json(info);
  });

  app.get('/v1/copayers/:copayerId/wallets/', async c => {
    const wallets = await walletService.findWalletsByCopayerId(c.req.param('copayerId'));
    return c.json(wallets);
  });

  const discoverCandidateSchema = z.object({
    coin: z.enum(['xec', 'doge', 'xpi']),
    coinType: z.number().int(),
    xPubKey: z.string().min(40).max(200),
    requestPubKey: z.string().regex(/^(02|03)[0-9a-fA-F]{64}$/),
    walletPubKey: z.string().regex(/^(02|03)[0-9a-fA-F]{64}$/),
    name: z.string().max(100).optional(),
    copayerName: z.string().max(100).optional(),
    copayerSignature: z.string().max(256).optional(),
    ownershipProof: z.string().min(16).max(256)
  });

  app.post('/v1/wallets/recover/', async c => {
    try {
      const body = await c.req.json();
      const copayerIds: string[] = Array.isArray(body.copayerIds)
        ? body.copayerIds.map(String)
        : body.copayerId
          ? [String(body.copayerId)]
          : [];
      const xPubKeys: string[] = Array.isArray(body.xPubKeys) ? body.xPubKeys.map(String) : [];
      // Seed id (requestPubKey) — a Wallet ID pointing at the seed recovers every Account under it.
      const requestPubKeys: string[] = Array.isArray(body.requestPubKeys)
        ? body.requestPubKeys.map(String)
        : body.seedId
          ? [String(body.seedId)]
          : [];
      const discoverCandidates =
        body.discoverCandidates !== undefined
          ? z.array(discoverCandidateSchema).max(8).parse(body.discoverCandidates)
          : undefined;
      const includeEmptyPaths = Boolean(body.includeEmptyPaths);

      if (
        copayerIds.length === 0 &&
        xPubKeys.length === 0 &&
        requestPubKeys.length === 0 &&
        (!discoverCandidates || discoverCandidates.length === 0)
      ) {
        return c.json(
          {
            code: 'BAD_REQUEST',
            message: 'copayerIds, xPubKeys, requestPubKeys or discoverCandidates required'
          },
          400
        );
      }
      const wallets = await walletService.recoverWallets({
        copayerIds,
        xPubKeys,
        requestPubKeys,
        discoverCandidates,
        includeEmptyPaths
      });
      return c.json({ wallets });
    } catch (err) {
      return c.json({ code: 'BAD_REQUEST', message: (err as Error).message }, 400);
    }
  });

  const handleGetWallet = async (c: { req: { header: (k: string) => string | undefined }; json: (body: unknown, status?: number) => Response }) => {
    const walletId = c.req.header('x-wallet-id');
    if (!walletId) return c.json({ code: 'NOT_FOUND', message: 'Wallet not found' }, 404);
    const status = await walletService.getWalletStatus(walletId);
    if (!status) return c.json({ code: 'NOT_FOUND', message: 'Wallet not found' }, 404);
    return c.json(status);
  };

  app.get('/v1/wallets/', handleGetWallet);
  app.get('/v2/wallets/', handleGetWallet);
  app.get('/v3/wallets/', handleGetWallet);

  app.post('/v3/addresses/', async c => {
    try {
      const walletId = c.req.header('x-wallet-id');
      if (!walletId) return c.json({ code: 'NOT_FOUND', message: 'Wallet not found' }, 404);

      const body = await c.req.json().catch(() => ({}));
      const isChange = Boolean(body.isChange);
      const addr =
        body.address != null
          ? await walletService.registerAddress(
              walletId,
              body.address,
              body.path,
              body.publicKeys ?? [],
              isChange
            )
          : await walletService.createAddress(walletId, isChange);
      void chainWatcher.addAddress(walletId, addr.address);
      return c.json(walletService.toAddressResponse(addr), 201);
    } catch (err) {
      return c.json({ code: 'BAD_REQUEST', message: (err as Error).message }, 400);
    }
  });

  app.post('/v4/addresses/', async c => {
    try {
      const walletId = c.req.header('x-wallet-id');
      if (!walletId) return c.json({ code: 'NOT_FOUND', message: 'Wallet not found' }, 404);

      const body = await c.req.json().catch(() => ({}));
      const addr = await walletService.createAddress(walletId, Boolean(body.isChange));
      void chainWatcher.addAddress(walletId, addr.address);
      return c.json(
        walletService.toAddressResponse(
          addr,
          addr as { redeemScript?: string; scriptPubKey?: string }
        ),
        201
      );
    } catch (err) {
      return c.json({ code: 'BAD_REQUEST', message: (err as Error).message }, 400);
    }
  });

  app.get('/v1/addresses/', async c => {
    const walletId = c.req.header('x-wallet-id');
    if (!walletId) return c.json({ code: 'NOT_FOUND', message: 'Wallet not found' }, 404);

    const url = new URL(c.req.url);
    const limit = url.searchParams.get('limit');
    if (limit) {
      const addrs = await addressService.getMainAddresses(walletId, parseInt(limit));
      return c.json(addrs);
    }

    const list = await walletService.getWalletAddresses(walletId);
    return c.json(list.map(a => walletService.toAddressResponse(a)));
  });

  app.get('/v1/addresses/main/', async c => {
    try {
      const walletId = c.req.header('x-wallet-id');
      if (!walletId) return c.json({ code: 'NOT_FOUND', message: 'Wallet not found' }, 404);
      const addr = await walletService.getMainAddress(walletId);
      return c.json(walletService.toAddressResponse(addr));
    } catch (err) {
      return c.json({ code: 'BAD_REQUEST', message: (err as Error).message }, 400);
    }
  });

  app.get('/v4/addresses/', async c => {
    const walletId = c.req.header('x-wallet-id');
    if (!walletId) return c.json({ code: 'NOT_FOUND', message: 'Wallet not found' }, 404);

    const url = new URL(c.req.url);
    const limit = url.searchParams.get('limit');
    const addrs = await addressService.getMainAddresses(walletId, limit ? parseInt(limit) : undefined);
    return c.json(addrs);
  });

  app.get('/v1/balance/', async c => {
    const walletId = c.req.header('x-wallet-id');
    if (!walletId) return c.json({ code: 'NOT_FOUND', message: 'Wallet not found' }, 404);
    return c.json(await walletService.getBalance(walletId));
  });

  app.get('/v1/utxos/', async c => {
    const walletId = c.req.header('x-wallet-id');
    if (!walletId) return c.json({ code: 'NOT_FOUND', message: 'Wallet not found' }, 404);
    return c.json(await walletService.getUtxos(walletId));
  });

  app.get('/v1/payment-code/notifications/', async c => {
    try {
      const walletId = c.req.header('x-wallet-id');
      if (!walletId) return c.json({ code: 'NOT_FOUND', message: 'Wallet not found' }, 404);
      const wallet = await walletService.getWallet(walletId);
      if (!wallet || (wallet.coin !== 'xpi' && wallet.coin !== 'xec')) {
        return c.json({ code: 'BAD_REQUEST', message: 'Payment codes are only available for Lotus and XEC wallets' }, 400);
      }
      if (wallet.coin === 'xec') {
        const notifications = await listXecPaymentCodeNotifications({
          xecUrls: config.chronik.xecUrls,
          dogeUrls: config.chronik.dogeUrls,
          xpiUrls: config.chronik.xpiUrls
        });
        return c.json({ notifications });
      }
      const notifications = await listLotusPaymentCodeNotifications(
        config.chronik.xpiUrls,
        wallet.network as 'livenet' | 'testnet'
      );
      return c.json({ notifications });
    } catch (err) {
      return c.json({ code: 'BAD_REQUEST', message: (err as Error).message }, 400);
    }
  });

  app.post('/v1/payment-code/addresses/', async c => {
    try {
      const walletId = c.req.header('x-wallet-id');
      if (!walletId) return c.json({ code: 'NOT_FOUND', message: 'Wallet not found' }, 404);
      const body = await c.req.json().catch(() => ({}));
      const destinations = Array.isArray(body.destinations) ? body.destinations : [];
      if (destinations.length > 100) {
        return c.json({ code: 'BAD_REQUEST', message: 'Too many payment-code destinations' }, 400);
      }
      const stored = await walletService.registerPaymentCodeAddresses(walletId, destinations);
      for (const addr of stored) void chainWatcher.addAddress(walletId, addr.address);
      return c.json({ addresses: stored.map(addr => walletService.toAddressResponse(addr)) });
    } catch (err) {
      return c.json({ code: 'BAD_REQUEST', message: (err as Error).message }, 400);
    }
  });

  app.get('/v1/txhistory/', async c => {
    const walletId = c.req.header('x-wallet-id');
    if (!walletId) return c.json({ code: 'NOT_FOUND', message: 'Wallet not found' }, 404);
    return c.json(await walletService.getHistory(walletId));
  });

  const streamWalletNotifications = (
    c: Context,
    walletIds: string[],
    singleWallet: boolean
  ) => {
    c.header('Cache-Control', 'no-cache, no-transform');
    c.header('X-Accel-Buffering', 'no');

    return streamSSE(c, async stream => {
      const queue: NotificationEvent[] = [];
      let wake: (() => void) | undefined;
      const wakeUp = () => {
        const resolve = wake;
        wake = undefined;
        resolve?.();
      };

      const unsubscribes = walletIds.map(id =>
        notificationService.subscribe(id, event => {
          queue.push(event);
          wakeUp();
        })
      );

      let cleaned = false;
      const watchedIds = new Set<string>();
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        for (const unsub of unsubscribes) unsub();
        wakeUp();
        for (const id of watchedIds) {
          void chainWatcher.unwatchWallet(id);
        }
        watchedIds.clear();
      };

      stream.onAbort(cleanup);

      try {
        const watches = await Promise.all(
          walletIds.map(async id => {
            const watch = await chainWatcher.watchWallet(id).catch(err => {
              console.warn(`[cws] chain watch failed for ${id}: ${(err as Error).message}`);
              return { watched: 0, chain: undefined };
            });
            if (cleaned || stream.aborted || stream.closed) {
              await chainWatcher.unwatchWallet(id);
            } else {
              watchedIds.add(id);
            }
            return watch;
          })
        );

        if (cleaned || stream.aborted || stream.closed) {
          cleanup();
          return;
        }

        const totalWatched = watches.reduce((sum, w) => sum + w.watched, 0);
        await stream.writeSSE({
          event: 'ready',
          data: JSON.stringify(
            singleWallet
              ? {
                  walletId: walletIds[0],
                  at: Date.now(),
                  watching: watches[0]?.watched ?? 0,
                  chain: watches[0]?.chain
                }
              : {
                  walletIds,
                  at: Date.now(),
                  watching: totalWatched
                }
          )
        });

        while (!stream.aborted && !stream.closed) {
          if (queue.length === 0) {
            let heartbeat: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
              new Promise<void>(resolve => {
                wake = resolve;
              }),
              new Promise<void>(resolve => {
                heartbeat = setTimeout(resolve, SSE_HEARTBEAT_MS);
                heartbeat.unref?.();
              })
            ]);
            wake = undefined;
            if (heartbeat) clearTimeout(heartbeat);
          }

          if (stream.aborted || stream.closed) break;

          if (queue.length === 0) {
            await stream.write(`:heartbeat ${Date.now()}\n\n`);
            continue;
          }

          const event = queue.shift()!;
          await stream.writeSSE({ event: event.type, data: JSON.stringify(event) });
        }
      } catch {
        // Client disconnected mid-write.
      } finally {
        cleanup();
      }
    });
  };

  app.get(NOTIFICATION_PATH, c => {
    const walletId = c.req.header('x-wallet-id') ?? (c.get('walletId') as string | undefined);
    if (!walletId) return c.json({ code: 'NOT_FOUND', message: 'Wallet not found' }, 404);
    return streamWalletNotifications(c, [walletId], true);
  });

  app.post(NOTIFICATION_PATH, async c => {
    const body = await c.req.json().catch(() => null);
    const verified = await verifyNotificationSubscriptions(body?.subscriptions);
    if (!verified.ok) {
      return c.json({ code: verified.code, message: verified.message }, verified.status);
    }
    return streamWalletNotifications(c, verified.walletIds, false);
  });

  app.post('/v1/pushnotifications/subscriptions/', async c => {
    try {
      const walletId = c.req.header('x-wallet-id') ?? (c.get('walletId') as string | undefined);
      const copayerId =
        c.req.header('x-copayer-id') ??
        c.req.header('x-identity') ??
        (c.get('copayerId') as string | undefined);
      if (!walletId || !copayerId) {
        return c.json({ code: 'BAD_REQUEST', message: 'Missing wallet or copayer id' }, 400);
      }

      const body = await c.req.json().catch(() => ({}));
      const token = String(body.token ?? body.endpoint ?? copayerId);
      const platform = String(body.platform ?? 'web');
      const packageName = String(body.packageName ?? 'cash.abcpay.v2');
      const record = notificationService.registerPushSubscription({
        copayerId,
        walletId,
        token,
        platform,
        packageName,
        subscription: typeof body.subscription === 'object' ? body.subscription : undefined
      });
      return c.json({ ok: true, subscription: record }, 201);
    } catch (err) {
      return c.json({ code: 'BAD_REQUEST', message: (err as Error).message }, 400);
    }
  });

  const handleUnsubscribePush = async (c: Context) => {
    const copayerId =
      c.req.header('x-copayer-id') ??
      c.req.header('x-identity') ??
      (c.get('copayerId') as string | undefined);
    if (!copayerId) {
      return c.json({ code: 'BAD_REQUEST', message: 'Missing copayer id' }, 400);
    }
    const token = c.req.param('token');
    const removed = notificationService.unregisterPushSubscription(copayerId, token);
    return c.json({ ok: true, removed });
  };

  app.delete('/v1/pushnotifications/subscriptions/:token', handleUnsubscribePush);
  app.delete('/v2/pushnotifications/subscriptions/:token', handleUnsubscribePush);
  app.delete('/v1/pushnotifications/subscriptions/', handleUnsubscribePush);

  app.post('/v3/txproposals/', async c => {
    try {
      const walletId = c.req.header('x-wallet-id');
      const copayerId = c.req.header('x-copayer-id') ?? c.req.header('x-identity');
      if (!walletId || !copayerId) {
        return c.json({ code: 'BAD_REQUEST', message: 'Missing wallet or copayer id' }, 400);
      }

      const body = createTxProposalRequestSchema.parse(await c.req.json());
      const proposal = await txProposalService.createProposal(walletId, copayerId, body);
      return c.json(proposal, 201);
    } catch (err) {
      return proposalError(c, err);
    }
  });

  app.get('/v1/txproposals/', async c => {
    const walletId = c.req.header('x-wallet-id');
    if (!walletId) return c.json({ code: 'NOT_FOUND', message: 'Wallet not found' }, 404);
    return c.json(await txProposalService.getProposals(walletId));
  });

  app.get('/v1/txproposals/:id/', async c => {
    const proposal = await txProposalService.getProposal(c.req.param('id'));
    if (!proposal) return c.json({ code: 'NOT_FOUND', message: 'Proposal not found' }, 404);
    const authWalletId = c.get('walletId') as string | undefined;
    if (authWalletId && proposal.walletId !== authWalletId) {
      return c.json({ code: 'FORBIDDEN', message: 'Proposal belongs to a different wallet' }, 403);
    }
    return c.json(proposal);
  });

  app.post('/v1/txproposals/:id/signatures/', async c => {
    try {
      const copayerId = c.req.header('x-copayer-id') ?? c.req.header('x-identity');
      if (!copayerId) return c.json({ code: 'BAD_REQUEST', message: 'Missing copayer id' }, 400);

      const body = await c.req.json();
      const signatures: string[] = Array.isArray(body.signatures)
        ? body.signatures
        : String(body.signatures ?? '')
            .split(',')
            .filter(Boolean);
      const proposal = await txProposalService.signProposal(c.req.param('id'), copayerId, signatures);
      return c.json(proposal);
    } catch (err) {
      return proposalError(c, err);
    }
  });

  app.post('/v1/txproposals/:id/rejections/', async c => {
    try {
      const copayerId = c.req.header('x-copayer-id') ?? c.req.header('x-identity');
      if (!copayerId) return c.json({ code: 'BAD_REQUEST', message: 'Missing copayer id' }, 400);

      const body = await c.req.json().catch(() => ({}));
      const proposal = await txProposalService.rejectProposal(c.req.param('id'), copayerId, body.reason);
      return c.json(proposal);
    } catch (err) {
      return proposalError(c, err);
    }
  });

  app.post('/v1/txproposals/:id/broadcast/', async c => {
    try {
      const copayerId = c.req.header('x-copayer-id') ?? c.req.header('x-identity');
      if (!copayerId) return c.json({ code: 'BAD_REQUEST', message: 'Missing copayer id' }, 400);

      const body = await c.req.json();
      const proposal = await txProposalService.broadcastProposal(c.req.param('id'), copayerId, body.raw);
      return c.json(proposal);
    } catch (err) {
      return proposalError(c, err);
    }
  });

  app.post('/v1/broadcast_raw/', async c => {
    try {
      const body = await c.req.json();
      return c.json(await txProposalService.broadcastRaw(body.coin ?? 'xec', body.raw));
    } catch (err) {
      return c.json({ code: 'BAD_REQUEST', message: (err as Error).message }, 400);
    }
  });

  const v5Identity = (c: Context) => c.req.header('x-identity') ?? '';

  const envelopeError = (c: Context, err: unknown) => {
    if (err instanceof EnvelopeError) {
      return c.json(
        { code: err.status === 413 ? 'ENVELOPE_TOO_LARGE' : 'BAD_REQUEST', message: err.message },
        err.status as 400
      );
    }
    return c.json({ code: 'BAD_REQUEST', message: (err as Error).message }, 400);
  };

  const signBodySchema = z.object({
    signatures: z
      .array(
        z.object({
          inputIndex: z.number().int().min(0),
          pubKeyHex: z.string().min(66).max(130),
          signatureHex: z.string().min(8)
        })
      )
      .min(1)
  });

  app.post('/v5/psbt/', async c => {
    try {
      const body = createTxProposalRequestSchema.parse(await c.req.json());
      const proposal = await txProposalService.createProposal(c.get('walletId'), c.get('copayerId'), body);
      const stored = await psbtService.storeForProposal(proposal as never);
      return c.json({ ...proposal, psbt: stored.psbt, psbtSha256: stored.psbtSha256 }, 201);
    } catch (err) {
      return proposalError(c, err);
    }
  });

  app.get('/v5/psbt/:id', async c => {
    try {
      const proposal = await txProposalService.getProposal(c.req.param('id'));
      if (!proposal) {
        return c.json({ code: 'NOT_FOUND', message: 'Unknown proposal' }, 404);
      }
      if (c.get('walletId') && proposal.walletId !== c.get('walletId')) {
        return c.json({ code: 'FORBIDDEN', message: 'Proposal belongs to another wallet' }, 403);
      }
      const stored = await psbtService.loadStored(c.req.param('id'));
      return c.json({
        ...proposal,
        psbt: stored?.psbt ?? null,
        psbtSha256: stored?.psbtSha256 ?? null
      });
    } catch (err) {
      return proposalError(c, err);
    }
  });

  app.post('/v5/psbt/:id/sign', async c => {
    try {
      const body = signBodySchema.parse(await c.req.json());
      const result = await psbtService.attachCopayerSignatures(
        c.req.param('id'),
        c.get('copayerId'),
        body.signatures
      );
      return c.json(result);
    } catch (err) {
      return proposalError(c, err);
    }
  });

  app.post('/v5/psbt/:id/finalize', async c => {
    try {
      const proposal = await txProposalService.getProposal(c.req.param('id'));
      if (!proposal) {
        return c.json({ code: 'NOT_FOUND', message: 'Unknown proposal' }, 404);
      }
      if (c.get('walletId') && proposal.walletId !== c.get('walletId')) {
        return c.json({ code: 'FORBIDDEN', message: 'Proposal belongs to another wallet' }, 403);
      }
      if (proposal.coin === 'xpi') {
        return c.json({ code: 'BAD_REQUEST', message: 'PSBT is not supported for Lotus v2' }, 400);
      }
      return c.json(await psbtService.finalize(c.req.param('id'), proposal.coin as 'xec' | 'doge'));
    } catch (err) {
      return proposalError(c, err);
    }
  });

  app.post('/v5/psbt/:id/relay', async c => {
    try {
      const proposal = await txProposalService.getProposal(c.req.param('id'));
      if (!proposal) {
        return c.json({ code: 'NOT_FOUND', message: 'Unknown proposal' }, 404);
      }
      if (c.get('walletId') && proposal.walletId !== c.get('walletId')) {
        return c.json({ code: 'FORBIDDEN', message: 'Proposal belongs to another wallet' }, 403);
      }
      const body = await c.req.json().catch(() => ({}));
      const raw =
        body.raw ??
        (await psbtService.finalize(c.req.param('id'), proposal.coin as 'xec' | 'doge')).raw;
      const broadcasted = await txProposalService.broadcastProposal(
        c.req.param('id'),
        c.get('copayerId'),
        raw
      );
      return c.json(broadcasted);
    } catch (err) {
      return proposalError(c, err);
    }
  });

  const identityBodySchema = z.object({
    identityKey: z.string().length(66),
    requestPubKey: z.string().min(66).max(130),
    encryptionPubKey: z.string().min(66).max(130),
    proofSignature: z.string().min(128).max(200),
    label: z.string().max(100).optional()
  });

  app.post('/v5/identities/', async c => {
    try {
      const body = identityBodySchema.parse(await c.req.json());
      const registered = await envelopeService.registerIdentity({
        callerIdentity: v5Identity(c),
        ...body
      });
      return c.json(
        {
          identityKey: registered.identityKey,
          requestPubKey: registered.requestPubKey,
          encryptionPubKey: registered.encryptionPubKey
        },
        201
      );
    } catch (err) {
      return envelopeError(c, err);
    }
  });

  app.get('/v5/identities/:identity', async c => {
    const found = await envelopeService.getIdentity(c.req.param('identity'));
    if (!found) {
      return c.json({ code: 'NOT_FOUND', message: 'Unknown identity' }, 404);
    }
    return c.json({
      requestPubKey: found.requestPubKey,
      encryptionPubKey: found.encryptionPubKey ?? null,
      walletIds: found.walletId ? [found.walletId] : []
    });
  });

  app.post('/v5/envelopes/', async c => {
    try {
      const caller = await envelopeService.resolveIdentityKey(v5Identity(c));
      if (!caller) {
        return c.json({ code: 'NOT_AUTHORIZED', message: 'Unknown envelope identity' }, 401);
      }
      const envelope = await c.req.json();
      const id = await envelopeService.storeEnvelope(envelope, caller.identityKey);
      return c.json({ id }, 201);
    } catch (err) {
      return envelopeError(c, err);
    }
  });

  app.get('/v5/envelopes/', async c => {
    try {
      const caller = await envelopeService.resolveIdentityKey(v5Identity(c));
      // A copayer that has not registered its envelope identity cannot have received
      // anything yet. Several accounts of one seed share an identity, so listing must
      // not claim it for whichever account happens to open Receive first.
      if (!caller) return c.json({ envelopes: [] });
      const since = c.req.query('since');
      const items = await envelopeService.listPending(
        caller.identityKey,
        since ? Number(since) : undefined
      );
      return c.json({ envelopes: items });
    } catch (err) {
      return envelopeError(c, err);
    }
  });

  app.post('/v5/envelopes/:id/ack', async c => {
    try {
      const caller = await envelopeService.resolveIdentityKey(v5Identity(c));
      if (!caller) {
        return c.json({ code: 'NOT_AUTHORIZED', message: 'Unknown envelope identity' }, 401);
      }
      const acked = await envelopeService.ack(caller.identityKey, c.req.param('id'));
      if (!acked) {
        return c.json({ code: 'NOT_FOUND', message: 'No such pending envelope' }, 404);
      }
      return c.json({ ok: true });
    } catch (err) {
      return envelopeError(c, err);
    }
  });

  app.get(ENVELOPE_NOTIFICATION_PATH, async c => {
    const caller = await envelopeService.resolveIdentityKey(v5Identity(c));
    if (!caller) {
      return c.json({ code: 'NOT_AUTHORIZED', message: 'Unknown envelope identity' }, 401);
    }
    c.header('Cache-Control', 'no-cache, no-transform');
    c.header('X-Accel-Buffering', 'no');

    return streamSSE(c, async stream => {
      const queue: Array<{ event: string; data: string }> = [];
      let wake: (() => void) | undefined;
      const wakeUp = () => {
        const resolve = wake;
        wake = undefined;
        resolve?.();
      };

      const unsubscribe = notificationService.subscribeIdentity(caller.identityKey, event => {
        queue.push({
          event: 'envelope.received',
          data: JSON.stringify({ id: event.envelopeId, type: event.envelopeType, at: event.at })
        });
        wakeUp();
      });
      stream.onAbort(() => {
        unsubscribe();
        wakeUp();
      });

      try {
        await stream.writeSSE({
          event: 'ready',
          data: JSON.stringify({ identity: caller.identityKey, at: Date.now() })
        });

        while (!stream.aborted && !stream.closed) {
          if (queue.length === 0) {
            let heartbeat: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
              new Promise<void>(resolve => {
                wake = resolve;
              }),
              new Promise<void>(resolve => {
                heartbeat = setTimeout(resolve, SSE_HEARTBEAT_MS);
                heartbeat.unref?.();
              })
            ]);
            wake = undefined;
            if (heartbeat) clearTimeout(heartbeat);
          }

          if (stream.aborted || stream.closed) break;

          if (queue.length === 0) {
            await stream.write(`:heartbeat ${Date.now()}\n\n`);
            continue;
          }

          const item = queue.shift()!;
          await stream.writeSSE(item);
        }
      } catch {
        // Client disconnected mid-write.
      } finally {
        unsubscribe();
      }
    });
  });

  const backupError = (c: Context, err: unknown) => {
    c.header('Cache-Control', 'no-store');
    if (err instanceof BackupError) {
      return c.json(
        { code: err.code, message: err.message, ...(err.extra ?? {}) },
        err.status as 400
      );
    }
    return c.json({ code: 'BAD_REQUEST', message: (err as Error).message }, 400);
  };

  const backupCallerPubKey = (c: Context) =>
    (c.get('backupAuthPubKey') as string | undefined) ?? c.req.header('x-identity') ?? '';

  app.get('/v5/backups/:backupId', async c => {
    c.header('Cache-Control', 'no-store');
    try {
      const profileId = c.req.query('profileId') ?? 'default';
      const record = await backupService.getBackup(
        c.req.param('backupId'),
        profileId,
        backupCallerPubKey(c)
      );
      return c.json(record, 200);
    } catch (err) {
      return backupError(c, err);
    }
  });

  app.put('/v5/backups/:backupId', async c => {
    c.header('Cache-Control', 'no-store');
    try {
      const rawBody = await c.req.text();
      const { created, record } = await backupService.putBackup(
        c.req.param('backupId'),
        rawBody,
        backupCallerPubKey(c)
      );
      return c.json(record, created ? 201 : 200);
    } catch (err) {
      return backupError(c, err);
    }
  });

  app.delete('/v5/backups/:backupId', async c => {
    c.header('Cache-Control', 'no-store');
    try {
      const rawBody = await c.req.text().catch(() => '');
      let body: { profileId?: string; expectedRevision?: number } = {};
      if (rawBody.trim()) {
        body = JSON.parse(rawBody);
      }
      const queryRevision = c.req.query('expectedRevision');
      const result = await backupService.deleteBackup(
        c.req.param('backupId'),
        {
          profileId: body.profileId ?? c.req.query('profileId') ?? 'default',
          expectedRevision:
            body.expectedRevision ?? (queryRevision !== undefined ? Number(queryRevision) : undefined)
        },
        backupCallerPubKey(c)
      );
      return c.json(result, 200);
    } catch (err) {
      return backupError(c, err);
    }
  });

  const handleFeeLevels = async (c: { req: { query: (k: string) => string | undefined }; json: (body: unknown) => Response }) => {
    const coin = (c.req.query('coin') ?? 'xec') as 'xec' | 'doge' | 'xpi';
    const feePerKb = await getFeeEstimate(chainFromCoin(coin));
    return c.json([
      { level: 'urgent', feePerKb: feePerKb * 2, nbBlocks: 1 },
      { level: 'priority', feePerKb: Math.round(feePerKb * 1.5), nbBlocks: 2 },
      { level: 'normal', feePerKb, nbBlocks: 3 },
      { level: 'economy', feePerKb: Math.round(feePerKb * 0.75), nbBlocks: 6 },
      { level: 'superEconomy', feePerKb: Math.round(feePerKb * 0.5), nbBlocks: 12 }
    ]);
  };

  app.get('/v1/feelevels/', handleFeeLevels);
  app.get('/v2/feelevels/', handleFeeLevels);

  app.get('/v3/fiatrates/:code/', async c => {
    const code = c.req.param('code');
    const coin = (c.req.query('coin') ?? code) as 'xec' | 'doge' | 'xpi';
    const rate = await fiatService.getRate(coin, 'usd');
    return c.json(rate);
  });

  // Same-origin Cashtab icon proxy (Brave blocks third-party icons.etokens.cash).
  app.get('/v1/token-icons/:size/:tokenId{.+\\.png}', async c => {
    const size = c.req.param('size');
    const rawId = c.req.param('tokenId').replace(/\.png$/i, '');
    if (!/^(32|64|128|256|512)$/.test(size) || !/^[a-f0-9]{64}$/i.test(rawId)) {
      return c.text('Bad request', 400);
    }
    const upstream = `https://icons.etokens.cash/${size}/${rawId.toLowerCase()}.png`;
    try {
      const res = await fetch(upstream, {
        headers: { Accept: 'image/png,image/*;q=0.8,*/*;q=0.5' }
      });
      if (!res.ok) return c.text('Icon unavailable', res.status as 404);
      const bytes = await res.arrayBuffer();
      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': res.headers.get('content-type') || 'image/png',
          'Cache-Control': 'public, max-age=86400',
          'Access-Control-Allow-Origin': '*'
        }
      });
    } catch {
      return c.text('Icon unavailable', 502);
    }
  });

  const root = new Hono();
  root.route(config.basePath, app);
  root.route(config.legacyBasePath, app);
  return root;
}
