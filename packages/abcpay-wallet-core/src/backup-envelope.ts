import { secp256k1 } from '@noble/curves/secp256k1';
import { base64, base64urlnopad } from '@scure/base';
import {
  BACKUP_ENVELOPE_VERSION,
  BACKUP_MAX_KEY_EPOCH,
  BACKUP_MAX_WRAPS,
  BACKUP_MIN_PASSWORD_LENGTH,
  BACKUP_MIN_PBKDF2_ITERATIONS,
  BACKUP_MIN_WRAPS,
  BACKUP_PBKDF2_ITERATIONS,
  backupEnvelopeSchema,
  type BackupEnvelope,
  type BackupScope,
  type BackupWrap,
  type BackupWrapKind
} from '@bcpros/abcpay-models';
import { bytesToHex, equalBytes, utf8ToBytes } from './bytes';
import { sha256Bytes as sha256 } from './hash';

export const BACKUP_AUTH_PBKDF2_ITERATIONS = 600_000;
const HKDF_WRAP_INFO = 'abcpay:backup-wrap:v1';
const HKDF_AUTH_INFO = 'abcpay:backup-auth:v1';
const HKDF_AUTH_SALT_LABEL = 'abcpay:backup-auth-prf-salt:v1';

function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (!s) {
    throw new Error('WebCrypto subtle API is unavailable in this environment');
  }
  return s;
}

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/** Ensure a Uint8Array is backed by a plain ArrayBuffer (strict TS WebCrypto BufferSource). */
function toBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

export function zeroBytes(...buffers: Array<Uint8Array | null | undefined>): void {
  for (const buf of buffers) {
    if (buf) buf.fill(0);
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  return base64.encode(bytes);
}

export function base64ToBytes(b64: string): Uint8Array {
  return base64.decode(b64);
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return base64urlnopad.encode(bytes);
}

export function base64UrlToBytes(b64url: string): Uint8Array {
  return base64urlnopad.decode(b64url.replace(/=+$/, ''));
}

export function normalizeBackupHandle(handle: string): string {
  const normalized = handle.normalize('NFKC').trim().toLowerCase();
  if (!normalized) {
    throw new Error('Recovery handle is required');
  }
  return normalized;
}

export function deriveBackupId(handle: string): string {
  const normalized = normalizeBackupHandle(handle);
  return bytesToHex(sha256(utf8ToBytes(`abcpay:backup-id:v1:${normalized}`)));
}

export function validateBackupPassword(password: string): void {
  if (typeof password !== 'string' || password.length < BACKUP_MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${BACKUP_MIN_PASSWORD_LENGTH} characters`);
  }
}

export function canonicalSeedAad(scope: BackupScope): Uint8Array {
  return utf8ToBytes(
    JSON.stringify([
      'abcpay-backup-seed',
      BACKUP_ENVELOPE_VERSION,
      scope.backupId,
      scope.walletId,
      scope.profileId
    ])
  );
}

export function canonicalWrapAad(
  scope: BackupScope,
  kind: BackupWrapKind,
  credentialId: string | undefined,
  keyEpoch: number,
  seedCiphertextB64: string
): Uint8Array {
  const seedCiphertextSha256 = bytesToHex(sha256(base64ToBytes(seedCiphertextB64)));
  return utf8ToBytes(
    JSON.stringify([
      'abcpay-backup-wrap',
      BACKUP_ENVELOPE_VERSION,
      scope.backupId,
      scope.walletId,
      scope.profileId,
      kind,
      credentialId ?? '',
      keyEpoch,
      seedCiphertextSha256
    ])
  );
}

export function envelopeSha256Hex(envelope: BackupEnvelope): string {
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify(envelope))));
}

function bytesToSecp256k1Keypair(seedBytes: Uint8Array): { privKeyHex: string; pubKeyHex: string } {
  let candidate: Uint8Array = new Uint8Array(seedBytes);
  try {
    while (!secp256k1.utils.isValidPrivateKey(candidate)) {
      const next = sha256(candidate);
      candidate.fill(0);
      candidate = next;
    }
    const privKeyHex = bytesToHex(candidate);
    const pubKeyHex = bytesToHex(secp256k1.getPublicKey(candidate, true));
    return { privKeyHex, pubKeyHex };
  } finally {
    candidate.fill(0);
  }
}

async function derivePbkdf2Bits(
  password: string,
  salt: Uint8Array,
  iterations: number
): Promise<Uint8Array> {
  const pwBytes = utf8ToBytes(password);
  try {
    const keyMaterial = await subtle().importKey('raw', toBufferSource(pwBytes), 'PBKDF2', false, [
      'deriveBits'
    ]);
    const bits = await subtle().deriveBits(
      {
        name: 'PBKDF2',
        hash: 'SHA-256',
        salt: toBufferSource(salt),
        iterations
      },
      keyMaterial,
      256
    );
    return new Uint8Array(bits);
  } finally {
    pwBytes.fill(0);
  }
}

async function derivePbkdf2AesKey(
  password: string,
  salt: Uint8Array,
  iterations: number,
  usages: KeyUsage[]
): Promise<CryptoKey> {
  const pwBytes = utf8ToBytes(password);
  try {
    const keyMaterial = await subtle().importKey('raw', toBufferSource(pwBytes), 'PBKDF2', false, [
      'deriveKey'
    ]);
    return await subtle().deriveKey(
      {
        name: 'PBKDF2',
        hash: 'SHA-256',
        salt: toBufferSource(salt),
        iterations
      },
      keyMaterial,
      { name: 'AES-GCM', length: 256 },
      false,
      usages
    );
  } finally {
    pwBytes.fill(0);
  }
}

async function deriveHkdfAesKey(
  secret: Uint8Array,
  salt: Uint8Array,
  info: string,
  usages: KeyUsage[]
): Promise<CryptoKey> {
  const keyMaterial = await subtle().importKey('raw', toBufferSource(secret), 'HKDF', false, [
    'deriveKey'
  ]);
  return subtle().deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toBufferSource(salt),
      info: toBufferSource(utf8ToBytes(info))
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    usages
  );
}

async function deriveHkdfBits(
  secret: Uint8Array,
  salt: Uint8Array,
  info: string
): Promise<Uint8Array> {
  const keyMaterial = await subtle().importKey('raw', toBufferSource(secret), 'HKDF', false, [
    'deriveBits'
  ]);
  const bits = await subtle().deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toBufferSource(salt),
      info: toBufferSource(utf8ToBytes(info))
    },
    keyMaterial,
    256
  );
  return new Uint8Array(bits);
}

export async function aesGcmEncryptRaw(
  keyBytes: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array,
  nonce: Uint8Array = randomBytes(12)
): Promise<{ nonce: Uint8Array; ciphertext: Uint8Array }> {
  const cryptoKey = await subtle().importKey('raw', toBufferSource(keyBytes), 'AES-GCM', false, [
    'encrypt'
  ]);
  const ct = await subtle().encrypt(
    { name: 'AES-GCM', iv: toBufferSource(nonce), additionalData: toBufferSource(aad) },
    cryptoKey,
    toBufferSource(plaintext)
  );
  return { nonce, ciphertext: new Uint8Array(ct) };
}

export async function aesGcmDecryptRaw(
  keyBytes: Uint8Array,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  aad: Uint8Array
): Promise<Uint8Array> {
  const cryptoKey = await subtle().importKey('raw', toBufferSource(keyBytes), 'AES-GCM', false, [
    'decrypt'
  ]);
  const pt = await subtle().decrypt(
    { name: 'AES-GCM', iv: toBufferSource(nonce), additionalData: toBufferSource(aad) },
    cryptoKey,
    toBufferSource(ciphertext)
  );
  return new Uint8Array(pt);
}

export interface BackupAuthKeypair {
  privKeyHex: string;
  pubKeyHex: string;
}

/**
 * Derive a zero-knowledge secp256k1 auth keypair from `(handle, password)`.
 * Domain-separated from the PBKDF2 wrap KEK so authenticating to GET/PUT
 * never reveals any wrap key material.
 */
export async function derivePasswordBackupAuthKey(
  handle: string,
  password: string,
  opts: { iterations?: number } = {}
): Promise<BackupAuthKeypair> {
  validateBackupPassword(password);
  const normalized = normalizeBackupHandle(handle);
  const iterations = opts.iterations ?? BACKUP_AUTH_PBKDF2_ITERATIONS;
  const salt = sha256(utf8ToBytes(`abcpay:backup-auth:v1:${normalized}`));
  const bits = await derivePbkdf2Bits(password, salt, iterations);
  try {
    return bytesToSecp256k1Keypair(bits);
  } finally {
    bits.fill(0);
  }
}

/**
 * Derive a zero-knowledge secp256k1 auth keypair from a WebAuthn PRF 32-byte output.
 * Domain-separated from the PRF wrap KEK via HKDF info.
 */
export async function derivePrfBackupAuthKey(prfOutput: Uint8Array): Promise<BackupAuthKeypair> {
  if (prfOutput.length < 32) {
    throw new Error('WebAuthn PRF output must be at least 32 bytes');
  }
  const salt = sha256(utf8ToBytes(HKDF_AUTH_SALT_LABEL));
  const bits = await deriveHkdfBits(prfOutput, salt, HKDF_AUTH_INFO);
  try {
    return bytesToSecp256k1Keypair(bits);
  } finally {
    bits.fill(0);
  }
}

async function wrapDekWithPassword(
  dek: Uint8Array,
  password: string,
  scope: BackupScope,
  seedCiphertextB64: string,
  keyEpoch: number,
  iterations: number
): Promise<BackupWrap> {
  validateBackupPassword(password);
  if (iterations < BACKUP_MIN_PBKDF2_ITERATIONS) {
    throw new Error(`PBKDF2 iterations must be at least ${BACKUP_MIN_PBKDF2_ITERATIONS}`);
  }
  const salt = randomBytes(32);
  const nonce = randomBytes(12);
  const aad = canonicalWrapAad(scope, 'password-pbkdf2', undefined, keyEpoch, seedCiphertextB64);
  const kek = await derivePbkdf2AesKey(password, salt, iterations, ['encrypt']);
  const wrapped = await subtle().encrypt(
    { name: 'AES-GCM', iv: toBufferSource(nonce), additionalData: toBufferSource(aad) },
    kek,
    toBufferSource(dek)
  );
  return {
    kind: 'password-pbkdf2',
    keyEpoch,
    iterations,
    salt: bytesToBase64(salt),
    nonce: bytesToBase64(nonce),
    ciphertext: bytesToBase64(new Uint8Array(wrapped))
  };
}

async function unwrapDekWithPassword(
  wrap: BackupWrap,
  password: string,
  scope: BackupScope,
  seedCiphertextB64: string
): Promise<Uint8Array> {
  if (wrap.kind !== 'password-pbkdf2' || !wrap.iterations) {
    throw new Error('Expected password-pbkdf2 wrap');
  }
  const salt = base64ToBytes(wrap.salt);
  const nonce = base64ToBytes(wrap.nonce);
  const ciphertext = base64ToBytes(wrap.ciphertext);
  const aad = canonicalWrapAad(scope, 'password-pbkdf2', undefined, wrap.keyEpoch, seedCiphertextB64);
  const kek = await derivePbkdf2AesKey(password, salt, wrap.iterations, ['decrypt']);
  const raw = await subtle().decrypt(
    { name: 'AES-GCM', iv: toBufferSource(nonce), additionalData: toBufferSource(aad) },
    kek,
    toBufferSource(ciphertext)
  );
  return new Uint8Array(raw);
}

async function wrapDekWithPrf(
  dek: Uint8Array,
  credentialId: string,
  prfOutput: Uint8Array,
  scope: BackupScope,
  seedCiphertextB64: string,
  keyEpoch: number
): Promise<BackupWrap> {
  if (prfOutput.length < 32) {
    throw new Error('WebAuthn PRF output must be at least 32 bytes');
  }
  const salt = randomBytes(32);
  const nonce = randomBytes(12);
  const aad = canonicalWrapAad(scope, 'webauthn-prf', credentialId, keyEpoch, seedCiphertextB64);
  const kek = await deriveHkdfAesKey(prfOutput, salt, HKDF_WRAP_INFO, ['encrypt']);
  const wrapped = await subtle().encrypt(
    { name: 'AES-GCM', iv: toBufferSource(nonce), additionalData: toBufferSource(aad) },
    kek,
    toBufferSource(dek)
  );
  return {
    kind: 'webauthn-prf',
    credentialId,
    keyEpoch,
    salt: bytesToBase64(salt),
    nonce: bytesToBase64(nonce),
    ciphertext: bytesToBase64(new Uint8Array(wrapped))
  };
}

async function unwrapDekWithPrf(
  wrap: BackupWrap,
  prfOutput: Uint8Array,
  scope: BackupScope,
  seedCiphertextB64: string
): Promise<Uint8Array> {
  if (wrap.kind !== 'webauthn-prf' || !wrap.credentialId) {
    throw new Error('Expected webauthn-prf wrap');
  }
  const salt = base64ToBytes(wrap.salt);
  const nonce = base64ToBytes(wrap.nonce);
  const ciphertext = base64ToBytes(wrap.ciphertext);
  const aad = canonicalWrapAad(
    scope,
    'webauthn-prf',
    wrap.credentialId,
    wrap.keyEpoch,
    seedCiphertextB64
  );
  const kek = await deriveHkdfAesKey(prfOutput, salt, HKDF_WRAP_INFO, ['decrypt']);
  const raw = await subtle().decrypt(
    { name: 'AES-GCM', iv: toBufferSource(nonce), additionalData: toBufferSource(aad) },
    kek,
    toBufferSource(ciphertext)
  );
  return new Uint8Array(raw);
}

export interface CreateEnvelopeOptions {
  iterations?: number;
  keyEpoch?: number;
  /** Skip production PBKDF2 floor ONLY in unit tests via explicit opt-in. */
  allowLowIterationsForTest?: boolean;
}

/**
 * Encrypt `plaintext` with a fresh random 32-byte DEK, wrap the DEK with
 * PBKDF2-SHA256(password), and perform a mandatory readback verification before
 * returning. Caller must zero `dek` when finished with it.
 */
export async function createPasswordEnvelope(
  plaintext: Uint8Array,
  password: string,
  scope: BackupScope,
  opts: CreateEnvelopeOptions = {}
): Promise<{ envelope: BackupEnvelope; dek: Uint8Array }> {
  validateBackupPassword(password);
  const iterations = opts.iterations ?? BACKUP_PBKDF2_ITERATIONS;
  const keyEpoch = opts.keyEpoch ?? 1;
  if (!opts.allowLowIterationsForTest && iterations < BACKUP_MIN_PBKDF2_ITERATIONS) {
    throw new Error(`PBKDF2 iterations must be at least ${BACKUP_MIN_PBKDF2_ITERATIONS}`);
  }

  const dek = randomBytes(32);
  try {
    const seedAad = canonicalSeedAad(scope);
    const { nonce: seedNonce, ciphertext: seedCiphertext } = await aesGcmEncryptRaw(
      dek,
      plaintext,
      seedAad
    );
    const seedCiphertextB64 = bytesToBase64(seedCiphertext);
    const passwordWrap = opts.allowLowIterationsForTest
      ? await wrapDekWithPasswordUnchecked(dek, password, scope, seedCiphertextB64, keyEpoch, iterations)
      : await wrapDekWithPassword(dek, password, scope, seedCiphertextB64, keyEpoch, iterations);

    const envelope: BackupEnvelope = {
      version: BACKUP_ENVELOPE_VERSION,
      seedNonce: bytesToBase64(seedNonce),
      seedCiphertext: seedCiphertextB64,
      wraps: [passwordWrap]
    };

    if (!opts.allowLowIterationsForTest) {
      backupEnvelopeSchema.parse(envelope);
    }

    // Mandatory readback verification before committing/uploading.
    const verified = await decryptEnvelopeWithPassword(envelope, password, scope, {
      allowLowIterationsForTest: opts.allowLowIterationsForTest
    });
    try {
      if (!equalBytes(verified.plaintext, plaintext)) {
        throw new Error('Envelope readback verification mismatch');
      }
    } finally {
      zeroBytes(verified.plaintext, verified.dek);
    }

    return { envelope, dek };
  } catch (err) {
    dek.fill(0);
    throw err;
  }
}

async function wrapDekWithPasswordUnchecked(
  dek: Uint8Array,
  password: string,
  scope: BackupScope,
  seedCiphertextB64: string,
  keyEpoch: number,
  iterations: number
): Promise<BackupWrap> {
  validateBackupPassword(password);
  const salt = randomBytes(32);
  const nonce = randomBytes(12);
  const aad = canonicalWrapAad(scope, 'password-pbkdf2', undefined, keyEpoch, seedCiphertextB64);
  const kek = await derivePbkdf2AesKey(password, salt, iterations, ['encrypt']);
  const wrapped = await subtle().encrypt(
    { name: 'AES-GCM', iv: toBufferSource(nonce), additionalData: toBufferSource(aad) },
    kek,
    toBufferSource(dek)
  );
  return {
    kind: 'password-pbkdf2',
    keyEpoch,
    iterations,
    salt: bytesToBase64(salt),
    nonce: bytesToBase64(nonce),
    ciphertext: bytesToBase64(new Uint8Array(wrapped))
  };
}

export async function decryptEnvelopeWithPassword(
  envelope: BackupEnvelope,
  password: string,
  scope: BackupScope,
  opts: { allowLowIterationsForTest?: boolean } = {}
): Promise<{ plaintext: Uint8Array; dek: Uint8Array }> {
  if (!opts.allowLowIterationsForTest) {
    backupEnvelopeSchema.parse(envelope);
  }
  const wrap = envelope.wraps.find(w => w.kind === 'password-pbkdf2');
  if (!wrap) {
    throw new Error('No password wrap present in backup envelope');
  }
  const dek = await unwrapDekWithPassword(wrap, password, scope, envelope.seedCiphertext);
  try {
    const plaintext = await aesGcmDecryptRaw(
      dek,
      base64ToBytes(envelope.seedNonce),
      base64ToBytes(envelope.seedCiphertext),
      canonicalSeedAad(scope)
    );
    return { plaintext, dek };
  } catch (err) {
    dek.fill(0);
    throw err;
  }
}

export async function decryptEnvelopeWithPrf(
  envelope: BackupEnvelope,
  credentialId: string,
  prfOutput: Uint8Array,
  scope: BackupScope,
  opts: { allowLowIterationsForTest?: boolean } = {}
): Promise<{ plaintext: Uint8Array; dek: Uint8Array }> {
  if (!opts.allowLowIterationsForTest) {
    backupEnvelopeSchema.parse(envelope);
  }
  const wrap = envelope.wraps.find(
    w => w.kind === 'webauthn-prf' && w.credentialId === credentialId
  );
  if (!wrap) {
    throw new Error('Matching passkey wrap not found in backup envelope');
  }
  const dek = await unwrapDekWithPrf(wrap, prfOutput, scope, envelope.seedCiphertext);
  try {
    const plaintext = await aesGcmDecryptRaw(
      dek,
      base64ToBytes(envelope.seedNonce),
      base64ToBytes(envelope.seedCiphertext),
      canonicalSeedAad(scope)
    );
    return { plaintext, dek };
  } catch (err) {
    dek.fill(0);
    throw err;
  }
}

export async function addPrfWrapToEnvelope(
  envelope: BackupEnvelope,
  dek: Uint8Array,
  credentialId: string,
  prfOutput: Uint8Array,
  scope: BackupScope,
  opts: { allowLowIterationsForTest?: boolean } = {}
): Promise<BackupEnvelope> {
  const existing = envelope.wraps.find(
    w => w.kind === 'webauthn-prf' && w.credentialId === credentialId
  );
  const nextEpoch = existing ? existing.keyEpoch + 1 : 1;
  if (nextEpoch > BACKUP_MAX_KEY_EPOCH) {
    throw new Error(`Passkey wrap keyEpoch cannot exceed ${BACKUP_MAX_KEY_EPOCH}`);
  }
  const remaining = envelope.wraps.filter(
    w => !(w.kind === 'webauthn-prf' && w.credentialId === credentialId)
  );
  if (remaining.length + 1 > BACKUP_MAX_WRAPS) {
    throw new Error(`Cannot exceed ${BACKUP_MAX_WRAPS} wraps in a backup envelope`);
  }

  const newWrap = await wrapDekWithPrf(
    dek,
    credentialId,
    prfOutput,
    scope,
    envelope.seedCiphertext,
    nextEpoch
  );

  // Self-verify unwrap before returning.
  const roundTripDek = await unwrapDekWithPrf(newWrap, prfOutput, scope, envelope.seedCiphertext);
  try {
    if (!equalBytes(roundTripDek, dek)) {
      throw new Error('Passkey wrap readback verification failed');
    }
  } finally {
    roundTripDek.fill(0);
  }

  const nextEnvelope: BackupEnvelope = {
    ...envelope,
    wraps: [...remaining, newWrap]
  };
  if (!opts.allowLowIterationsForTest) {
    backupEnvelopeSchema.parse(nextEnvelope);
  }
  return nextEnvelope;
}

export async function rotatePasswordWrapInEnvelope(
  envelope: BackupEnvelope,
  dek: Uint8Array,
  newPassword: string,
  scope: BackupScope,
  opts: CreateEnvelopeOptions = {}
): Promise<BackupEnvelope> {
  validateBackupPassword(newPassword);
  const iterations = opts.iterations ?? BACKUP_PBKDF2_ITERATIONS;
  const existing = envelope.wraps.find(w => w.kind === 'password-pbkdf2');
  const nextEpoch = existing ? existing.keyEpoch + 1 : 1;
  if (nextEpoch > BACKUP_MAX_KEY_EPOCH) {
    throw new Error(`Password wrap keyEpoch cannot exceed ${BACKUP_MAX_KEY_EPOCH}`);
  }
  const remaining = envelope.wraps.filter(w => w.kind !== 'password-pbkdf2');
  if (remaining.length + 1 > BACKUP_MAX_WRAPS) {
    throw new Error(`Cannot exceed ${BACKUP_MAX_WRAPS} wraps in a backup envelope`);
  }

  const newWrap = opts.allowLowIterationsForTest
    ? await wrapDekWithPasswordUnchecked(
        dek,
        newPassword,
        scope,
        envelope.seedCiphertext,
        nextEpoch,
        iterations
      )
    : await wrapDekWithPassword(
        dek,
        newPassword,
        scope,
        envelope.seedCiphertext,
        nextEpoch,
        iterations
      );

  const roundTripDek = await unwrapDekWithPassword(
    newWrap,
    newPassword,
    scope,
    envelope.seedCiphertext
  );
  try {
    if (!equalBytes(roundTripDek, dek)) {
      throw new Error('Rotated password wrap readback verification failed');
    }
  } finally {
    roundTripDek.fill(0);
  }

  const nextEnvelope: BackupEnvelope = {
    ...envelope,
    wraps: [newWrap, ...remaining]
  };
  if (!opts.allowLowIterationsForTest) {
    backupEnvelopeSchema.parse(nextEnvelope);
  }
  return nextEnvelope;
}

export function removeWrapFromEnvelope(
  envelope: BackupEnvelope,
  kind: BackupWrapKind,
  credentialId?: string
): BackupEnvelope {
  const remaining = envelope.wraps.filter(w => {
    if (w.kind !== kind) return true;
    if (kind === 'webauthn-prf') return w.credentialId !== credentialId;
    return false;
  });
  if (remaining.length < BACKUP_MIN_WRAPS) {
    throw new Error('Backup envelope must keep at least one unlock method');
  }
  return {
    ...envelope,
    wraps: remaining
  };
}
