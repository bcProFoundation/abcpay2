import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { isTokenVisible, walletDisplayId } from '@bcpros/abcpay-wallet-core';
import {
  useWallets,
  accountDisplayTitle,
  accountNetworkLabel,
  labelForAccount
} from '../context/WalletContext';
import { useNotifications } from '../context/NotificationContext';
import { TokenIcon } from '../components/TokenIcon';
import { SecuritySettingsSection } from '../components/SecuritySettingsSection';
import { SeedSettingsSection } from '../components/SeedSettingsSection';
import { RemoveSeedControl } from '../components/RemoveSeedControl';
import { RenameSeedControl } from '../components/RenameSeedControl';
import { API_URL } from '../lib/api';
import { tokenLabel } from '../lib/token-format';
import { IosHomeScreenNotice } from '../components/IosHomeScreenNotice';
import {
  applyWebUpdate,
  checkServerAgainstGitHub,
  checkWebBuild,
  currentBundleName,
  runningCommit,
  type GitHubBuildCheck,
  type GitHubBuildStatus,
  type WebBuildStatus
} from '../lib/webBuild';

export function SettingsPage() {
  const {
    seedWallets,
    activeAccount,
    setActiveAccount,
    credentialsFor,
    removeAccount,
    moveSeedWallet,
    tokenVisibility,
    setTokenVisible,
    knownTokens
  } = useWallets();
  const [orderSaveFailed, setOrderSaveFailed] = useState(false);
  const {
    permission,
    notificationsEnabled,
    serviceWorkerReady,
    pushRegisteredCount,
    enableNotifications,
    disableNotifications,
    canInstallPwa,
    isStandalone,
    promptInstallPwa
  } = useNotifications();

  const notificationStatusLabel =
    permission === 'unsupported'
      ? 'Unsupported in this browser'
      : permission === 'denied'
        ? 'Blocked in browser site settings'
        : notificationsEnabled
          ? `Registered (${pushRegisteredCount} ${pushRegisteredCount === 1 ? 'Account' : 'Accounts'})`
          : 'Disabled';

  return (
    <div className="max-w-lg mx-auto">
      <header className="px-4 py-4 border-b border-white/10">
        <h1 className="text-lg font-medium text-center">Settings</h1>
      </header>
      <IosHomeScreenNotice />

      <div className="px-4 py-6 space-y-2">
        <SettingsItem label="Account server" value={API_URL} />
        <SettingsItem label="Supported coins" value="XEC, DOGE, XPI" />
        <VersionSettingsItem />

        <div className="p-4 bg-[var(--abcpay-surface)] rounded-xl">
          <div className="flex items-center justify-between gap-3">
            <div>
              <p className="font-medium">Notifications</p>
              <p className="text-xs text-[var(--abcpay-muted)] mt-0.5">
                {notificationStatusLabel}
                {serviceWorkerReady ? ' · Service Worker active' : ''}
              </p>
            </div>
            {permission !== 'unsupported' && permission !== 'denied' && (
              <button
                type="button"
                onClick={() =>
                  void (notificationsEnabled ? disableNotifications() : enableNotifications())
                }
                className="text-xs px-3 py-1.5 rounded-full border border-white/10 text-[var(--abcpay-accent)] shrink-0"
              >
                {notificationsEnabled ? 'Disable' : 'Enable'}
              </button>
            )}
          </div>
        </div>

        <div className="p-4 bg-[var(--abcpay-surface)] rounded-xl">
          <div className="flex items-center justify-between gap-3">
            <div>
              <p className="font-medium">Progressive Web App (PWA)</p>
              <p className="text-xs text-[var(--abcpay-muted)] mt-0.5">
                {isStandalone
                  ? 'Installed (running in standalone window)'
                  : canInstallPwa
                    ? 'Ready to install as a standalone app'
                    : 'Installable from your browser menu (Install AbcPay / Add to Home Screen)'}
              </p>
            </div>
            {canInstallPwa && (
              <button
                type="button"
                onClick={() => void promptInstallPwa()}
                className="text-xs px-3 py-1.5 rounded-full border border-white/10 text-[var(--abcpay-accent)] shrink-0"
              >
                Install App
              </button>
            )}
          </div>
        </div>

        <Link
          to="/restore"
          className="block p-4 bg-[var(--abcpay-surface)] rounded-xl hover:bg-[var(--abcpay-surface-2)]"
        >
          Restore Wallet (seed phrase, cloud backup, or encrypted file)
        </Link>

        <SecuritySettingsSection />

        {orderSaveFailed && seedWallets.length >= 2 && (
          <p className="text-xs text-red-400 px-1">
            The new order is shown, but this device could not save it.
          </p>
        )}

        {seedWallets.map((wallet, index) => (
          <div key={wallet.id} className="p-4 bg-[var(--abcpay-surface)] rounded-xl">
            <div className="flex items-start justify-between gap-3 mb-1">
              <p className="font-medium min-w-0 truncate">{wallet.name}</p>
              {seedWallets.length >= 2 && (
                <span className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={index === 0}
                    onClick={() => setOrderSaveFailed(!moveSeedWallet(wallet.id, 'up'))}
                    aria-label={`Move ${wallet.name} up`}
                    className="text-xs px-3 py-1 rounded-full border border-white/10 text-[var(--abcpay-accent)] disabled:opacity-40"
                  >
                    Up
                  </button>
                  <button
                    type="button"
                    disabled={index === seedWallets.length - 1}
                    onClick={() => setOrderSaveFailed(!moveSeedWallet(wallet.id, 'down'))}
                    aria-label={`Move ${wallet.name} down`}
                    className="text-xs px-3 py-1 rounded-full border border-white/10 text-[var(--abcpay-accent)] disabled:opacity-40"
                  >
                    Down
                  </button>
                </span>
              )}
            </div>
            <p className="text-xs text-[var(--abcpay-muted)] font-mono mb-1">
              {walletDisplayId(wallet.id)}
            </p>
            <p className="text-xs text-[var(--abcpay-muted)] mb-3">
              {wallet.groupedAccounts.length}{' '}
              {wallet.groupedAccounts.length === 1 ? 'Account' : 'Accounts'} across coins
              (HD path). Pick one to make it current.
            </p>
            <div className="space-y-2">
              {wallet.groupedAccounts.map(group => {
                const entry = group.entries[0];
                const isCurrent = group.entries.some(e => e.id === activeAccount?.id);
                return (
                  <div key={group.key} className="flex items-center justify-between gap-3">
                    <span className={`text-sm truncate ${isCurrent ? 'font-medium' : ''}`}>
                      <span className="font-mono">
                        Account {accountNetworkLabel(group.coin)}{' '}
                        {accountDisplayTitle({ ...entry, accountPath: group.accountPath })}
                        {isCurrent ? ' · current' : ''}
                      </span>
                      {group.network !== 'livenet' && (
                        <span className="block text-xs text-[var(--abcpay-muted)]">
                          {group.network}
                        </span>
                      )}
                    </span>
                    {!isCurrent && (
                      <button
                        type="button"
                        onClick={() => setActiveAccount(entry.id)}
                        className="text-xs px-3 py-1 rounded-full border border-white/10 text-[var(--abcpay-accent)] shrink-0"
                      >
                        Use
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
            <RenameSeedControl wallet={wallet} />
            <RemoveSeedControl wallet={wallet} />
          </div>
        ))}

        {seedWallets.map(wallet => {
          const first = wallet.accounts[0];
          const creds = first ? credentialsFor(first.id) : undefined;
          return (
            <details key={wallet.id} className="p-4 bg-[var(--abcpay-surface)] rounded-xl">
              <summary className="cursor-pointer font-medium">
                {creds?.recoveryCode ? 'Wallet backup (Recovery Code)' : 'Wallet backup (seed)'}
              </summary>
              <p className="text-xs text-[var(--abcpay-muted)] mt-2 font-mono">
                {walletDisplayId(wallet.id)}
              </p>
              {creds?.recoveryCode ? (
                <p className="mt-3 font-mono text-xs leading-6 break-all">{creds.recoveryCode}</p>
              ) : creds?.mnemonic ? (
                <p className="mt-3 font-mono text-xs leading-6">{creds.mnemonic}</p>
              ) : (
                <p className="mt-3 text-sm text-[var(--abcpay-muted)]">No keys stored on this device.</p>
              )}
              <div className="mt-3 space-y-1">
                {wallet.accounts.map(account => (
                  <button
                    key={account.id}
                    type="button"
                    onClick={() => removeAccount(account.id)}
                    className="block text-sm text-red-400"
                  >
                    Remove Account {labelForAccount(account)} from this device
                  </button>
                ))}
              </div>
            </details>
          );
        })}

        <SeedSettingsSection />

        <div className="p-4 bg-[var(--abcpay-surface)] rounded-xl">
          <p className="font-medium mb-1">Tokens</p>
          <p className="text-xs text-[var(--abcpay-muted)] mb-3">
            App-level setting — applies to every Account in this app. Tokens are hidden by
            default; tick the ones you want to show under each Account. History shows a
            ticker first for enabled tokens. Disabled tokens show the token id, then the
            ticker, with a note to enable them here.
          </p>
          {knownTokens.length === 0 ? (
            <p className="text-sm text-[var(--abcpay-muted)]">
              No tokens held yet. Tokens you receive will appear here to opt in.
            </p>
          ) : (
            <div className="space-y-2">
              {knownTokens.map(token => (
                <label
                  key={token.tokenId}
                  className="flex items-center justify-between gap-3 cursor-pointer"
                >
                  <span className="flex items-center gap-2.5 min-w-0 text-sm">
                    <TokenIcon tokenId={token.tokenId} size={64} className="w-8 h-8" />
                    <span className="truncate">
                      {tokenLabel(token)}
                      <span className="block text-xs text-[var(--abcpay-muted)] font-mono truncate">
                        {token.tokenId.slice(0, 16)}…
                      </span>
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    checked={isTokenVisible(tokenVisibility, token.tokenId)}
                    onChange={e => setTokenVisible(token.tokenId, e.target.checked)}
                    className="w-5 h-5 shrink-0"
                  />
                </label>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function VersionSettingsItem() {
  const commit = runningCommit();
  const [status, setStatus] = useState<WebBuildStatus | 'checking'>('checking');
  const [githubStatus, setGithubStatus] = useState<GitHubBuildStatus | 'checking'>('checking');
  const [githubCheck, setGithubCheck] = useState<GitHubBuildCheck | null>(null);
  const [updating, setUpdating] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let generation = 0;

    let timeout = 0;
    const refresh = () => {
      const current = ++generation;
      setStatus('checking');
      setGithubStatus('checking');
      setGithubCheck(null);
      window.clearTimeout(timeout);
      timeout = window.setTimeout(() => {
        if (!cancelled && current === generation) {
          setStatus(statusNow => (statusNow === 'checking' ? 'unavailable' : statusNow));
          setGithubStatus(statusNow => (statusNow === 'checking' ? 'unavailable' : statusNow));
        }
      }, 15000);
      void checkWebBuild().then(next => {
        if (cancelled || current !== generation) return;
        setStatus(next);
      });
      void checkServerAgainstGitHub().then(next => {
        if (cancelled || current !== generation) return;
        window.clearTimeout(timeout);
        setGithubStatus(next.status);
        setGithubCheck(next);
      });
    };

    refresh();
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  const statusLabel =
    status === 'checking'
      ? 'Checking…'
      : status === 'current'
        ? 'Up to date'
        : status === 'stale'
          ? 'Update available'
          : currentBundleName()
            ? 'Could not check'
            : 'Development build';

  const githubLabel =
    githubStatus === 'checking'
      ? 'Checking GitHub build…'
      : githubStatus === 'match'
        ? 'Server matches its GitHub build'
        : githubStatus === 'mismatch'
          ? 'Server does not match its GitHub build'
          : currentBundleName()
            ? 'Could not check GitHub build'
            : 'GitHub build check needs a production bundle';

  return (
    <div className="p-4 bg-[var(--abcpay-surface)] rounded-xl space-y-2">
      <div className="flex justify-between items-start gap-4">
        <span className="text-[var(--abcpay-muted)]">Version</span>
        <span className="text-sm font-mono text-right break-all">{commit || 'unknown'}</span>
      </div>
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm text-[var(--abcpay-muted)]">{statusLabel}</span>
        {status === 'stale' && (
          <button
            type="button"
            onClick={() => {
              setUpdating(true);
              applyWebUpdate();
            }}
            className="text-xs px-3 py-1.5 rounded-full border border-white/10 text-[var(--abcpay-accent)] shrink-0"
          >
            {updating ? 'Updating…' : 'Update'}
          </button>
        )}
      </div>
      <p
        className={`text-sm ${
          githubStatus === 'mismatch' ? 'text-red-400' : 'text-[var(--abcpay-muted)]'
        }`}
      >
        {githubLabel}
      </p>
      {githubCheck?.newerBuild && githubCheck.latestCommit && (
        <p className="text-sm text-[var(--abcpay-muted)]">Newer GitHub build {githubCheck.latestCommit}</p>
      )}
      {githubCheck?.serverHash && githubCheck.githubHash && (
        <div className="space-y-1 text-xs font-mono break-all text-[var(--abcpay-muted)]">
          {githubCheck.serverCommit && <p>Server commit {githubCheck.serverCommit}</p>}
          {githubCheck.githubCommit && <p>GitHub commit {githubCheck.githubCommit}</p>}
          <p>Server hash {githubCheck.serverHash}</p>
          <p>GitHub hash {githubCheck.githubHash}</p>
          {githubCheck.mismatch && (
            <>
              <p>Differing file {githubCheck.mismatch.path}</p>
              <p>Server file hash {githubCheck.mismatch.serverHash}</p>
              <p>GitHub file hash {githubCheck.mismatch.githubHash}</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function SettingsItem({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between items-center p-4 bg-[var(--abcpay-surface)] rounded-xl gap-4">
      <span className="text-[var(--abcpay-muted)]">{label}</span>
      <span className="text-sm font-mono text-right break-all">{value}</span>
    </div>
  );
}
