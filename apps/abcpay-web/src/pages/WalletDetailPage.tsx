import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { COIN_CONFIGS } from '@bcpros/abcpay-models';
import type { TokenBalance, TxProposal, WalletResponse } from '@bcpros/abcpay-models';
import { CoinBadge, MultisigBadge } from '../components/ui';
import { useWallets } from '../context/WalletContext';
import { useNotifications } from '../context/NotificationContext';
import type { NotificationConnectionState } from '../lib/events';
import { api } from '../lib/api';
import { intentFromProposal, mergeJoinRecordUntilComplete } from '../lib/proposal-verify';
import { broadcastProposal, signAndMaybeBroadcast } from '../lib/tx';
import { TokenIcon } from '../components/TokenIcon';
import { formatTokenAtoms, tokenLabel } from '../lib/token-format';
import {
  abbreviateTokenId,
  formatAmount,
  hiddenTokenCount,
  isTokenVisible,
  visibleTokens,
  walletDisplayId
} from '@bcpros/abcpay-wallet-core';
import { accountDisplayTitle, accountNetworkLabel, labelForAccount } from '../context/WalletContext';

export function WalletDetailPage() {
  const { id } = useParams<{ id: string }>();
  const {
    accounts,
    showBalance,
    authFor,
    credentialsFor,
    refreshBalances,
    tokenVisibility,
    tokensByAccount
  } = useWallets();
  const { stateFor, subscribe } = useNotifications();
  const wallet = accounts.find(w => w.id === id);
  const [remote, setRemote] = useState<WalletResponse | null>(null);
  const [proposals, setProposals] = useState<TxProposal[]>([]);
  const [tokens, setTokens] = useState<TokenBalance[]>(() => (id ? tokensByAccount[id] ?? [] : []));
  const [spendable, setSpendable] = useState<number | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [showHiddenTokens, setShowHiddenTokens] = useState(false);
  const [accountSync, setAccountSync] = useState<'pending' | 'synced' | 'failed'>('pending');

  const auth = id ? authFor(id) : undefined;
  const creds = id ? credentialsFor(id) : undefined;
  const connectionState = id ? stateFor(id) : 'offline';

  const loadSeqRef = useRef(0);
  const tokensByAccountRef = useRef(tokensByAccount);
  tokensByAccountRef.current = tokensByAccount;

  async function load() {
    if (!auth) return;
    const seq = ++loadSeqRef.current;
    setAccountSync(current => (current === 'synced' ? 'synced' : 'pending'));
    setError('');
    try {
      const [w, p, balance] = await Promise.all([
        api.getWallet(auth),
        api.getTxProposals(auth),
        api.getBalance(auth)
      ]);
      if (seq !== loadSeqRef.current) return;
      setRemote(w);
      mergeJoinRecordUntilComplete(
        w.id,
        (w.copayers ?? []).map(c => c.xPubKey),
        w.n
      );
      setProposals(p.filter(item => item.status === 'pending' || item.status === 'accepted'));
      setTokens(balance.tokens ?? []);
      // Detail page fetches balance directly — do not rely on stale context balance (0 after restore).
      setSpendable(balance.totalAmount);
      setAccountSync('synced');
      setError('');
      void refreshBalances();
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setAccountSync(current => (current === 'synced' ? 'synced' : 'failed'));
      setError((err as Error).message);
    }
  }

  const copayerId = auth?.copayerId;
  const hasConnectedRef = useRef(false);
  const seenDisconnectRef = useRef(false);

  useEffect(() => {
    setShowHiddenTokens(false);
    setTokens(id ? tokensByAccountRef.current[id] ?? [] : []);
    setSpendable(null);
    setRemote(null);
    setProposals([]);
    setAccountSync('pending');
    setError('');
  }, [id]);

  useEffect(() => {
    if (!id || !copayerId) return;
    void load();
    // Chronik → API SSE drives updates; no interval polling while live.
    return subscribe(id, event => {
      void load();
      if (event.type === 'proposal.broadcast') void refreshBalances();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, copayerId]);

  useEffect(() => {
    hasConnectedRef.current = false;
    seenDisconnectRef.current = false;
  }, [id, copayerId]);

  useEffect(() => {
    if (!copayerId) return;
    if (connectionState !== 'connected') {
      if (hasConnectedRef.current) seenDisconnectRef.current = true;
      return;
    }
    if (!hasConnectedRef.current) {
      hasConnectedRef.current = true;
      return;
    }
    if (!seenDisconnectRef.current) return;
    seenDisconnectRef.current = false;
    setAccountSync('pending');
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionState, copayerId]);

  if (!wallet) {
    return (
      <div className="max-w-lg mx-auto px-4 py-20 text-center">
        <p className="text-[var(--abcpay-muted)]">Account not found</p>
      </div>
    );
  }

  const config = COIN_CONFIGS[wallet.coin];
  const complete = (remote?.status ?? wallet.status) === 'complete';
  const syncLabel = accountSyncLabel(accountSync, connectionState);
  const shownTokens = visibleTokens(tokens, tokenVisibility);
  const hiddenCount = hiddenTokenCount(tokens, tokenVisibility);
  const listedTokens = showHiddenTokens
    ? [...shownTokens, ...tokens.filter(token => !isTokenVisible(tokenVisibility, token.tokenId))]
    : shownTokens;

  return (
    <div className="max-w-lg mx-auto pb-8">
      <header
        className="px-4 py-8 text-center"
        style={{
          backgroundColor: '#000000',
          backgroundImage: `linear-gradient(180deg, ${config.backgroundColor}44 0%, transparent 100%)`
        }}
      >
        <div className="flex items-center justify-center gap-2 mb-4">
          <CoinBadge coin={wallet.coin} />
          <MultisigBadge m={remote?.m ?? wallet.m} n={remote?.n ?? wallet.n} />
        </div>
        <h1 className="text-xl font-medium mb-2 font-mono">
          Account {accountNetworkLabel(wallet.coin)}{' '}
          {accountDisplayTitle({
            ...wallet,
            m: remote?.m ?? wallet.m,
            n: remote?.n ?? wallet.n
          })}
        </h1>
        <p className="text-3xl font-bold">
          {showBalance
            ? formatAmount(wallet.coin, spendable ?? wallet.balance)
            : '****'}
        </p>
        <p className="text-[var(--abcpay-muted)] mt-1">{showBalance ? wallet.fiatBalance : '****'}</p>
      </header>

      <div className="grid grid-cols-3 gap-3 px-4 py-6">
        <ActionButton label="Send" icon="send" to={complete ? `/wallet/${wallet.id}/send` : undefined} disabled={!complete} />
        <ActionButton label="Receive" icon="receive" to={complete ? `/wallet/${wallet.id}/receive` : undefined} disabled={!complete} />
        <ActionButton label="History" icon="history" to={complete ? `/wallet/${wallet.id}/history` : undefined} disabled={!complete} />
      </div>

      <div className="mx-4 p-4 bg-[var(--abcpay-surface)] rounded-2xl mb-4">
        <h3 className="font-medium mb-2">Account</h3>
        <p className="text-sm text-[var(--abcpay-muted)] font-mono">
          {labelForAccount(wallet)}
        </p>
        <p className="text-xs text-[var(--abcpay-muted)] mt-1">
          {wallet.seedId ? walletDisplayId(wallet.seedId) : 'Wallet'} · {wallet.network ?? 'livenet'}
        </p>
      </div>

      {wallet.n > 1 && (
        <div className="mx-4 p-4 bg-[var(--abcpay-surface)] rounded-2xl mb-4">
          <h3 className="font-medium mb-2">Shared Account</h3>
          <p className="text-sm text-[var(--abcpay-muted)] mb-3">
            {(remote?.m ?? wallet.m)}-of-{(remote?.n ?? wallet.n)} multisig · {remote?.copayers.length ?? 0}/
            {remote?.n ?? wallet.n} copayers
          </p>
          <Link to={`/join-wallet?walletId=${wallet.id}`} className="text-sm text-[var(--abcpay-accent)] mt-2 inline-block">
            Invitation link
          </Link>
          {remote?.copayers?.length ? (
            <ul className="mt-3 space-y-1 text-sm">
              {remote.copayers.map(c => (
                <li key={c.id}>
                  {c.name}
                  {c.id === wallet.copayerId ? ' (you)' : ''}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      )}

      {wallet.coin === 'xec' && tokens.length > 0 && (
        <div className="mx-4 mb-4">
          <div className="flex items-center justify-between gap-3 mb-1">
            <h3 className="font-medium">Tokens</h3>
            {hiddenCount > 0 && (
              <button
                type="button"
                aria-pressed={showHiddenTokens}
                onClick={() => setShowHiddenTokens(open => !open)}
                className="text-sm text-[var(--abcpay-accent)]"
              >
                {showHiddenTokens ? 'Hide hidden tokens' : `Show hidden tokens (${hiddenCount})`}
              </button>
            )}
          </div>
          <p className="text-xs text-[var(--abcpay-muted)] mb-3">
            {shownTokens.length} shown
            {hiddenCount > 0 ? ` · ${hiddenCount} hidden` : ''} · excluded from spendable{' '}
            {config.unitName}
          </p>
          <div className="grid grid-cols-2 gap-3">
            {listedTokens.map(token => (
              <Link
                key={token.tokenId}
                to={`/wallet/${wallet.id}/send-token/${token.tokenId}`}
                className="p-4 bg-[var(--abcpay-surface)] rounded-2xl hover:bg-[var(--abcpay-surface-2)] transition-colors"
              >
                <div className="flex items-center justify-between mb-2">
                  <span className="text-[10px] uppercase tracking-wide px-2 py-0.5 rounded-full bg-[var(--abcpay-surface-2)] text-[var(--abcpay-muted)]">
                    {token.protocol ?? 'SLP'}
                  </span>
                  {token.isMintBaton && (
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-400/15 text-amber-300">
                      baton
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2 min-w-0">
                  <TokenIcon tokenId={token.tokenId} size={64} className="w-8 h-8" />
                  <p className="font-medium truncate">{tokenLabel(token)}</p>
                </div>
                {token.name && token.name !== tokenLabel(token) && (
                  <p className="text-xs text-[var(--abcpay-muted)] truncate">{token.name}</p>
                )}
                <p
                  className="text-xs text-[var(--abcpay-muted)] font-mono truncate mt-1"
                  title={token.tokenId}
                >
                  {abbreviateTokenId(token.tokenId)}
                </p>
                <p className="font-mono text-lg mt-2">{formatTokenAtoms(token.atoms, token.decimals)}</p>
              </Link>
            ))}
          </div>
        </div>
      )}

      <div className="mx-4 p-4 bg-[var(--abcpay-surface)] rounded-2xl mb-4">
        <div className="flex items-center justify-between">
          <h3 className="font-medium">Status</h3>
          <span
            className="flex items-center gap-1.5 text-xs text-[var(--abcpay-muted)]"
            title={
              syncLabel === 'Live'
                ? 'Account synced and live updates connected'
                : syncLabel === 'Syncing'
                  ? connectionState === 'connecting' && accountSync === 'synced'
                    ? 'Connecting live updates'
                    : 'Syncing account balances'
                  : 'Account is offline — pull down to reload'
            }
          >
            <span
              className={`inline-block w-2 h-2 rounded-full ${
                syncLabel === 'Live'
                  ? 'bg-green-400'
                  : syncLabel === 'Syncing'
                    ? 'bg-yellow-400'
                    : 'bg-red-400/70'
              }`}
            />
            {syncLabel}
          </span>
        </div>
      </div>

      {proposals.length > 0 && creds && auth && (
        <div className="mx-4 p-4 bg-[var(--abcpay-surface)] rounded-2xl">
          <h3 className="font-medium mb-3">Transaction proposals</h3>
          <div className="space-y-3">
            {proposals.map(p => {
              const signedCount = Object.keys(p.signatures ?? {}).length;
              const readyToBroadcast = p.status === 'accepted' && signedCount >= p.requiredSignatures;
              return (
                <div key={p.id} className="p-3 bg-[var(--abcpay-surface-2)] rounded-xl">
                  {(() => {
                    const tokenOutput = p.outputs?.find(output => output.atoms);
                    const tokenMeta = tokenOutput?.tokenId
                      ? tokens.find(item => item.tokenId === tokenOutput.tokenId)
                      : undefined;
                    return (
                      <p className="text-sm">
                        {tokenOutput
                          ? `${formatTokenAtoms(tokenOutput.atoms ?? '0', tokenMeta?.decimals)} ${
                              tokenMeta ? tokenLabel(tokenMeta) : 'token'
                            }`
                          : formatAmount(wallet.coin, p.amount)}{' '}
                        → {p.outputs?.[tokenOutput ? 1 : 0]?.toAddress.slice(0, 18)}…
                      </p>
                    );
                  })()}
                  <p className="text-xs text-[var(--abcpay-muted)] mt-1">
                    {signedCount}/{p.requiredSignatures} signatures ·{' '}
                    {readyToBroadcast ? 'ready to broadcast' : p.status}
                  </p>
                  <div className="flex gap-2 mt-3">
                    {readyToBroadcast ? (
                      <button
                        disabled={Boolean(busy)}
                        onClick={async () => {
                          setBusy(p.id);
                          setActionError('');
                          try {
                            await broadcastProposal(p, auth, remote?.copayers ?? []);
                          } catch (err) {
                            setActionError((err as Error).message);
                          } finally {
                            await load();
                            await refreshBalances();
                            setBusy('');
                          }
                        }}
                        className="flex-1 py-2 bg-[var(--abcpay-accent)] rounded-lg text-sm disabled:opacity-40"
                      >
                        {busy === p.id ? 'Broadcasting…' : 'Broadcast'}
                      </button>
                    ) : (
                      <button
                        disabled={Boolean(busy) || Boolean(p.signatures?.[wallet.copayerId])}
                        onClick={async () => {
                          setBusy(p.id);
                          setActionError('');
                          try {
                            await signAndMaybeBroadcast(
                              p,
                              creds,
                              auth,
                              remote?.copayers ?? [],
                              intentFromProposal(p)
                            );
                          } catch (err) {
                            setActionError((err as Error).message);
                          } finally {
                            await load();
                            await refreshBalances();
                            setBusy('');
                          }
                        }}
                        className="flex-1 py-2 bg-[var(--abcpay-accent)] rounded-lg text-sm disabled:opacity-40"
                      >
                        {busy === p.id ? 'Signing…' : 'Sign'}
                      </button>
                    )}
                    <button
                      disabled={Boolean(busy)}
                      onClick={async () => {
                        setBusy(p.id);
                        try {
                          await api.rejectTxProposal(auth, p.id);
                          await load();
                        } catch (err) {
                          setError((err as Error).message);
                        } finally {
                          setBusy('');
                        }
                      }}
                      className="flex-1 py-2 bg-red-500/20 text-red-300 rounded-lg text-sm"
                    >
                      Reject
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {actionError && <p className="mx-4 mt-4 text-red-400 text-sm">{actionError}</p>}
      {error && <p className="mx-4 mt-4 text-red-400 text-sm">{error}</p>}
    </div>
  );
}

function accountSyncLabel(
  sync: 'pending' | 'synced' | 'failed',
  connection: NotificationConnectionState
): 'Live' | 'Syncing' | 'Offline' {
  if (sync === 'synced' && connection === 'connected') return 'Live';
  if (connection === 'offline' || sync === 'failed') return 'Offline';
  return 'Syncing';
}

function ActionButton({
  label,
  icon,
  to,
  disabled
}: {
  label: string;
  icon: string;
  to?: string;
  disabled?: boolean;
}) {
  const icons: Record<string, ReactNode> = {
    send: (
      <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8" />
      </svg>
    ),
    receive: (
      <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
      </svg>
    ),
    history: (
      <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
      </svg>
    )
  };

  const className =
    'flex flex-col items-center gap-2 p-4 bg-[var(--abcpay-surface)] rounded-xl hover:bg-[var(--abcpay-surface-2)] disabled:opacity-40 transition-colors';

  if (to && !disabled) {
    return (
      <Link to={to} className={className}>
        {icons[icon]}
        <span className="text-sm">{label}</span>
      </Link>
    );
  }

  return (
    <button disabled className={className}>
      {icons[icon]}
      <span className="text-sm">{label}</span>
    </button>
  );
}
