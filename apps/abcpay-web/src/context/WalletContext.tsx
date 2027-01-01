import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { SupportedCoin, TokenBalance, WalletResponse } from '@bcpros/abcpay-models';
import { COIN_CONFIGS, defaultWalletCoinType, isMnemonicCoin } from '@bcpros/abcpay-models';
import type { WalletCredentials } from '@bcpros/abcpay-wallet-core';
import {
  accountLabel,
  accountPathFor,
  createCredentials,
  createCredentialsFromLotusSeed,
  hexToBytes,
  DEFAULT_TOKEN_VISIBILITY,
  formatFiatUsd,
  groupAccountsByWallet,
  seedIdForCredentials,
  sortAccounts,
  withTokenVisibility,
  type TokenVisibilitySettings
} from '@bcpros/abcpay-wallet-core';
import { getCredentials, removeCredentials, saveCredentials } from '../lib/credentials-store';
import { getWalletBalance as getBalanceFromStored } from '../lib/bwc';
import { api, type AuthContext } from '../lib/api';
import { syncLotusPaymentCode, syncXecPaymentCode } from '../lib/payment-code';
import { prefetchTokenIcons } from '../lib/token-icons';
import {
  applyWalletOrder,
  loadWalletOrder,
  moveWalletId,
  saveWalletOrder,
  withoutWalletId
} from '../lib/wallet-order';

/**
 * One Account = one derivation (path + coin) under a Wallet (seed).
 * `id` is the internal server account id used for API routing/auth only —
 * it is never shown to the user. The user-facing identity is the Wallet
 * (seedId) and the Account path.
 */
export interface LocalAccount {
  id: string;
  name: string;
  /** Name given to the Wallet (seed) when it was imported/created on this device. */
  walletName?: string;
  coin: SupportedCoin;
  m: number;
  n: number;
  copayerId: string;
  copayerName: string;
  balance: number;
  tokenCount: number;
  fiatBalance: string;
  status: string;
  secret?: string;
  /** Derivation variant, e.g. 1899 / 899 / 145 (XEC) or 3 (DOGE). */
  coinType?: number;
  /** Wallet (seed) identity — requestPubKey at m/1'/0, shared by all Accounts of one seed. */
  seedId?: string;
  /** Account derivation root, e.g. m/48'/899'/0'. */
  accountPath?: string;
  network?: string;
  /** @deprecated Renamed to seedId (seed = Wallet). */
  accountId?: string;
}

/** @deprecated Use LocalAccount — a "wallet" in the UI is now the seed. */
export type LocalWallet = LocalAccount;

/** One Wallet (seed) and every Account recovered under it. */
export interface SeedWallet {
  /** Wallet (seed) id — points to the seed, not a server account record. */
  id: string;
  /** Name given to this Wallet when imported/created (never the generic server "Wallet <hex>"). */
  name: string;
  /** @deprecated Use name */
  label: string;
  accounts: LocalAccount[];
  /** Accounts under this Wallet, grouped by path + coin + network. */
  groupedAccounts: GroupedAccount[];
}

/** @deprecated Use SeedWallet */
export type WalletAccount = SeedWallet;

/** One Account under one network (chain + livenet/testnet). */
export interface GroupedAccount {
  key: string;
  accountPath: string;
  coin: SupportedCoin;
  coinType?: number;
  m: number;
  n: number;
  /** Chain network: livenet or testnet. */
  network: string;
  entries: LocalAccount[];
}

export function labelForAccount(
  account: Pick<LocalAccount, 'coin' | 'coinType' | 'm' | 'n' | 'accountPath' | 'network'>
): string {
  return accountLabel(account);
}

/** @deprecated Use labelForAccount */
export const labelForWallet = labelForAccount;

/** Short chain/network label for Account headers: eCash, Doge. */
export function accountNetworkLabel(coin: SupportedCoin): string {
  return coin === 'doge' ? 'Doge' : COIN_CONFIGS[coin].name;
}

/**
 * Title shown for an Account row: path (+ m-of-n). Never includes the server
 * wallet record id — Wallet ids belong only at the Wallet (seed) level.
 */
export function accountDisplayTitle(
  account: Pick<LocalAccount, 'coin' | 'coinType' | 'm' | 'n' | 'accountPath'>
): string {
  const path =
    account.accountPath ??
    accountPathFor({
      coin: account.coin,
      coinType: account.coinType,
      m: account.m,
      n: account.n
    });
  return account.n > 1 ? `${path} · ${account.m}-of-${account.n}` : path;
}

export function groupAccountsByPath(accounts: LocalAccount[]): GroupedAccount[] {
  const byKey = new Map<string, GroupedAccount>();
  for (const account of accounts) {
    const accountPath =
      account.accountPath ?? accountPathFor({ coin: account.coin, coinType: account.coinType, n: account.n });
    const network = account.network || 'livenet';
    const key = `${accountPath}|${account.coin}|${account.m}|${account.n}|${network}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.entries.push(account);
    } else {
      byKey.set(key, {
        key,
        accountPath,
        coin: account.coin,
        coinType: account.coinType,
        m: account.m,
        n: account.n,
        network,
        entries: [account]
      });
    }
  }
  return [...byKey.values()];
}

function meaningfulWalletName(value?: string): string | undefined {
  const name = value?.trim();
  if (!name) return undefined;
  // Migrated/server-generated placeholders, not names a user chose.
  if (/^wallet [0-9a-f-]{6,}$/i.test(name)) return undefined;
  if (/^copayer [0-9a-f]{6,}$/i.test(name)) return undefined;
  if (name.toLowerCase() === 'wallet') return undefined;
  return name;
}

/**
 * Display name for a Wallet (seed): the name given when it was imported or
 * created on this device. Accounts saved before walletName existed fall
 * back to their (non-generic) account name, then the import-time copayer
 * name, so already-imported Wallets get their name without a re-import.
 */
export function walletDisplayName(
  accounts: readonly Pick<LocalAccount, 'walletName' | 'name' | 'copayerName'>[]
): string {
  for (const account of accounts) {
    const chosen = account.walletName?.trim();
    if (chosen) return chosen;
  }
  for (const account of accounts) {
    const name = meaningfulWalletName(account.name) ?? meaningfulWalletName(account.copayerName);
    if (name) return name;
  }
  return 'Wallet';
}

export function groupIntoSeedWallets(accounts: LocalAccount[]): SeedWallet[] {
  return groupAccountsByWallet(accounts).map(group => {
    const name = walletDisplayName(group.accounts);
    return {
      id: group.id,
      name,
      label: name,
      accounts: group.accounts,
      groupedAccounts: groupAccountsByPath(group.accounts)
    };
  });
}

/** @deprecated Use groupIntoSeedWallets */
export function groupWalletsIntoAccounts(wallets: LocalAccount[]): SeedWallet[] {
  return groupIntoSeedWallets(wallets);
}

export interface StoredCredentials extends WalletCredentials {
  walletId: string;
  copayerName: string;
}

interface WalletContextValue {
  /** Flat Accounts (one per derivation/server record) across all Wallets. */
  accounts: LocalAccount[];
  /** @deprecated Use accounts — kept for pages not yet migrated. */
  wallets: LocalAccount[];
  /** Accounts grouped by Wallet (seed). One seed = one Wallet. */
  seedWallets: SeedWallet[];
  /** @deprecated Use seedWallets */
  walletGroups: SeedWallet[];
  activeAccount: LocalAccount | undefined;
  /** @deprecated Use activeAccount */
  activeWallet: LocalAccount | undefined;
  activeAccountId: string | null;
  /** @deprecated Use activeAccountId */
  activeWalletId: string | null;
  setActiveAccount: (id: string) => void;
  /** @deprecated Use setActiveAccount */
  setActiveWallet: (id: string) => void;
  addAccount: (account: LocalAccount) => void;
  /** @deprecated Use addAccount */
  addWallet: (account: LocalAccount) => void;
  addAccounts: (accounts: LocalAccount[]) => void;
  /** @deprecated Use addAccounts */
  addWallets: (accounts: LocalAccount[]) => void;
  removeAccount: (id: string) => void;
  /** @deprecated Use removeAccount */
  removeWallet: (id: string) => void;
  /** Remove a Wallet (seed) and every Account under it from this device. */
  removeSeedWallet: (seedId: string) => Promise<void>;
  /** Rename a Wallet (seed) on this device. The name is shared by every Account under it. */
  renameSeedWallet: (seedId: string, name: string) => void;
  /** Move a Wallet up or down in the Home and Settings lists. Returns false if the order could not be saved. */
  moveSeedWallet: (seedId: string, direction: 'up' | 'down') => boolean;
  /** Snapshot used to ignore in-flight work after a seed is removed. */
  captureSeedEpoch: (seedId: string) => number;
  isSeedEpochCurrent: (seedId: string, epoch: number) => boolean;
  refreshBalances: () => Promise<void>;
  showBalance: boolean;
  setShowBalance: (show: boolean) => void;
  totalFiatBalance: string;
  getWalletCredentials: (accountId: string) => string | null;
  credentialsFor: (accountId: string) => StoredCredentials | undefined;
  authFor: (accountId: string) => AuthContext | undefined;
  pendingMnemonic: string | null;
  setPendingMnemonic: (mnemonic: string | null) => void;
  /** App-level token visibility (per app, not per account). Tokens hidden by default. */
  tokenVisibility: TokenVisibilitySettings;
  setTokenVisible: (tokenId: string, visible: boolean) => void;
  /** Every token held by any Account on this device, for the Settings picker. */
  knownTokens: TokenBalance[];
  tokensByAccount: Record<string, TokenBalance[]>;
}

const WalletContext = createContext<WalletContextValue | null>(null);

const WALLETS_KEY = 'abcpay_v2_wallets';
const ACTIVE_WALLET_KEY = 'abcpay_v2_active_wallet';
const TOKEN_VISIBILITY_KEY = 'abcpay_token_visibility_v1';
const KNOWN_TOKENS_KEY = 'abcpay_known_tokens_v1';
const TOKENS_BY_ACCOUNT_KEY = 'abcpay_tokens_by_account_v1';

/** Lotus v2 accounts are kept only when they come from a Recovery Code. */
function isLegacyMnemonicLotusAccount(account: Pick<LocalAccount, 'id' | 'coin'>): boolean {
  if (isMnemonicCoin(account.coin)) return false;
  const raw = getCredentials(account.id);
  if (!raw) return false;
  try {
    const stored = JSON.parse(raw) as { keys?: Partial<WalletCredentials> };
    const keys = stored.keys;
    return Boolean(keys && !keys.lotusSeedHex && !keys.recoveryCode);
  } catch {
    return false;
  }
}

function loadWallets(): LocalAccount[] {
  try {
    const raw = localStorage.getItem(WALLETS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as LocalAccount[];
    // Migrate pre-rename records: accountId was the seed id.
    return parsed.filter(w => !isLegacyMnemonicLotusAccount(w)).map(w => ({
      ...w,
      seedId: w.seedId ?? w.accountId,
      accountPath:
        w.accountPath ??
        accountPathFor({ coin: w.coin, coinType: w.coinType, n: w.n }),
      network: w.network ?? 'livenet'
    }));
  } catch {
    return [];
  }
}

function loadTokenVisibility(): TokenVisibilitySettings {
  try {
    const raw = localStorage.getItem(TOKEN_VISIBILITY_KEY);
    if (!raw) return DEFAULT_TOKEN_VISIBILITY;
    const parsed = JSON.parse(raw) as TokenVisibilitySettings;
    return { visibleTokenIds: Array.isArray(parsed.visibleTokenIds) ? parsed.visibleTokenIds : [] };
  } catch {
    return DEFAULT_TOKEN_VISIBILITY;
  }
}

function loadKnownTokens(): TokenBalance[] {
  try {
    const raw = localStorage.getItem(KNOWN_TOKENS_KEY);
    return raw ? (JSON.parse(raw) as TokenBalance[]) : [];
  } catch {
    return [];
  }
}

function loadTokensByAccount(): Record<string, TokenBalance[]> {
  try {
    const raw = localStorage.getItem(TOKENS_BY_ACCOUNT_KEY);
    return raw ? (JSON.parse(raw) as Record<string, TokenBalance[]>) : {};
  } catch {
    return {};
  }
}

function accountXPrivFor(stored: {
  coin: SupportedCoin;
  keys: WalletCredentials;
}, n: number): string | undefined {
  if (!isMnemonicCoin(stored.coin)) return undefined;
  const variant = stored.keys as WalletCredentials & { coinType?: number };
  const candidates = Array.from(
    new Set(
      [
        variant.coinType,
        defaultWalletCoinType(stored.coin, n > 1),
        stored.coin === 'xec' ? 1899 : undefined,
        stored.coin === 'xec' ? 899 : undefined,
        stored.coin === 'xec' ? 145 : undefined
      ].filter((value): value is number => typeof value === 'number')
    )
  );
  for (const coinType of candidates) {
    try {
      const account = createCredentials({
        coin: stored.coin,
        mnemonic: stored.keys.mnemonic,
        isMultisig: n > 1,
        usePurpose48: n > 1,
        coinType
      });
      if (account.xPubKey === stored.keys.xPubKey) return account.xPrivKey;
    } catch {
      // try the next candidate
    }
  }
  return undefined;
}

function parseStoredCredentials(walletId: string, wallets: LocalWallet[]): StoredCredentials | undefined {
  const raw = getCredentials(walletId);
  if (!raw) return undefined;
  try {
    const stored = JSON.parse(raw) as {
      walletId: string;
      copayerId: string;
      coin: SupportedCoin;
      m?: number;
      n?: number;
      keys: WalletCredentials;
    };
    const wallet = wallets.find(w => w.id === walletId);
    const coin = stored.coin ?? stored.keys.coin;
    const n = wallet?.n ?? stored.n ?? 1;

    // Older clients stored the root key as xPrivKey; signing must use the account key.
    const accountXPriv = accountXPrivFor({ coin, keys: stored.keys }, n);
    let dirty = false;
    if (accountXPriv && accountXPriv !== stored.keys.xPrivKey) {
      stored.keys.xPrivKey = accountXPriv;
      dirty = true;
    }

    // Heal the seed-level request key from the stored mnemonic. Balance/auth
    // only depends on this key (m/1'/0) + copayerId, so a record saved by an
    // older build with a mismatched request key would fail every signed
    // balance request (and silently show 0) even though the seed is correct.
    if (stored.keys.lotusSeedHex) {
      try {
        const derived = createCredentialsFromLotusSeed(
          hexToBytes(stored.keys.lotusSeedHex),
          stored.keys.recoveryCode
        );
        if (
          derived.requestPubKey !== stored.keys.requestPubKey ||
          derived.requestPrivKey !== stored.keys.requestPrivKey
        ) {
          stored.keys.requestPubKey = derived.requestPubKey;
          stored.keys.requestPrivKey = derived.requestPrivKey;
          dirty = true;
        }
      } catch {
        // Keep stored keys if the Lotus seed cannot be re-derived.
      }
    } else if (stored.keys.mnemonic) {
      try {
        const derived = createCredentials({ coin, mnemonic: stored.keys.mnemonic });
        if (
          derived.requestPubKey !== stored.keys.requestPubKey ||
          derived.requestPrivKey !== stored.keys.requestPrivKey
        ) {
          stored.keys.requestPubKey = derived.requestPubKey;
          stored.keys.requestPrivKey = derived.requestPrivKey;
          dirty = true;
        }
      } catch {
        // Keep stored keys if the mnemonic cannot be re-derived.
      }
    }

    if (dirty) {
      void saveCredentials(walletId, JSON.stringify({ ...stored, keys: { ...stored.keys } })).catch(
        err => console.warn('[abcpay] failed to persist updated request keys:', err)
      );
    }

    return {
      ...stored.keys,
      walletId,
      copayerId: stored.copayerId,
      copayerName: wallet?.copayerName ?? '',
      coin,
      accountPath:
        stored.keys.accountPath ??
        wallet?.accountPath ??
        accountPathFor({ coin, coinType: stored.keys.coinType ?? wallet?.coinType, n })
    };
  } catch {
    return undefined;
  }
}

function seedKeyForAccount(wallet: LocalAccount): string {
  return wallet.seedId ?? wallet.accountId ?? storedSeedId(wallet.id) ?? wallet.id;
}

function storedSeedId(walletId: string): string | undefined {
  const raw = getCredentials(walletId);
  if (!raw) return undefined;
  try {
    const stored = JSON.parse(raw) as { keys?: { requestPubKey?: string; coinType?: number } };
    return stored.keys?.requestPubKey;
  } catch {
    return undefined;
  }
}

function storedCoinType(walletId: string): number | undefined {
  const raw = getCredentials(walletId);
  if (!raw) return undefined;
  try {
    const stored = JSON.parse(raw) as { keys?: { coinType?: number } };
    return stored.keys?.coinType;
  } catch {
    return undefined;
  }
}

function storedAccountPath(walletId: string): string | undefined {
  const raw = getCredentials(walletId);
  if (!raw) return undefined;
  try {
    const stored = JSON.parse(raw) as { keys?: { accountPath?: string } };
    return stored.keys?.accountPath;
  } catch {
    return undefined;
  }
}

export function WalletProvider({ children }: { children: ReactNode }) {
  const [wallets, setWallets] = useState<LocalAccount[]>(loadWallets);
  const [activeWalletId, setActiveWalletId] = useState<string | null>(() => localStorage.getItem(ACTIVE_WALLET_KEY));
  const [showBalance, setShowBalance] = useState(true);
  const [totalFiatBalance, setTotalFiatBalance] = useState('$0.00');
  const [pendingMnemonic, setPendingMnemonic] = useState<string | null>(null);
  const [tokenVisibility, setTokenVisibility] = useState<TokenVisibilitySettings>(loadTokenVisibility);
  const [knownTokens, setKnownTokens] = useState<TokenBalance[]>(loadKnownTokens);
  const [tokensByAccount, setTokensByAccount] = useState<Record<string, TokenBalance[]>>(
    loadTokensByAccount
  );
  const [walletOrder, setWalletOrder] = useState<string[]>(loadWalletOrder);
  const walletsRef = useRef(wallets);
  walletsRef.current = wallets;
  const seedEpochRef = useRef(new Map<string, number>());
  const refreshInFlightRef = useRef(false);
  const refreshQueuedRef = useRef(false);

  useEffect(() => {
    localStorage.setItem(WALLETS_KEY, JSON.stringify(wallets));
  }, [wallets]);

  useEffect(() => {
    if (activeWalletId) localStorage.setItem(ACTIVE_WALLET_KEY, activeWalletId);
    else localStorage.removeItem(ACTIVE_WALLET_KEY);
  }, [activeWalletId]);

  useEffect(() => {
    localStorage.setItem(TOKEN_VISIBILITY_KEY, JSON.stringify(tokenVisibility));
  }, [tokenVisibility]);

  useEffect(() => {
    localStorage.setItem(KNOWN_TOKENS_KEY, JSON.stringify(knownTokens));
  }, [knownTokens]);

  // Warm Cashtab/eTokens icons into Cache API whenever we learn new token ids.
  useEffect(() => {
    if (knownTokens.length === 0) return;
    prefetchTokenIcons(knownTokens.map(token => token.tokenId), 64);
  }, [knownTokens]);

  useEffect(() => {
    localStorage.setItem(TOKENS_BY_ACCOUNT_KEY, JSON.stringify(tokensByAccount));
  }, [tokensByAccount]);

  // Total cash value follows the per-Account fiat values, so it stays
  // correct even when a refresh only updates some Accounts.
  useEffect(() => {
    const total = wallets.reduce((sum, wallet) => {
      const value = parseFloat((wallet.fiatBalance ?? '').replace(/[^0-9.-]/g, ''));
      return sum + (Number.isFinite(value) ? value : 0);
    }, 0);
    setTotalFiatBalance(formatFiatUsd(total));
  }, [wallets]);

  const setTokenVisible = useCallback((tokenId: string, visible: boolean) => {
    setTokenVisibility(prev => withTokenVisibility(prev, tokenId, visible));
  }, []);

  // Keep exactly one active Account (default: the newest).
  useEffect(() => {
    if (wallets.length === 0) {
      if (activeWalletId) setActiveWalletId(null);
      return;
    }
    if (!activeWalletId || !wallets.some(wallet => wallet.id === activeWalletId)) {
      setActiveWalletId(wallets[wallets.length - 1].id);
    }
  }, [wallets, activeWalletId]);

  const setActiveWallet = useCallback((id: string) => {
    setActiveWalletId(id);
  }, []);

  const activeWallet = wallets.find(wallet => wallet.id === activeWalletId) ?? wallets[wallets.length - 1];

  const addWallet = useCallback((wallet: LocalAccount) => {
    if (isLegacyMnemonicLotusAccount(wallet)) return;
    setWallets(prev =>
      prev.some(w => w.id === wallet.id)
        ? prev.map(w => (w.id === wallet.id ? { ...w, ...wallet } : w))
        : [...prev, wallet]
    );
    setActiveWalletId(wallet.id);
  }, []);

  const addWallets = useCallback((accounts: LocalAccount[]) => {
    const incoming = accounts.filter(account => !isLegacyMnemonicLotusAccount(account));
    if (incoming.length === 0) return;
    setWallets(prev => {
      const merged = [...prev];
      for (const wallet of incoming) {
        const idx = merged.findIndex(w => w.id === wallet.id);
        if (idx === -1) merged.push(wallet);
        else merged[idx] = { ...merged[idx], ...wallet };
      }
      return merged;
    });
    // Land on the first Account in stable order; Home shows the whole Wallet.
    setActiveWalletId(sortAccounts(incoming)[0].id);
  }, []);

  const enrichedAccounts = wallets.map(wallet => ({
    ...wallet,
    seedId: wallet.seedId ?? wallet.accountId ?? storedSeedId(wallet.id),
    coinType: wallet.coinType ?? storedCoinType(wallet.id),
    accountPath:
      wallet.accountPath ??
      storedAccountPath(wallet.id) ??
      accountPathFor({
        coin: wallet.coin,
        coinType: wallet.coinType ?? storedCoinType(wallet.id),
        n: wallet.n
      }),
    network: wallet.network ?? 'livenet'
  }));
  const seedWallets = applyWalletOrder(groupIntoSeedWallets(enrichedAccounts), walletOrder);

  const forgetWalletOrder = useCallback((seedId: string) => {
    setWalletOrder(prev => {
      const next = withoutWalletId(prev, seedId);
      if (next.length === prev.length) return prev;
      saveWalletOrder(next);
      return next;
    });
  }, []);

  const removeWallet = useCallback((id: string) => {
    const current = walletsRef.current;
    const removed = current.find(wallet => wallet.id === id);
    const seedId = removed ? seedKeyForAccount(removed) : undefined;
    const seedRemains =
      seedId !== undefined &&
      current.some(wallet => wallet.id !== id && seedKeyForAccount(wallet) === seedId);
    setWallets(prev => prev.filter(w => w.id !== id));
    setTokensByAccount(prev => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    if (seedId && !seedRemains) forgetWalletOrder(seedId);
    void removeCredentials(id).catch(() => {
      // Account is already gone from the local list; leftover keys stay
      // until the next successful vault write.
    });
  }, [forgetWalletOrder]);

  const captureSeedEpoch = useCallback((seedId: string) => seedEpochRef.current.get(seedId) ?? 0, []);

  const isSeedEpochCurrent = useCallback(
    (seedId: string, epoch: number) => (seedEpochRef.current.get(seedId) ?? 0) === epoch,
    []
  );

  const renameSeedWallet = useCallback((seedId: string, name: string) => {
    const next = name.trim();
    if (!next) throw new Error('Wallet name is required');
    setWallets(prev =>
      prev.map(wallet => (seedKeyForAccount(wallet) === seedId ? { ...wallet, walletName: next } : wallet))
    );
  }, []);

  const moveSeedWallet = useCallback(
    (seedId: string, direction: 'up' | 'down') => {
      const currentIds = seedWallets.map(wallet => wallet.id);
      const next = moveWalletId(currentIds, seedId, direction);
      if (next.join('\0') === currentIds.join('\0')) return true;
      const saved = saveWalletOrder(next);
      setWalletOrder(next);
      return saved;
    },
    [seedWallets]
  );

  const removeSeedWallet = useCallback(async (seedId: string) => {
    seedEpochRef.current.set(seedId, (seedEpochRef.current.get(seedId) ?? 0) + 1);
    const current = walletsRef.current;
    const ids = current
      .filter(wallet => seedKeyForAccount(wallet) === seedId)
      .map(wallet => wallet.id);
    if (ids.length === 0) return;

    const removed: string[] = [];
    try {
      for (const id of ids) {
        await removeCredentials(id);
        removed.push(id);
      }
    } finally {
      if (removed.length > 0) {
        const removedSet = new Set(removed);
        const seedRemains = current.some(
          wallet => seedKeyForAccount(wallet) === seedId && !removedSet.has(wallet.id)
        );
        if (!seedRemains) forgetWalletOrder(seedId);
        setWallets(prev => prev.filter(wallet => !removedSet.has(wallet.id)));
        setTokensByAccount(prev => {
          let changed = false;
          const next = { ...prev };
          for (const id of removed) {
            if (id in next) {
              delete next[id];
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
    }
  }, [forgetWalletOrder]);

  const getWalletCredentials = useCallback((walletId: string) => getCredentials(walletId), []);

  const credentialsFor = useCallback(
    (walletId: string) => parseStoredCredentials(walletId, wallets),
    [wallets]
  );

  const authFor = useCallback(
    (walletId: string): AuthContext | undefined => {
      const creds = parseStoredCredentials(walletId, wallets);
      if (!creds) return undefined;
      return { walletId, copayerId: creds.copayerId, requestPrivKey: creds.requestPrivKey };
    },
    [wallets]
  );

  const refreshBalancesOnce = useCallback(async () => {
    const current = walletsRef.current;
    if (current.length === 0) return;
    const discovered = new Map<string, TokenBalance>();

    interface RefreshResult {
      id: string;
      balanceSuccess: boolean;
      balance: number;
      tokenCount: number;
      fiatBalance?: string;
      status: string;
      m: number;
      n: number;
      network?: string;
    }

    await Promise.all(
      current.map(async (wallet): Promise<RefreshResult> => {
        const result: RefreshResult = {
          id: wallet.id,
          balanceSuccess: false,
          balance: wallet.balance,
          tokenCount: wallet.tokenCount ?? 0,
          status: wallet.status,
          m: wallet.m,
          n: wallet.n,
          network: wallet.network
        };

        const creds = parseStoredCredentials(wallet.id, current);
        const auth: AuthContext | undefined = creds
          ? { walletId: wallet.id, copayerId: creds.copayerId, requestPrivKey: creds.requestPrivKey }
          : undefined;

        if (auth) {
          try {
            if (wallet.coin === 'xpi' && creds) {
              await syncLotusPaymentCode({
                auth,
                creds,
                network: (wallet.network as 'livenet' | 'testnet') ?? 'livenet'
              }).catch(() => undefined);
            }
            if (wallet.coin === 'xec' && wallet.n === 1 && creds) {
              await syncXecPaymentCode({
                auth,
                creds,
                network: (wallet.network as 'livenet' | 'testnet') ?? 'livenet'
              }).catch(() => undefined);
            }
            const remoteBalance = await api.getBalance(auth);
            result.balance = remoteBalance.totalAmount;
            result.tokenCount = remoteBalance.tokens?.length ?? 0;
            result.balanceSuccess = true;
            const tokens = remoteBalance.tokens ?? [];
            // Apply token data as soon as this Account resolves — do not
            // wait for slower Accounts (e.g. multisig with many addresses).
            // Skip Accounts removed while this request was in flight.
            setTokensByAccount(prev =>
              walletsRef.current.some(account => account.id === wallet.id)
                ? { ...prev, [wallet.id]: tokens }
                : prev
            );
            for (const token of tokens) {
              if (!discovered.has(token.tokenId)) discovered.set(token.tokenId, token);
            }
          } catch {
            const stored = getCredentials(wallet.id);
            if (stored) {
              try {
                result.balance = await getBalanceFromStored(stored);
                result.balanceSuccess = true;
              } catch {
                // Keep the last known balance (merged below).
              }
            }
          }

          try {
            const remote = await api.getWallet(auth);
            result.status = remote.status;
            result.m = remote.m;
            result.n = remote.n;
            if (remote.network) result.network = remote.network;
          } catch {
            // keep local values
          }
        }

        if (result.balanceSuccess) {
          try {
            const fiat = await api.getFiatRate(wallet.coin);
            const config = COIN_CONFIGS[wallet.coin];
            const amount = result.balance / config.unitToSatoshi;
            result.fiatBalance = formatFiatUsd(amount * fiat.rate);
          } catch {
            // Fiat is display-only; never let it discard a good balance.
          }
        }

        // Apply this Account as soon as it resolves so a slow Account
        // (many addresses, dead indexer) never delays the others — and a
        // manual Refresh produces visible updates Account by Account.
        setWallets(prev =>
          prev.map(current =>
            current.id !== wallet.id
              ? current
              : {
                  ...current,
                  balance: result.balanceSuccess ? result.balance : current.balance,
                  tokenCount: result.balanceSuccess ? result.tokenCount : current.tokenCount,
                  fiatBalance: result.fiatBalance ?? current.fiatBalance,
                  status: result.status,
                  m: result.m,
                  n: result.n,
                  network: result.network ?? current.network
                }
          )
        );

        return result;
      })
    );

    if (discovered.size > 0) {
      setKnownTokens(prev => {
        const merged = new Map(prev.map(t => [t.tokenId, t]));
        for (const token of discovered.values()) merged.set(token.tokenId, token);
        return [...merged.values()];
      });
    }
  }, []);

  const refreshBalances = useCallback(async () => {
    // Dedupe concurrent refreshes (import + SSE events can otherwise stampede
    // the indexer and clobber each other's results).
    if (refreshInFlightRef.current) {
      refreshQueuedRef.current = true;
      return;
    }
    refreshInFlightRef.current = true;
    try {
      do {
        refreshQueuedRef.current = false;
        await refreshBalancesOnce();
      } while (refreshQueuedRef.current);
    } finally {
      refreshInFlightRef.current = false;
    }
  }, [refreshBalancesOnce]);

  const walletIds = wallets.map(wallet => wallet.id).join(',');
  const watchesXecPaymentCodes = wallets.some(wallet => wallet.coin === 'xec' && wallet.n === 1);
  useEffect(() => {
    if (wallets.length > 0) {
      void refreshBalances();
    }
    // One-shot when the wallet set changes (import/create). Live Chronik→SSE
    // events keep balances current after that; pull-to-reload for a hard sync.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [walletIds]);

  // Payment-code destinations are unknown until a scan registers them, so a
  // payment cannot arrive as activity on an already-watched address.
  useEffect(() => {
    if (!watchesXecPaymentCodes) return;
    const timer = window.setInterval(() => {
      void refreshBalances();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [watchesXecPaymentCodes, refreshBalances]);

  return (
    <WalletContext.Provider
      value={{
        accounts: enrichedAccounts,
        wallets: enrichedAccounts,
        seedWallets,
        walletGroups: seedWallets,
        activeAccount: activeWallet,
        activeWallet,
        activeAccountId: activeWalletId,
        activeWalletId,
        setActiveAccount: setActiveWallet,
        setActiveWallet,
        addAccount: addWallet,
        addWallet,
        addAccounts: addWallets,
        addWallets,
        removeAccount: removeWallet,
        removeWallet,
        removeSeedWallet,
        renameSeedWallet,
        moveSeedWallet,
        captureSeedEpoch,
        isSeedEpochCurrent,
        refreshBalances,
        showBalance,
        setShowBalance,
        totalFiatBalance,
        getWalletCredentials,
        credentialsFor,
        authFor,
        pendingMnemonic,
        setPendingMnemonic,
        tokenVisibility,
        setTokenVisible,
        knownTokens,
        tokensByAccount
      }}
    >
      {children}
    </WalletContext.Provider>
  );
}

export function useWallets() {
  const ctx = useContext(WalletContext);
  if (!ctx) throw new Error('useWallets must be used within WalletProvider');
  return ctx;
}

export function walletFromBwc(
  walletId: string,
  name: string,
  coin: SupportedCoin,
  m: number,
  n: number,
  copayerId: string,
  copayerName: string,
  status: string,
  secret?: string,
  extras?: {
    coinType?: number;
    seedId?: string;
    accountId?: string;
    accountPath?: string;
    network?: string;
    walletName?: string;
  }
): LocalAccount {
  const coinType = extras?.coinType;
  return {
    id: walletId,
    name,
    walletName: extras?.walletName,
    coin,
    m,
    n,
    copayerId,
    copayerName,
    balance: 0,
    tokenCount: 0,
    fiatBalance: '$0.00',
    status,
    secret,
    coinType,
    seedId: extras?.seedId ?? extras?.accountId,
    accountPath: extras?.accountPath ?? accountPathFor({ coin, coinType, n }),
    network: extras?.network ?? 'livenet'
  };
}

export function walletFromResponse(
  response: WalletResponse,
  copayerId: string,
  copayerName: string,
  extras?: {
    coinType?: number;
    seedId?: string;
    accountId?: string;
    creds?: WalletCredentials;
    walletName?: string;
  }
): LocalAccount {
  const coinType = extras?.coinType ?? extras?.creds?.coinType ?? response.coinType;
  return {
    id: response.id,
    name: response.name,
    walletName: extras?.walletName,
    coin: response.coin,
    m: response.m,
    n: response.n,
    copayerId,
    copayerName,
    balance: 0,
    tokenCount: 0,
    fiatBalance: '$0.00',
    status: response.status,
    coinType,
    seedId:
      extras?.seedId ??
      extras?.accountId ??
      (extras?.creds ? seedIdForCredentials(extras.creds) : undefined),
    accountPath:
      extras?.creds?.accountPath ??
      accountPathFor({ coin: response.coin, coinType, n: response.n }),
    network: response.network
  };
}
