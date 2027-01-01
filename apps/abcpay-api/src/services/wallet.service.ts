import { randomBytes } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import type { CreateWalletRequest, JoinWalletRequest, SupportedCoin, TxHistoryItem } from '@bcpros/abcpay-models';
import { defaultWalletCoinType, isMnemonicCoin, isSupportedCoin } from '@bcpros/abcpay-models';
import {
  chainFromCoin,
  copayerIdFromXpub,
  deriveWalletAddress,
  getBalancesForAddress,
  getTokenMetadata,
  getWalletTxHistory,
  getUtxosForAddress,
  isSupportedSingleSigPath,
  relativePath,
  decodeLotusWalletAddress,
  lotusPaymentCodePath,
  validateAddress,
  xecPaymentCodePath,
  xecPaymentCodePublicKeyMatchesAddress,
  scanSingleSigAccountOnChain,
  verifyDiscoverCandidateProof,
  type OnChainAccountScanResult,
  type TokenBalance
} from '@bcpros/abcpay-wallet-core';
import { db } from '../db';
import { addresses, copayerLookup, copayers, wallets } from '../db/schema';
import { config } from '../config';
import { formatWalletId } from '../lib/wallet-id';
import { addressMatchesDerivation } from '../lib/address-validation';
import { notificationService } from './notification.service';

/** Keep the first stored row for each address so a duplicate row is never counted twice. */
export function uniqueAddressRows<T extends { address: string }>(rows: readonly T[]): T[] {
  const seen = new Set<string>();
  return rows.filter(row => {
    if (seen.has(row.address)) return false;
    seen.add(row.address);
    return true;
  });
}

function generateWalletId(): string {
  const hex = randomBytes(16).toString('hex');
  return formatWalletId(hex);
}

function chronikCfg() {
  return {
    xecUrls: config.chronik.xecUrls,
    dogeUrls: config.chronik.dogeUrls,
    xpiUrls: config.chronik.xpiUrls
  };
}

export interface DiscoverWalletCandidate {
  coin: SupportedCoin;
  coinType: number;
  xPubKey: string;
  requestPubKey: string;
  walletPubKey: string;
  name?: string;
  copayerName?: string;
  copayerSignature?: string;
  ownershipProof: string;
}

export type OnChainScannerFn = (opts: {
  coin: SupportedCoin;
  xPubKey: string;
  startReceiveIndex?: number;
  startChangeIndex?: number;
  receiveGapLimit?: number;
  changeGapLimit?: number;
  unusedChangeGapLimit?: number;
}) => Promise<OnChainAccountScanResult>;

export class WalletService {
  private onChainScanner: OnChainScannerFn = opts =>
    scanSingleSigAccountOnChain({
      ...opts,
      config: chronikCfg()
    });

  /** Override on-chain scanner in tests for deterministic discovery assertions. */
  setOnChainScanner(scanner?: OnChainScannerFn) {
    this.onChainScanner =
      scanner ??
      (opts =>
        scanSingleSigAccountOnChain({
          ...opts,
          config: chronikCfg()
        }));
  }
  async createWallet(req: CreateWalletRequest) {
    if (!isSupportedCoin(req.coin)) {
      throw new Error('Unsupported coin');
    }
    if (req.n < 1 || req.m < 1 || req.m > req.n) {
      throw new Error('Invalid m-of-n configuration');
    }
    if (req.coin === 'xpi' && (req.n !== 1 || req.m !== 1)) {
      throw new Error('Lotus v2 wallets are single-sig only');
    }

    const walletId = generateWalletId();
    const chain = req.chain ?? chainFromCoin(req.coin);
    const coinType = req.coinType ?? defaultWalletCoinType(req.coin, req.n > 1);

    const [wallet] = await db
      .insert(wallets)
      .values({
        walletId,
        name: req.name,
        m: req.m,
        n: req.n,
        coin: req.coin,
        chain,
        network: req.network,
        addressType: req.n > 1 ? 'P2SH' : 'P2PKH',
        coinType,
        status: 'pending',
        pubKey: req.pubKey,
        publicKeyRing: [],
        singleAddress: req.singleAddress ?? false,
        nativeCashAddr: req.nativeCashAddr ?? true,
        usePurpose48: req.usePurpose48 ?? req.n > 1
      })
      .returning();

    return { walletId: wallet.walletId, wallet: this.toWalletResponse(wallet, []) };
  }

  async joinWallet(walletId: string, req: JoinWalletRequest) {
    const [wallet] = await db.select().from(wallets).where(eq(wallets.walletId, walletId)).limit(1);

    if (!wallet) throw new Error('Wallet not found');
    if (wallet.coin !== req.coin) throw new Error('Coin mismatch');

    const existingCopayers = await db.select().from(copayers).where(eq(copayers.walletId, walletId));

    const copayerId = copayerIdFromXpub(wallet.coin as SupportedCoin, req.xPubKey);
    const [existing] = await db.select().from(copayers).where(eq(copayers.copayerId, copayerId)).limit(1);

    if (req.dryRun) {
      return {
        dryRun: true,
        copayerExists: existingCopayers.some(c => c.xPubKey === req.xPubKey) || Boolean(existing)
      };
    }

    if (existingCopayers.length >= wallet.n) {
      throw new Error('Wallet is full');
    }
    if (existingCopayers.some(c => c.xPubKey === req.xPubKey)) {
      throw new Error('Copayer already joined');
    }
    if (existing) throw new Error('Copayer already joined');

    await db.insert(copayers).values({
      copayerId,
      walletId,
      name: req.name,
      xPubKey: req.xPubKey,
      requestPubKey: req.requestPubKey,
      signature: req.copayerSignature,
      customData: req.customData
    });

    await db.insert(copayerLookup).values({ copayerId, walletId });

    const updatedCopayers = await db.select().from(copayers).where(eq(copayers.walletId, walletId));

    const publicKeyRing = updatedCopayers.map(c => ({
      xPubKey: c.xPubKey,
      requestPubKey: c.requestPubKey
    }));
    const status = updatedCopayers.length >= wallet.n ? 'complete' : 'pending';

    await db
      .update(wallets)
      .set({ publicKeyRing, status, updatedAt: new Date() })
      .where(eq(wallets.walletId, walletId));

    const [updated] = await db.select().from(wallets).where(eq(wallets.walletId, walletId)).limit(1);

    if (status === 'complete') {
      await this.createAddress(walletId, false);
    }

    notificationService.publish({
      type: 'wallet.joined',
      walletId,
      copayerId,
      copayerName: req.name
    });
    if (status === 'complete') {
      notificationService.publish({
        type: 'wallet.complete',
        walletId,
        status: 'complete'
      });
    }

    return { wallet: this.toWalletResponse(updated, updatedCopayers) };
  }

  async getJoinInfo(walletId: string) {
    const [wallet] = await db.select().from(wallets).where(eq(wallets.walletId, walletId)).limit(1);
    if (!wallet) return null;
    const walletCopayers = await db.select().from(copayers).where(eq(copayers.walletId, walletId));
    return {
      id: wallet.walletId,
      name: wallet.name,
      coin: wallet.coin,
      coinType: wallet.coinType ?? defaultWalletCoinType(wallet.coin as SupportedCoin, wallet.n > 1),
      m: wallet.m,
      n: wallet.n,
      status: wallet.status,
      copayerCount: walletCopayers.length
    };
  }

  async getWallet(walletId: string) {
    const [wallet] = await db.select().from(wallets).where(eq(wallets.walletId, walletId)).limit(1);
    if (!wallet) return null;
    const walletCopayers = await db.select().from(copayers).where(eq(copayers.walletId, walletId));
    return this.toWalletResponse(wallet, walletCopayers);
  }

  async getWalletStatus(walletId: string) {
    const wallet = await this.getWallet(walletId);
    if (!wallet) return null;

    return {
      wallet,
      serverMessage: { title: '', body: '' },
      serverMessages: [],
      pendingTxps: [],
      preferences: {},
      walletId
    };
  }

  async getCopayer(copayerId: string) {
    const [row] = await db.select().from(copayers).where(eq(copayers.copayerId, copayerId)).limit(1);
    return row ?? null;
  }

  /** Resolve wallet(s) for a copayer using the migrated v1/v2 lookup table. */
  async findWalletsByCopayerId(copayerId: string) {
    const lookups = await db
      .select()
      .from(copayerLookup)
      .where(eq(copayerLookup.copayerId, copayerId));

    const results = [];
    for (const lookup of lookups) {
      const info = await this.getJoinInfo(lookup.walletId);
      if (info) {
        results.push({ ...info, copayerId: lookup.copayerId });
      }
    }

    // Fallback: copayer row present but lookup row missing (partial migrations)
    if (results.length === 0) {
      const copayer = await this.getCopayer(copayerId);
      if (copayer) {
        const info = await this.getJoinInfo(copayer.walletId);
        if (info) results.push({ ...info, copayerId });
      }
    }

    return results;
  }

  async findWalletsByCopayerIds(copayerIds: string[]) {
    const unique = [...new Set(copayerIds.filter(Boolean))];
    const byWallet = new Map<string, Awaited<ReturnType<WalletService['findWalletsByCopayerId']>>[number]>();
    for (const id of unique) {
      for (const wallet of await this.findWalletsByCopayerId(id)) {
        byWallet.set(wallet.id, wallet);
      }
    }
    return [...byWallet.values()];
  }

  /** Prefer xpub match — works even if a client used an older copayerId hash. */
  async findWalletsByXPubKeys(xPubKeys: string[]) {
    const unique = [...new Set(xPubKeys.filter(Boolean))];
    if (unique.length === 0) return [];

    const rows = await db.select().from(copayers).where(inArray(copayers.xPubKey, unique));
    const byWallet = new Map<string, Awaited<ReturnType<WalletService['findWalletsByCopayerId']>>[number]>();
    for (const row of rows) {
      const info = await this.getJoinInfo(row.walletId);
      if (info) byWallet.set(info.id, { ...info, copayerId: row.copayerId });
    }
    return [...byWallet.values()];
  }

  /**
   * Resolve every Account under a Wallet (seed) by its seed id.
   * The seed id is the requestPubKey (m/1'/0), shared by all derivation
   * Accounts of one seed — so a Wallet ID now points to the seed and
   * recovers all of its Accounts, present and future variants alike.
   */
  async findWalletsByRequestPubKeys(requestPubKeys: string[]) {
    const unique = [...new Set(requestPubKeys.filter(Boolean))];
    if (unique.length === 0) return [];

    const rows = await db.select().from(copayers).where(inArray(copayers.requestPubKey, unique));
    const byWallet = new Map<string, Awaited<ReturnType<WalletService['findWalletsByCopayerId']>>[number]>();
    for (const row of rows) {
      const info = await this.getJoinInfo(row.walletId);
      if (info) byWallet.set(info.id, { ...info, copayerId: row.copayerId });
    }
    return [...byWallet.values()];
  }

  async recoverWallets(opts: {
    copayerIds?: string[];
    xPubKeys?: string[];
    requestPubKeys?: string[];
    discoverCandidates?: DiscoverWalletCandidate[];
    includeEmptyPaths?: boolean;
  }) {
    type RecoveredWalletInfo = Awaited<ReturnType<WalletService['findWalletsByCopayerId']>>[number] & {
      discoveredOnChain?: boolean;
      importedEmpty?: boolean;
    };

    const byWallet = new Map<string, RecoveredWalletInfo>();
    for (const wallet of await this.findWalletsByCopayerIds(opts.copayerIds ?? [])) {
      byWallet.set(wallet.id, wallet);
    }
    for (const wallet of await this.findWalletsByXPubKeys(opts.xPubKeys ?? [])) {
      byWallet.set(wallet.id, wallet);
    }
    for (const wallet of await this.findWalletsByRequestPubKeys(opts.requestPubKeys ?? [])) {
      byWallet.set(wallet.id, wallet);
    }

    const rawCandidates = opts.discoverCandidates ?? [];
    if (rawCandidates.length === 0) {
      return [...byWallet.values()];
    }

    // Deduplicate and validate candidates against supported single-sig BIP44 paths.
    const seenCandidateIds = new Set<string>();
    const candidates: Array<DiscoverWalletCandidate & { copayerId: string }> = [];
    for (const candidate of rawCandidates) {
      if (!isSupportedCoin(candidate.coin)) {
        throw new Error(`Unsupported coin: ${candidate.coin}`);
      }
      if (!isSupportedSingleSigPath(candidate.coin, candidate.coinType)) {
        throw new Error(
          `Unsupported single-sig path for ${candidate.coin}: coinType ${candidate.coinType}`
        );
      }
      // Validate xPubKey can derive m/0/0 and verify proof-of-possession before scanning or inserting.
      deriveWalletAddress({
        coin: candidate.coin,
        network: 'livenet',
        xPubKeys: [candidate.xPubKey],
        m: 1,
        n: 1,
        path: relativePath(false, 0)
      });
      if (!verifyDiscoverCandidateProof(candidate)) {
        throw new Error(`Invalid ownership proof for ${candidate.coin} coinType ${candidate.coinType}`);
      }
      const copayerId = copayerIdFromXpub(candidate.coin, candidate.xPubKey);
      if (seenCandidateIds.has(copayerId)) continue;
      seenCandidateIds.add(copayerId);
      candidates.push({ ...candidate, copayerId });
    }

    // Mnemonic seeds never hold Lotus v2, so ignore any legacy Lotus account on them.
    if (candidates.every(c => isMnemonicCoin(c.coin))) {
      for (const [id, wallet] of byWallet) {
        if (!isMnemonicCoin(wallet.coin)) byWallet.delete(id);
      }
    }

    const existingSingleSigByCopayer = new Map<string, RecoveredWalletInfo>();
    for (const w of byWallet.values()) {
      if (w.n === 1) {
        existingSingleSigByCopayer.set(w.copayerId, w);
      }
    }

    // Also check DB directly for candidate xpubs/copayerIds so we never duplicate an existing wallet.
    const candidateXpubs = candidates.map(c => c.xPubKey);
    const existingCopayerRows =
      candidateXpubs.length > 0
        ? await db.select().from(copayers).where(inArray(copayers.xPubKey, candidateXpubs))
        : [];
    const existingXpubSet = new Set(existingCopayerRows.map(r => r.xPubKey));
    for (const row of existingCopayerRows) {
      if (!byWallet.has(row.walletId)) {
        const info = await this.getJoinInfo(row.walletId);
        if (info) {
          const entry: RecoveredWalletInfo = { ...info, copayerId: row.copayerId };
          byWallet.set(info.id, entry);
          if (info.n === 1) {
            existingSingleSigByCopayer.set(row.copayerId, entry);
          }
        }
      }
    }

    // 1. Forward-scan existing DB single-sig wallets for addresses used in external wallets (e.g. Cashtab).
    const existingCandidates = candidates.filter(c => existingSingleSigByCopayer.has(c.copayerId));
    await Promise.all(
      existingCandidates.map(async candidate => {
        const existingInfo = existingSingleSigByCopayer.get(candidate.copayerId);
        if (!existingInfo) return;
        const [walletRow] = await db
          .select()
          .from(wallets)
          .where(eq(wallets.walletId, existingInfo.id))
          .limit(1);
        if (!walletRow || walletRow.n !== 1) return;

        const scan = await this.onChainScanner({
          coin: candidate.coin,
          xPubKey: candidate.xPubKey,
          startReceiveIndex: Math.max(0, walletRow.addressIndex ?? 0),
          startChangeIndex: Math.max(0, walletRow.changeAddressIndex ?? 0),
          receiveGapLimit: 10,
          changeGapLimit: 5,
          unusedChangeGapLimit: 3
        }).catch(() => null);

        if (!scan || !scan.hasActivity) return;

        const nextReceive = Math.max(walletRow.addressIndex ?? 0, scan.receiveAddressIndex);
        const nextChange = Math.max(walletRow.changeAddressIndex ?? 0, scan.changeAddressIndex);
        if (
          nextReceive > (walletRow.addressIndex ?? 0) ||
          nextChange > (walletRow.changeAddressIndex ?? 0)
        ) {
          await db
            .update(wallets)
            .set({
              addressIndex: nextReceive,
              changeAddressIndex: nextChange,
              updatedAt: new Date()
            })
            .where(eq(wallets.walletId, walletRow.walletId));
          await this.ensureHistoricalAddresses(walletRow.walletId);
        }
      })
    );

    // 2. Scan all supported single-sig paths missing from the DB on-chain via Chronik.
    const missingCandidates = candidates.filter(
      c => !existingSingleSigByCopayer.has(c.copayerId) && !existingXpubSet.has(c.xPubKey)
    );

    const scannedMissing = await Promise.all(
      missingCandidates.map(async candidate => {
        const scan = await this.onChainScanner({
          coin: candidate.coin,
          xPubKey: candidate.xPubKey,
          startReceiveIndex: 0,
          startChangeIndex: 0,
          receiveGapLimit: 20,
          changeGapLimit: 10,
          unusedChangeGapLimit: 5
        }).catch(
          (): OnChainAccountScanResult => ({
            hasActivity: false,
            receiveAddressIndex: 0,
            changeAddressIndex: 0,
            highestUsedReceive: -1,
            highestUsedChange: -1
          })
        );
        return { candidate, scan };
      })
    );

    const activeMissing = scannedMissing.filter(item => item.scan.hasActivity);
    const toImport: Array<{
      candidate: DiscoverWalletCandidate & { copayerId: string };
      scan: OnChainAccountScanResult;
      importedEmpty: boolean;
    }> = [];

    for (const item of activeMissing) {
      toImport.push({ ...item, importedEmpty: false });
    }

    if (opts.includeEmptyPaths) {
      for (const item of scannedMissing) {
        if (!item.scan.hasActivity) {
          toImport.push({ ...item, importedEmpty: true });
        }
      }
    } else if (byWallet.size === 0 && activeMissing.length === 0) {
      // Brand-new or empty external seed (e.g. fresh Cashtab seed not in DB and with 0 txs):
      // import default single-sig path per coin (XEC m/44'/1899'/0' & DOGE m/44'/3'/0').
      const defaultItems = scannedMissing.filter(
        item => item.candidate.coinType === defaultWalletCoinType(item.candidate.coin, false)
      );
      const fallbackItems = defaultItems.length > 0 ? defaultItems : scannedMissing.slice(0, 1);
      for (const item of fallbackItems) {
        toImport.push({ ...item, importedEmpty: true });
      }
    }

    for (const { candidate, scan, importedEmpty } of toImport) {
      const imported = await this.importDiscoveredSingleSigWallet(candidate, scan);
      if (imported) {
        byWallet.set(imported.id, {
          ...imported,
          discoveredOnChain: scan.hasActivity,
          importedEmpty
        });
      }
    }

    return [...byWallet.values()];
  }

  private async importDiscoveredSingleSigWallet(
    candidate: DiscoverWalletCandidate & { copayerId: string },
    scan: OnChainAccountScanResult
  ) {
    // Idempotency guard against concurrent imports of the same copayerId.
    const existingCopayer = await this.getCopayer(candidate.copayerId);
    if (existingCopayer) {
      const info = await this.getJoinInfo(existingCopayer.walletId);
      return info ? { ...info, copayerId: existingCopayer.copayerId } : null;
    }

    const walletId = generateWalletId();
    const chain = chainFromCoin(candidate.coin);
    const walletName =
      candidate.name?.trim() ||
      `${candidate.coin.toUpperCase()} m/44'/${candidate.coinType}'/0'`;
    const copayerName = candidate.copayerName?.trim() || walletName;
    const addressIndex = Math.max(1, scan.receiveAddressIndex);
    const changeAddressIndex = Math.max(0, scan.changeAddressIndex);

    await db.insert(wallets).values({
      walletId,
      name: walletName,
      m: 1,
      n: 1,
      coin: candidate.coin,
      chain,
      network: 'livenet',
      addressType: 'P2PKH',
      coinType: candidate.coinType,
      status: 'complete',
      pubKey: candidate.walletPubKey,
      publicKeyRing: [{ xPubKey: candidate.xPubKey, requestPubKey: candidate.requestPubKey }],
      singleAddress: false,
      nativeCashAddr: true,
      usePurpose48: false,
      addressIndex,
      changeAddressIndex
    });

    try {
      await db.insert(copayers).values({
        copayerId: candidate.copayerId,
        walletId,
        name: copayerName,
        xPubKey: candidate.xPubKey,
        requestPubKey: candidate.requestPubKey,
        signature: candidate.copayerSignature
      });
      await db.insert(copayerLookup).values({
        copayerId: candidate.copayerId,
        walletId
      });
    } catch {
      // Concurrent insert won the race — clean up orphaned wallet row and return the winner.
      await db.delete(wallets).where(eq(wallets.walletId, walletId)).catch(() => {});
      const winner = await this.getCopayer(candidate.copayerId);
      if (winner) {
        const info = await this.getJoinInfo(winner.walletId);
        return info ? { ...info, copayerId: winner.copayerId } : null;
      }
      throw new Error('Failed to import discovered wallet');
    }

    await this.ensureHistoricalAddresses(walletId);
    const info = await this.getJoinInfo(walletId);
    return info ? { ...info, copayerId: candidate.copayerId } : null;
  }

  async createAddress(walletId: string, isChange: boolean) {
    const [wallet] = await db.select().from(wallets).where(eq(wallets.walletId, walletId)).limit(1);
    if (!wallet) throw new Error('Wallet not found');
    if (wallet.status !== 'complete') throw new Error('Wallet is not complete');

    const walletCopayers = await db.select().from(copayers).where(eq(copayers.walletId, walletId));
    const existing = (
      await db
        .select()
        .from(addresses)
        .where(and(eq(addresses.walletId, walletId), eq(addresses.isChange, isChange)))
    ).filter(row => !row.path.startsWith('payment-code/'));

    const storedCounter = isChange ? (wallet.changeAddressIndex ?? 0) : (wallet.addressIndex ?? 0);
    const usedIndexes = new Set<number>();
    for (const row of existing) {
      const parsed = Number(row.path.split('/').pop());
      if (Number.isInteger(parsed) && parsed >= 0) usedIndexes.add(parsed);
    }

    let index = Math.max(storedCounter, existing.length);
    while (usedIndexes.has(index)) index++;

    const path = relativePath(isChange, index);
    const derived = deriveWalletAddress({
      coin: wallet.coin as SupportedCoin,
      network: wallet.network as 'livenet' | 'testnet',
      xPubKeys: walletCopayers.map(c => c.xPubKey),
      m: wallet.m,
      n: wallet.n,
      path
    });

    const addr = await this.registerAddress(
      walletId,
      derived.address,
      derived.path,
      derived.publicKeys,
      isChange,
      derived.redeemScript,
      derived.scriptPubKey,
      derived.type
    );

    const nextCounter = Math.max(index + 1, storedCounter);
    await db
      .update(wallets)
      .set({
        ...(isChange ? { changeAddressIndex: nextCounter } : { addressIndex: nextCounter }),
        updatedAt: new Date()
      })
      .where(eq(wallets.walletId, walletId));

    return addr;
  }

  async getMainAddress(walletId: string) {
    await this.ensureHistoricalAddresses(walletId);
    const existing = await db
      .select()
      .from(addresses)
      .where(and(eq(addresses.walletId, walletId), eq(addresses.isChange, false)));
    const hd = existing.find(row => !row.path.startsWith('payment-code/'));
    if (hd) return hd;
    return this.createAddress(walletId, false);
  }

  /**
   * Migrated v1 wallets store `address_index` / `change_address_index` on `wallets`
   * without pre-populating `addresses`. Materialize `0 .. counter - 1` (and at least
   * `m/0/0`) so restored wallets see their historical v1 funds and do not skip `m/0/0`.
   */
  async ensureHistoricalAddresses(walletId: string) {
    const [wallet] = await db.select().from(wallets).where(eq(wallets.walletId, walletId)).limit(1);
    if (!wallet || wallet.status !== 'complete') return;

    const existing = await db.select().from(addresses).where(eq(addresses.walletId, walletId));
    const receiveCount = Math.max(1, wallet.addressIndex ?? 0);
    const changeCount = Math.max(0, wallet.changeAddressIndex ?? 0);

    const havePaths = new Set(existing.map(a => a.path));
    const missing: Array<{ isChange: boolean; index: number; path: string }> = [];
    for (let i = 0; i < receiveCount; i++) {
      const path = relativePath(false, i);
      if (!havePaths.has(path)) missing.push({ isChange: false, index: i, path });
    }
    for (let i = 0; i < changeCount; i++) {
      const path = relativePath(true, i);
      if (!havePaths.has(path)) missing.push({ isChange: true, index: i, path });
    }
    if (missing.length === 0) return;

    const ring = (wallet.publicKeyRing as Array<{ xPubKey: string }> | null) ?? [];
    const xPubKeys =
      ring.length >= wallet.n
        ? ring.map(r => r.xPubKey)
        : (await db.select().from(copayers).where(eq(copayers.walletId, walletId))).map(
            c => c.xPubKey
          );
    if (xPubKeys.length < wallet.n) return;

    const haveAddresses = new Set(existing.map(a => a.address));
    const toInsert = [];
    for (const item of missing) {
      const derived = deriveWalletAddress({
        coin: wallet.coin as SupportedCoin,
        network: wallet.network as 'livenet' | 'testnet',
        xPubKeys,
        m: wallet.m,
        n: wallet.n,
        path: item.path
      });
      if (haveAddresses.has(derived.address)) continue;
      haveAddresses.add(derived.address);
      toInsert.push({
        walletId,
        address: derived.address,
        path: derived.path,
        publicKeys: derived.publicKeys,
        coin: wallet.coin,
        network: wallet.network,
        type: derived.type ?? wallet.addressType,
        isChange: item.isChange
      });
    }

    if (toInsert.length > 0) {
      await db.insert(addresses).values(toInsert).onConflictDoNothing();
    }
  }

  async registerAddress(
    walletId: string,
    address: string,
    path: string,
    publicKeys: string[],
    isChange: boolean,
    redeemScript?: string,
    scriptPubKey?: string,
    type?: string
  ) {
    const [wallet] = await db.select().from(wallets).where(eq(wallets.walletId, walletId)).limit(1);
    if (!wallet) throw new Error('Wallet not found');

    const walletCopayers = await db.select().from(copayers).where(eq(copayers.walletId, walletId));
    const ring = walletCopayers.map(c => c.xPubKey);
    if (ring.length > 0) {
      if (!path) throw new Error('Address path is required');
      const matches = addressMatchesDerivation({
        coin: wallet.coin as SupportedCoin,
        network: wallet.network as 'livenet' | 'testnet',
        xPubKeys: ring,
        m: wallet.m,
        n: wallet.n,
        path,
        address
      });
      if (!matches) throw new Error('Address does not match the wallet derivation');
    }

    const [existing] = await db
      .select()
      .from(addresses)
      .where(and(eq(addresses.walletId, walletId), eq(addresses.address, address)))
      .limit(1);
    if (existing) return existing;

    // A concurrent request may have stored this address first.
    await db
      .insert(addresses)
      .values({
        walletId,
        address,
        path,
        publicKeys,
        coin: wallet.coin,
        network: wallet.network,
        type: type ?? wallet.addressType,
        isChange
      })
      .onConflictDoNothing();

    const [stored] = await db
      .select()
      .from(addresses)
      .where(and(eq(addresses.walletId, walletId), eq(addresses.address, address)))
      .limit(1);
    if (!stored) throw new Error('Failed to store address');

    return { ...stored, redeemScript, scriptPubKey };
  }

  async getWalletAddresses(walletId: string) {
    await this.ensureHistoricalAddresses(walletId);
    const rows = await db.select().from(addresses).where(eq(addresses.walletId, walletId));
    return uniqueAddressRows(rows);
  }

  /** Chain watcher target: the chain plus every known address of the wallet. */
  async getWatcherTarget(walletId: string) {
    const [wallet] = await db.select().from(wallets).where(eq(wallets.walletId, walletId)).limit(1);
    if (!wallet) return null;
    await this.ensureHistoricalAddresses(walletId);
    const rows = await db.select().from(addresses).where(eq(addresses.walletId, walletId));
    return {
      chain: chainFromCoin(wallet.coin as SupportedCoin),
      addresses: rows.map(row => row.address)
    };
  }

  async getBalance(walletId: string) {
    const walletAddresses = await this.getWalletAddresses(walletId);
    if (walletAddresses.length === 0) {
      return {
        totalAmount: 0,
        lockedAmount: 0,
        availableAmount: 0,
        totalConfirmedAmount: 0,
        lockedConfirmedAmount: 0,
        availableConfirmedAmount: 0,
        tokens: [],
        tokenSatoshis: 0,
        byAddress: {}
      };
    }

    const chain = chainFromCoin(walletAddresses[0].coin as SupportedCoin);
    let total = 0;
    let tokenSatoshis = 0;
    const byAddress: Record<string, number> = {};
    const tokens = new Map<string, TokenBalance>();

    // Scan addresses concurrently (bounded) and retry each once: previously
    // a single transient indexer error silently zeroed that address — for a
    // one-address Account that meant a 0 balance and no tokens at all, and
    // sequential scanning of many-address Accounts blocked the whole refresh.
    const ADDRESS_CONCURRENCY = 4;
    for (let start = 0; start < walletAddresses.length; start += ADDRESS_CONCURRENCY) {
      const batch = walletAddresses.slice(start, start + ADDRESS_CONCURRENCY);
      const batchResults = await Promise.all(
        batch.map(async addr => {
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              return { addr, balances: await getBalancesForAddress(chain, addr.address, chronikCfg()) };
            } catch {
              if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 250));
            }
          }
          return { addr, balances: null };
        })
      );
      for (const { addr, balances } of batchResults) {
        if (!balances) {
          byAddress[addr.address] = 0;
          continue;
        }
        byAddress[addr.address] = balances.spendableSatoshis;
        total += balances.spendableSatoshis;
        tokenSatoshis += balances.tokenSatoshis;
        for (const token of balances.tokens) {
          const existing = tokens.get(token.tokenId);
          if (existing) {
            existing.atoms = (BigInt(existing.atoms) + BigInt(token.atoms)).toString();
            existing.isMintBaton = existing.isMintBaton || token.isMintBaton;
          } else {
            tokens.set(token.tokenId, { ...token });
          }
        }
      }
    }

    const tokenList = await Promise.all(
      [...tokens.values()].map(async token => {
        if (chain !== 'XEC') return token;
        const metadata = await getTokenMetadata(chain, token.tokenId, chronikCfg());
        return {
          ...token,
          protocol: token.protocol ?? metadata.protocol,
          ticker: metadata.ticker,
          name: metadata.name,
          decimals: metadata.decimals
        };
      })
    );

    return {
      totalAmount: total,
      lockedAmount: 0,
      availableAmount: total,
      totalConfirmedAmount: total,
      lockedConfirmedAmount: 0,
      availableConfirmedAmount: total,
      tokens: tokenList,
      tokenSatoshis,
      byAddress
    };
  }

  async registerPaymentCodeAddresses(
    walletId: string,
    destinations: Array<{
      address: string;
      notificationOutpoint: string;
      ephemeralPublicKey: string;
      destinationPublicKey?: string;
    }>
  ) {
    const [wallet] = await db.select().from(wallets).where(eq(wallets.walletId, walletId)).limit(1);
    if (!wallet) throw new Error('Wallet not found');
    if (wallet.coin !== 'xpi' && wallet.coin !== 'xec') {
      throw new Error('Payment codes are only available for Lotus and XEC wallets');
    }
    if (wallet.coin === 'xec' && wallet.n !== 1) {
      throw new Error('XEC payment codes require a single-signature wallet');
    }
    if (wallet.status !== 'complete') throw new Error('Wallet is not complete');

    const stored = [];
    for (const destination of destinations) {
      const network = wallet.network as 'livenet' | 'testnet';
      let canonicalAddress: string;
      let publicKeys: string[] = [];
      let path: string;
      if (wallet.coin === 'xec') {
        if (!validateAddress('xec', destination.address)) {
          throw new Error('Payment-code destination must be an XEC address');
        }
        if (
          !destination.destinationPublicKey ||
          !xecPaymentCodePublicKeyMatchesAddress(destination.destinationPublicKey, destination.address, network)
        ) {
          throw new Error('Payment-code destination is missing its public key');
        }
        canonicalAddress = destination.address;
        publicKeys = [destination.destinationPublicKey.toLowerCase()];
        path = xecPaymentCodePath(destination.notificationOutpoint);
      } else {
        const decoded = decodeLotusWalletAddress(destination.address, network);
        if (decoded.type !== 1) throw new Error('Payment-code destination must be a Lotus type-1 address');
        canonicalAddress = decoded.address;
        path = lotusPaymentCodePath(destination.notificationOutpoint);
      }
      if (!/^[0-9a-f]{64}$/i.test(destination.ephemeralPublicKey)) {
        throw new Error('Payment-code destination is missing its notification key');
      }
      if (!/^[0-9a-f]{64}:\d+$/i.test(destination.notificationOutpoint)) {
        throw new Error('Payment-code notification outpoint is invalid');
      }
      const [existing] = await db
        .select()
        .from(addresses)
        .where(and(eq(addresses.walletId, walletId), eq(addresses.address, canonicalAddress)))
        .limit(1);
      if (existing) {
        stored.push(existing);
        continue;
      }
      await db
        .insert(addresses)
        .values({
          walletId,
          address: canonicalAddress,
          path,
          publicKeys,
          ephemeralPublicKey: destination.ephemeralPublicKey.toLowerCase(),
          coin: wallet.coin,
          network: wallet.network,
          type: 'P2PKH',
          isChange: false
        })
        .onConflictDoNothing();
      const [row] = await db
        .select()
        .from(addresses)
        .where(and(eq(addresses.walletId, walletId), eq(addresses.address, canonicalAddress)))
        .limit(1);
      if (!row) throw new Error('Failed to store payment-code address');
      stored.push(row);
    }
    return stored;
  }

  async getUtxos(walletId: string) {
    const walletAddresses = await this.getWalletAddresses(walletId);
    if (walletAddresses.length === 0) return [];

    const chain = chainFromCoin(walletAddresses[0].coin as SupportedCoin);
    const allUtxos = [];

    for (const addr of walletAddresses) {
      try {
        const utxos = await getUtxosForAddress(chain, addr.address, chronikCfg());
        for (const utxo of utxos) {
          allUtxos.push({
            ...utxo,
            amount: utxo.satoshis,
            path: addr.path,
            publicKeys: addr.publicKeys as string[],
            ephemeralPublicKey: addr.ephemeralPublicKey ?? undefined,
            locked: false
          });
        }
      } catch {
        // indexer unavailable for this address
      }
    }

    return allUtxos;
  }

  async getHistory(walletId: string): Promise<TxHistoryItem[]> {
    const walletAddresses = await this.getWalletAddresses(walletId);
    if (walletAddresses.length === 0) return [];
    const chain = chainFromCoin(walletAddresses[0].coin as SupportedCoin);
    const items = await getWalletTxHistory(
      chain,
      walletAddresses.map(addr => addr.address),
      chronikCfg()
    );
    if (chain !== 'XEC') return items;

    const tokenIds = [
      ...new Set(items.flatMap(item => (item.tokenChanges ?? []).map(change => change.tokenId)))
    ];
    const metadata = new Map(
      await Promise.all(
        tokenIds.map(async tokenId => [tokenId, await getTokenMetadata(chain, tokenId, chronikCfg())] as const)
      )
    );
    return items.map(item => ({
      ...item,
      tokenChanges: item.tokenChanges?.map(change => {
        const meta = metadata.get(change.tokenId);
        return {
          ...change,
          ticker: meta?.ticker,
          name: meta?.name,
          decimals: meta?.decimals
        };
      })
    }));
  }

  async getTxHistory(walletId: string) {
    return this.getHistory(walletId);
  }

  toAddressResponse(addr: typeof addresses.$inferSelect, extras?: { redeemScript?: string; scriptPubKey?: string }) {
    return {
      version: '1.0.0',
      createdOn: addr.createdAt.getTime(),
      address: addr.address,
      path: addr.path,
      publicKeys: addr.publicKeys as string[],
      coin: addr.coin,
      network: addr.network,
      type: addr.type,
      isChange: addr.isChange,
      redeemScript: extras?.redeemScript,
      scriptPubKey: extras?.scriptPubKey
    };
  }

  private toWalletResponse(wallet: typeof wallets.$inferSelect, walletCopayers: (typeof copayers.$inferSelect)[]) {
    const coin = wallet.coin as SupportedCoin;
    return {
      id: wallet.walletId,
      name: wallet.name,
      m: wallet.m,
      n: wallet.n,
      version: '1.0.0',
      createdOn: wallet.createdAt.getTime(),
      coin: wallet.coin,
      chain: wallet.chain,
      network: wallet.network,
      addressType: wallet.addressType,
      coinType: wallet.coinType ?? defaultWalletCoinType(coin, wallet.n > 1),
      status: wallet.status,
      publicKeyRing: wallet.publicKeyRing as Array<{ xPubKey: string; requestPubKey: string }>,
      copayers: walletCopayers.map(c => ({
        id: c.copayerId,
        name: c.name,
        xPubKey: c.xPubKey,
        requestPubKey: c.requestPubKey,
        signature: c.signature ?? undefined,
        customData: c.customData ?? undefined
      })),
      singleAddress: wallet.singleAddress ?? false,
      nativeCashAddr: wallet.nativeCashAddr ?? true,
      usePurpose48: wallet.usePurpose48 ?? false
    };
  }
}

export const walletService = new WalletService();
