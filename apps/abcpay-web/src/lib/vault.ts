import {
  BACKUP_MIN_PASSWORD_LENGTH,
  backupEnvelopeSchema,
  type BackupEnvelope,
  type BackupScope,
  type EncryptedSeedPayload
} from '@bcpros/abcpay-models';
import {
  addPrfWrapToEnvelope,
  aesGcmDecryptRaw,
  aesGcmEncryptRaw,
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  createPasswordEnvelope,
  decryptEnvelopeWithPassword,
  decryptEnvelopeWithPrf,
  equalBytes,
  removeWrapFromEnvelope,
  rotatePasswordWrapInEnvelope,
  utf8ToBytes,
  validateBackupPassword,
  zeroBytes
} from '@bcpros/abcpay-wallet-core';
import {
  VAULT_STORAGE_KEY,
  clearLegacyPlaintextCredentials,
  clearUnlockedCredentialsStore,
  getAllCredentialsSnapshot,
  loadLegacyPlaintextCredentials,
  replaceUnlockedCredentialsCache,
  setUnlockedCredentialsStore,
  type CredentialMutation
} from './credentials-store';
import { assertPasskeyPrf, enrollPasskeyPrf, localVaultPrfSalt } from './passkey';

const VAULT_ARCHIVE_KEY = 'abcpay_v2_vault_archive';
const CLOUD_BACKUP_META_KEY = 'abcpay_v2_cloud_backup_meta';
const MAX_ARCHIVED_VAULTS = 3;
const DEFAULT_AUTO_LOCK_MINUTES = 15;

export interface LocalVaultRecord {
  version: 1;
  vaultId: string;
  revision?: number;
  keyEnvelope: BackupEnvelope;
  dataNonce: string;
  dataCiphertext: string;
  autoLockMinutes: number;
  passkeyLabels: Record<string, string>;
  updatedAt: string;
}

export interface CloudBackupMeta {
  handle: string;
  backupId: string;
  profileId: string;
  walletId: string;
  revision: number;
  updatedAt: string;
  passkeyCredentialIds: string[];
}

export interface EncryptedBackupFileFormat {
  format: 'abcpay-encrypted-backup-file';
  version: 1;
  exportedAt: string;
  scope: BackupScope;
  envelope: BackupEnvelope;
}

interface UnlockedVaultMemory {
  sessionId: number;
  vaultId: string;
  vaultDataKey: Uint8Array;
  keyEnvelopeDek: Uint8Array;
  record: LocalVaultRecord;
}

let unlockedMemory: UnlockedVaultMemory | null = null;
let vaultSessionSeq = 0;
let fallbackLockQueue: Promise<unknown> = Promise.resolve();
const pendingVaultWrites = new Set<Promise<void>>();

function trackWrite(promise: Promise<void>): Promise<void> {
  pendingVaultWrites.add(promise);
  void promise.finally(() => {
    pendingVaultWrites.delete(promise);
  });
  return promise;
}

function withVaultLock<T>(fn: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks?.request) {
    return navigator.locks.request('abcpay-vault', { mode: 'exclusive' }, () => fn());
  }
  const run = fallbackLockQueue.then(fn, fn);
  fallbackLockQueue = run.catch(() => {});
  return run;
}

function randomHex(byteLen: number): string {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function localVaultKeyScope(vaultId: string): BackupScope {
  return {
    backupId: 'local-vault',
    walletId: vaultId,
    profileId: 'default'
  };
}

function localVaultDataAad(vaultId: string): Uint8Array {
  return utf8ToBytes(JSON.stringify(['abcpay-local-vault-data', 1, vaultId]));
}

function validateLocalVaultRecord(raw: unknown): LocalVaultRecord {
  const parsed = raw as LocalVaultRecord | null;
  if (
    !parsed ||
    parsed.version !== 1 ||
    typeof parsed.vaultId !== 'string' ||
    !parsed.vaultId ||
    typeof parsed.dataNonce !== 'string' ||
    !parsed.dataNonce ||
    typeof parsed.dataCiphertext !== 'string' ||
    !parsed.dataCiphertext ||
    typeof parsed.autoLockMinutes !== 'number' ||
    !Number.isFinite(parsed.autoLockMinutes) ||
    !parsed.keyEnvelope
  ) {
    throw new Error('Vault record failed schema validation');
  }
  backupEnvelopeSchema.parse(parsed.keyEnvelope);
  return parsed;
}

export function loadLocalVaultRecord(): LocalVaultRecord | null {
  try {
    const raw = localStorage.getItem(VAULT_STORAGE_KEY);
    if (!raw) return null;
    return validateLocalVaultRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function isVaultEnabled(): boolean {
  return loadLocalVaultRecord() !== null;
}

export function isVaultUnlocked(): boolean {
  return unlockedMemory !== null;
}

export function getVaultAutoLockMinutes(): number {
  return (
    loadLocalVaultRecord()?.autoLockMinutes ??
    unlockedMemory?.record.autoLockMinutes ??
    DEFAULT_AUTO_LOCK_MINUTES
  );
}

export function getEnrolledVaultPasskeys(): Array<{ credentialId: string; label: string }> {
  const record = loadLocalVaultRecord() ?? unlockedMemory?.record;
  if (!record) return [];
  return record.keyEnvelope.wraps
    .filter(w => w.kind === 'webauthn-prf' && w.credentialId)
    .map(w => ({
      credentialId: w.credentialId!,
      label: record.passkeyLabels?.[w.credentialId!] ?? 'Passkey'
    }));
}

function archiveExistingVault(existingRaw: string | null): void {
  if (!existingRaw) return;
  try {
    const prev = JSON.parse(localStorage.getItem(VAULT_ARCHIVE_KEY) ?? '[]') as Array<{
      archivedAt: string;
      raw: string;
    }>;
    const next = [{ archivedAt: new Date().toISOString(), raw: existingRaw }, ...prev].slice(
      0,
      MAX_ARCHIVED_VAULTS
    );
    localStorage.setItem(VAULT_ARCHIVE_KEY, JSON.stringify(next));
  } catch {
    // Archive is best-effort; never fail a vault update if storage quota is tight.
  }
}

function commitVaultRecord(record: LocalVaultRecord, archivePrevious: boolean): void {
  // Validate against the exact loader contract before mutating storage or archiving.
  validateLocalVaultRecord(record);
  const serialized = JSON.stringify(record);
  validateLocalVaultRecord(JSON.parse(serialized));

  const existingRaw = localStorage.getItem(VAULT_STORAGE_KEY);
  if (archivePrevious && existingRaw) {
    archiveExistingVault(existingRaw);
  }
  localStorage.setItem(VAULT_STORAGE_KEY, serialized);
  const readback = localStorage.getItem(VAULT_STORAGE_KEY);
  if (readback !== serialized) {
    throw new Error('Vault persistence readback check failed');
  }
  validateLocalVaultRecord(JSON.parse(readback));
}

async function encryptCredentialsPayload(
  vaultId: string,
  vaultDataKey: Uint8Array,
  credentials: Record<string, string>
): Promise<{ dataNonce: string; dataCiphertext: string }> {
  const plaintext = utf8ToBytes(JSON.stringify(credentials));
  const aad = localVaultDataAad(vaultId);
  try {
    const { nonce, ciphertext } = await aesGcmEncryptRaw(vaultDataKey, plaintext, aad);
    const verified = await aesGcmDecryptRaw(vaultDataKey, nonce, ciphertext, aad);
    try {
      if (!equalBytes(verified, plaintext)) {
        throw new Error('Vault payload readback verification failed');
      }
    } finally {
      verified.fill(0);
    }
    return {
      dataNonce: bytesToBase64(nonce),
      dataCiphertext: bytesToBase64(ciphertext)
    };
  } finally {
    plaintext.fill(0);
  }
}

async function decryptCredentialsPayload(
  record: LocalVaultRecord,
  vaultDataKey: Uint8Array
): Promise<Record<string, string>> {
  const pt = await aesGcmDecryptRaw(
    vaultDataKey,
    base64ToBytes(record.dataNonce),
    base64ToBytes(record.dataCiphertext),
    localVaultDataAad(record.vaultId)
  );
  try {
    const parsed = JSON.parse(new TextDecoder().decode(pt)) as Record<string, string>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } finally {
    pt.fill(0);
  }
}

function assertSessionActive(sessionId: number, vaultId: string): UnlockedVaultMemory {
  if (!unlockedMemory || unlockedMemory.sessionId !== sessionId || unlockedMemory.vaultId !== vaultId) {
    throw new Error('Vault was locked during the operation');
  }
  return unlockedMemory;
}

function attachUnlockedVault(
  mem: Omit<UnlockedVaultMemory, 'sessionId'>,
  credentials: Record<string, string>
): void {
  if (unlockedMemory) {
    zeroBytes(unlockedMemory.vaultDataKey, unlockedMemory.keyEnvelopeDek);
  }
  const sessionId = ++vaultSessionSeq;
  unlockedMemory = { ...mem, sessionId };
  setUnlockedCredentialsStore(credentials, mutation =>
    trackWrite(persistUnlockedCredentialMutation(sessionId, mem.vaultId, mutation))
  );
}

async function persistUnlockedCredentialMutation(
  sessionId: number,
  vaultId: string,
  mutation: CredentialMutation
): Promise<void> {
  await withVaultLock(async () => {
    const active = assertSessionActive(sessionId, vaultId);
    const dataKeyCopy = new Uint8Array(active.vaultDataKey);
    try {
      const latest = loadLocalVaultRecord();
      if (!latest || latest.vaultId !== vaultId) {
        throw new Error('Stored vault changed in another tab; unlock again to sync');
      }
      // Decrypt latest storage snapshot under the exclusive lock and apply only this delta
      // so concurrent tabs cannot overwrite each other's wallets or settings.
      const currentCreds = await decryptCredentialsPayload(latest, dataKeyCopy);
      if (mutation.type === 'set') {
        currentCreds[mutation.walletId] = mutation.value;
      } else {
        delete currentCreds[mutation.walletId];
      }

      const { dataNonce, dataCiphertext } = await encryptCredentialsPayload(
        vaultId,
        dataKeyCopy,
        currentCreds
      );

      assertSessionActive(sessionId, vaultId);
      const updated: LocalVaultRecord = {
        ...latest,
        revision: (latest.revision ?? 1) + 1,
        dataNonce,
        dataCiphertext,
        updatedAt: new Date().toISOString()
      };
      commitVaultRecord(updated, false);
      if (unlockedMemory && unlockedMemory.sessionId === sessionId) {
        unlockedMemory.record = updated;
        replaceUnlockedCredentialsCache(currentCreds);
      }
    } finally {
      dataKeyCopy.fill(0);
    }
  });
}

export async function enableVault(
  password: string,
  autoLockMinutes = DEFAULT_AUTO_LOCK_MINUTES
): Promise<void> {
  validateBackupPassword(password);
  await withVaultLock(async () => {
    const initialCredentials = getAllCredentialsSnapshot();
    const vaultId = randomHex(32);
    const vaultDataKey = new Uint8Array(32);
    crypto.getRandomValues(vaultDataKey);

    try {
      const { envelope: keyEnvelope, dek: keyEnvelopeDek } = await createPasswordEnvelope(
        vaultDataKey,
        password,
        localVaultKeyScope(vaultId)
      );
      try {
        // Re-check legacy plaintext storage after the async PBKDF2 derivation so credentials
        // saved in another tab during migration are never dropped when plaintext is cleared.
        const latestLegacy = loadLegacyPlaintextCredentials();
        const mergedCredentials: Record<string, string> = {
          ...initialCredentials,
          ...latestLegacy
        };

        const { dataNonce, dataCiphertext } = await encryptCredentialsPayload(
          vaultId,
          vaultDataKey,
          mergedCredentials
        );
        const record: LocalVaultRecord = {
          version: 1,
          vaultId,
          revision: 1,
          keyEnvelope,
          dataNonce,
          dataCiphertext,
          autoLockMinutes,
          passkeyLabels: {},
          updatedAt: new Date().toISOString()
        };

        const parsedRecord = validateLocalVaultRecord(JSON.parse(JSON.stringify(record)));
        const verifyKey = await decryptEnvelopeWithPassword(
          parsedRecord.keyEnvelope,
          password,
          localVaultKeyScope(parsedRecord.vaultId)
        );
        try {
          const verifiedCreds = await decryptCredentialsPayload(parsedRecord, verifyKey.plaintext);
          if (JSON.stringify(verifiedCreds) !== JSON.stringify(mergedCredentials)) {
            throw new Error('End-to-end vault migration readback mismatch');
          }
        } finally {
          zeroBytes(verifyKey.plaintext, verifyKey.dek);
        }

        // Final synchronous merge check right before committing & removing legacy storage.
        const finalLegacy = loadLegacyPlaintextCredentials();
        let finalCredentials = mergedCredentials;
        let finalRecord = record;
        if (JSON.stringify(finalLegacy) !== JSON.stringify(latestLegacy)) {
          finalCredentials = { ...mergedCredentials, ...finalLegacy };
          const reencrypted = await encryptCredentialsPayload(
            vaultId,
            vaultDataKey,
            finalCredentials
          );
          finalRecord = {
            ...record,
            dataNonce: reencrypted.dataNonce,
            dataCiphertext: reencrypted.dataCiphertext,
            updatedAt: new Date().toISOString()
          };
        }

        commitVaultRecord(finalRecord, true);
        clearLegacyPlaintextCredentials();
        attachUnlockedVault(
          { vaultId, vaultDataKey, keyEnvelopeDek, record: finalRecord },
          finalCredentials
        );
      } catch (err) {
        keyEnvelopeDek.fill(0);
        throw err;
      }
    } catch (err) {
      vaultDataKey.fill(0);
      throw err;
    }
  });
}

export async function unlockVaultWithPassword(password: string): Promise<void> {
  const record = loadLocalVaultRecord();
  if (!record) {
    throw new Error('No encrypted vault found on this device');
  }
  const { plaintext: vaultDataKey, dek: keyEnvelopeDek } = await decryptEnvelopeWithPassword(
    record.keyEnvelope,
    password,
    localVaultKeyScope(record.vaultId)
  );
  try {
    const credentials = await decryptCredentialsPayload(record, vaultDataKey);
    attachUnlockedVault(
      { vaultId: record.vaultId, vaultDataKey, keyEnvelopeDek, record },
      credentials
    );
  } catch (err) {
    zeroBytes(vaultDataKey, keyEnvelopeDek);
    throw err;
  }
}

export async function unlockVaultWithPasskey(): Promise<void> {
  const record = loadLocalVaultRecord();
  if (!record) {
    throw new Error('No encrypted vault found on this device');
  }
  const passkeyIds = record.keyEnvelope.wraps
    .filter(w => w.kind === 'webauthn-prf' && w.credentialId)
    .map(w => w.credentialId!);
  if (passkeyIds.length === 0) {
    throw new Error('No passkey enrolled for this vault');
  }

  const { credentialId, prfOutput } = await assertPasskeyPrf({
    credentialIds: passkeyIds,
    prfEvalSalt: localVaultPrfSalt(record.vaultId)
  });
  try {
    const { plaintext: vaultDataKey, dek: keyEnvelopeDek } = await decryptEnvelopeWithPrf(
      record.keyEnvelope,
      credentialId,
      prfOutput,
      localVaultKeyScope(record.vaultId)
    );
    try {
      const credentials = await decryptCredentialsPayload(record, vaultDataKey);
      attachUnlockedVault(
        { vaultId: record.vaultId, vaultDataKey, keyEnvelopeDek, record },
        credentials
      );
    } catch (err) {
      zeroBytes(vaultDataKey, keyEnvelopeDek);
      throw err;
    }
  } finally {
    prfOutput.fill(0);
  }
}

/** Synchronous lock used for pagehide / immediate key wiping. */
export function lockVault(): void {
  vaultSessionSeq += 1;
  if (unlockedMemory) {
    zeroBytes(unlockedMemory.vaultDataKey, unlockedMemory.keyEnvelopeDek);
    unlockedMemory = null;
  }
  clearUnlockedCredentialsStore();
}

/** Graceful lock used for interactive Lock Now / idle timeout: waits briefly for queued writes. */
export async function lockVaultGraceful(): Promise<void> {
  if (pendingVaultWrites.size > 0) {
    await Promise.allSettled([...pendingVaultWrites]);
  }
  lockVault();
}

export async function changeVaultPassword(
  currentPassword: string,
  newPassword: string
): Promise<void> {
  validateBackupPassword(newPassword);
  await withVaultLock(async () => {
    if (!unlockedMemory) {
      throw new Error('Vault must be unlocked before changing password');
    }
    const { sessionId, vaultId } = unlockedMemory;
    const dekCopy = new Uint8Array(unlockedMemory.keyEnvelopeDek);
    try {
      const latest = loadLocalVaultRecord();
      if (!latest || latest.vaultId !== vaultId) {
        throw new Error('Stored vault changed in another tab; unlock again');
      }
      const scope = localVaultKeyScope(vaultId);

      // Confirm caller knows the current password against the latest stored envelope.
      const verified = await decryptEnvelopeWithPassword(
        latest.keyEnvelope,
        currentPassword,
        scope
      );
      zeroBytes(verified.plaintext, verified.dek);

      assertSessionActive(sessionId, vaultId);
      const rotatedEnvelope = await rotatePasswordWrapInEnvelope(
        latest.keyEnvelope,
        dekCopy,
        newPassword,
        scope
      );

      assertSessionActive(sessionId, vaultId);
      const updated: LocalVaultRecord = {
        ...latest,
        revision: (latest.revision ?? 1) + 1,
        keyEnvelope: rotatedEnvelope,
        updatedAt: new Date().toISOString()
      };
      commitVaultRecord(updated, true);
      if (unlockedMemory && unlockedMemory.sessionId === sessionId) {
        unlockedMemory.record = updated;
      }
    } finally {
      dekCopy.fill(0);
    }
  });
}

export async function enrollVaultPasskey(label: string): Promise<{ credentialId: string }> {
  return withVaultLock(async () => {
    if (!unlockedMemory) {
      throw new Error('Unlock your vault before enrolling a passkey');
    }
    const { sessionId, vaultId } = unlockedMemory;
    const dekCopy = new Uint8Array(unlockedMemory.keyEnvelopeDek);
    try {
      const latest = loadLocalVaultRecord();
      if (!latest || latest.vaultId !== vaultId) {
        throw new Error('Stored vault changed in another tab; unlock again');
      }
      const existingIds = latest.keyEnvelope.wraps
        .filter(w => w.kind === 'webauthn-prf' && w.credentialId)
        .map(w => w.credentialId!);

      const { credentialId, prfOutput } = await enrollPasskeyPrf({
        label: label.trim() || 'AbcPay Passkey',
        prfEvalSalt: localVaultPrfSalt(vaultId),
        excludeCredentialIds: existingIds,
        residentKey: 'preferred'
      });
      try {
        assertSessionActive(sessionId, vaultId);
        const fresh = loadLocalVaultRecord();
        if (!fresh || fresh.vaultId !== vaultId) {
          throw new Error('Stored vault changed in another tab; unlock again');
        }
        const nextEnvelope = await addPrfWrapToEnvelope(
          fresh.keyEnvelope,
          dekCopy,
          credentialId,
          prfOutput,
          localVaultKeyScope(vaultId)
        );
        assertSessionActive(sessionId, vaultId);
        const updated: LocalVaultRecord = {
          ...fresh,
          revision: (fresh.revision ?? 1) + 1,
          keyEnvelope: nextEnvelope,
          passkeyLabels: {
            ...(fresh.passkeyLabels ?? {}),
            [credentialId]: label.trim() || 'Passkey'
          },
          updatedAt: new Date().toISOString()
        };
        commitVaultRecord(updated, true);
        if (unlockedMemory && unlockedMemory.sessionId === sessionId) {
          unlockedMemory.record = updated;
        }
        return { credentialId };
      } finally {
        prfOutput.fill(0);
      }
    } finally {
      dekCopy.fill(0);
    }
  });
}

export async function removeVaultPasskey(credentialId: string): Promise<void> {
  await withVaultLock(async () => {
    if (!unlockedMemory) {
      throw new Error('Unlock your vault before removing a passkey');
    }
    const { sessionId, vaultId } = unlockedMemory;
    const latest = loadLocalVaultRecord();
    if (!latest || latest.vaultId !== vaultId) {
      throw new Error('Stored vault changed in another tab; unlock again');
    }
    const nextEnvelope = removeWrapFromEnvelope(latest.keyEnvelope, 'webauthn-prf', credentialId);
    const nextLabels = { ...(latest.passkeyLabels ?? {}) };
    delete nextLabels[credentialId];
    assertSessionActive(sessionId, vaultId);
    const updated: LocalVaultRecord = {
      ...latest,
      revision: (latest.revision ?? 1) + 1,
      keyEnvelope: nextEnvelope,
      passkeyLabels: nextLabels,
      updatedAt: new Date().toISOString()
    };
    commitVaultRecord(updated, true);
    if (unlockedMemory && unlockedMemory.sessionId === sessionId) {
      unlockedMemory.record = updated;
    }
  });
}

export async function setVaultAutoLockMinutes(minutes: number): Promise<void> {
  await withVaultLock(async () => {
    const latest = loadLocalVaultRecord();
    if (!latest) return;
    const updated: LocalVaultRecord = {
      ...latest,
      revision: (latest.revision ?? 1) + 1,
      autoLockMinutes: minutes,
      updatedAt: new Date().toISOString()
    };
    commitVaultRecord(updated, false);
    if (unlockedMemory && unlockedMemory.vaultId === latest.vaultId) {
      unlockedMemory.record = updated;
    }
  });
}

export function loadCloudBackupMeta(): CloudBackupMeta | null {
  try {
    const raw = localStorage.getItem(CLOUD_BACKUP_META_KEY);
    return raw ? (JSON.parse(raw) as CloudBackupMeta) : null;
  } catch {
    return null;
  }
}

export function saveCloudBackupMeta(meta: CloudBackupMeta | null): void {
  if (!meta) {
    localStorage.removeItem(CLOUD_BACKUP_META_KEY);
    return;
  }
  localStorage.setItem(CLOUD_BACKUP_META_KEY, JSON.stringify(meta));
}

export async function createEncryptedBackupFile(
  seeds: EncryptedSeedPayload['seeds'],
  password: string
): Promise<{ filename: string; content: string }> {
  if (seeds.length === 0) {
    throw new Error('No wallet seeds available to export');
  }
  if (password.length < BACKUP_MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${BACKUP_MIN_PASSWORD_LENGTH} characters`);
  }

  const exportedAt = new Date().toISOString();
  const payload: EncryptedSeedPayload = {
    format: 'abcpay-seed-backup',
    version: 1,
    createdAt: exportedAt,
    seeds
  };
  const scope: BackupScope = {
    backupId: `file-${randomHex(16)}`,
    walletId: seeds.length === 1 ? seeds[0].seedId : 'multi',
    profileId: 'file-export'
  };

  const payloadBytes = utf8ToBytes(JSON.stringify(payload));
  try {
    const { envelope, dek } = await createPasswordEnvelope(payloadBytes, password, scope);
    zeroBytes(dek);
    const fileObj: EncryptedBackupFileFormat = {
      format: 'abcpay-encrypted-backup-file',
      version: 1,
      exportedAt,
      scope,
      envelope
    };
    const dateStamp = exportedAt.slice(0, 10);
    return {
      filename: `abcpay-backup-${dateStamp}.abcpay.enc`,
      content: JSON.stringify(fileObj, null, 2)
    };
  } finally {
    payloadBytes.fill(0);
  }
}

export async function decryptEncryptedBackupFile(
  rawText: string,
  password: string
): Promise<EncryptedSeedPayload> {
  let parsed: EncryptedBackupFileFormat;
  try {
    parsed = JSON.parse(rawText) as EncryptedBackupFileFormat;
  } catch {
    throw new Error('Backup file is not valid JSON');
  }
  if (
    parsed?.format !== 'abcpay-encrypted-backup-file' ||
    parsed?.version !== 1 ||
    !parsed.scope ||
    !parsed.envelope
  ) {
    throw new Error('Unrecognized encrypted backup file format');
  }
  const { plaintext, dek } = await decryptEnvelopeWithPassword(
    parsed.envelope,
    password,
    parsed.scope
  );
  try {
    const payload = JSON.parse(new TextDecoder().decode(plaintext)) as EncryptedSeedPayload;
    if (payload?.format !== 'abcpay-seed-backup' || !Array.isArray(payload.seeds)) {
      throw new Error('Decrypted backup payload is malformed');
    }
    return payload;
  } finally {
    zeroBytes(plaintext, dek);
  }
}
