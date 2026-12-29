import { secp256k1 } from '@noble/curves/secp256k1';
import {
  createLotusPaymentCodeOutputs,
  decodeLotusPaymentCodeAddress,
  decodeLotusRawAddress,
  deriveLotusPaymentCodeKeys,
  encodeLotusPaymentCodeAddress,
  blake3Hash,
  lotusPaymentCodeNotificationTag,
  recoverLotusPaymentCodeSpendKey,
  recoverLotusPaymentCodeTarget,
  type LotusPaymentCode
} from '@givelotus/nakamoto/lotus';
import type { Network } from '@bcpros/abcpay-models';
import { bytesToHex, hexToBytes } from './bytes';
import { lotusChainForNetwork, lotusHrp } from './lotus';

export const LOTUS_PAYMENT_CODE_PATH_PREFIX = 'payment-code/';

export interface LotusPaymentCodeNotification {
  txid: string;
  vout: number;
  branches: [string, string, string];
  confirmed: boolean;
}

export interface LotusPaymentCodeTarget {
  notificationOutpoint: string;
  ephemeralPublicKey: string;
  destinationAddress: string;
  destinationRoot: string;
}

export interface LotusPaymentCodeSend {
  paymentCode: string;
  destinationAddress: string;
  ephemeralPublicKey: string;
  ephemeralSecretHex: string;
  notificationBranches: [string, string, string];
}

function bindingFor(network: Network) {
  const chain = lotusChainForNetwork(network);
  return { chain, binding: { chainId: chain.chainId, genesis: chain.genesisHash } };
}

function hex32(value: string, label: string): Uint8Array {
  const normalized = value.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new Error(`${label} must be 32-byte hex`);
  }
  return hexToBytes(normalized);
}

function evenYSecret(secret: Uint8Array): Uint8Array {
  const pub = secp256k1.getPublicKey(secret, true);
  if (pub[0] === 0x02) return Uint8Array.from(secret);
  let value = secp256k1.CURVE.n - BigInt(`0x${bytesToHex(secret)}`);
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(value & 255n);
    value >>= 8n;
  }
  return out;
}

function compressedSharedPoint(scanSecret: Uint8Array, ephemeralXOnly: Uint8Array): Uint8Array {
  const evenSecret = evenYSecret(scanSecret);
  const compressed = new Uint8Array(33);
  compressed[0] = 0x02;
  compressed.set(ephemeralXOnly, 1);
  try {
    return secp256k1.getSharedSecret(evenSecret, compressed, true);
  } finally {
    evenSecret.fill(0);
  }
}

export function lotusPaymentCodePath(notificationOutpoint: string): string {
  return `${LOTUS_PAYMENT_CODE_PATH_PREFIX}${notificationOutpoint.toLowerCase()}`;
}

export function isLotusPaymentCodePath(path: string | undefined): boolean {
  return Boolean(path?.startsWith(LOTUS_PAYMENT_CODE_PATH_PREFIX));
}

export function lotusPaymentCodeFromSeed(
  seed: Uint8Array,
  network: Network = 'livenet'
): { address: string; scanPublicKey: string; spendPublicKey: string } {
  const keys = deriveLotusPaymentCodeKeys(seed);
  try {
    const { chain } = bindingFor(network);
    return {
      address: encodeLotusPaymentCodeAddress(chain, keys.code),
      scanPublicKey: bytesToHex(keys.code.scanPublicKey),
      spendPublicKey: bytesToHex(keys.code.spendPublicKey)
    };
  } finally {
    keys.scanSecret.fill(0);
    keys.spendSecret.fill(0);
  }
}

export function decodeLotusPaymentCode(
  address: string,
  network: Network = 'livenet'
): { address: string; code: LotusPaymentCode } {
  const { chain } = bindingFor(network);
  const decoded = decodeLotusRawAddress(address.trim(), lotusHrp(network));
  if (!decoded.ok || decoded.value.destination.type !== 2) {
    throw new Error('Invalid Lotus payment code');
  }
  return {
    address: decoded.value.address,
    code: decodeLotusPaymentCodeAddress(chain, decoded.value.address)
  };
}

export function isLotusPaymentCode(address: string, network: Network = 'livenet'): boolean {
  try {
    decodeLotusPaymentCode(address, network);
    return true;
  } catch {
    return false;
  }
}

export function validateLotusRecipient(address: string, network: Network = 'livenet'): boolean {
  if (isLotusPaymentCode(address, network)) return true;
  try {
    const decoded = decodeLotusRawAddress(address.trim(), lotusHrp(network));
    return Boolean(decoded.ok && (decoded.value.destination.type === 0 || decoded.value.destination.type === 1));
  } catch {
    return false;
  }
}

function randomEphemeralSecret(): Uint8Array {
  for (let attempt = 0; attempt < 8; attempt++) {
    const secret = new Uint8Array(32);
    crypto.getRandomValues(secret);
    if (secret.some(byte => byte !== 0)) return secret;
    secret.fill(0);
  }
  throw new Error('Could not generate a payment-code ephemeral key');
}

export function createLotusPaymentCodeSend(
  paymentCode: string,
  amountAtoms: bigint,
  network: Network = 'livenet',
  ephemeralSecret?: Uint8Array
): LotusPaymentCodeSend {
  const { chain, binding } = bindingFor(network);
  const decoded = decodeLotusPaymentCode(paymentCode, network);
  const secret = ephemeralSecret ? Uint8Array.from(ephemeralSecret) : randomEphemeralSecret();
  try {
    const outputs = createLotusPaymentCodeOutputs(chain, binding, decoded.code, secret, amountAtoms);
    const branches = outputs.notification.branches.map(branch => bytesToHex(branch));
    if (branches.length !== 3) throw new Error('Payment-code notification is malformed');
    return {
      paymentCode: decoded.address,
      destinationAddress: outputs.destinationAddress,
      ephemeralPublicKey: branches[1]!,
      ephemeralSecretHex: bytesToHex(secret),
      notificationBranches: [branches[0]!, branches[1]!, branches[2]!]
    };
  } finally {
    secret.fill(0);
  }
}

export function verifyLotusPaymentCodeSend(
  payment: Pick<
    LotusPaymentCodeSend,
    'paymentCode' | 'destinationAddress' | 'ephemeralPublicKey' | 'ephemeralSecretHex' | 'notificationBranches'
  >,
  network: Network = 'livenet'
): void {
  const expected = createLotusPaymentCodeSend(
    payment.paymentCode,
    1n,
    network,
    hex32(payment.ephemeralSecretHex, 'ephemeral secret')
  );
  if (
    expected.destinationAddress !== payment.destinationAddress ||
    expected.ephemeralPublicKey !== payment.ephemeralPublicKey ||
    expected.notificationBranches.join('') !== payment.notificationBranches.join('')
  ) {
    throw new Error('Payment-code destination does not match the recipient');
  }
}

export function lotusPaymentCodeNotificationMarker(network: Network = 'livenet'): string {
  const { chain, binding } = bindingFor(network);
  return bytesToHex(lotusPaymentCodeNotificationTag(chain, binding));
}

function recognitionTag(network: Network, shared: Uint8Array): Uint8Array {
  const { chain } = bindingFor(network);
  const ascii = (text: string) => Uint8Array.from(text, char => char.charCodeAt(0));
  const context = new Uint8Array([
    ...ascii('Lotus/payment-code/network/1\0'),
    ...hexToBytes(chain.chainId),
    ...hexToBytes(chain.genesisHash)
  ]);
  const preimage = new Uint8Array([
    ...ascii('Lotus/payment-code/recognize/1\0'),
    ...context,
    ...shared
  ]);
  return blake3Hash(preimage);
}

export function recognizeLotusPaymentCodeNotifications(opts: {
  seed: Uint8Array;
  notifications: readonly LotusPaymentCodeNotification[];
  network?: Network;
  knownOutpoints?: readonly string[];
}): { targets: LotusPaymentCodeTarget[]; activeOutpoints: string[] } {
  const network = opts.network ?? 'livenet';
  const { chain, binding } = bindingFor(network);
  const keys = deriveLotusPaymentCodeKeys(opts.seed);
  const known = new Set((opts.knownOutpoints ?? []).map(item => item.toLowerCase()));
  const marker = lotusPaymentCodeNotificationMarker(network);
  const targets: LotusPaymentCodeTarget[] = [];
  const activeOutpoints: string[] = [];
  const seenEphemeral = new Set<string>();

  try {
    for (const notification of opts.notifications) {
      const outpoint = `${notification.txid.toLowerCase()}:${notification.vout}`;
      const branches = notification.branches.map(branch => branch.toLowerCase()) as [
        string,
        string,
        string
      ];
      if (branches[0] !== marker) continue;
      if (notification.confirmed) activeOutpoints.push(outpoint);
      if (known.has(outpoint)) continue;

      let ephemeral: Uint8Array;
      let recognition: Uint8Array;
      try {
        ephemeral = hex32(branches[1]!, 'ephemeral key');
        recognition = hex32(branches[2]!, 'recognition tag');
      } catch {
        continue;
      }

      let shared: Uint8Array;
      try {
        shared = compressedSharedPoint(keys.scanSecret, ephemeral);
      } catch {
        continue;
      }

      try {
        const expected = recognitionTag(network, shared);
        if (bytesToHex(expected) !== bytesToHex(recognition)) continue;
      } finally {
        shared.fill(0);
      }

      const ephemeralHex = bytesToHex(ephemeral);
      if (seenEphemeral.has(ephemeralHex)) continue;
      seenEphemeral.add(ephemeralHex);
      const recovered = recoverLotusPaymentCodeTarget(
        chain,
        binding,
        keys.code,
        keys.scanSecret,
        keys.spendSecret,
        ephemeral
      );
      targets.push({
        notificationOutpoint: outpoint,
        ephemeralPublicKey: ephemeralHex,
        destinationAddress: recovered.destinationAddress,
        destinationRoot: bytesToHex(recovered.destinationRoot)
      });
    }
    return { targets, activeOutpoints };
  } finally {
    keys.scanSecret.fill(0);
    keys.spendSecret.fill(0);
  }
}

export function recoverLotusPaymentCodeSecret(opts: {
  seed: Uint8Array;
  ephemeralPublicKey: string;
  network?: Network;
}): Uint8Array {
  const network = opts.network ?? 'livenet';
  const { chain, binding } = bindingFor(network);
  const keys = deriveLotusPaymentCodeKeys(opts.seed);
  try {
    const spendKey = recoverLotusPaymentCodeSpendKey(
      chain,
      binding,
      keys.code,
      keys.scanSecret,
      keys.spendSecret,
      hex32(opts.ephemeralPublicKey, 'ephemeral key')
    );
    try {
      return Uint8Array.from(spendKey.bytes);
    } finally {
      spendKey.bytes.fill(0);
    }
  } finally {
    keys.scanSecret.fill(0);
    keys.spendSecret.fill(0);
  }
}

export function lotusPaymentCodeBurnBranches(branches: readonly string[]): Uint8Array[] {
  if (branches.length !== 3) throw new Error('Payment-code notification needs three branches');
  return branches.map(branch => hex32(branch, 'notification branch'));
}
