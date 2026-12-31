import { useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { COIN_CONFIGS, mnemonicCoins, type SupportedCoin } from '@bcpros/abcpay-models';
import { CoinIcon } from './ui';
import { useWallets, type SeedWallet } from '../context/WalletContext';
import { removeCredentials } from '../lib/credentials-store';
import {
  enableCoinForSeed,
  importLotusRecoveryWallet,
  importSeedAccounts,
  isLotusRecoveryInput
} from '../lib/seed-accounts';

function mnemonicForSeed(
  wallet: SeedWallet,
  credentialsFor: (accountId: string) => { mnemonic?: string; lotusSeedHex?: string } | undefined
): string | undefined {
  for (const account of wallet.accounts) {
    const mnemonic = credentialsFor(account.id)?.mnemonic;
    if (mnemonic) return mnemonic;
  }
  return undefined;
}

function isLotusRecoveryWallet(
  wallet: SeedWallet,
  credentialsFor: (accountId: string) => { lotusSeedHex?: string; recoveryCode?: string } | undefined
): boolean {
  return wallet.accounts.some(account => {
    const creds = credentialsFor(account.id);
    return Boolean(creds?.lotusSeedHex || creds?.recoveryCode);
  });
}

export function SeedSettingsSection() {
  const { seedWallets, credentialsFor, addAccounts, captureSeedEpoch, isSeedEpochCurrent } =
    useWallets();
  const [phrase, setPhrase] = useState('');
  const [walletName, setWalletName] = useState('');
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState('');
  const [importMsg, setImportMsg] = useState('');
  const [coinBusy, setCoinBusy] = useState<string | null>(null);
  const [coinError, setCoinError] = useState('');

  const seeds = useMemo(() => seedWallets, [seedWallets]);

  const onImport = async (e: FormEvent) => {
    e.preventDefault();
    setImportBusy(true);
    setImportError('');
    setImportMsg('');
    try {
      if (isLotusRecoveryInput(phrase)) {
        const account = await importLotusRecoveryWallet(phrase, walletName || 'Lotus');
        addAccounts([account]);
        setPhrase('');
        setWalletName('');
        setImportMsg('Added a Lotus-only wallet from the Recovery Code.');
        return;
      }
      const accounts = await importSeedAccounts(phrase, walletName || 'Imported', true);
      addAccounts(accounts);
      setPhrase('');
      setWalletName('');
      setImportMsg(
        `Added ${accounts.length} ${accounts.length === 1 ? 'Account' : 'Accounts'} from the new seed.`
      );
    } catch (err) {
      setImportError((err as Error).message);
    } finally {
      setImportBusy(false);
    }
  };

  const onEnableCoin = async (wallet: SeedWallet, coin: SupportedCoin) => {
    if (isLotusRecoveryWallet(wallet, credentialsFor)) {
      setCoinError('A Lotus Recovery Code wallet supports Lotus v2 only.');
      return;
    }
    const mnemonic = mnemonicForSeed(wallet, credentialsFor);
    if (!mnemonic) {
      setCoinError('This seed is not available on this device, so coins cannot be enabled.');
      return;
    }
    const key = `${wallet.id}:${coin}`;
    const epoch = captureSeedEpoch(wallet.id);
    setCoinBusy(key);
    setCoinError('');
    try {
      const account = await enableCoinForSeed({
        mnemonic,
        coin,
        walletName: wallet.name,
        copayerName: wallet.accounts[0]?.copayerName || wallet.name
      });
      if (!isSeedEpochCurrent(wallet.id, epoch)) {
        await removeCredentials(account.id);
        return;
      }
      addAccounts([account]);
    } catch (err) {
      setCoinError((err as Error).message);
    } finally {
      setCoinBusy(null);
    }
  };

  return (
    <>
      <div className="p-4 bg-[var(--abcpay-surface)] rounded-xl space-y-3">
        <p className="font-medium">Add a new seed</p>
        <p className="text-xs text-[var(--abcpay-muted)]">
          Create a fresh seed, import a 12-word phrase, or import a Lotus Recovery Code.
          Existing Wallets stay on this device.
        </p>
        <Link
          to="/create-wallet"
          className="block w-full py-3 text-center bg-[var(--abcpay-accent)] text-black rounded-xl font-medium"
        >
          Create new seed
        </Link>
        <form onSubmit={onImport} className="space-y-3">
          <textarea
            value={phrase}
            onChange={e => setPhrase(e.target.value)}
            rows={3}
            placeholder="twelve words, or a Lotus Recovery Code …"
            className="w-full px-4 py-3 bg-[var(--abcpay-bg)] rounded-xl border border-white/10 outline-none focus:border-[var(--abcpay-accent)]"
          />
          <input
            value={walletName}
            onChange={e => setWalletName(e.target.value)}
            placeholder="Wallet name"
            className="w-full px-4 py-3 bg-[var(--abcpay-bg)] rounded-xl border border-white/10 outline-none focus:border-[var(--abcpay-accent)]"
          />
          {importError && <p className="text-red-400 text-sm">{importError}</p>}
          {importMsg && <p className="text-sm text-[var(--abcpay-accent)]">{importMsg}</p>}
          <button
            type="submit"
            disabled={importBusy || !phrase.trim()}
            className="w-full py-3 rounded-xl border border-white/10 font-medium disabled:opacity-50"
          >
            {importBusy ? 'Importing…' : 'Import seed or Recovery Code'}
          </button>
        </form>
      </div>

      <div className="p-4 bg-[var(--abcpay-surface)] rounded-xl space-y-4">
        <div>
          <p className="font-medium">Supported coins</p>
          <p className="text-xs text-[var(--abcpay-muted)] mt-1">
            Enable coins for each existing Wallet. This creates the default single-sig Account
            for that coin under the same seed. Lotus v2 needs its own Recovery Code wallet.
          </p>
        </div>
        {seeds.length === 0 ? (
          <p className="text-sm text-[var(--abcpay-muted)]">No Wallet on this device yet.</p>
        ) : (
          seeds.map(wallet => {
            const enabled = new Set(wallet.accounts.map(account => account.coin));
            const lotusOnly = isLotusRecoveryWallet(wallet, credentialsFor);
            const coins = lotusOnly ? (['xpi'] as const) : mnemonicCoins;
            return (
              <div key={wallet.id} className="space-y-2">
                <p className="text-sm font-medium">{wallet.name}</p>
                {lotusOnly && (
                  <p className="text-xs text-[var(--abcpay-muted)]">
                    Lotus Recovery Code wallet — Lotus v2 only.
                  </p>
                )}
                {coins.map(coin => {
                  const on = enabled.has(coin);
                  const busy = coinBusy === `${wallet.id}:${coin}`;
                  return (
                    <label
                      key={coin}
                      className="flex items-center justify-between gap-3 cursor-pointer"
                    >
                      <span className="flex items-center gap-2.5 text-sm">
                        <CoinIcon coin={coin} className="w-6 h-6" />
                        {COIN_CONFIGS[coin].name}
                      </span>
                      <input
                        type="checkbox"
                        checked={on}
                        disabled={on || busy || coinBusy !== null}
                        onChange={() => {
                          if (!on) void onEnableCoin(wallet, coin);
                        }}
                        className="w-5 h-5 shrink-0"
                      />
                    </label>
                  );
                })}
              </div>
            );
          })
        )}
        {coinError && <p className="text-red-400 text-sm">{coinError}</p>}
      </div>
    </>
  );
}
