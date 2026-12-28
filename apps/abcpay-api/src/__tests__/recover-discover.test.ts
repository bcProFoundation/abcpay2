import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createCredentials,
  createCredentialsFromLotusSeed,
  seedIdForCredentials,
  signDiscoverCandidateProof,
  signMessage,
  singleSigRestoreCandidatesForMnemonic
} from '@bcpros/abcpay-wallet-core';

interface MockWalletRow {
  walletId: string;
  name: string;
  m: number;
  n: number;
  coin: string;
  chain: string;
  network: string;
  addressType: string;
  coinType: number | null;
  status: string;
  pubKey: string;
  publicKeyRing: Array<{ xPubKey: string; requestPubKey: string }>;
  singleAddress: boolean;
  nativeCashAddr: boolean;
  usePurpose48: boolean;
  addressIndex: number;
  changeAddressIndex: number;
  createdAt: Date;
  updatedAt: Date;
}

interface MockCopayerRow {
  copayerId: string;
  walletId: string;
  name: string;
  xPubKey: string;
  requestPubKey: string;
  signature?: string;
}

interface MockAddressRow {
  walletId: string;
  address: string;
  path: string;
  publicKeys: string[];
  coin: string;
  network: string;
  type: string;
  isChange: boolean;
}

const mockState = vi.hoisted(() => ({
  wallets: new Map<string, MockWalletRow>(),
  copayers: new Map<string, MockCopayerRow>(),
  lookups: new Map<string, { copayerId: string; walletId: string }>(),
  addresses: [] as MockAddressRow[]
}));

// Lightweight query evaluator over Drizzle AST expressions used by WalletService.
function extractValues(expr: unknown): { col?: string; op?: 'eq' | 'in'; values: unknown[] } {
  if (!expr || typeof expr !== 'object') return { values: [] };
  if (Array.isArray(expr)) {
    const out: { col?: string; op?: 'eq' | 'in'; values: unknown[] } = { values: [] };
    for (const item of expr) {
      const nested = extractValues(item);
      if (!out.col && nested.col) out.col = nested.col;
      if (!out.op && nested.op) out.op = nested.op;
      out.values.push(...nested.values);
    }
    return out;
  }
  const obj = expr as Record<string, unknown>;
  if ('value' in obj && obj.encoder) {
    return { values: Array.isArray(obj.value) ? [...obj.value] : [obj.value] };
  }
  const chunks = obj.queryChunks;
  if (!Array.isArray(chunks)) return { values: [] };

  let col: string | undefined;
  let op: 'eq' | 'in' | undefined;
  const values: unknown[] = [];

  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== 'object') continue;
    if (Array.isArray(chunk)) {
      const nested = extractValues(chunk);
      if (!col && nested.col) col = nested.col;
      if (!op && nested.op) op = nested.op;
      values.push(...nested.values);
      continue;
    }
    const c = chunk as Record<string, unknown>;
    if (typeof c.name === 'string' && c.table) {
      col = c.name;
    } else if (Array.isArray(c.value)) {
      const str = c.value.join('');
      if (str.includes(' in ')) op = 'in';
      else if (str.includes('=')) op = 'eq';
    } else if ('value' in c && c.encoder) {
      if (Array.isArray(c.value)) values.push(...c.value);
      else values.push(c.value);
    } else if (Array.isArray(c.queryChunks)) {
      const nested = extractValues(c);
      if (!col && nested.col) col = nested.col;
      if (!op && nested.op) op = nested.op;
      values.push(...nested.values);
    }
  }
  return { col, op, values };
}

function getTableName(table: unknown): string {
  const syms = Object.getOwnPropertySymbols(table as object);
  for (const s of syms) {
    if (s.description === 'drizzle:Name') {
      return (table as Record<symbol, string>)[s];
    }
  }
  return '';
}

function camelForCol(col: string): string {
  return col.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

function filterRows<T extends object>(rows: T[], whereExpr: unknown): T[] {
  if (!whereExpr) return rows;
  const parsed = extractValues(whereExpr);
  if (!parsed.col) return rows;
  const field = camelForCol(parsed.col) as keyof T;
  return rows.filter(r => parsed.values.includes(r[field]));
}

vi.mock('../db', () => ({
  db: {
    select: () => ({
      from: (table: unknown) => {
        const name = getTableName(table);
        const allRows = () => {
          if (name === 'wallets') return [...mockState.wallets.values()];
          if (name === 'copayers') return [...mockState.copayers.values()];
          if (name === 'copayer_lookup') return [...mockState.lookups.values()];
          if (name === 'addresses') return [...mockState.addresses];
          return [];
        };
        return {
          where: (expr: unknown) => {
            const matched = filterRows(allRows(), expr);
            const promise = Promise.resolve(matched) as Promise<typeof matched> & {
              limit: (n: number) => Promise<typeof matched>;
            };
            promise.limit = async (n: number) => matched.slice(0, n);
            return promise;
          }
        };
      }
    }),
    insert: (table: unknown) => {
      const name = getTableName(table);
      return {
        values: (vals: unknown) => {
          const items = Array.isArray(vals) ? vals : [vals];
          if (name === 'wallets') {
            for (const row of items as MockWalletRow[]) {
              mockState.wallets.set(row.walletId, {
                ...row,
                createdAt: new Date(),
                updatedAt: new Date()
              });
            }
          } else if (name === 'copayers') {
            for (const row of items as MockCopayerRow[]) {
              if (mockState.copayers.has(row.copayerId)) {
                throw new Error('duplicate copayer');
              }
              mockState.copayers.set(row.copayerId, row);
            }
          } else if (name === 'copayer_lookup') {
            for (const row of items as Array<{ copayerId: string; walletId: string }>) {
              mockState.lookups.set(row.copayerId, row);
            }
          } else if (name === 'addresses') {
            mockState.addresses.push(...(items as MockAddressRow[]));
          }
          const promise = Promise.resolve(items) as Promise<typeof items> & {
            returning: () => Promise<typeof items>;
          };
          promise.returning = async () => items;
          return Object.assign(promise, { onConflictDoNothing: () => promise });
        }
      };
    },
    update: (table: unknown) => {
      const name = getTableName(table);
      return {
        set: (patch: Record<string, unknown>) => ({
          where: async (expr: unknown) => {
            if (name === 'wallets') {
              const matched = filterRows([...mockState.wallets.values()], expr);
              for (const row of matched) {
                Object.assign(row, patch);
              }
            }
            return [];
          }
        })
      };
    },
    delete: (table: unknown) => {
      const name = getTableName(table);
      return {
        where: async (expr: unknown) => {
          if (name === 'wallets') {
            for (const row of filterRows([...mockState.wallets.values()], expr)) {
              mockState.wallets.delete(row.walletId);
            }
          }
          return [];
        }
      };
    }
  }
}));

vi.mock('../services/chain-watcher.service', () => ({
  chainWatcher: {
    watchWallet: vi.fn(async () => ({ watched: 0, chain: 'XEC' })),
    unwatchWallet: vi.fn(async () => undefined),
    addAddress: vi.fn(async () => true)
  }
}));

import { createApp } from '../routes';
import { walletService } from '../services/wallet.service';

const CASHTAB_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

function buildDiscoverCandidates(mnemonic: string, name = 'Cashtab') {
  return singleSigRestoreCandidatesForMnemonic(mnemonic).map(c => ({
    coin: c.coin,
    coinType: c.coinType!,
    xPubKey: c.xPubKey,
    requestPubKey: c.requestPubKey,
    walletPubKey: c.walletPubKey,
    name,
    copayerName: name,
    copayerSignature: signMessage([name, c.xPubKey, c.requestPubKey].join('|'), c.walletPrivKey),
    ownershipProof: signDiscoverCandidateProof(c)
  }));
}

describe('POST /v1/wallets/recover/ with on-chain Cashtab & supported-path discovery', () => {
  beforeEach(() => {
    mockState.wallets.clear();
    mockState.copayers.clear();
    mockState.lookups.clear();
    mockState.addresses.length = 0;
  });

  afterEach(() => {
    walletService.setOnChainScanner(undefined);
  });

  it('imports a Cashtab seed not in AbcPay DB when m/44\'/1899\'/0\' has on-chain activity', async () => {
    const app = createApp();
    const candidates = buildDiscoverCandidates(CASHTAB_MNEMONIC, 'My Cashtab');
    const cashtabXpub = candidates.find(c => c.coin === 'xec' && c.coinType === 1899)!.xPubKey;

    walletService.setOnChainScanner(async ({ xPubKey }) => {
      if (xPubKey === cashtabXpub) {
        return {
          hasActivity: true,
          receiveAddressIndex: 3,
          changeAddressIndex: 2,
          highestUsedReceive: 2,
          highestUsedChange: 1
        };
      }
      return {
        hasActivity: false,
        receiveAddressIndex: 0,
        changeAddressIndex: 0,
        highestUsedReceive: -1,
        highestUsedChange: -1
      };
    });

    const singleSigs = singleSigRestoreCandidatesForMnemonic(CASHTAB_MNEMONIC);
    const res = await app.request('/cws/api/v1/wallets/recover/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        copayerIds: singleSigs.map(c => c.copayerId),
        xPubKeys: singleSigs.map(c => c.xPubKey),
        requestPubKeys: [seedIdForCredentials(singleSigs[0])],
        discoverCandidates: candidates
      })
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.wallets).toHaveLength(1);
    expect(json.wallets[0]).toMatchObject({
      coin: 'xec',
      coinType: 1899,
      m: 1,
      n: 1,
      status: 'complete',
      discoveredOnChain: true
    });

    // Materialized 3 receive (m/0/0..2) + 2 change (m/1/0..1) = 5 addresses
    const importedWalletId = json.wallets[0].id;
    const savedAddrs = mockState.addresses.filter(a => a.walletId === importedWalletId);
    expect(savedAddrs).toHaveLength(5);
    expect(savedAddrs.map(a => a.path)).toEqual(['m/0/0', 'm/0/1', 'm/0/2', 'm/1/0', 'm/1/1']);
  });

  it('imports default Cashtab (XEC 1899) and DOGE (3) accounts for a brand-new empty seed', async () => {
    const app = createApp();
    const candidates = buildDiscoverCandidates(CASHTAB_MNEMONIC, 'Fresh Cashtab');

    walletService.setOnChainScanner(async () => ({
      hasActivity: false,
      receiveAddressIndex: 0,
      changeAddressIndex: 0,
      highestUsedReceive: -1,
      highestUsedChange: -1
    }));

    const res = await app.request('/cws/api/v1/wallets/recover/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ discoverCandidates: candidates })
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.wallets.map((w: { coin: string; coinType: number }) => `${w.coin}:${w.coinType}`)).toEqual([
      'xec:1899',
      'doge:3'
    ]);
  });

  it('discovers a Lotus v2 Recovery Code account and ignores legacy Lotus on mnemonic seeds', async () => {
    const app = createApp();
    walletService.setOnChainScanner(async () => ({
      hasActivity: false,
      receiveAddressIndex: 0,
      changeAddressIndex: 0,
      highestUsedReceive: -1,
      highestUsedChange: -1
    }));

    const lotus = createCredentialsFromLotusSeed(new Uint8Array(32).fill(7));
    const lotusRes = await app.request('/cws/api/v1/wallets/recover/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        copayerIds: [lotus.copayerId],
        xPubKeys: [lotus.xPubKey],
        requestPubKeys: [seedIdForCredentials(lotus)],
        discoverCandidates: [
          {
            coin: 'xpi',
            coinType: 10605,
            xPubKey: lotus.xPubKey,
            requestPubKey: lotus.requestPubKey,
            walletPubKey: lotus.walletPubKey,
            name: 'Lotus',
            copayerName: 'Lotus',
            copayerSignature: signMessage(
              ['Lotus', lotus.xPubKey, lotus.requestPubKey].join('|'),
              lotus.walletPrivKey
            ),
            ownershipProof: signDiscoverCandidateProof(lotus)
          }
        ],
        includeEmptyPaths: true
      })
    });
    expect(lotusRes.status).toBe(200);
    const lotusJson = await lotusRes.json();
    expect(lotusJson.wallets).toHaveLength(1);
    expect(lotusJson.wallets[0]).toMatchObject({ coin: 'xpi', coinType: 10605 });

    const candidates = buildDiscoverCandidates(CASHTAB_MNEMONIC, 'Legacy');
    const requestPubKey = candidates[0]!.requestPubKey;
    const stored = mockState.wallets.get(lotusJson.wallets[0].id)!;
    mockState.wallets.set('legacy-xpi', { ...stored, walletId: 'legacy-xpi' });
    mockState.copayers.set('legacy-xpi-copayer', {
      copayerId: 'legacy-xpi-copayer',
      walletId: 'legacy-xpi',
      name: 'Legacy',
      xPubKey: lotus.xPubKey,
      requestPubKey
    });
    mockState.lookups.set('legacy-xpi-copayer', {
      copayerId: 'legacy-xpi-copayer',
      walletId: 'legacy-xpi'
    });

    const res = await app.request('/cws/api/v1/wallets/recover/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestPubKeys: [requestPubKey], discoverCandidates: candidates })
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.wallets.map((w: { coin: string; coinType: number }) => `${w.coin}:${w.coinType}`)).toEqual([
      'xec:1899',
      'doge:3'
    ]);
  });

  it('recovers existing DB paths AND discovers missing active supported paths + forward-scans existing DB wallets', async () => {
    const app = createApp();
    const nativeXec = createCredentials({
      coin: 'xec',
      mnemonic: CASHTAB_MNEMONIC,
      isMultisig: false,
      coinType: 899
    });

    // Seed DB with ONLY XEC m/44'/899'/0' (addressIndex = 1)
    mockState.wallets.set('existing-899', {
      walletId: 'existing-899',
      name: 'Old AbcPay XEC',
      m: 1,
      n: 1,
      coin: 'xec',
      chain: 'XEC',
      network: 'livenet',
      addressType: 'P2PKH',
      coinType: 899,
      status: 'complete',
      pubKey: nativeXec.walletPubKey,
      publicKeyRing: [{ xPubKey: nativeXec.xPubKey, requestPubKey: nativeXec.requestPubKey }],
      singleAddress: false,
      nativeCashAddr: true,
      usePurpose48: false,
      addressIndex: 1,
      changeAddressIndex: 0,
      createdAt: new Date(),
      updatedAt: new Date()
    });
    mockState.copayers.set(nativeXec.copayerId, {
      copayerId: nativeXec.copayerId,
      walletId: 'existing-899',
      name: 'Old AbcPay XEC',
      xPubKey: nativeXec.xPubKey,
      requestPubKey: nativeXec.requestPubKey
    });
    mockState.lookups.set(nativeXec.copayerId, {
      copayerId: nativeXec.copayerId,
      walletId: 'existing-899'
    });

    const candidates = buildDiscoverCandidates(CASHTAB_MNEMONIC, 'Restored');
    const cashtabXpub = candidates.find(c => c.coin === 'xec' && c.coinType === 1899)!.xPubKey;
    const dogeXpub = candidates.find(c => c.coin === 'doge' && c.coinType === 3)!.xPubKey;

    walletService.setOnChainScanner(async ({ xPubKey, startReceiveIndex }) => {
      if (xPubKey === nativeXec.xPubKey && startReceiveIndex === 1) {
        // Forward-scan finds a new address used externally on the existing DB wallet!
        return {
          hasActivity: true,
          receiveAddressIndex: 3,
          changeAddressIndex: 1,
          highestUsedReceive: 2,
          highestUsedChange: 0
        };
      }
      if (xPubKey === cashtabXpub || xPubKey === dogeXpub) {
        return {
          hasActivity: true,
          receiveAddressIndex: 1,
          changeAddressIndex: 0,
          highestUsedReceive: 0,
          highestUsedChange: -1
        };
      }
      return {
        hasActivity: false,
        receiveAddressIndex: 0,
        changeAddressIndex: 0,
        highestUsedReceive: -1,
        highestUsedChange: -1
      };
    });

    const res = await app.request('/cws/api/v1/wallets/recover/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestPubKeys: [seedIdForCredentials(nativeXec)],
        discoverCandidates: candidates
      })
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    const paths = json.wallets
      .map((w: { coin: string; coinType: number }) => `${w.coin}:${w.coinType}`)
      .sort();
    expect(paths).toEqual(['doge:3', 'xec:1899', 'xec:899']);

    // Existing DB wallet had its counters advanced by forward scan!
    expect(mockState.wallets.get('existing-899')?.addressIndex).toBe(3);
    expect(mockState.wallets.get('existing-899')?.changeAddressIndex).toBe(1);
  });

  it('imports all 4 supported single-sig paths when includeEmptyPaths is true', async () => {
    const app = createApp();
    const candidates = buildDiscoverCandidates(CASHTAB_MNEMONIC, 'All Paths');

    walletService.setOnChainScanner(async () => ({
      hasActivity: false,
      receiveAddressIndex: 0,
      changeAddressIndex: 0,
      highestUsedReceive: -1,
      highestUsedChange: -1
    }));

    const res = await app.request('/cws/api/v1/wallets/recover/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        discoverCandidates: candidates,
        includeEmptyPaths: true
      })
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    const paths = json.wallets
      .map((w: { coin: string; coinType: number }) => `${w.coin}:${w.coinType}`)
      .sort();
    expect(paths).toEqual(['doge:3', 'xec:145', 'xec:1899', 'xec:899']);
  });

  it('rejects unsupported single-sig coinType with 400', async () => {
    const app = createApp();
    const [first] = buildDiscoverCandidates(CASHTAB_MNEMONIC);
    const res = await app.request('/cws/api/v1/wallets/recover/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        discoverCandidates: [{ ...first, coin: 'xec', coinType: 0 }]
      })
    });
    expect(res.status).toBe(400);
  });

  it('rejects forged ownershipProof (xpub-squatting attempt) with 400', async () => {
    const app = createApp();
    const [first] = buildDiscoverCandidates(CASHTAB_MNEMONIC);
    const attacker = createCredentials({
      coin: 'xec',
      mnemonic:
        'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong',
      isMultisig: false,
      coinType: 1899
    });
    const res = await app.request('/cws/api/v1/wallets/recover/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        discoverCandidates: [
          {
            ...first,
            // Attacker substitutes their own requestPubKey without holding victim's xPrivKey
            requestPubKey: attacker.requestPubKey
          }
        ]
      })
    });
    expect(res.status).toBe(400);
  });
});
