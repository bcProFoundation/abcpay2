import { ChronikClient } from 'chronik-client';
import type { WsMsgClient } from 'chronik-client';
import type { Network, SupportedChain, SupportedCoin, TxHistoryItem } from '@bcpros/abcpay-models';
import { decodeAddress, deriveWalletAddress, scriptPubKeyHexFromAddress } from './address';
import { relativePath } from './keys';

export interface ChronikConfig {
  xecUrls: string[];
  dogeUrls: string[];
  xpiUrls?: string[];
}

export const DEFAULT_CHRONIK: ChronikConfig = {
  xecUrls: [
    'https://chronik.e.cash',
    'https://xec.paybutton.org',
    'https://chronik.pay2stay.com/xec'
  ],
  dogeUrls: ['https://chronik.pay2stay.com/doge', 'https://chronik.everdoge.me/doge'],
  xpiUrls: ['https://explorer.lotus.net', 'https://mainnet.lotus.net']
};

const clients = new Map<SupportedChain, ChronikClient>();

export function getChronikClient(chain: SupportedChain, config: ChronikConfig = DEFAULT_CHRONIK): ChronikClient {
  const existing = clients.get(chain);
  if (existing) return existing;

  const urls =
    chain === 'XEC'
      ? config.xecUrls
      : chain === 'DOGE'
        ? config.dogeUrls
        : (config.xpiUrls ?? DEFAULT_CHRONIK.xpiUrls ?? ['https://explorer.lotus.net']);
  const client = new ChronikClient(urls);
  clients.set(chain, client);
  return client;
}

export function chainFromCoin(coin: SupportedCoin): SupportedChain {
  if (coin === 'xec') return 'XEC';
  if (coin === 'doge') return 'DOGE';
  return 'XPI';
}

export function coinFromChain(chain: SupportedChain): SupportedCoin {
  if (chain === 'XEC') return 'xec';
  if (chain === 'DOGE') return 'doge';
  return 'xpi';
}

function lotusUrls(config?: ChronikConfig): string[] {
  return (config ?? DEFAULT_CHRONIK).xpiUrls ?? DEFAULT_CHRONIK.xpiUrls ?? ['https://explorer.lotus.net'];
}

export interface ChronikWsHandlers {
  onMessage: (msg: ChainWsMessage) => void;
  onConnect?: () => void;
  onError?: (err: unknown) => void;
}

/** Chain-agnostic view of a Chronik WebSocket message (the real type lives in chronik-client). */
export type ChainWsMessage =
  | { type: 'Tx'; msgType: string; txid: string }
  | { type: 'Block'; msgType: string }
  | { type: 'Error'; error: string };

/** Minimal handle over a Chronik WebSocket that callers depend on. */
export interface ChronikWsHandle {
  waitForOpen(): Promise<void>;
  subscribeToAddress(address: string): void;
  unsubscribeFromAddress(address: string): void;
  close(): void;
}

function toChainWsMessage(msg: WsMsgClient): ChainWsMessage {
  if (msg.type === 'Tx') return { type: 'Tx', msgType: msg.msgType, txid: msg.txid };
  if (msg.type === 'Block') return { type: 'Block', msgType: msg.msgType };
  return { type: 'Error', error: String((msg as { error?: unknown }).error ?? 'unknown error') };
}

/** Opens a Chronik WebSocket (auto-reconnect + automatic resubscription handled by chronik-client). */
export function openChronikWs(
  chain: SupportedChain,
  config: ChronikConfig,
  handlers: ChronikWsHandlers
): ChronikWsHandle {
  return getChronikClient(chain, config).ws({
    autoReconnect: true,
    onMessage: msg => handlers.onMessage(toChainWsMessage(msg)),
    onConnect: handlers.onConnect,
    onError: handlers.onError
  });
}

export interface TxScriptMove {
  script: string;
  satoshis: number;
}

export interface TxScripts {
  inputs: TxScriptMove[];
  outputs: TxScriptMove[];
}

/**
 * Scripts involved in a tx (lowercased hex) with their satoshi values, split by
 * input/output. Chronik tx WebSocket messages only carry the txid, so the watcher
 * resolves which wallets are affected, and for how much, by matching these scripts.
 */
export async function getTxScripts(
  chain: SupportedChain,
  txid: string,
  config?: ChronikConfig
): Promise<TxScripts> {
  const tx = await getChronikClient(chain, config).tx(txid);
  const toMove = (script: string | undefined, sats: number | bigint | undefined): TxScriptMove | null =>
    script ? { script: script.toLowerCase(), satoshis: Number(sats ?? 0) } : null;

  const inputs = tx.inputs
    .map(input => toMove(input.outputScript, input.sats))
    .filter((move): move is TxScriptMove => move !== null);
  const outputs = tx.outputs
    .map(output => toMove(output.outputScript, output.sats))
    .filter((move): move is TxScriptMove => move !== null);
  return { inputs, outputs };
}

export interface ScriptToken {
  tokenId: string;
  protocol?: 'SLP' | 'ALP';
  tokenType?: number;
  atoms: string;
  isMintBaton: boolean;
}

export interface ScriptUtxo {
  txid: string;
  vout: number;
  satoshis: number;
  address: string;
  confirmations: number;
  scriptPubKey?: string;
  token?: ScriptToken;
}

export interface TokenBalance {
  tokenId: string;
  protocol?: 'SLP' | 'ALP';
  tokenType?: number;
  atoms: string;
  isMintBaton: boolean;
}

export interface AddressBalances {
  spendableSatoshis: number;
  tokenSatoshis: number;
  tokens: TokenBalance[];
}

function tokenTypeNumber(tokenType: { number?: number } | number | null | undefined): number | undefined {
  if (typeof tokenType === 'number') return tokenType;
  return tokenType?.number;
}

function tokenProtocol(tokenType: { protocol?: string } | null | undefined): 'SLP' | 'ALP' | undefined {
  const protocol = tokenType?.protocol;
  return protocol === 'SLP' || protocol === 'ALP' ? protocol : undefined;
}

function mapToken(token:
  | {
      tokenId: string;
      tokenType?: { protocol?: string; number?: number } | number | null;
      atoms: bigint;
      isMintBaton: boolean;
    }
  | undefined): ScriptToken | undefined {
  if (!token) return undefined;
  return {
    tokenId: token.tokenId,
    protocol: typeof token.tokenType === 'object' ? tokenProtocol(token.tokenType) : undefined,
    tokenType: tokenTypeNumber(token.tokenType),
    atoms: token.atoms.toString(),
    isMintBaton: Boolean(token.isMintBaton)
  };
}

export interface TxOutputDetail {
  vout: number;
  satoshis: number;
  scriptPubKey: string;
  token?: ScriptToken;
}

/** Fetch a transaction by txid and return its outputs (including spent ones). */
export async function getTxOutputs(
  chain: SupportedChain,
  txid: string,
  config?: ChronikConfig
): Promise<TxOutputDetail[]> {
  const tx = await getChronikClient(chain, config).tx(txid);
  return tx.outputs.map((output, vout) => ({
    vout,
    satoshis: Number(output.sats ?? 0),
    scriptPubKey: (output.outputScript ?? '').toLowerCase(),
    token: mapToken(output.token)
  }));
}

export function summarizeUtxos(utxos: ScriptUtxo[]): AddressBalances {
  let spendableSatoshis = 0;
  let tokenSatoshis = 0;
  const tokens = new Map<string, TokenBalance>();
  for (const utxo of utxos) {
    if (utxo.token) {
      tokenSatoshis += utxo.satoshis;
      const existing = tokens.get(utxo.token.tokenId);
      if (existing) {
        existing.atoms = (BigInt(existing.atoms) + BigInt(utxo.token.atoms)).toString();
        existing.isMintBaton = existing.isMintBaton || utxo.token.isMintBaton;
      } else {
        tokens.set(utxo.token.tokenId, {
          tokenId: utxo.token.tokenId,
          protocol: utxo.token.protocol,
          tokenType: utxo.token.tokenType,
          atoms: utxo.token.atoms,
          isMintBaton: utxo.token.isMintBaton
        });
      }
    } else {
      spendableSatoshis += utxo.satoshis;
    }
  }
  return { spendableSatoshis, tokenSatoshis, tokens: [...tokens.values()] };
}

function scriptEndpoint(chain: SupportedChain, address: string, config?: ChronikConfig) {
  const coin = coinFromChain(chain);
  const decoded = decodeAddress(coin, address);
  return getChronikClient(chain, config).script(decoded.type, decoded.hashHex);
}

export async function getUtxosForAddress(
  chain: SupportedChain,
  address: string,
  config?: ChronikConfig
): Promise<ScriptUtxo[]> {
  if (chain === 'XPI') {
    const { getLotusUtxosForAddress } = await import('./lotus');
    return getLotusUtxosForAddress(address, lotusUrls(config));
  }
  const utxos = await scriptEndpoint(chain, address, config).utxos();
  const coin = coinFromChain(chain);
  const scriptPubKey = scriptPubKeyHexFromAddress(coin, address);

  return utxos.utxos.map(utxo => ({
    txid: utxo.outpoint.txid,
    vout: utxo.outpoint.outIdx,
    satoshis: Number(utxo.sats),
    address,
    confirmations: utxo.blockHeight > 0 ? 1 : 0,
    scriptPubKey,
    token: mapToken(utxo.token)
  }));
}

export async function getBalancesForAddress(
  chain: SupportedChain,
  address: string,
  config?: ChronikConfig
): Promise<AddressBalances> {
  const utxos = await getUtxosForAddress(chain, address, config);
  return summarizeUtxos(utxos);
}

export async function getBalanceForAddress(
  chain: SupportedChain,
  address: string,
  config?: ChronikConfig
): Promise<number> {
  const balances = await getBalancesForAddress(chain, address, config);
  return balances.spendableSatoshis;
}

export interface TokenMetadata {
  tokenId: string;
  protocol?: 'SLP' | 'ALP';
  tokenType?: number;
  ticker?: string;
  name?: string;
  decimals?: number;
}

const TOKEN_CACHE_TTL_MS = 10 * 60 * 1000;
const tokenCache = new Map<string, { value: TokenMetadata; expires: number }>();

export async function getTokenMetadata(
  chain: SupportedChain,
  tokenId: string,
  config?: ChronikConfig
): Promise<TokenMetadata> {
  const cacheKey = `${chain}:${tokenId}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.value;

  const fallback: TokenMetadata = { tokenId };
  try {
    const info = await getChronikClient(chain, config).token(tokenId);
    const value: TokenMetadata = {
      tokenId: info.tokenId,
      protocol: tokenProtocol(info.tokenType as { protocol?: string } | null | undefined),
      tokenType: tokenTypeNumber(info.tokenType),
      ticker: info.genesisInfo?.tokenTicker || undefined,
      name: info.genesisInfo?.tokenName || undefined,
      decimals: Number.isFinite(info.genesisInfo?.decimals) ? info.genesisInfo.decimals : undefined
    };
    tokenCache.set(cacheKey, { value, expires: Date.now() + TOKEN_CACHE_TTL_MS });
    return value;
  } catch {
    tokenCache.set(cacheKey, { value: fallback, expires: Date.now() + TOKEN_CACHE_TTL_MS });
    return fallback;
  }
}

export async function broadcastTx(
  chain: SupportedChain,
  rawTxHex: string,
  config?: ChronikConfig
): Promise<string> {
  if (chain === 'XPI') {
    const { broadcastLotusTx } = await import('./lotus');
    return broadcastLotusTx(rawTxHex, lotusUrls(config));
  }
  const chronik = getChronikClient(chain, config);
  const result = await chronik.broadcastTx(rawTxHex);
  return result.txid;
}

export interface HistoryTokenMove {
  tokenId: string;
  atoms: bigint | string | number;
  isMintBaton?: boolean;
}

export interface HistoryTxLike {
  txid: string;
  timeFirstSeen?: number | bigint;
  block?: { height: number; timestamp?: number | bigint };
  inputs: Array<{
    outputScript?: string;
    sats?: number | bigint;
    token?: HistoryTokenMove;
  }>;
  outputs: Array<{
    outputScript: string;
    sats: number | bigint;
    token?: HistoryTokenMove;
  }>;
}

function historyAtoms(value: bigint | string | number | undefined): bigint {
  if (value === undefined) return 0n;
  return BigInt(value);
}

/** Wallet-level history row: XEC/DOGE net plus token atom changes across every wallet script. */
export function summarizeWalletHistoryTx(
  tx: HistoryTxLike,
  walletScripts: ReadonlySet<string>
): TxHistoryItem {
  let received = 0;
  let spent = 0;
  const tokenReceived = new Map<string, { atoms: bigint; baton: boolean }>();
  const tokenSpent = new Map<string, { atoms: bigint; baton: boolean }>();

  const addToken = (
    map: Map<string, { atoms: bigint; baton: boolean }>,
    token: HistoryTokenMove | undefined
  ) => {
    if (!token?.tokenId) return;
    const current = map.get(token.tokenId) ?? { atoms: 0n, baton: false };
    current.atoms += historyAtoms(token.atoms);
    current.baton = current.baton || Boolean(token.isMintBaton);
    map.set(token.tokenId, current);
  };

  for (const output of tx.outputs) {
    if (!walletScripts.has(output.outputScript.toLowerCase())) continue;
    received += Number(output.sats);
    addToken(tokenReceived, output.token);
  }
  for (const input of tx.inputs) {
    if (!walletScripts.has((input.outputScript ?? '').toLowerCase())) continue;
    spent += Number(input.sats ?? 0);
    addToken(tokenSpent, input.token);
  }

  const inputSum = tx.inputs.reduce((sum, input) => sum + Number(input.sats ?? 0), 0);
  const outputSum = tx.outputs.reduce((sum, output) => sum + Number(output.sats), 0);
  const net = received - spent;
  const tokenIds = new Set([...tokenReceived.keys(), ...tokenSpent.keys()]);
  const tokenChanges = [...tokenIds].map(tokenId => {
    const incoming = tokenReceived.get(tokenId) ?? { atoms: 0n, baton: false };
    const outgoing = tokenSpent.get(tokenId) ?? { atoms: 0n, baton: false };
    const delta = incoming.atoms - outgoing.atoms;
    let action: 'received' | 'sent' | 'moved' = delta > 0n ? 'received' : delta < 0n ? 'sent' : 'moved';
    if (delta === 0n && incoming.atoms === 0n && outgoing.atoms === 0n) {
      if (incoming.baton && !outgoing.baton) action = 'received';
      else if (outgoing.baton && !incoming.baton) action = 'sent';
    }
    const atoms = delta === 0n ? (incoming.atoms > 0n ? incoming.atoms : outgoing.atoms) : delta < 0n ? -delta : delta;
    return {
      tokenId,
      atoms: atoms.toString(),
      action,
      isMintBaton: incoming.baton || outgoing.baton
    } as const;
  });

  return {
    txid: tx.txid,
    action: net > 0 ? 'received' : net < 0 ? 'sent' : 'moved',
    amount: Math.abs(net),
    fees: Math.max(0, inputSum - outputSum),
    time: tx.block?.timestamp ? Number(tx.block.timestamp) : Number(tx.timeFirstSeen || Date.now()),
    confirmations: tx.block ? 1 : 0,
    blockheight: tx.block?.height,
    tokenChanges: tokenChanges.length > 0 ? tokenChanges : undefined
  };
}

export async function getWalletTxHistory(
  chain: SupportedChain,
  addresses: string[],
  config?: ChronikConfig
): Promise<TxHistoryItem[]> {
  if (chain === 'XPI') {
    const items: TxHistoryItem[] = [];
    const seen = new Set<string>();
    for (const address of addresses) {
      let history: TxHistoryItem[];
      try {
        history = await getTxHistoryForAddress(chain, address, config);
      } catch {
        // Keep the rest of the wallet history if one address lookup fails.
        continue;
      }
      for (const item of history) {
        if (seen.has(item.txid)) continue;
        seen.add(item.txid);
        items.push(item);
      }
    }
    return items.sort((a, b) => b.time - a.time);
  }

  const coin = coinFromChain(chain);
  const scripts = new Set(addresses.map(address => scriptPubKeyHexFromAddress(coin, address).toLowerCase()));
  const txs = new Map<string, HistoryTxLike>();
  for (const address of addresses) {
    try {
      const history = await scriptEndpoint(chain, address, config).history(0, 50);
      for (const tx of history.txs) {
        if (!txs.has(tx.txid)) txs.set(tx.txid, tx);
      }
    } catch {
      // Keep the rest of the wallet history if one address lookup fails.
    }
  }
  return [...txs.values()]
    .map(tx => summarizeWalletHistoryTx(tx, scripts))
    .sort((a, b) => b.time - a.time);
}

export async function getTxHistoryForAddress(
  chain: SupportedChain,
  address: string,
  config?: ChronikConfig
): Promise<TxHistoryItem[]> {
  if (chain === 'XPI') {
    const { getLotusTxHistoryForAddress } = await import('./lotus');
    return getLotusTxHistoryForAddress(address, lotusUrls(config));
  }
  const history = await scriptEndpoint(chain, address, config).history(0, 50);
  const coin = coinFromChain(chain);
  const scriptHex = scriptPubKeyHexFromAddress(coin, address).toLowerCase();
  const scripts = new Set([scriptHex]);

  return history.txs.map(tx => ({
    ...summarizeWalletHistoryTx(tx, scripts),
    address
  }));
}

export async function getFeeEstimate(chain: SupportedChain): Promise<number> {
  if (chain === 'XEC') return 2000;
  if (chain === 'XPI') return 40_000;
  return 100_000_000;
}

/**
 * Check whether an address has ever seen any transaction or currently holds any UTXO.
 * Uses `history(0, 1)` (minimal payload) with retry and UTXO fallback.
 */
export async function hasAddressActivity(
  chain: SupportedChain,
  address: string,
  config?: ChronikConfig
): Promise<boolean> {
  if (chain === 'XPI') {
    const { hasLotusAddressActivity } = await import('./lotus');
    return hasLotusAddressActivity(address, lotusUrls(config));
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const history = await scriptEndpoint(chain, address, config).history(0, 1);
      if (history.txs.length > 0 || (history.numTxs ?? 0) > 0) return true;
      return false;
    } catch {
      if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
  try {
    const utxos = await getUtxosForAddress(chain, address, config);
    return utxos.length > 0;
  } catch {
    return false;
  }
}

export interface OnChainAccountScanOptions {
  coin: SupportedCoin;
  xPubKey: string;
  network?: Network;
  /** Starting receive index (0 for new discovery, or current DB counter for forward sync). */
  startReceiveIndex?: number;
  /** Starting change index (0 for new discovery, or current DB counter for forward sync). */
  startChangeIndex?: number;
  receiveGapLimit?: number;
  changeGapLimit?: number;
  /** Smaller change gap used when receive chain had no activity (avoids wasted queries on unused paths). */
  unusedChangeGapLimit?: number;
  maxAddressesPerChain?: number;
  concurrency?: number;
  config?: ChronikConfig;
  /** Injectable activity checker for deterministic unit tests. */
  checkActivity?: (address: string) => Promise<boolean>;
}

export interface OnChainAccountScanResult {
  hasActivity: boolean;
  /** Next unused receive index (highestUsedReceive + 1, or startReceiveIndex if none found). */
  receiveAddressIndex: number;
  /** Next unused change index (highestUsedChange + 1, or startChangeIndex if none found). */
  changeAddressIndex: number;
  highestUsedReceive: number;
  highestUsedChange: number;
}

async function scanChainWithGapLimit(opts: {
  coin: SupportedCoin;
  network: Network;
  xPubKey: string;
  isChange: boolean;
  startIndex: number;
  gapLimit: number;
  maxAddresses: number;
  concurrency: number;
  check: (address: string) => Promise<boolean>;
}): Promise<number> {
  const {
    coin,
    network,
    xPubKey,
    isChange,
    startIndex,
    gapLimit,
    maxAddresses,
    concurrency,
    check
  } = opts;

  let highestUsed = -1;
  let consecutiveUnused = 0;
  let index = Math.max(0, startIndex);
  const limitIndex = index + Math.max(gapLimit, maxAddresses);

  while (consecutiveUnused < gapLimit && index < limitIndex) {
    const remainingGap = gapLimit - consecutiveUnused;
    const batchSize = Math.min(concurrency, remainingGap, limitIndex - index);
    const indices: number[] = [];
    for (let i = 0; i < batchSize; i++) {
      indices.push(index + i);
    }

    const results = await Promise.all(
      indices.map(async idx => {
        const derived = deriveWalletAddress({
          coin,
          network,
          xPubKeys: [xPubKey],
          m: 1,
          n: 1,
          path: relativePath(isChange, idx)
        });
        const active = await check(derived.address);
        return { idx, active };
      })
    );

    for (const { idx, active } of results) {
      if (active) {
        highestUsed = idx;
        consecutiveUnused = 0;
      } else {
        consecutiveUnused += 1;
      }
    }

    index += batchSize;
  }

  return highestUsed;
}

/**
 * Scan a single-sig BIP44 account (receive `m/0/*` and change `m/1/*`) on-chain
 * using standard gap-limit discovery. Used to recover Cashtab and other external
 * BIP39 wallets/paths that are not yet recorded in the AbcPay database.
 */
export async function scanSingleSigAccountOnChain(
  opts: OnChainAccountScanOptions
): Promise<OnChainAccountScanResult> {
  const chain = chainFromCoin(opts.coin);
  const network = opts.network ?? 'livenet';
  const startReceive = Math.max(0, opts.startReceiveIndex ?? 0);
  const startChange = Math.max(0, opts.startChangeIndex ?? 0);
  const receiveGapLimit = Math.max(1, opts.receiveGapLimit ?? 20);
  const changeGapLimit = Math.max(1, opts.changeGapLimit ?? 10);
  const unusedChangeGapLimit = Math.max(1, opts.unusedChangeGapLimit ?? 5);
  const maxAddresses = Math.max(receiveGapLimit, opts.maxAddressesPerChain ?? 200);
  const concurrency = Math.max(1, opts.concurrency ?? 5);
  const check =
    opts.checkActivity ?? ((address: string) => hasAddressActivity(chain, address, opts.config));

  const highestUsedReceive = await scanChainWithGapLimit({
    coin: opts.coin,
    network,
    xPubKey: opts.xPubKey,
    isChange: false,
    startIndex: startReceive,
    gapLimit: receiveGapLimit,
    maxAddresses,
    concurrency,
    check
  });

  const effectiveChangeGap =
    highestUsedReceive >= 0 || startReceive > 0 ? changeGapLimit : unusedChangeGapLimit;

  const highestUsedChange = await scanChainWithGapLimit({
    coin: opts.coin,
    network,
    xPubKey: opts.xPubKey,
    isChange: true,
    startIndex: startChange,
    gapLimit: effectiveChangeGap,
    maxAddresses,
    concurrency,
    check
  });

  return {
    hasActivity: highestUsedReceive >= 0 || highestUsedChange >= 0,
    receiveAddressIndex: highestUsedReceive >= 0 ? highestUsedReceive + 1 : startReceive,
    changeAddressIndex: highestUsedChange >= 0 ? highestUsedChange + 1 : startChange,
    highestUsedReceive,
    highestUsedChange
  };
}
