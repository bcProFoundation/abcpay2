import type { BackupScope, EncryptedSeedPayload } from '@bcpros/abcpay-models';
import {
  addPrfWrapToEnvelope,
  createPasswordEnvelope,
  decryptEnvelopeWithPassword,
  decryptEnvelopeWithPrf,
  deriveBackupId,
  derivePasswordBackupAuthKey,
  derivePrfBackupAuthKey,
  normalizeBackupHandle,
  rotatePasswordWrapInEnvelope,
  utf8ToBytes,
  validateBackupPassword,
  zeroBytes
} from '@bcpros/abcpay-wallet-core';
import { api, ApiError } from './api';
import { assertPasskeyPrf, cloudBackupPrfSalt, enrollPasskeyPrf } from './passkey';
import { loadCloudBackupMeta, saveCloudBackupMeta, type CloudBackupMeta } from './vault';

export async function createOrUpdateCloudBackup(opts: {
  handle: string;
  password: string;
  seeds: EncryptedSeedPayload['seeds'];
  profileId?: string;
}): Promise<CloudBackupMeta> {
  if (opts.seeds.length === 0) {
    throw new Error('No wallet seeds available to back up');
  }
  validateBackupPassword(opts.password);
  const normalizedHandle = normalizeBackupHandle(opts.handle);
  const backupId = deriveBackupId(normalizedHandle);
  const profileId = opts.profileId ?? 'default';
  const walletId = opts.seeds.length === 1 ? opts.seeds[0].seedId : 'multi';
  const scope: BackupScope = { backupId, walletId, profileId };

  const auth = await derivePasswordBackupAuthKey(normalizedHandle, opts.password);

  // Check current server revision so updates use accurate CAS expectedRevision.
  let expectedRevision = 0;
  let existingAuthPubKeys: string[] = [auth.pubKeyHex];
  try {
    const existing = await api.getBackup(backupId, auth, profileId);
    expectedRevision = existing.revision;
    existingAuthPubKeys = existing.authPubKeys.includes(auth.pubKeyHex)
      ? existing.authPubKeys
      : [auth.pubKeyHex, ...existing.authPubKeys];
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      expectedRevision = 0;
    } else {
      throw err;
    }
  }

  const payload: EncryptedSeedPayload = {
    format: 'abcpay-seed-backup',
    version: 1,
    createdAt: new Date().toISOString(),
    seeds: opts.seeds
  };
  const payloadBytes = utf8ToBytes(JSON.stringify(payload));
  try {
    const { envelope, dek } = await createPasswordEnvelope(payloadBytes, opts.password, scope);
    zeroBytes(dek);

    const record = await api.putBackup(
      backupId,
      {
        walletId,
        profileId,
        expectedRevision,
        envelope,
        authPubKeys: existingAuthPubKeys
      },
      auth
    );

    const meta: CloudBackupMeta = {
      handle: normalizedHandle,
      backupId,
      profileId,
      walletId: record.walletId,
      revision: record.revision,
      updatedAt: record.updatedAt,
      passkeyCredentialIds: record.envelope.wraps
        .filter(w => w.kind === 'webauthn-prf' && w.credentialId)
        .map(w => w.credentialId!)
    };
    saveCloudBackupMeta(meta);
    return meta;
  } finally {
    payloadBytes.fill(0);
  }
}

export async function enrollPasskeyForCloudBackup(opts: {
  handle: string;
  password: string;
  label?: string;
  profileId?: string;
}): Promise<CloudBackupMeta> {
  validateBackupPassword(opts.password);
  const normalizedHandle = normalizeBackupHandle(opts.handle);
  const backupId = deriveBackupId(normalizedHandle);
  const profileId = opts.profileId ?? 'default';

  const auth = await derivePasswordBackupAuthKey(normalizedHandle, opts.password);
  const current = await api.getBackup(backupId, auth, profileId);
  const scope: BackupScope = {
    backupId: current.backupId,
    walletId: current.walletId,
    profileId: current.profileId
  };

  const decrypted = await decryptEnvelopeWithPassword(current.envelope, opts.password, scope);
  try {
    const existingCredIds = current.envelope.wraps
      .filter(w => w.kind === 'webauthn-prf' && w.credentialId)
      .map(w => w.credentialId!);

    const { credentialId, prfOutput } = await enrollPasskeyPrf({
      label: opts.label?.trim() || `AbcPay Backup (${normalizedHandle})`,
      prfEvalSalt: cloudBackupPrfSalt(backupId),
      excludeCredentialIds: existingCredIds
    });
    try {
      const prfAuth = await derivePrfBackupAuthKey(prfOutput);
      const nextEnvelope = await addPrfWrapToEnvelope(
        current.envelope,
        decrypted.dek,
        credentialId,
        prfOutput,
        scope
      );
      const nextAuthPubKeys = [...new Set([...current.authPubKeys, prfAuth.pubKeyHex])];
      const updated = await api.putBackup(
        backupId,
        {
          walletId: current.walletId,
          profileId: current.profileId,
          expectedRevision: current.revision,
          envelope: nextEnvelope,
          authPubKeys: nextAuthPubKeys
        },
        auth
      );

      const meta: CloudBackupMeta = {
        handle: normalizedHandle,
        backupId,
        profileId: updated.profileId,
        walletId: updated.walletId,
        revision: updated.revision,
        updatedAt: updated.updatedAt,
        passkeyCredentialIds: updated.envelope.wraps
          .filter(w => w.kind === 'webauthn-prf' && w.credentialId)
          .map(w => w.credentialId!)
      };
      saveCloudBackupMeta(meta);
      return meta;
    } finally {
      prfOutput.fill(0);
    }
  } finally {
    zeroBytes(decrypted.plaintext, decrypted.dek);
  }
}

export async function rotateCloudBackupPassword(opts: {
  handle: string;
  currentPassword: string;
  newPassword: string;
  profileId?: string;
}): Promise<CloudBackupMeta> {
  validateBackupPassword(opts.currentPassword);
  validateBackupPassword(opts.newPassword);
  const normalizedHandle = normalizeBackupHandle(opts.handle);
  const backupId = deriveBackupId(normalizedHandle);
  const profileId = opts.profileId ?? 'default';

  const currentAuth = await derivePasswordBackupAuthKey(normalizedHandle, opts.currentPassword);
  const nextAuth = await derivePasswordBackupAuthKey(normalizedHandle, opts.newPassword);
  const current = await api.getBackup(backupId, currentAuth, profileId);
  const scope: BackupScope = {
    backupId: current.backupId,
    walletId: current.walletId,
    profileId: current.profileId
  };

  const decrypted = await decryptEnvelopeWithPassword(
    current.envelope,
    opts.currentPassword,
    scope
  );
  try {
    const nextEnvelope = await rotatePasswordWrapInEnvelope(
      current.envelope,
      decrypted.dek,
      opts.newPassword,
      scope
    );
    const otherKeys = current.authPubKeys.filter(k => k !== currentAuth.pubKeyHex);
    const nextAuthPubKeys = [...new Set([nextAuth.pubKeyHex, ...otherKeys])];
    const updated = await api.putBackup(
      backupId,
      {
        walletId: current.walletId,
        profileId: current.profileId,
        expectedRevision: current.revision,
        envelope: nextEnvelope,
        authPubKeys: nextAuthPubKeys
      },
      currentAuth
    );

    const meta: CloudBackupMeta = {
      handle: normalizedHandle,
      backupId,
      profileId: updated.profileId,
      walletId: updated.walletId,
      revision: updated.revision,
      updatedAt: updated.updatedAt,
      passkeyCredentialIds: updated.envelope.wraps
        .filter(w => w.kind === 'webauthn-prf' && w.credentialId)
        .map(w => w.credentialId!)
    };
    saveCloudBackupMeta(meta);
    return meta;
  } finally {
    zeroBytes(decrypted.plaintext, decrypted.dek);
  }
}

export async function restoreCloudBackupWithPassword(opts: {
  handle: string;
  password: string;
  profileId?: string;
}): Promise<{ payload: EncryptedSeedPayload; meta: CloudBackupMeta }> {
  validateBackupPassword(opts.password);
  const normalizedHandle = normalizeBackupHandle(opts.handle);
  const backupId = deriveBackupId(normalizedHandle);
  const profileId = opts.profileId ?? 'default';

  const auth = await derivePasswordBackupAuthKey(normalizedHandle, opts.password);
  const record = await api.getBackup(backupId, auth, profileId);
  const scope: BackupScope = {
    backupId: record.backupId,
    walletId: record.walletId,
    profileId: record.profileId
  };

  const decrypted = await decryptEnvelopeWithPassword(record.envelope, opts.password, scope);
  try {
    const payload = JSON.parse(new TextDecoder().decode(decrypted.plaintext)) as EncryptedSeedPayload;
    if (payload?.format !== 'abcpay-seed-backup' || !Array.isArray(payload.seeds)) {
      throw new Error('Decrypted cloud backup payload is malformed');
    }
    const meta: CloudBackupMeta = {
      handle: normalizedHandle,
      backupId: record.backupId,
      profileId: record.profileId,
      walletId: record.walletId,
      revision: record.revision,
      updatedAt: record.updatedAt,
      passkeyCredentialIds: record.envelope.wraps
        .filter(w => w.kind === 'webauthn-prf' && w.credentialId)
        .map(w => w.credentialId!)
    };
    saveCloudBackupMeta(meta);
    return { payload, meta };
  } finally {
    zeroBytes(decrypted.plaintext, decrypted.dek);
  }
}

export async function restoreCloudBackupWithPasskey(opts: {
  handle: string;
  profileId?: string;
}): Promise<{ payload: EncryptedSeedPayload; meta: CloudBackupMeta }> {
  const normalizedHandle = normalizeBackupHandle(opts.handle);
  const backupId = deriveBackupId(normalizedHandle);
  const profileId = opts.profileId ?? 'default';
  const savedMeta = loadCloudBackupMeta();
  const hintCredIds =
    savedMeta?.backupId === backupId ? savedMeta.passkeyCredentialIds : undefined;

  const { credentialId, prfOutput } = await assertPasskeyPrf({
    credentialIds: hintCredIds?.length ? hintCredIds : undefined,
    prfEvalSalt: cloudBackupPrfSalt(backupId)
  });
  try {
    const prfAuth = await derivePrfBackupAuthKey(prfOutput);
    const record = await api.getBackup(backupId, prfAuth, profileId);
    const scope: BackupScope = {
      backupId: record.backupId,
      walletId: record.walletId,
      profileId: record.profileId
    };
    const decrypted = await decryptEnvelopeWithPrf(
      record.envelope,
      credentialId,
      prfOutput,
      scope
    );
    try {
      const payload = JSON.parse(
        new TextDecoder().decode(decrypted.plaintext)
      ) as EncryptedSeedPayload;
      if (payload?.format !== 'abcpay-seed-backup' || !Array.isArray(payload.seeds)) {
        throw new Error('Decrypted cloud backup payload is malformed');
      }
      const meta: CloudBackupMeta = {
        handle: normalizedHandle,
        backupId: record.backupId,
        profileId: record.profileId,
        walletId: record.walletId,
        revision: record.revision,
        updatedAt: record.updatedAt,
        passkeyCredentialIds: record.envelope.wraps
          .filter(w => w.kind === 'webauthn-prf' && w.credentialId)
          .map(w => w.credentialId!)
      };
      saveCloudBackupMeta(meta);
      return { payload, meta };
    } finally {
      zeroBytes(decrypted.plaintext, decrypted.dek);
    }
  } finally {
    prfOutput.fill(0);
  }
}

export async function deleteCloudBackup(opts: {
  handle: string;
  password: string;
  profileId?: string;
}): Promise<{ revision: number }> {
  validateBackupPassword(opts.password);
  const normalizedHandle = normalizeBackupHandle(opts.handle);
  const backupId = deriveBackupId(normalizedHandle);
  const profileId = opts.profileId ?? 'default';

  const auth = await derivePasswordBackupAuthKey(normalizedHandle, opts.password);
  const current = await api.getBackup(backupId, auth, profileId);
  const res = await api.deleteBackup(
    backupId,
    { profileId: current.profileId, expectedRevision: current.revision },
    auth
  );
  saveCloudBackupMeta(null);
  return { revision: res.revision };
}
