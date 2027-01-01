import { secp256k1 } from '@noble/curves/secp256k1';
import { bech32m } from '@scure/base';
import { HDKey } from '@scure/bip32';
import { mnemonicToSeedSync } from '@scure/bip39';
import type { Network } from '@bcpros/abcpay-models';
import { encodeP2pkhAddress, scriptPubKeyHexFromAddress, validateAddress } from './address';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from './bytes';
import { getChronikClient, type ChronikConfig } from './chronik';
import { sha256Bytes } from './hash';
import { publicKeyFromPrivate } from './keys';
import { compileScript } from './script';

/**
 * Reusable XEC payment codes.
 *
 * Format: bech32m with HRP `xec` (livenet) or `xect` (testnet), no colon.
 * Payload is version `0x01` plus the 32-byte scan x-only key and the 32-byte
 * spend x-only key. Example prefix: `xec1…`, matching Lotus `xpi1…`.
 *
 * Keys come from the account seed:
 *   scan  `${accountPath}/3'/0'`
 *   spend `${accountPath}/3'/1'`
 * Both secrets are normalized to even-Y before the x-only keys are published.
 *
 * A sender draws ephemeral scalar `e`, publishes `E = e·G`, and computes
 * `shared = ECDH(scan, E)`. The one-time destination is
 * `spend + tweak·G`, paid as a normal P2PKH CashAddr. The notification is the
 * first output:
 *   OP_RETURN "XPC1" 0x01 <E> <recognition>
 * Chronik indexes that output by lokad id `58504331`.
 */

export const XEC_PAYMENT_CODE_PATH_PREFIX = 'payment-code/';
export const XEC_PAYMENT_CODE_VERSION = 0x01;
export const XEC_PAYMENT_CODE_LOKAD_HEX = '58504331';
const OP_RETURN = 0x6a;

export interface XecPaymentCode {
  scanPublicKey: string;
  spendPublicKey: string;
}

export interface XecPaymentCodeNotification {
  txid: string;
  vout: number;
  ephemeralPublicKey: string;
  recognitionTag: string;
  confirmed: boolean;
}

export interface XecPaymentCodeTarget {
  notificationOutpoint: string;
  ephemeralPublicKey: string;
  destinationAddress: string;
  destinationPublicKey: string;
}

export interface XecPaymentCodeSend {
  paymentCode: string;
  destinationAddress: string;
  destinationPublicKey: string;
  ephemeralPublicKey: string;
  ephemeralSecretHex: string;
  notificationScriptHex: string;
}

function hrpFor(network: Network): 'xec' | 'xect' {
  return network === 'testnet' ? 'xect' : 'xec';
}

function hex32(value: string, label: string): Uint8Array {
  const normalized = value.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new Error(`${label} must be 32-byte hex`);
  }
  return hexToBytes(normalized);
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  return BigInt(`0x${bytesToHex(bytes)}`);
}

function bigIntToBytes(value: bigint): Uint8Array {
  const hex = value.toString(16).padStart(64, '0');
  return hexToBytes(hex);
}

function negateSecret(secret: Uint8Array): Uint8Array {
  return bigIntToBytes(secp256k1.CURVE.n - bytesToBigInt(secret));
}

/** Private key whose public key has even Y, matching the published x-only key. */
function evenYSecret(secret: Uint8Array): Uint8Array {
  const pub = secp256k1.getPublicKey(secret, true);
  return pub[0] === 0x02 ? Uint8Array.from(secret) : negateSecret(secret);
}

function xOnlyFromSecret(secret: Uint8Array): Uint8Array {
  const even = evenYSecret(secret);
  try {
    return secp256k1.getPublicKey(even, true).slice(1);
  } finally {
    even.fill(0);
  }
}

function evenCompressed(xOnly: Uint8Array): Uint8Array {
  const compressed = new Uint8Array(33);
  compressed[0] = 0x02;
  compressed.set(xOnly, 1);
  // Reject x-only values that are not valid curve points.
  secp256k1.ProjectivePoint.fromHex(compressed);
  return compressed;
}

function compressedSharedPoint(scanSecret: Uint8Array, ephemeralXOnly: Uint8Array): Uint8Array {
  const evenSecret = evenYSecret(scanSecret);
  try {
    return secp256k1.getSharedSecret(evenSecret, evenCompressed(ephemeralXOnly), true);
  } finally {
    evenSecret.fill(0);
  }
}

function taggedHash(label: string, parts: Uint8Array[]): Uint8Array {
  return sha256Bytes(concatBytes(utf8ToBytes(label), ...parts));
}

function networkByte(network: Network): Uint8Array {
  return Uint8Array.of(network === 'testnet' ? 1 : 0);
}

function recognitionTag(network: Network, shared: Uint8Array, spendXOnly: Uint8Array): Uint8Array {
  return taggedHash('XEC/payment-code/recognize/1\0', [networkByte(network), shared, spendXOnly]);
}

function paymentTweak(network: Network, shared: Uint8Array, spendXOnly: Uint8Array): Uint8Array {
  const tweak = taggedHash('XEC/payment-code/tweak/1\0', [networkByte(network), shared, spendXOnly]);
  const value = bytesToBigInt(tweak);
  if (value === 0n || value >= secp256k1.CURVE.n) {
    throw new Error('Payment-code tweak is out of range');
  }
  return tweak;
}

function addSecrets(left: Uint8Array, right: Uint8Array): Uint8Array {
  const sum = (bytesToBigInt(left) + bytesToBigInt(right)) % secp256k1.CURVE.n;
  if (sum === 0n) throw new Error('Payment-code destination key is invalid');
  return bigIntToBytes(sum);
}

function tweakedPublicKey(spendXOnly: Uint8Array, tweak: Uint8Array): Uint8Array {
  const spend = secp256k1.ProjectivePoint.fromHex(evenCompressed(spendXOnly));
  const tweaked = spend.add(secp256k1.ProjectivePoint.BASE.multiply(bytesToBigInt(tweak)));
  return tweaked.toRawBytes(true);
}

function deriveAccountSecrets(
  mnemonic: string,
  accountPath: string
): { scanSecret: Uint8Array; spendSecret: Uint8Array; scanPublicKey: Uint8Array; spendPublicKey: Uint8Array } {
  const trimmed = mnemonic.trim();
  if (!trimmed) throw new Error('XEC payment codes require the wallet seed');
  if (!/^m\/\d+'\/\d+'\/\d+'$/.test(accountPath)) {
    throw new Error('XEC payment codes require an account path');
  }
  const seed = mnemonicToSeedSync(trimmed);
  try {
    const master = HDKey.fromMasterSeed(seed);
    const scan = master.derive(`${accountPath}/3'/0'`);
    const spend = master.derive(`${accountPath}/3'/1'`);
    if (!scan.privateKey || !spend.privateKey) {
      throw new Error('Cannot derive XEC payment-code keys');
    }
    const scanSecret = evenYSecret(scan.privateKey);
    const spendSecret = evenYSecret(spend.privateKey);
    return {
      scanSecret,
      spendSecret,
      scanPublicKey: xOnlyFromSecret(scanSecret),
      spendPublicKey: xOnlyFromSecret(spendSecret)
    };
  } finally {
    seed.fill(0);
  }
}

export function xecPaymentCodePath(notificationOutpoint: string): string {
  return `${XEC_PAYMENT_CODE_PATH_PREFIX}${notificationOutpoint.toLowerCase()}`;
}

export function isXecPaymentCodePath(path: string | undefined): boolean {
  return Boolean(path?.startsWith(XEC_PAYMENT_CODE_PATH_PREFIX));
}

export function encodeXecPaymentCode(code: XecPaymentCode, network: Network = 'livenet'): string {
  const payload = concatBytes(
    Uint8Array.of(XEC_PAYMENT_CODE_VERSION),
    hex32(code.scanPublicKey, 'scan public key'),
    hex32(code.spendPublicKey, 'spend public key')
  );
  evenCompressed(payload.slice(1, 33));
  evenCompressed(payload.slice(33, 65));
  return bech32m.encode(hrpFor(network), bech32m.toWords(payload), false);
}

export function decodeXecPaymentCode(
  address: string,
  network: Network = 'livenet'
): { address: string; code: XecPaymentCode } {
  const raw = address.trim();
  const hasLower = /[a-z]/.test(raw);
  const hasUpper = /[A-Z]/.test(raw);
  if (hasLower && hasUpper) throw new Error('Invalid XEC payment code');
  const trimmed = raw.toLowerCase();
  const hrp = hrpFor(network);
  if (!trimmed.startsWith(`${hrp}1`)) {
    throw new Error('Invalid XEC payment code');
  }
  let decoded: { prefix: string; words: number[] };
  try {
    decoded = bech32m.decode(trimmed as `${typeof hrp}1${string}`, false);
  } catch {
    throw new Error('Invalid XEC payment code');
  }
  if (decoded.prefix !== hrp) throw new Error('Invalid XEC payment code');
  const payload = bech32m.fromWords(decoded.words);
  if (payload.length !== 65 || payload[0] !== XEC_PAYMENT_CODE_VERSION) {
    throw new Error('Invalid XEC payment code');
  }
  const scanPublicKey = bytesToHex(payload.slice(1, 33));
  const spendPublicKey = bytesToHex(payload.slice(33, 65));
  evenCompressed(payload.slice(1, 33));
  evenCompressed(payload.slice(33, 65));
  const canonical = encodeXecPaymentCode({ scanPublicKey, spendPublicKey }, network);
  if (canonical !== trimmed) throw new Error('Invalid XEC payment code');
  return { address: canonical, code: { scanPublicKey, spendPublicKey } };
}

export function isXecPaymentCode(address: string, network: Network = 'livenet'): boolean {
  try {
    decodeXecPaymentCode(address, network);
    return true;
  } catch {
    return false;
  }
}

export function validateXecRecipient(address: string, network: Network = 'livenet'): boolean {
  return isXecPaymentCode(address, network) || validateAddress('xec', address);
}

export function xecPaymentCodeFromMnemonic(
  mnemonic: string,
  accountPath: string,
  network: Network = 'livenet'
): { address: string; scanPublicKey: string; spendPublicKey: string } {
  const keys = deriveAccountSecrets(mnemonic, accountPath);
  try {
    const code = {
      scanPublicKey: bytesToHex(keys.scanPublicKey),
      spendPublicKey: bytesToHex(keys.spendPublicKey)
    };
    return {
      address: encodeXecPaymentCode(code, network),
      scanPublicKey: code.scanPublicKey,
      spendPublicKey: code.spendPublicKey
    };
  } finally {
    keys.scanSecret.fill(0);
    keys.spendSecret.fill(0);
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

export function xecPaymentCodeNotificationScript(
  ephemeralPublicKey: string,
  recognition: string
): Uint8Array {
  return compileScript([
    OP_RETURN,
    hexToBytes(XEC_PAYMENT_CODE_LOKAD_HEX),
    Uint8Array.of(XEC_PAYMENT_CODE_VERSION),
    hex32(ephemeralPublicKey, 'ephemeral key'),
    hex32(recognition, 'recognition tag')
  ]);
}

/** Serialized size of the zero-value notification output. */
export function xecPaymentCodeNotificationOutputSize(): number {
  const script = xecPaymentCodeNotificationScript('11'.repeat(32), '22'.repeat(32));
  return 8 + 1 + script.length;
}

export function parseXecPaymentCodeNotification(
  scriptHex: string
): { ephemeralPublicKey: string; recognitionTag: string } | null {
  const expected = xecPaymentCodeNotificationScript('00'.repeat(32), '00'.repeat(32));
  let script: Uint8Array;
  try {
    script = hexToBytes(scriptHex);
  } catch {
    return null;
  }
  if (script.length !== expected.length || script[0] !== OP_RETURN) return null;
  // OP_RETURN, push 4, lokad, push 1, version, push 32, ephemeral, push 32, tag
  if (
    script[1] !== 4 ||
    bytesToHex(script.slice(2, 6)) !== XEC_PAYMENT_CODE_LOKAD_HEX ||
    script[6] !== 1 ||
    script[7] !== XEC_PAYMENT_CODE_VERSION ||
    script[8] !== 32 ||
    script[41] !== 32
  ) {
    return null;
  }
  return {
    ephemeralPublicKey: bytesToHex(script.slice(9, 41)),
    recognitionTag: bytesToHex(script.slice(42, 74))
  };
}

function destinationFromShared(
  code: XecPaymentCode,
  shared: Uint8Array,
  network: Network
): { address: string; publicKey: string; tweak: Uint8Array } {
  const spendXOnly = hex32(code.spendPublicKey, 'spend public key');
  const tweak = paymentTweak(network, shared, spendXOnly);
  const publicKey = bytesToHex(tweakedPublicKey(spendXOnly, tweak));
  return {
    address: encodeP2pkhAddress('xec', publicKey, network),
    publicKey,
    tweak
  };
}

export function createXecPaymentCodeSend(
  paymentCode: string,
  network: Network = 'livenet',
  ephemeralSecret?: Uint8Array
): XecPaymentCodeSend {
  const decoded = decodeXecPaymentCode(paymentCode, network);
  const secret = ephemeralSecret ? evenYSecret(ephemeralSecret) : evenYSecret(randomEphemeralSecret());
  try {
    const ephemeralPublicKey = bytesToHex(xOnlyFromSecret(secret));
    const shared = compressedSharedPoint(secret, hex32(decoded.code.scanPublicKey, 'scan public key'));
    try {
      const destination = destinationFromShared(decoded.code, shared, network);
      const recognition = recognitionTag(network, shared, hex32(decoded.code.spendPublicKey, 'spend public key'));
      try {
        return {
          paymentCode: decoded.address,
          destinationAddress: destination.address,
          destinationPublicKey: destination.publicKey,
          ephemeralPublicKey,
          ephemeralSecretHex: bytesToHex(secret),
          notificationScriptHex: bytesToHex(
            xecPaymentCodeNotificationScript(ephemeralPublicKey, bytesToHex(recognition))
          )
        };
      } finally {
        destination.tweak.fill(0);
        recognition.fill(0);
      }
    } finally {
      shared.fill(0);
    }
  } finally {
    secret.fill(0);
  }
}

export function verifyXecPaymentCodeSend(
  payment: Pick<
    XecPaymentCodeSend,
    'paymentCode' | 'destinationAddress' | 'ephemeralPublicKey' | 'ephemeralSecretHex' | 'notificationScriptHex'
  >,
  network: Network = 'livenet'
): void {
  const expected = createXecPaymentCodeSend(
    payment.paymentCode,
    network,
    hex32(payment.ephemeralSecretHex, 'ephemeral secret')
  );
  if (
    expected.destinationAddress !== payment.destinationAddress ||
    expected.ephemeralPublicKey !== payment.ephemeralPublicKey.toLowerCase() ||
    expected.notificationScriptHex !== payment.notificationScriptHex.toLowerCase()
  ) {
    throw new Error('Payment-code destination does not match the recipient');
  }
}

export function recognizeXecPaymentCodeNotifications(opts: {
  mnemonic: string;
  accountPath: string;
  notifications: readonly XecPaymentCodeNotification[];
  network?: Network;
  knownOutpoints?: readonly string[];
}): { targets: XecPaymentCodeTarget[]; activeOutpoints: string[] } {
  const network = opts.network ?? 'livenet';
  const keys = deriveAccountSecrets(opts.mnemonic, opts.accountPath);
  const known = new Set((opts.knownOutpoints ?? []).map(item => item.toLowerCase()));
  const targets: XecPaymentCodeTarget[] = [];
  const activeOutpoints: string[] = [];
  const seenEphemeral = new Set<string>();

  try {
    for (const notification of opts.notifications) {
      const outpoint = `${notification.txid.toLowerCase()}:${notification.vout}`;
      if (notification.confirmed) activeOutpoints.push(outpoint);
      if (known.has(outpoint)) continue;

      let ephemeral: Uint8Array;
      let recognition: Uint8Array;
      try {
        ephemeral = hex32(notification.ephemeralPublicKey, 'ephemeral key');
        recognition = hex32(notification.recognitionTag, 'recognition tag');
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
        const expected = recognitionTag(network, shared, keys.spendPublicKey);
        if (bytesToHex(expected) !== bytesToHex(recognition)) continue;
        const ephemeralHex = bytesToHex(ephemeral);
        if (seenEphemeral.has(ephemeralHex)) continue;
        seenEphemeral.add(ephemeralHex);
        const destination = destinationFromShared(
          {
            scanPublicKey: bytesToHex(keys.scanPublicKey),
            spendPublicKey: bytesToHex(keys.spendPublicKey)
          },
          shared,
          network
        );
        destination.tweak.fill(0);
        targets.push({
          notificationOutpoint: outpoint,
          ephemeralPublicKey: ephemeralHex,
          destinationAddress: destination.address,
          destinationPublicKey: destination.publicKey
        });
      } finally {
        shared.fill(0);
      }
    }
    return { targets, activeOutpoints };
  } finally {
    keys.scanSecret.fill(0);
    keys.spendSecret.fill(0);
  }
}

export function recoverXecPaymentCodeSecret(opts: {
  mnemonic: string;
  accountPath: string;
  ephemeralPublicKey: string;
  network?: Network;
}): { secret: Uint8Array; publicKey: string; address: string } {
  const network = opts.network ?? 'livenet';
  const keys = deriveAccountSecrets(opts.mnemonic, opts.accountPath);
  try {
    const shared = compressedSharedPoint(keys.scanSecret, hex32(opts.ephemeralPublicKey, 'ephemeral key'));
    try {
      const destination = destinationFromShared(
        {
          scanPublicKey: bytesToHex(keys.scanPublicKey),
          spendPublicKey: bytesToHex(keys.spendPublicKey)
        },
        shared,
        network
      );
      const secret = addSecrets(keys.spendSecret, destination.tweak);
      destination.tweak.fill(0);
      const publicKey = publicKeyFromPrivate(secret);
      if (publicKey !== destination.publicKey) {
        secret.fill(0);
        throw new Error('Recovered payment-code key does not match the destination');
      }
      return { secret, publicKey, address: destination.address };
    } finally {
      shared.fill(0);
    }
  } finally {
    keys.scanSecret.fill(0);
    keys.spendSecret.fill(0);
  }
}

export function xecPaymentCodePublicKeyMatchesAddress(
  publicKeyHex: string,
  address: string,
  network: Network = 'livenet'
): boolean {
  try {
    return encodeP2pkhAddress('xec', publicKeyHex, network) === address;
  } catch {
    return false;
  }
}

export function xecPaymentCodeScriptPubKey(address: string): string {
  return scriptPubKeyHexFromAddress('xec', address);
}

export async function listXecPaymentCodeNotifications(
  config?: ChronikConfig
): Promise<XecPaymentCodeNotification[]> {
  const chronik = getChronikClient('XEC', config);
  const notifications: XecPaymentCodeNotification[] = [];
  const seen = new Set<string>();

  const take = (txs: Array<{ txid: string; block?: { height: number }; outputs: Array<{ outputScript: string }> }>) => {
    for (const tx of txs) {
      tx.outputs.forEach((output, vout) => {
        const parsed = parseXecPaymentCodeNotification(output.outputScript);
        if (!parsed) return;
        const key = `${tx.txid.toLowerCase()}:${vout}`;
        if (seen.has(key)) return;
        seen.add(key);
        notifications.push({
          txid: tx.txid.toLowerCase(),
          vout,
          ephemeralPublicKey: parsed.ephemeralPublicKey,
          recognitionTag: parsed.recognitionTag,
          confirmed: Boolean(tx.block)
        });
      });
    }
  };

  const unconfirmed = await chronik.lokadId(XEC_PAYMENT_CODE_LOKAD_HEX).unconfirmedTxs();
  take(unconfirmed.txs);

  for (let page = 0; ; page++) {
    const history = await chronik.lokadId(XEC_PAYMENT_CODE_LOKAD_HEX).history(page, 200);
    take(history.txs);
    if (history.txs.length === 0 || page + 1 >= history.numPages) break;
  }
  return notifications;
}
