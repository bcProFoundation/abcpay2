export const WALLET_ORDER_KEY = 'abcpay_wallet_order_v1';

/** Keep a saved Wallet order, drop unknown ids, and append Wallets that are new. */
export function applyWalletOrder<T extends { id: string }>(
  wallets: readonly T[],
  order: readonly string[]
): T[] {
  const byId = new Map(wallets.map(wallet => [wallet.id, wallet]));
  const seen = new Set<string>();
  const ordered: T[] = [];

  for (const id of order) {
    const wallet = byId.get(id);
    if (!wallet || seen.has(id)) continue;
    ordered.push(wallet);
    seen.add(id);
  }

  for (const wallet of wallets) {
    if (seen.has(wallet.id)) continue;
    ordered.push(wallet);
    seen.add(wallet.id);
  }

  return ordered;
}

export function moveWalletId(
  order: readonly string[],
  walletId: string,
  direction: 'up' | 'down'
): string[] {
  const next = [...order];
  const index = next.indexOf(walletId);
  if (index === -1) return next;
  const swapWith = direction === 'up' ? index - 1 : index + 1;
  if (swapWith < 0 || swapWith >= next.length) return next;
  const current = next[index];
  const other = next[swapWith];
  if (current === undefined || other === undefined) return next;
  next[index] = other;
  next[swapWith] = current;
  return next;
}

export function loadWalletOrder(): string[] {
  try {
    const raw = localStorage.getItem(WALLET_ORDER_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === 'string' && id.length > 0);
  } catch {
    return [];
  }
}

/** Returns false when the browser refuses the write, for example at storage quota. */
export function saveWalletOrder(order: readonly string[]): boolean {
  try {
    localStorage.setItem(WALLET_ORDER_KEY, JSON.stringify(order));
    return true;
  } catch {
    return false;
  }
}

export function withoutWalletId(order: readonly string[], walletId: string): string[] {
  return order.filter(id => id !== walletId);
}
