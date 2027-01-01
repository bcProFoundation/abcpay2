import type {
  AddressResponse,
  BackupDeleteResponse,
  BackupRecordResponse,
  BalanceResponse,
  CreateTxProposalRequest,
  CreateWalletRequest,
  DeleteBackupRequest,
  JoinInfo,
  JoinWalletRequest,
  PutBackupRequest,
  SupportedCoin,
  TxHistoryItem,
  TxProposal,
  WalletResponse
} from '@bcpros/abcpay-models';
import { bytesToHex, signRequest, signRequestV5 } from '@bcpros/abcpay-wallet-core';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly currentRevision?: number
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface V5KeyAuth {
  privKeyHex: string;
  pubKeyHex: string;
}

function randomNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

async function apiFetchV5<T>(
  path: string,
  options: RequestInit,
  auth: V5KeyAuth
): Promise<T> {
  const method = (options.method ?? 'GET').toUpperCase();
  const bodyRaw = typeof options.body === 'string' ? options.body : '';
  const ts = Date.now();
  const nonce = randomNonce();
  const sig = signRequestV5(auth.privKeyHex, method, path, ts, nonce, bodyRaw);

  const reqHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-identity': auth.pubKeyHex,
    'x-timestamp': String(ts),
    'x-nonce': nonce,
    'x-signature': sig,
    ...(options.headers as Record<string, string>)
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  try {
    const res = await fetch(`${API_URL}${path}`, {
      ...options,
      headers: reqHeaders,
      signal: options.signal ?? controller.signal,
      cache: 'no-store'
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({ code: 'REQUEST_FAILED', message: res.statusText }));
      throw new ApiError(
        res.status,
        err.code ?? 'REQUEST_FAILED',
        err.message ?? 'Request failed',
        typeof err.currentRevision === 'number' ? err.currentRevision : undefined
      );
    }

    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  } finally {
    clearTimeout(timeout);
  }
}

export const API_URL = import.meta.env.VITE_API_URL ?? import.meta.env.VITE_BWS_URL ?? '/cws/api';

export interface AuthContext {
  walletId: string;
  copayerId: string;
  requestPrivKey: string;
}

interface RequestHeaders {
  walletId?: string;
  copayerId?: string;
  requestPrivKey?: string;
}

function headersFromAuth(auth: AuthContext): RequestHeaders {
  return {
    walletId: auth.walletId,
    copayerId: auth.copayerId,
    requestPrivKey: auth.requestPrivKey
  };
}

const API_TIMEOUT_MS = 45_000;

async function apiFetch<T>(
  path: string,
  options: RequestInit = {},
  headers: RequestHeaders = {}
): Promise<T> {
  const method = (options.method ?? 'GET').toUpperCase();
  const reqHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string>)
  };

  if (headers.walletId) reqHeaders['x-wallet-id'] = headers.walletId;
  if (headers.copayerId) {
    reqHeaders['x-copayer-id'] = headers.copayerId;
    reqHeaders['x-identity'] = headers.copayerId;
  }

  let body: unknown = {};
  if (options.body) {
    body = JSON.parse(options.body as string);
  }

  if (headers.requestPrivKey && headers.copayerId) {
    reqHeaders['x-signature'] = signRequest(headers.requestPrivKey, method, path, JSON.stringify(body));
  }

  // Signed GETs are byte-identical between Refresh taps, so the HTTP cache
  // (and any intermediary) must never answer for them — and a hung request
  // must fail instead of blocking every later refresh forever.
  const { signal: callerSignal, ...restOptions } = options;
  let signal = callerSignal ?? undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  if (!signal) {
    const controller = new AbortController();
    timeout = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
    signal = controller.signal;
  }

  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      ...restOptions,
      headers: reqHeaders,
      signal,
      cache: 'no-store'
    });
  } finally {
    if (timeout) clearTimeout(timeout);
  }

  if (!res.ok) {
    const err = await res.json().catch(() => ({ message: res.statusText }));
    throw new Error(err.message ?? 'Request failed');
  }

  if (res.status === 204) return undefined as T;
  return res.json();
}

export const api = {
  createWallet(data: CreateWalletRequest): Promise<{ walletId: string; id?: string }> {
    return apiFetch('/v2/wallets/', { method: 'POST', body: JSON.stringify(data) });
  },

  joinWallet(
    walletId: string,
    data: Omit<JoinWalletRequest, 'walletId'>
  ): Promise<{ wallet: WalletResponse } | WalletResponse> {
    return apiFetch(`/v2/wallets/${walletId}/copayers`, {
      method: 'POST',
      body: JSON.stringify({ ...data, walletId })
    });
  },

  probeJoinWallet(
    walletId: string,
    data: Omit<JoinWalletRequest, 'walletId'>
  ): Promise<{ dryRun: boolean; copayerExists: boolean }> {
    return apiFetch(`/v2/wallets/${walletId}/copayers`, {
      method: 'POST',
      body: JSON.stringify({ ...data, walletId, dryRun: true })
    });
  },

  getWalletInfo(walletId: string): Promise<{ m: number; n: number; coin: SupportedCoin; status: string }> {
    return apiFetch(`/v1/wallets/${walletId}/info`);
  },

  getJoinInfo(walletId: string): Promise<JoinInfo> {
    return apiFetch(`/v1/wallets/${walletId}/join-info/`);
  },

  recoverWallets(opts: {
    copayerIds?: string[];
    xPubKeys?: string[];
    /** Wallet (seed) ids — requestPubKeys shared by every Account under a seed. */
    requestPubKeys?: string[];
    /** Single-sig supported-path candidates (public keys only) for on-chain discovery & external seed import. */
    discoverCandidates?: Array<{
      coin: SupportedCoin;
      coinType: number;
      xPubKey: string;
      requestPubKey: string;
      walletPubKey: string;
      name?: string;
      copayerName?: string;
      copayerSignature?: string;
      ownershipProof: string;
    }>;
    /** When true, also create empty Accounts for supported single-sig paths with no DB record or on-chain history. */
    includeEmptyPaths?: boolean;
  }): Promise<{
    wallets: Array<
      JoinInfo & { copayerId: string; discoveredOnChain?: boolean; importedEmpty?: boolean }
    >;
  }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 90_000);
    return apiFetch<{
      wallets: Array<
        JoinInfo & { copayerId: string; discoveredOnChain?: boolean; importedEmpty?: boolean }
      >;
    }>('/v1/wallets/recover/', {
      method: 'POST',
      body: JSON.stringify(opts),
      signal: controller.signal
    }).finally(() => clearTimeout(timer));
  },

  getWallet(
    authOrWalletId: AuthContext | string,
    copayerId?: string,
    requestPrivKey?: string
  ): Promise<WalletResponse> {
    const path = '/v3/wallets/?includeExtendedInfo=1&serverMessageArray=1';
    const headers =
      typeof authOrWalletId === 'string'
        ? { walletId: authOrWalletId, copayerId: copayerId!, requestPrivKey: requestPrivKey! }
        : headersFromAuth(authOrWalletId);
    return apiFetch<{ wallet: WalletResponse }>(path, {}, headers).then(res => res.wallet);
  },

  createAddress(
    authOrWalletId: AuthContext | string,
    copayerIdOrIsChange?: string | boolean,
    requestPrivKey?: string,
    isChange = false
  ): Promise<AddressResponse> {
    const headers =
      typeof authOrWalletId === 'string'
        ? {
            walletId: authOrWalletId,
            copayerId: copayerIdOrIsChange as string,
            requestPrivKey: requestPrivKey!
          }
        : headersFromAuth(authOrWalletId);
    const change =
      typeof authOrWalletId === 'string'
        ? typeof copayerIdOrIsChange === 'boolean'
          ? copayerIdOrIsChange
          : isChange
        : typeof copayerIdOrIsChange === 'boolean'
          ? copayerIdOrIsChange
          : false;

    return apiFetch(
      '/v4/addresses/',
      {
        method: 'POST',
        body: JSON.stringify({ isChange: change })
      },
      headers
    );
  },

  getMainAddress(auth: AuthContext): Promise<AddressResponse> {
    return apiFetch('/v1/addresses/main/', {}, headersFromAuth(auth));
  },

  getBalance(
    authOrWalletId: AuthContext | string,
    copayerId?: string,
    requestPrivKey?: string
  ): Promise<BalanceResponse> {
    const headers =
      typeof authOrWalletId === 'string'
        ? { walletId: authOrWalletId, copayerId: copayerId!, requestPrivKey: requestPrivKey! }
        : headersFromAuth(authOrWalletId);
    return apiFetch('/v1/balance/', {}, headers);
  },

  getUtxos(auth: AuthContext) {
    return apiFetch<
      Array<{
        txid: string;
        vout: number;
        satoshis: number;
        address: string;
        scriptPubKey?: string;
        path?: string;
        publicKeys?: string[];
        ephemeralPublicKey?: string;
        token?: { tokenId: string; atoms: string; isMintBaton: boolean };
      }>
    >('/v1/utxos/', {}, headersFromAuth(auth));
  },

  getPaymentCodeNotifications(auth: AuthContext) {
    return apiFetch<{
      notifications: Array<{
        txid: string;
        vout: number;
        branches?: [string, string, string];
        ephemeralPublicKey?: string;
        recognitionTag?: string;
        confirmed: boolean;
      }>;
    }>('/v1/payment-code/notifications/', {}, headersFromAuth(auth));
  },

  registerPaymentCodeAddresses(
    auth: AuthContext,
    destinations: Array<{
      address: string;
      notificationOutpoint: string;
      ephemeralPublicKey: string;
      destinationPublicKey?: string;
    }>
  ) {
    return apiFetch<{ addresses: AddressResponse[] }>(
      '/v1/payment-code/addresses/',
      { method: 'POST', body: JSON.stringify({ destinations }) },
      headersFromAuth(auth)
    );
  },

  getHistory(auth: AuthContext): Promise<TxHistoryItem[]> {
    return apiFetch('/v1/txhistory/', {}, headersFromAuth(auth));
  },

  getTxProposals(
    authOrWalletId: AuthContext | string,
    copayerId?: string,
    requestPrivKey?: string
  ): Promise<TxProposal[]> {
    const headers =
      typeof authOrWalletId === 'string'
        ? { walletId: authOrWalletId, copayerId: copayerId!, requestPrivKey: requestPrivKey! }
        : headersFromAuth(authOrWalletId);
    return apiFetch('/v1/txproposals/', {}, headers);
  },

  createTxProposal(auth: AuthContext, data: CreateTxProposalRequest): Promise<TxProposal> {
    return apiFetch('/v3/txproposals/', { method: 'POST', body: JSON.stringify(data) }, headersFromAuth(auth));
  },

  signTxProposal(auth: AuthContext, id: string, signatures: string[]): Promise<TxProposal> {
    return apiFetch(
      `/v1/txproposals/${id}/signatures/`,
      { method: 'POST', body: JSON.stringify({ signatures }) },
      headersFromAuth(auth)
    );
  },

  rejectTxProposal(auth: AuthContext, id: string, reason?: string): Promise<TxProposal> {
    return apiFetch(
      `/v1/txproposals/${id}/rejections/`,
      { method: 'POST', body: JSON.stringify({ reason }) },
      headersFromAuth(auth)
    );
  },

  broadcastTxProposal(auth: AuthContext, id: string, raw: string): Promise<TxProposal> {
    return apiFetch(
      `/v1/txproposals/${id}/broadcast/`,
      { method: 'POST', body: JSON.stringify({ raw }) },
      headersFromAuth(auth)
    );
  },

  getFiatRate(coin: SupportedCoin): Promise<{ rate: number; fetchedOn: number }> {
    return apiFetch(`/v3/fiatrates/${coin}/`);
  },

  getFeeLevels(coin: SupportedCoin) {
    return apiFetch(`/v2/feelevels/?coin=${coin}`);
  },

  pushNotificationsSubscribe(
    auth: AuthContext,
    opts: {
      token: string;
      platform?: string;
      packageName?: string;
      subscription?: PushSubscriptionJSON;
    }
  ): Promise<{ ok: boolean }> {
    return apiFetch(
      '/v1/pushnotifications/subscriptions/',
      {
        method: 'POST',
        body: JSON.stringify({
          token: opts.token,
          platform: opts.platform ?? 'web',
          packageName: opts.packageName ?? 'cash.abcpay.v2',
          subscription: opts.subscription
        })
      },
      headersFromAuth(auth)
    );
  },

  pushNotificationsUnsubscribe(auth: AuthContext, token: string): Promise<{ ok: boolean }> {
    return apiFetch(
      `/v2/pushnotifications/subscriptions/${encodeURIComponent(token)}`,
      { method: 'DELETE' },
      headersFromAuth(auth)
    );
  },

  getNodeInfo(): Promise<{
    name: string;
    version: string;
    features?: { encryptedBackups?: boolean };
  }> {
    return apiFetch('/v5/node-info');
  },

  getBackup(
    backupId: string,
    auth: V5KeyAuth,
    profileId = 'default'
  ): Promise<BackupRecordResponse> {
    const query = profileId && profileId !== 'default' ? `?profileId=${encodeURIComponent(profileId)}` : '';
    return apiFetchV5(`/v5/backups/${encodeURIComponent(backupId)}${query}`, { method: 'GET' }, auth);
  },

  putBackup(
    backupId: string,
    body: PutBackupRequest,
    auth: V5KeyAuth
  ): Promise<BackupRecordResponse> {
    return apiFetchV5(
      `/v5/backups/${encodeURIComponent(backupId)}`,
      { method: 'PUT', body: JSON.stringify(body) },
      auth
    );
  },

  deleteBackup(
    backupId: string,
    body: DeleteBackupRequest,
    auth: V5KeyAuth
  ): Promise<BackupDeleteResponse> {
    return apiFetchV5(
      `/v5/backups/${encodeURIComponent(backupId)}`,
      { method: 'DELETE', body: JSON.stringify(body) },
      auth
    );
  }
};
