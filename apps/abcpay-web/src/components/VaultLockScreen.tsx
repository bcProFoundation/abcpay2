import { useState, type FormEvent } from 'react';
import { useVault } from '../context/VaultContext';

export function VaultLockScreen() {
  const { unlockWithPassword, unlockWithPasskey, passkeys, passkeySupported } = useVault();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const handlePasswordUnlock = async (e: FormEvent) => {
    e.preventDefault();
    if (!password) return;
    setBusy(true);
    setError('');
    try {
      await unlockWithPassword(password);
      setPassword('');
    } catch {
      setError('Incorrect vault password');
    } finally {
      setBusy(false);
    }
  };

  const handlePasskeyUnlock = async () => {
    setBusy(true);
    setError('');
    try {
      await unlockWithPasskey();
    } catch (err) {
      setError((err as Error).message || 'Passkey unlock failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm bg-[var(--abcpay-surface)] border border-white/10 rounded-2xl p-6 space-y-5">
        <div className="text-center space-y-1">
          <p className="text-xs uppercase tracking-widest text-[var(--abcpay-accent)]">
            AbcPay Vault Locked
          </p>
          <h1 className="text-xl font-semibold">Unlock your wallet</h1>
          <p className="text-xs text-[var(--abcpay-muted)]">
            Your seeds are encrypted locally with AES-256-GCM. Enter your vault password
            {passkeys.length > 0 && passkeySupported ? ' or use your passkey' : ''} to continue.
          </p>
        </div>

        <form onSubmit={handlePasswordUnlock} className="space-y-3">
          <div>
            <label className="block text-xs text-[var(--abcpay-muted)] mb-1">
              Vault password
            </label>
            <input
              type="password"
              value={password}
              onChange={e => setPassword(e.target.value)}
              autoComplete="current-password"
              autoFocus
              placeholder="Enter vault password"
              disabled={busy}
              className="w-full px-3.5 py-2.5 bg-[var(--abcpay-surface-2)] rounded-xl border border-white/10 focus:outline-none focus:border-[var(--abcpay-accent)]"
            />
          </div>

          {error && <p className="text-xs text-red-400">{error}</p>}

          <button
            type="submit"
            disabled={busy || !password}
            className="w-full py-2.5 rounded-full bg-[var(--abcpay-accent)] text-black font-medium text-sm disabled:opacity-50"
          >
            {busy ? 'Unlocking…' : 'Unlock Vault'}
          </button>
        </form>

        {passkeys.length > 0 && passkeySupported && (
          <div className="pt-2 border-t border-white/10">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handlePasskeyUnlock()}
              className="w-full py-2.5 rounded-full border border-white/15 text-sm font-medium text-[var(--abcpay-accent)] hover:bg-white/5 disabled:opacity-50"
            >
              Unlock with Passkey
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
