import { schnorr } from '@noble/curves/secp256k1';
import { ChronikClient } from '@givelotus/chronik-client';
import {
  LOTUS_REGTEST,
  LOTUS_SIGNING_PROFILES,
  decodeLotusRawAddress,
  decodeLotusTransaction,
  encodeLotusKeyhashAddress,
  lotusBranchLeaf,
  lotusKeyhash,
  lotusKeyhashTemplate,
  signLotusTransaction,
  type LotusChainDescriptor
} from '@givelotus/nakamoto/lotus';
import type { Network, TxHistoryItem } from '@bcpros/abcpay-models';
import { bytesToHex, hexToBytes } from './bytes';
import { deriveKeyAt, derivePrivateKey, publicKeyFromPrivate } from './keys';
import type { ScriptUtxo } from './chronik';
import type { UnsignedTx } from './tx';
import * as paymentCodeModule from './lotus-payment-code';

export const LOTUS_COIN_TYPE = 10605;
export const LOTUS_DUST_ATOMS = 26_597;
export const LOTUS_DEFAULT_FEE_ATOMS = 40_000;
/** Script charge of one type-1 keyhash spend: `DUP BLAKE3 PUSH32 EQUALVERIFY CHECKSIG`. */
export const LOTUS_KEYHASH_SCRIPT_CHARGE = 366;
const LOTUS_FEE_MEASURE_KEY = hexToBytes('79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798');

export interface LotusFeeQuote {
  atomsPerKcu: number;
  floorAtomsPerKcu: number;
  dustLimitAtoms: number;
}

/** Mainnet Lotus v2 descriptor pinned to the live chain identity. */
export const LOTUS_MAINNET: LotusChainDescriptor = Object.freeze({
  ...LOTUS_REGTEST,
  protocolId: 'lotus-mainnet',
  network: 'mainnet',
  chainId: LOTUS_SIGNING_PROFILES.mainnet.chainId,
  genesisHash: LOTUS_SIGNING_PROFILES.mainnet.genesisHash,
  address: Object.freeze({
    ...LOTUS_REGTEST.address,
    hrp: 'xpi',
    checksumConstant: 0xb70061479en
  })
});

export function lotusChainForNetwork(network: Network = 'livenet'): LotusChainDescriptor {
  return network === 'testnet'
    ? {
        ...LOTUS_REGTEST,
        protocolId: LOTUS_SIGNING_PROFILES.testnet.profileId,
        network: 'testnet',
        chainId: LOTUS_SIGNING_PROFILES.testnet.chainId,
        genesisHash: LOTUS_SIGNING_PROFILES.testnet.genesisHash,
        address: {
          ...LOTUS_REGTEST.address,
          hrp: 'txpi',
          checksumConstant: 0xadda0f1635n
        }
      }
    : LOTUS_MAINNET;
}

export function lotusHrp(network: Network = 'livenet'): 'xpi' | 'txpi' {
  return network === 'testnet' ? 'txpi' : 'xpi';
}

export function xOnlyFromCompressed(publicKeyHex: string): Uint8Array {
  const bytes = hexToBytes(publicKeyHex);
  if (bytes.length === 32) return bytes;
  if (bytes.length === 33 && (bytes[0] === 0x02 || bytes[0] === 0x03)) return bytes.slice(1);
  throw new Error('Expected a compressed secp256k1 public key');
}

export function lotusKeyhashFromPublicKey(publicKeyHex: string): Uint8Array {
  return lotusKeyhash(xOnlyFromCompressed(publicKeyHex));
}

export function lotusBranchRootFromPublicKey(
  publicKeyHex: string,
  network: Network = 'livenet'
): string {
  const chain = lotusChainForNetwork(network);
  const template = lotusKeyhashTemplate(xOnlyFromCompressed(publicKeyHex));
  return bytesToHex(lotusBranchLeaf(chain, template.script));
}

export function encodeLotusAddressFromPublicKey(
  publicKeyHex: string,
  network: Network = 'livenet'
): string {
  return encodeLotusKeyhashAddress(lotusChainForNetwork(network), lotusKeyhashFromPublicKey(publicKeyHex));
}

export interface DecodedLotusAddress {
  address: string;
  type: 0 | 1;
  payloadHex: string;
  rootHex: string;
}

export function decodeLotusWalletAddress(
  address: string,
  network: Network = 'livenet'
): DecodedLotusAddress {
  const decoded = decodeLotusRawAddress(address.trim(), lotusHrp(network));
  if (!decoded.ok) {
    throw new Error(`Invalid Lotus address (${decoded.error.code})`);
  }
  const dest = decoded.value.destination;
  if (dest.type === 2) throw new Error('Lotus payment-code addresses are not spendable destinations');
  const root = dest.type === 0 ? dest.root : dest.root;
  const payload = dest.type === 0 ? dest.root : dest.keyhash;
  return {
    address: decoded.value.address,
    type: dest.type,
    payloadHex: bytesToHex(payload),
    rootHex: bytesToHex(root)
  };
}

export function validateLotusAddress(address: string, network: Network = 'livenet'): boolean {
  try {
    decodeLotusWalletAddress(address, network);
    return true;
  } catch {
    return false;
  }
}

export function deriveLotusAddressFromXpub(opts: {
  xPubKey: string;
  path: string;
  network?: Network;
}): { address: string; publicKey: string; rootHex: string; keyhashHex: string } {
  const parts = opts.path.replace(/^m\//, '').split('/');
  const change = Number(parts[parts.length - 2]);
  const index = Number(parts[parts.length - 1]);
  const child = deriveKeyAt(opts.xPubKey, change === 1, index);
  if (!child.publicKey) throw new Error('Failed to derive Lotus public key');
  const publicKey = bytesToHex(child.publicKey);
  return {
    address: encodeLotusAddressFromPublicKey(publicKey, opts.network ?? 'livenet'),
    publicKey,
    rootHex: lotusBranchRootFromPublicKey(publicKey, opts.network ?? 'livenet'),
    keyhashHex: bytesToHex(lotusKeyhashFromPublicKey(publicKey))
  };
}

const lotusClients = new Map<string, ChronikClient>();
const PUBLIC_LOTUS_NODE = 'https://mainnet.lotus.net';

function lotusTransportFor(url: string): 'protobuf' | 'gateway' {
  return url.includes('explorer.lotus.net') ? 'gateway' : 'protobuf';
}

/** Explorer hosts answer reads, and reject `POST /broadcast-tx` with HTTP 405. */
export function lotusBroadcastUrls(urls: string[]): string[] {
  const nodes: string[] = [];
  for (const raw of urls) {
    const url = raw.trim().replace(/\/+$/, '');
    if (!url || url.includes('explorer.lotus.net') || nodes.includes(url)) continue;
    nodes.push(url);
  }
  if (!nodes.includes(PUBLIC_LOTUS_NODE)) nodes.push(PUBLIC_LOTUS_NODE);
  return nodes;
}

function isDefinitiveBroadcastError(err: unknown): boolean {
  const status = (err as { status?: number } | null)?.status;
  // 404 means this host has no broadcast route. Try the next node.
  // A node refusal is 400, and the other 4xx statuses are protocol rejections.
  return status === 400 || status === 409 || status === 413 || status === 422;
}

export function getLotusChronikClient(urls: string[]): ChronikClient {
  const ordered = urls.length > 0 ? urls : ['https://explorer.lotus.net'];
  const key = ordered.join(',');
  const existing = lotusClients.get(key);
  if (existing) return existing;
  const client = new ChronikClient({
    urls: ordered,
    transport: lotusTransportFor(ordered[0]!)
  });
  lotusClients.set(key, client);
  return client;
}

async function withLotusClient<T>(urls: string[], fn: (client: ChronikClient) => Promise<T>): Promise<T> {
  const ordered = urls.length > 0 ? urls : ['https://explorer.lotus.net'];
  let lastError: unknown;
  for (const url of ordered) {
    try {
      return await fn(getLotusChronikClient([url]));
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Lotus Chronik request failed');
}

async function collectBranchRecords(
  client: ChronikClient,
  rootHex: string,
  kind: 'utxos' | 'outputs'
) {
  const items = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const query = { anyBranch: [rootHex], pageSize: 100, cursor };
    const res = kind === 'utxos' ? await client.branchUtxos(query) : await client.branchOutputs(query);
    items.push(...res.items, ...(page === 0 ? res.unconfirmedItems : []));
    if (res.exhausted || !res.nextCursor) break;
    cursor = res.nextCursor;
  }
  return items;
}

export async function getLotusUtxosForAddress(
  address: string,
  urls: string[],
  network: Network = 'livenet'
): Promise<ScriptUtxo[]> {
  const decoded = decodeLotusWalletAddress(address, network);
  const records = await withLotusClient(urls, client => collectBranchRecords(client, decoded.rootHex, 'utxos'));
  return records
    .filter(item => !item.record.isBurn && !item.record.spend)
    .map(item => ({
      txid: item.record.txid,
      vout: item.record.outIdx,
      satoshis: Number(item.record.value),
      address: decoded.address,
      confirmations: item.record.creation?.height ? 1 : 0,
      scriptPubKey: decoded.rootHex,
      token: item.record.hasToken
        ? {
            tokenId: item.record.tokenId,
            atoms: item.record.value.toString(),
            isMintBaton: false
          }
        : undefined
    }));
}

export async function hasLotusAddressActivity(
  address: string,
  urls: string[],
  network: Network = 'livenet'
): Promise<boolean> {
  const decoded = decodeLotusWalletAddress(address, network);
  const outputs = await withLotusClient(urls, client =>
    client.branchOutputs({ anyBranch: [decoded.rootHex], pageSize: 1 })
  );
  return outputs.items.length > 0 || outputs.unconfirmedItems.length > 0;
}

export async function getLotusTxHistoryForAddress(
  address: string,
  urls: string[],
  network: Network = 'livenet'
): Promise<TxHistoryItem[]> {
  const decoded = decodeLotusWalletAddress(address, network);
  const records = await withLotusClient(urls, client => collectBranchRecords(client, decoded.rootHex, 'outputs'));
  const byTx = new Map<string, { received: number; spent: number; height?: number; time: number }>();

  for (const item of records) {
    const rec = item.record;
    const created = byTx.get(rec.txid) ?? { received: 0, spent: 0, time: Date.now() };
    created.received += Number(rec.value);
    created.height = rec.creation?.height !== undefined ? Number(rec.creation.height) : created.height;
    byTx.set(rec.txid, created);
    if (rec.spend) {
      const spent = byTx.get(rec.spend.transaction.txid) ?? {
        received: 0,
        spent: 0,
        height: Number(rec.spend.transaction.height),
        time: Date.now()
      };
      spent.spent += Number(rec.value);
      byTx.set(rec.spend.transaction.txid, spent);
    }
  }

  return [...byTx.entries()]
    .map(([txid, info]) => {
      const net = info.received - info.spent;
      return {
        txid,
        action: net >= 0 ? 'received' : 'sent',
        amount: Math.abs(net),
        fees: 0,
        time: info.time,
        confirmations: info.height ? 1 : 0,
        blockheight: info.height,
        address: decoded.address
      } satisfies TxHistoryItem;
    })
    .sort((a, b) => (b.blockheight ?? 0) - (a.blockheight ?? 0));
}

export async function listLotusPaymentCodeNotifications(
  urls: string[],
  network: Network = 'livenet'
): Promise<Array<{ txid: string; vout: number; branches: [string, string, string]; confirmed: boolean }>> {
  const { lotusPaymentCodeNotificationMarker } = await import('./lotus-payment-code');
  const marker = lotusPaymentCodeNotificationMarker(network);
  return withLotusClient(urls, async client => {
    const notifications: Array<{
      txid: string;
      vout: number;
      branches: [string, string, string];
      confirmed: boolean;
    }> = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const res = await client.branchOutputs({
        anyBranch: [marker],
        pageSize: 100,
        cursor,
        includeBurn: true
      });
      const items = [...res.items, ...(page === 0 ? res.unconfirmedItems : [])];
      for (const item of items) {
        const branches = item.record.branches.map(branch => branch.toLowerCase());
        if (!item.record.isBurn || branches.length !== 3 || branches[0] !== marker) continue;
        if (!branches.every(branch => /^[0-9a-f]{64}$/.test(branch))) continue;
        notifications.push({
          txid: item.record.txid.toLowerCase(),
          vout: item.record.outIdx,
          branches: [branches[0]!, branches[1]!, branches[2]!],
          confirmed: Boolean(item.record.creation?.height)
        });
      }
      if (res.exhausted || !res.nextCursor) break;
      cursor = res.nextCursor;
    }
    return notifications;
  });
}

export async function broadcastLotusTx(rawTxHex: string, urls: string[]): Promise<string> {
  const ordered = lotusBroadcastUrls(urls);
  let lastError: unknown;
  for (const url of ordered) {
    try {
      const result = await getLotusChronikClient([url]).broadcastTx(rawTxHex);
      return result.txid;
    } catch (err) {
      lastError = err;
      // A node refusal is final. A missing broadcast route is not: try the next node.
      if (isDefinitiveBroadcastError(err)) throw err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Lotus Chronik broadcast failed');
}

export async function getLotusFeeQuote(urls: string[]): Promise<LotusFeeQuote> {
  return withLotusClient(urls, async client => {
    const status = await client.status();
    const atomsPerKcu = Number(status.feeRate?.atomsPerKcu);
    const floorAtomsPerKcu = Number(status.feeRate?.floorAtomsPerKcu);
    const dustLimitAtoms = Number(status.dustLimitAtoms);
    if (![atomsPerKcu, floorAtomsPerKcu, dustLimitAtoms].every(value => Number.isFinite(value) && value > 0)) {
      throw new Error('Lotus node did not publish a fee rate');
    }
    return { atomsPerKcu, floorAtomsPerKcu, dustLimitAtoms };
  });
}

function ceilDiv(numerator: number, denominator: number): number {
  return Math.floor((numerator + denominator - 1) / denominator);
}

/** `L(tx)`: 2 cost units per wire byte, plus 366 for each revealed keyhash script. */
export function lotusTransactionCostUnits(rawHex: string, network: Network = 'livenet'): number {
  const raw = hexToBytes(rawHex);
  const tx = decodeLotusTransaction(lotusChainForNetwork(network), raw);
  let scriptCharge = 0;
  for (const input of tx.inputs) {
    if (input.kind !== 'spend') throw new Error('Lotus fee expects spend inputs');
    for (const witness of input.witnesses) {
      if (witness.script.length !== 37 || witness.script[0] !== 0x7a || witness.script[36] !== 0xbb) {
        throw new Error('Lotus fee can only price keyhash spends');
      }
      scriptCharge += LOTUS_KEYHASH_SCRIPT_CHARGE;
    }
  }
  return 2 * raw.length + scriptCharge;
}

export function lotusRelayFeeAtoms(opts: {
  costUnits: number;
  atomsPerKcu: number;
  floorAtomsPerKcu: number;
  dustLimitAtoms: number;
  coinsSpent: number;
  coinsCreated: number;
}): number {
  const costFee = ceilDiv(opts.costUnits * opts.atomsPerKcu, 1000);
  const floorFee = ceilDiv(opts.costUnits * opts.floorAtomsPerKcu, 1000);
  const discount = opts.dustLimitAtoms * Math.max(0, opts.coinsSpent - opts.coinsCreated);
  return Math.max(floorFee, costFee - discount);
}

/**
 * Serialize a payment with fixed-length dummy signatures so the fee can be
 * priced before the wallet signs. Signature length does not change the cost.
 */
export function measureLotusPaymentRaw(tx: UnsignedTx, network: Network = 'livenet'): string {
  if (tx.inputs.length === 0 || tx.outputs.length === 0) {
    throw new Error('Lotus transaction needs inputs and outputs');
  }
  const chain = lotusChainForNetwork(network);
  const template = lotusKeyhashTemplate(LOTUS_FEE_MEASURE_KEY);
  const leafDigest = lotusBranchLeaf(chain, template.script);
  const inputs = tx.inputs.map(input => ({
    prevTxid: hexToBytes(input.txid),
    prevIndex: input.vout,
    coin: {
      value: BigInt(input.satoshis),
      branches: [leafDigest],
      paths: [[0]]
    },
    template,
    signer: {
      publicKey: LOTUS_FEE_MEASURE_KEY,
      sign: () => new Uint8Array(64)
    }
  }));
  const outputs = tx.outputs.map(output => {
    if (output.lotusBurnBranches) {
      return {
        value: 0n,
        burn: true as const,
        branches: paymentCodeModule.lotusPaymentCodeBurnBranches(output.lotusBurnBranches),
        paths: [] as []
      };
    }
    const decoded = decodeLotusWalletAddress(output.address, network);
    return {
      value: BigInt(output.satoshis),
      branches: [hexToBytes(decoded.rootHex)],
      paths: [[0]]
    };
  });
  return bytesToHex(signLotusTransaction({ chain, inputs, outputs }).raw);
}

export function priceLotusPayment(
  tx: UnsignedTx,
  quote: LotusFeeQuote,
  network: Network = 'livenet'
): number {
  const raw = measureLotusPaymentRaw(tx, network);
  const coinsCreated = tx.outputs.filter(output => !output.lotusBurnBranches).length;
  return lotusRelayFeeAtoms({
    costUnits: lotusTransactionCostUnits(raw, network),
    atomsPerKcu: quote.atomsPerKcu,
    floorAtomsPerKcu: quote.floorAtomsPerKcu,
    dustLimitAtoms: quote.dustLimitAtoms,
    coinsSpent: tx.inputs.length,
    coinsCreated
  });
}

/** Conservative count-based fee for callers that have not built the transaction yet. */
export function estimateLotusFeeAtoms(inputCount: number, outputCount: number, atomsPerKcu: number): number {
  const costUnits = 940 + 728 * Math.max(0, inputCount - 1) + 220 * Math.max(0, outputCount - 2);
  return Math.max(LOTUS_DEFAULT_FEE_ATOMS, ceilDiv(costUnits * atomsPerKcu, 1000));
}

export function signLotusPayment(
  tx: UnsignedTx,
  xPrivKey: string,
  network: Network = 'livenet',
  lotusSeedHex?: string
): {
  raw: string;
  txid: string;
} {
  if (tx.inputs.length === 0 || tx.outputs.length === 0) {
    throw new Error('Lotus transaction needs inputs and outputs');
  }
  const chain = lotusChainForNetwork(network);
  const spends = tx.inputs.map(input => {
    const paymentCodeSpend = input.path.startsWith('payment-code/');
    let secret: Uint8Array;
    if (paymentCodeSpend) {
      if (!lotusSeedHex) throw new Error('Lotus Recovery Code seed is required to spend a payment-code coin');
      if (!input.ephemeralPublicKey) {
        throw new Error('Payment-code input is missing its notification key');
      }
      secret = paymentCodeModule.recoverLotusPaymentCodeSecret({
        seed: hexToBytes(lotusSeedHex),
        ephemeralPublicKey: input.ephemeralPublicKey,
        network
      });
    } else {
      secret = derivePrivateKey(xPrivKey, input.path);
    }
    const publicKey = xOnlyFromCompressed(publicKeyFromPrivate(secret));
    const template = lotusKeyhashTemplate(publicKey);
    const root = lotusBranchLeaf(chain, template.script);
    return {
      prevTxid: hexToBytes(input.txid),
      prevIndex: input.vout,
      coin: {
        value: BigInt(input.satoshis),
        branches: [root],
        paths: [[0]]
      },
      template,
      signer: {
        publicKey,
        sign: (digest: Uint8Array) => schnorr.sign(digest, secret)
      },
      secret
    };
  });
  try {
    const outputs = tx.outputs.map(output => {
      if (output.lotusBurnBranches) {
        return {
          value: 0n,
          burn: true as const,
          branches: paymentCodeModule.lotusPaymentCodeBurnBranches(output.lotusBurnBranches),
          paths: [] as []
        };
      }
      const decoded = decodeLotusWalletAddress(output.address, network);
      return {
        value: BigInt(output.satoshis),
        branches: [hexToBytes(decoded.rootHex)],
        paths: [[0]]
      };
    });
    const signed = signLotusTransaction({
      chain,
      inputs: spends.map(({ secret: _secret, ...spend }) => spend),
      outputs
    });
    return { raw: bytesToHex(signed.raw), txid: bytesToHex(signed.txid) };
  } finally {
    for (const spend of spends) spend.secret.fill(0);
  }
}
