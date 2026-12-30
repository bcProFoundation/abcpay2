import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import type { TxHistoryItem } from '@bcpros/abcpay-models';
import { formatAmount, historyTokenLabel, isTokenVisible } from '@bcpros/abcpay-wallet-core';
import { TokenIcon } from '../components/TokenIcon';
import { useWallets } from '../context/WalletContext';
import { useNotifications } from '../context/NotificationContext';
import { api } from '../lib/api';
import { loadHistoryCache, saveHistoryCache } from '../lib/history-cache';
import { formatTokenAtoms } from '../lib/token-format';

export function HistoryPage() {
  const { id } = useParams<{ id: string }>();
  const { wallets, authFor, tokenVisibility } = useWallets();
  const { subscribe } = useNotifications();
  const wallet = wallets.find(w => w.id === id);
  const [items, setItems] = useState<TxHistoryItem[]>(() => (id ? loadHistoryCache(id) ?? [] : []));
  const [hasCache, setHasCache] = useState(() => Boolean(id && loadHistoryCache(id)));
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const copayerId = id ? authFor(id)?.copayerId : undefined;

  useEffect(() => {
    if (!id) return;
    const auth = authFor(id);
    if (!auth) {
      setLoading(false);
      setError('Wallet credentials not found');
      return;
    }

    let cancelled = false;
    const cached = loadHistoryCache(id);
    setItems(cached ?? []);
    setHasCache(cached !== null);
    setLoading(true);
    setError('');

    const load = (initial: boolean) => {
      if (initial) setLoading(true);
      return api
        .getHistory(auth)
        .then(next => {
          if (cancelled) return;
          setItems(next);
          saveHistoryCache(id, next);
          setHasCache(true);
          setError('');
        })
        .catch(err => {
          if (cancelled) return;
          setError((err as Error).message);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    };

    void load(true);
    const unsubscribe = subscribe(id, () => void load(false));
    return () => {
      cancelled = true;
      unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, copayerId]);

  if (!wallet) {
    return <p className="p-8 text-center text-[var(--abcpay-muted)]">Wallet not found</p>;
  }

  return (
    <div className="max-w-lg mx-auto">
      <header className="px-4 py-4 border-b border-white/10">
        <h1 className="text-lg font-medium text-center">History</h1>
      </header>
      <div className="px-4 py-4 space-y-3">
        {error && <p className="text-red-400 text-sm">{error}</p>}
        {loading && items.length === 0 && !hasCache && !error ? (
          <p className="text-center text-[var(--abcpay-muted)] py-12">Loading transaction history</p>
        ) : items.length === 0 && !error ? (
          <p className="text-center text-[var(--abcpay-muted)] py-12">No transactions yet</p>
        ) : (
          items.map(item => {
            const tokenChanges = item.tokenChanges ?? [];
            const primary = tokenChanges[0];
            return (
              <div key={item.txid} className="p-4 bg-[var(--abcpay-surface)] rounded-2xl">
                <div className="flex justify-between gap-3">
                  <div className="min-w-0">
                    {primary ? (
                      <div className="space-y-1">
                        {tokenChanges.map(change => {
                          const disabled = !isTokenVisible(tokenVisibility, change.tokenId);
                          return (
                            <div key={change.tokenId}>
                              <div className="flex items-center gap-2">
                                <TokenIcon tokenId={change.tokenId} size={32} className="w-5 h-5" />
                                <span
                                  className={
                                    change.action === 'received'
                                      ? 'text-green-400'
                                      : change.action === 'sent'
                                        ? 'text-red-300'
                                        : 'text-[var(--abcpay-muted)]'
                                  }
                                >
                                  {change.action === 'received' ? '+' : change.action === 'sent' ? '-' : ''}
                                  {change.isMintBaton && change.atoms === '0'
                                    ? 'Mint baton'
                                    : change.decimals === undefined
                                      ? `${formatTokenAtoms(change.atoms)} atoms`
                                      : formatTokenAtoms(change.atoms, change.decimals)}{' '}
                                  {historyTokenLabel(change, tokenVisibility)}
                                </span>
                              </div>
                              {disabled && (
                                <p className="text-xs text-[var(--abcpay-muted)] pl-7">
                                  Disabled token. Enable in Settings.
                                </p>
                              )}
                            </div>
                          );
                        })}
                        {item.amount > 0 && (
                          <p className="text-xs text-[var(--abcpay-muted)]">
                            {item.action === 'received' ? '+' : item.action === 'sent' ? '-' : ''}
                            {formatAmount(wallet.coin, item.amount)}
                          </p>
                        )}
                      </div>
                    ) : (
                      <span className={item.action === 'received' ? 'text-green-400' : 'text-red-300'}>
                        {item.action === 'received' ? '+' : item.action === 'sent' ? '-' : ''}
                        {formatAmount(wallet.coin, item.amount)}
                      </span>
                    )}
                  </div>
                  <span className="text-xs text-[var(--abcpay-muted)] shrink-0">
                    {item.confirmations ? 'Confirmed' : 'Unconfirmed'}
                  </span>
                </div>
                <p className="font-mono text-xs text-[var(--abcpay-muted)] mt-2 break-all">{item.txid}</p>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
