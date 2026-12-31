import { useState, type FormEvent } from 'react';
import { useWallets, type SeedWallet } from '../context/WalletContext';

export function RenameSeedControl({ wallet }: { wallet: SeedWallet }) {
  const { renameSeedWallet } = useWallets();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(wallet.name);
  const [error, setError] = useState('');

  const close = () => {
    setOpen(false);
    setName(wallet.name);
    setError('');
  };

  const onSave = (e: FormEvent) => {
    e.preventDefault();
    try {
      renameSeedWallet(wallet.id, name);
      setOpen(false);
      setError('');
    } catch (err) {
      setError((err as Error).message || 'Could not rename this Wallet.');
    }
  };

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => {
          setName(wallet.name);
          setError('');
          setOpen(true);
        }}
        className="mt-3 block text-sm text-[var(--abcpay-accent)]"
      >
        Rename
      </button>
    );
  }

  return (
    <form onSubmit={onSave} className="mt-3 space-y-2.5 pt-3 border-t border-white/10">
      <label className="block text-xs text-[var(--abcpay-muted)]" htmlFor={`rename-${wallet.id}`}>
        Wallet name
      </label>
      <input
        id={`rename-${wallet.id}`}
        value={name}
        onChange={e => setName(e.target.value)}
        placeholder="Wallet name"
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        aria-label={`Rename ${wallet.name}`}
        className="w-full px-3 py-2 text-sm bg-[var(--abcpay-bg)] rounded-lg border border-white/10 outline-none focus:border-[var(--abcpay-accent)]"
      />
      {error && <p className="text-xs text-red-400">{error}</p>}
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={!name.trim()}
          className="px-3 py-1.5 rounded-full bg-[var(--abcpay-accent)] text-black text-xs disabled:opacity-40"
        >
          Save
        </button>
        <button
          type="button"
          onClick={close}
          className="px-3 py-1.5 rounded-full border border-white/15 text-xs"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
