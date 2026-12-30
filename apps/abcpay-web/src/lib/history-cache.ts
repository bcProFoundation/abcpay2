import type { TxHistoryItem } from '@bcpros/abcpay-models';

const HISTORY_CACHE_KEY = 'abcpay_tx_history_v1';

interface HistoryCacheEntry {
  items: TxHistoryItem[];
  savedAt: number;
}

type HistoryCache = Record<string, HistoryCacheEntry>;

function readCache(): HistoryCache {
  try {
    const raw = localStorage.getItem(HISTORY_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as HistoryCache;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function isHistoryItem(value: unknown): value is TxHistoryItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<TxHistoryItem>;
  return (
    typeof item.txid === 'string' &&
    (item.action === 'received' || item.action === 'sent' || item.action === 'moved') &&
    typeof item.amount === 'number' &&
    typeof item.time === 'number' &&
    typeof item.confirmations === 'number'
  );
}

/** Last successful History payload for this Account, or null if none is stored. */
export function loadHistoryCache(walletId: string): TxHistoryItem[] | null {
  const entry = readCache()[walletId];
  if (!entry || !Array.isArray(entry.items)) return null;
  return entry.items.filter(isHistoryItem);
}

export function saveHistoryCache(walletId: string, items: TxHistoryItem[]): void {
  try {
    const all = readCache();
    all[walletId] = { items, savedAt: Date.now() };
    localStorage.setItem(HISTORY_CACHE_KEY, JSON.stringify(all));
  } catch {
    // Ignore quota or private-mode failures; History still loads from the network.
  }
}
