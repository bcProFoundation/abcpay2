import { useState, type FormEvent } from 'react';
import { useWallets, type SeedWallet } from '../context/WalletContext';

/** True when the typed confirmation matches the Wallet name shown in Settings. */
export function walletNameMatchesConfirmation(typed: string, walletName: string): boolean {
  const expected = walletName.trim();
  return expected.length > 0 && typed.trim() === expected;
}

export function RemoveSeedControl({ wallet }: { wallet: SeedWallet }) {
  const { removeSeedWallet } = useWallets();
  const [open, setOpen] = useState(false);
  const [typedName, setTypedName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const confirmed = walletNameMatchesConfirmation(typedName, wallet.name);

  const close = () => {
    if (busy) return;
    setOpen(false);
    setTypedName('');
    setError('');
  };

  const onRemove = async (e: FormEvent) => {
    e.preventDefault();
    if (!confirmed || busy) return;
    setBusy(true);
    setError('');
    try {
      await removeSeedWallet(wallet.id);
    } catch (err) {
      setError((err as Error).message || 'Could not remove this seed from this device.');
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="mt-3 block text-sm text-red-400"
      >
        Remove seed
      </button>
    );
  }

  return (
    <form onSubmit={onRemove} className="mt-3 space-y-2.5 pt-3 border-t border-white/10">
      <p className="text-xs text-[var(--abcpay-muted)]">
        This removes the seed and every Account under it from this device. Funds stay on
        chain if you still have the seed phrase or Recovery Code. Type the Wallet name{' '}
        <span className="font-medium text-white">{wallet.name}</span> to confirm.
      </p>
      <input
        value={typedName}
        onChange={e => setTypedName(e.target.value)}
        placeholder="Wallet name"
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        disabled={busy}
        aria-label={`Type ${wallet.name} to confirm removing this seed`}
        className="w-full px-3 py-2 text-sm bg-[var(--abcpay-bg)] rounded-lg border border-white/10 outline-none focus:border-[var(--abcpay-accent)]"
      />
      {error && <p className="text-xs text-red-400">{error}</p>}
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={!confirmed || busy}
          className="px-3 py-1.5 rounded-full bg-red-500/80 text-white text-xs disabled:opacity-40"
        >
          {busy ? 'Removing…' : 'Remove seed'}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={close}
          className="px-3 py-1.5 rounded-full border border-white/15 text-xs"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
