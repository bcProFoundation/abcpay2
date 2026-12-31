import { useState } from 'react';
import { walletDisplayId } from '@bcpros/abcpay-wallet-core';
import { useWallets } from '../context/WalletContext';

export function WalletOrderSection() {
  const { seedWallets, moveSeedWallet } = useWallets();
  const [saveFailed, setSaveFailed] = useState(false);

  if (seedWallets.length < 2) return null;

  const move = (seedId: string, direction: 'up' | 'down') => {
    setSaveFailed(!moveSeedWallet(seedId, direction));
  };

  return (
    <div className="p-4 bg-[var(--abcpay-surface)] rounded-xl">
      <p className="font-medium mb-1">Wallet order</p>
      <p className="text-xs text-[var(--abcpay-muted)] mb-3">
        Arrange the Wallets shown on Home and in Settings. The order stays on this device.
      </p>
      <div className="space-y-2">
        {seedWallets.map((wallet, index) => (
          <div key={wallet.id} className="flex items-center justify-between gap-3">
            <span className="min-w-0">
              <span className="block text-sm truncate">{wallet.name}</span>
              <span className="block text-xs text-[var(--abcpay-muted)] font-mono">
                {walletDisplayId(wallet.id)}
              </span>
            </span>
            <span className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={index === 0}
                onClick={() => move(wallet.id, 'up')}
                aria-label={`Move ${wallet.name} up`}
                className="text-xs px-3 py-1 rounded-full border border-white/10 text-[var(--abcpay-accent)] disabled:opacity-40"
              >
                Up
              </button>
              <button
                type="button"
                disabled={index === seedWallets.length - 1}
                onClick={() => move(wallet.id, 'down')}
                aria-label={`Move ${wallet.name} down`}
                className="text-xs px-3 py-1 rounded-full border border-white/10 text-[var(--abcpay-accent)] disabled:opacity-40"
              >
                Down
              </button>
            </span>
          </div>
        ))}
      </div>
      {saveFailed && (
        <p className="text-xs text-red-400 mt-3">
          The new order is shown, but this device could not save it.
        </p>
      )}
    </div>
  );
}
