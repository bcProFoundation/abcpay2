import { useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  isMnemonicCoin,
  XEC_NATIVE_COIN_TYPE,
  XEC_RAIPAY_COIN_TYPE,
  XEC_TOKEN_AWARE_COIN_TYPE
} from '@bcpros/abcpay-models';
import {
  createCredentials,
  isValidMnemonic,
  looksLikeLotusRecoveryInput,
  restoreCandidatesForMnemonic,
  seedIdForCredentials,
  signDiscoverCandidateProof,
  signMessage,
  singleSigRestoreCandidatesForMnemonic,
  sortAccounts,
  walletDisplayId
} from '@bcpros/abcpay-wallet-core';
import { api } from '../lib/api';
import { saveCredentials } from '../lib/credentials-store';
import { persistJoinRecord } from '../lib/proposal-verify';
import { importLotusRecoveryWallet } from '../lib/seed-accounts';
import { decryptEncryptedBackupFile } from '../lib/vault';
import {
  restoreCloudBackupWithPasskey,
  restoreCloudBackupWithPassword
} from '../lib/cloud-backup';
import { isPasskeySupported } from '../lib/passkey';
import {
  useWallets,
  walletFromResponse,
  accountDisplayTitle,
  accountNetworkLabel,
  type LocalAccount
} from '../context/WalletContext';

const SEED_ID_RE = /^(02|03)[0-9a-fA-F]{64}$/;

type RestoreTab = 'seed' | 'cloud' | 'file';

export function RestorePage() {
  const navigate = useNavigate();
  const { addAccounts } = useWallets();

  const [tab, setTab] = useState<RestoreTab>('seed');
  const [mnemonic, setMnemonic] = useState('');
  const [pin, setPin] = useState('');
  const [name, setName] = useState('Restored');
  const [includeEmptyPaths, setIncludeEmptyPaths] = useState(false);

  // Cloud backup restore state
  const [cloudHandle, setCloudHandle] = useState('');
  const [cloudPassword, setCloudPassword] = useState('');

  // File backup restore state
  const [fileText, setFileText] = useState('');
  const [fileName, setFileName] = useState('');
  const [filePassword, setFilePassword] = useState('');
  const fileReadSeqRef = useRef(0);

  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [restored, setRestored] = useState<LocalAccount[] | null>(null);

  const recoverSeedAccounts = async (
    rawPhrase: string,
    walletLabel: string,
    pinValue = '',
    includeEmpty = false
  ): Promise<LocalAccount[]> => {
    if (looksLikeLotusRecoveryInput(rawPhrase)) {
      return [await importLotusRecoveryWallet(rawPhrase, walletLabel)];
    }

    const phrase = rawPhrase.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!isValidMnemonic(phrase)) {
      throw new Error('Invalid recovery phrase or Lotus Recovery Code');
    }

    // A seed is a Wallet. Derive every Account under it (XEC 1899/899/145
    // and DOGE 3, single-sig 44' and multisig 48'), ask the server for all
    // Accounts in the DB, AND scan missing supported single-sig paths on-chain
    // so Cashtab / external BIP39 seeds and unindexed paths recover automatically.
    const candidates = restoreCandidatesForMnemonic(phrase);
    const singleSigCandidates = singleSigRestoreCandidatesForMnemonic(phrase);
    const byCopayer = new Map(candidates.map(c => [c.copayerId, c]));
    const byXpub = new Map(candidates.map(c => [c.xPubKey, c]));
    const seedId = seedIdForCredentials(candidates[0]);
    const label = walletLabel.trim() || 'Restored';

    const discoverCandidates = singleSigCandidates.map(c => ({
      coin: c.coin,
      coinType: c.coinType!,
      xPubKey: c.xPubKey,
      requestPubKey: c.requestPubKey,
      walletPubKey: c.walletPubKey,
      name: label,
      copayerName: label,
      copayerSignature: signMessage([label, c.xPubKey, c.requestPubKey].join('|'), c.walletPrivKey),
      ownershipProof: signDiscoverCandidateProof(c)
    }));

    const recovered = (
      await api.recoverWallets({
        copayerIds: [...byCopayer.keys()],
        xPubKeys: [...byXpub.keys()],
        requestPubKeys: [seedId],
        discoverCandidates,
        includeEmptyPaths: includeEmpty
      })
    ).wallets;
    const byAccountId = new Map(recovered.map(w => [w.id, w]));
    const matches = [...byAccountId.values()];

    const trimmedPin = pinValue.trim();
    if (trimmedPin && SEED_ID_RE.test(trimmedPin)) {
      const seeded = (
        await api.recoverWallets({ requestPubKeys: [trimmedPin.toLowerCase()] })
      ).wallets;
      for (const info of seeded) {
        if (!byAccountId.has(info.id)) matches.push(info);
      }
    } else if (trimmedPin) {
      const info = await api.getJoinInfo(trimmedPin);
      if (!isMnemonicCoin(info.coin)) {
        throw new Error('Lotus v2 wallets use a Recovery Code');
      }
      const isMultisig = info.n > 1;
      let creds = createCredentials({
        coin: info.coin,
        mnemonic: phrase,
        isMultisig,
        usePurpose48: isMultisig,
        coinType: info.coinType
      });

      if (!info.coinType && info.coin === 'xec') {
        const fallbackTypes = [
          isMultisig ? XEC_TOKEN_AWARE_COIN_TYPE : XEC_NATIVE_COIN_TYPE,
          XEC_RAIPAY_COIN_TYPE
        ];
        for (const coinType of fallbackTypes) {
          const candidate = createCredentials({
            coin: info.coin,
            mnemonic: phrase,
            isMultisig,
            usePurpose48: isMultisig,
            coinType
          });
          try {
            const probe = await api.probeJoinWallet(info.id, {
              name: walletLabel,
              coin: info.coin,
              xPubKey: candidate.xPubKey,
              requestPubKey: candidate.requestPubKey
            });
            if (probe.copayerExists) {
              creds = candidate;
              break;
            }
          } catch {
            // try next variant
          }
        }
      }
      byCopayer.set(creds.copayerId, creds);
      if (!byAccountId.has(info.id)) {
        matches.push({ ...info, copayerId: creds.copayerId });
      }
    }

    const restoredAccounts: LocalAccount[] = [];
    for (const info of matches) {
      if (!isMnemonicCoin(info.coin)) continue;
      const isMultisig = info.n > 1;
      const creds =
        byCopayer.get(info.copayerId) ??
        createCredentials({
          coin: info.coin,
          mnemonic: phrase,
          isMultisig,
          usePurpose48: isMultisig,
          coinType: info.coinType
        });

      let accountResponse;
      try {
        accountResponse = await api.getWallet({
          walletId: info.id,
          copayerId: info.copayerId,
          requestPrivKey: creds.requestPrivKey
        });
      } catch {
        const joined = await api.joinWallet(info.id, {
          name: walletLabel,
          coin: info.coin,
          xPubKey: creds.xPubKey,
          requestPubKey: creds.requestPubKey
        });
        accountResponse = 'wallet' in joined ? joined.wallet : joined;
      }

      const matchedCopayer = accountResponse.copayers?.find(c => c.id === info.copayerId);
      const effectiveCreds = (matchedCopayer && byXpub.get(matchedCopayer.xPubKey)) || creds;

      persistJoinRecord(info.id, [
        effectiveCreds.xPubKey,
        ...(accountResponse.copayers ?? []).map(c => c.xPubKey)
      ]);
      await saveCredentials(
        info.id,
        JSON.stringify({
          walletId: info.id,
          copayerId: info.copayerId,
          coin: info.coin,
          m: info.m,
          n: info.n,
          keys: {
            mnemonic: effectiveCreds.mnemonic,
            xPrivKey: effectiveCreds.xPrivKey,
            xPubKey: effectiveCreds.xPubKey,
            requestPrivKey: effectiveCreds.requestPrivKey,
            requestPubKey: effectiveCreds.requestPubKey,
            copayerId: info.copayerId,
            walletPrivKey: effectiveCreds.walletPrivKey,
            walletPubKey: effectiveCreds.walletPubKey,
            coinType: effectiveCreds.coinType ?? info.coinType,
            accountPath: effectiveCreds.accountPath
          }
        })
      );
      restoredAccounts.push(
        walletFromResponse(accountResponse, info.copayerId, walletLabel, {
          creds: effectiveCreds,
          coinType: effectiveCreds.coinType ?? info.coinType,
          seedId: seedIdForCredentials(effectiveCreds),
          walletName: walletLabel
        })
      );
    }

    return restoredAccounts;
  };

  const finishRestore = (accounts: LocalAccount[]) => {
    if (accounts.length === 0) {
      setError('No Accounts found for this seed on the server');
      return;
    }
    const sorted = sortAccounts(accounts);
    addAccounts(sorted);
    setRestored(sorted);
  };

  const onSeedSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    setRestored(null);
    try {
      const accounts = await recoverSeedAccounts(
        mnemonic,
        name || 'Restored',
        pin,
        includeEmptyPaths
      );
      finishRestore(accounts);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const onCloudPasswordSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    setRestored(null);
    try {
      const { payload } = await restoreCloudBackupWithPassword({
        handle: cloudHandle,
        password: cloudPassword
      });
      const allAccounts: LocalAccount[] = [];
      for (const seed of payload.seeds) {
        const accounts = seed.recoveryCode
          ? [await importLotusRecoveryWallet(seed.recoveryCode, seed.walletName || 'Restored')]
          : await recoverSeedAccounts(seed.mnemonic, seed.walletName || 'Restored');
        allAccounts.push(...accounts);
      }
      setCloudPassword('');
      finishRestore(allAccounts);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const onCloudPasskeyRestore = async () => {
    if (!cloudHandle.trim()) {
      setError('Enter your recovery handle first');
      return;
    }
    setLoading(true);
    setError('');
    setRestored(null);
    try {
      const { payload } = await restoreCloudBackupWithPasskey({ handle: cloudHandle });
      const allAccounts: LocalAccount[] = [];
      for (const seed of payload.seeds) {
        const accounts = seed.recoveryCode
          ? [await importLotusRecoveryWallet(seed.recoveryCode, seed.walletName || 'Restored')]
          : await recoverSeedAccounts(seed.mnemonic, seed.walletName || 'Restored');
        allAccounts.push(...accounts);
      }
      finishRestore(allAccounts);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const onFileSelected = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    const seq = ++fileReadSeqRef.current;
    setFileName('');
    setFileText('');
    setError('');
    if (!file) return;
    try {
      const text = await file.text();
      if (seq !== fileReadSeqRef.current) return;
      setFileName(file.name);
      setFileText(text);
    } catch {
      if (seq !== fileReadSeqRef.current) return;
      setError('Failed to read selected backup file');
    }
  };

  const onFileSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!fileText) {
      setError('Select an .abcpay.enc backup file first');
      return;
    }
    setLoading(true);
    setError('');
    setRestored(null);
    try {
      const payload = await decryptEncryptedBackupFile(fileText, filePassword);
      const allAccounts: LocalAccount[] = [];
      for (const seed of payload.seeds) {
        const accounts = seed.recoveryCode
          ? [await importLotusRecoveryWallet(seed.recoveryCode, seed.walletName || 'Restored')]
          : await recoverSeedAccounts(seed.mnemonic, seed.walletName || 'Restored');
        allAccounts.push(...accounts);
      }
      setFilePassword('');
      finishRestore(allAccounts);
    } catch (err) {
      setError((err as Error).message || 'Failed to decrypt backup file');
    } finally {
      setLoading(false);
    }
  };

  if (restored) {
    const seedId = restored[0]?.seedId;
    return (
      <div className="max-w-lg mx-auto">
        <header className="px-4 py-4 border-b border-white/10">
          <h1 className="text-lg font-medium text-center">Wallet Restored</h1>
        </header>
        <div className="px-4 py-6 space-y-4">
          <p className="text-sm text-[var(--abcpay-muted)]">
            A seed is a Wallet{seedId ? ` (${walletDisplayId(seedId)})` : ''}. We recovered{' '}
            {restored.length} {restored.length === 1 ? 'Account' : 'Accounts'} under it —
            single-sig and multisig, across every derivation (1899, 899, 145, DOGE). Each
            Account shows its path and coin; tokens live under each Account and are hidden
            until you enable them in Settings.
          </p>
          <div className="space-y-2">
            {restored.map(account => (
              <button
                key={account.id}
                type="button"
                onClick={() => navigate(`/wallet/${account.id}`)}
                className="w-full text-left p-4 bg-[var(--abcpay-surface)] rounded-xl hover:bg-[var(--abcpay-surface-2)]"
              >
                <span className="font-medium font-mono">
                  Account {accountNetworkLabel(account.coin)} {accountDisplayTitle(account)}
                </span>
                <span className="block text-xs text-[var(--abcpay-muted)] mt-1">
                  {account.coin.toUpperCase()}
                  {account.network && account.network !== 'livenet' ? ` · ${account.network}` : ''}
                  {' · '}
                  {account.status}
                </span>
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => navigate('/')}
            className="w-full py-4 bg-[var(--abcpay-accent)] rounded-xl font-medium"
          >
            Go to Wallet
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-lg mx-auto">
      <header className="px-4 py-4 border-b border-white/10">
        <h1 className="text-lg font-medium text-center">Restore Wallet</h1>
      </header>

      <div className="px-4 pt-5">
        <div className="grid grid-cols-3 gap-1.5 p-1 bg-[var(--abcpay-surface)] rounded-xl">
          {(
            [
              ['seed', 'Seed / Code'],
              ['cloud', 'Cloud Backup'],
              ['file', 'Backup File']
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => {
                setTab(id);
                setError('');
              }}
              className={`py-2 text-xs font-medium rounded-lg transition-colors ${
                tab === id
                  ? 'bg-[var(--abcpay-accent)] text-black'
                  : 'text-[var(--abcpay-muted)] hover:text-white'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {tab === 'seed' && (
        <form onSubmit={onSeedSubmit} className="px-4 py-6 space-y-5">
          <p className="text-sm text-[var(--abcpay-muted)]">
            Import a 12-word seed phrase from AbcPay, <strong>Cashtab</strong>, RaiPay, or any
            standard BIP39 wallet. A Lotus v2 Recovery Code or Recovery Shares restore a
            Lotus-only wallet. Seed imports recover every supported path (XEC 1899, 899, 145
            and DOGE 3). Private keys stay on this device.
          </p>
          <textarea
            value={mnemonic}
            onChange={e => setMnemonic(e.target.value)}
            rows={4}
            placeholder="twelve words, or a Lotus Recovery Code …"
            className="w-full px-4 py-3 bg-[var(--abcpay-surface)] rounded-xl border border-white/10 outline-none focus:border-[var(--abcpay-accent)]"
          />
          <input
            value={name}
            onChange={e => setName(e.target.value)}
            placeholder="Wallet name"
            className="w-full px-4 py-3 bg-[var(--abcpay-surface)] rounded-xl border border-white/10 outline-none focus:border-[var(--abcpay-accent)]"
          />
          <label className="flex items-start gap-2.5 text-xs text-[var(--abcpay-muted)] cursor-pointer">
            <input
              type="checkbox"
              checked={includeEmptyPaths}
              onChange={e => setIncludeEmptyPaths(e.target.checked)}
              className="mt-0.5 w-4 h-4 shrink-0"
            />
            <span>
              Also create empty Accounts for all supported paths (XEC{' '}
              <code className="font-mono">m/44&apos;/1899&apos;/0&apos;</code>,{' '}
              <code className="font-mono">899&apos;</code>,{' '}
              <code className="font-mono">145&apos;</code> &amp; DOGE{' '}
              <code className="font-mono">3&apos;</code>), even if unused on-chain.
            </span>
          </label>
          <details className="text-sm text-[var(--abcpay-muted)]">
            <summary className="cursor-pointer">Advanced: pin a Wallet (seed) ID</summary>
            <input
              value={pin}
              onChange={e => setPin(e.target.value)}
              placeholder="Wallet (seed) ID — or a legacy account ID"
              className="mt-3 w-full px-4 py-3 bg-[var(--abcpay-surface)] rounded-xl border border-white/10 font-mono text-sm outline-none focus:border-[var(--abcpay-accent)]"
            />
          </details>
          {error && <p className="text-red-400 text-sm">{error}</p>}
          <button
            type="submit"
            disabled={loading}
            className="w-full py-4 bg-[var(--abcpay-accent)] text-black rounded-xl font-medium disabled:opacity-50"
          >
            {loading ? 'Scanning DB & blockchain…' : 'Import / Restore Wallet'}
          </button>
        </form>
      )}

      {tab === 'cloud' && (
        <form onSubmit={onCloudPasswordSubmit} className="px-4 py-6 space-y-4">
          <p className="text-sm text-[var(--abcpay-muted)]">
            Fetch your zero-knowledge encrypted backup from the server and decrypt it locally with
            your cloud backup password or enrolled passkey.
          </p>
          <input
            value={cloudHandle}
            onChange={e => setCloudHandle(e.target.value)}
            placeholder="Recovery handle (email or label)"
            disabled={loading}
            className="w-full px-4 py-3 bg-[var(--abcpay-surface)] rounded-xl border border-white/10 outline-none focus:border-[var(--abcpay-accent)]"
          />
          <input
            type="password"
            value={cloudPassword}
            onChange={e => setCloudPassword(e.target.value)}
            placeholder="Cloud backup password"
            autoComplete="current-password"
            disabled={loading}
            className="w-full px-4 py-3 bg-[var(--abcpay-surface)] rounded-xl border border-white/10 outline-none focus:border-[var(--abcpay-accent)]"
          />
          {error && <p className="text-red-400 text-sm">{error}</p>}
          <button
            type="submit"
            disabled={loading || !cloudHandle || !cloudPassword}
            className="w-full py-3.5 bg-[var(--abcpay-accent)] text-black rounded-xl font-medium disabled:opacity-50"
          >
            {loading ? 'Decrypting & restoring…' : 'Restore with Password'}
          </button>
          {isPasskeySupported() && (
            <button
              type="button"
              disabled={loading || !cloudHandle}
              onClick={() => void onCloudPasskeyRestore()}
              className="w-full py-3.5 border border-white/15 rounded-xl font-medium text-sm text-[var(--abcpay-accent)] disabled:opacity-50"
            >
              Restore with Passkey
            </button>
          )}
        </form>
      )}

      {tab === 'file' && (
        <form onSubmit={onFileSubmit} className="px-4 py-6 space-y-4">
          <p className="text-sm text-[var(--abcpay-muted)]">
            Import a locally exported <code className="font-mono">.abcpay.enc</code> encrypted
            backup file. Decryption happens entirely in your browser.
          </p>
          <label className="block p-4 bg-[var(--abcpay-surface)] rounded-xl border border-dashed border-white/20 text-center cursor-pointer hover:bg-[var(--abcpay-surface-2)]">
            <span className="text-sm text-[var(--abcpay-accent)]">
              {fileName || 'Choose .abcpay.enc file'}
            </span>
            <input
              type="file"
              accept=".enc,.json,application/json"
              onChange={e => void onFileSelected(e)}
              className="hidden"
            />
          </label>
          <input
            type="password"
            value={filePassword}
            onChange={e => setFilePassword(e.target.value)}
            placeholder="Backup file password"
            autoComplete="current-password"
            disabled={loading}
            className="w-full px-4 py-3 bg-[var(--abcpay-surface)] rounded-xl border border-white/10 outline-none focus:border-[var(--abcpay-accent)]"
          />
          {error && <p className="text-red-400 text-sm">{error}</p>}
          <button
            type="submit"
            disabled={loading || !fileText || !filePassword}
            className="w-full py-3.5 bg-[var(--abcpay-accent)] text-black rounded-xl font-medium disabled:opacity-50"
          >
            {loading ? 'Decrypting & restoring…' : 'Decrypt & Restore File'}
          </button>
        </form>
      )}
    </div>
  );
}
