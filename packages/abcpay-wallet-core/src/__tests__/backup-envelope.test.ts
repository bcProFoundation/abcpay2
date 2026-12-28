import { describe, expect, it } from 'vitest';
import {
  BACKUP_MAX_KEY_EPOCH,
  BACKUP_MIN_PASSWORD_LENGTH,
  BACKUP_MIN_PBKDF2_ITERATIONS,
  backupEnvelopeSchema,
  type BackupScope
} from '@bcpros/abcpay-models';
import {
  addPrfWrapToEnvelope,
  bytesToBase64Url,
  createPasswordEnvelope,
  decryptEnvelopeWithPassword,
  decryptEnvelopeWithPrf,
  deriveBackupId,
  derivePasswordBackupAuthKey,
  derivePrfBackupAuthKey,
  removeWrapFromEnvelope,
  rotatePasswordWrapInEnvelope,
  zeroBytes
} from '../backup-envelope';
import { utf8ToBytes } from '../bytes';

const bytesToUtf8 = (b: Uint8Array) => new TextDecoder().decode(b);

const SCOPE: BackupScope = {
  backupId: deriveBackupId('alice@example.com'),
  walletId: '02' + 'ab'.repeat(32),
  profileId: 'default'
};

const FAST_TEST_OPTS = {
  iterations: 2_000,
  allowLowIterationsForTest: true
};

describe('backup-envelope', () => {
  it('normalizes backup handles deterministically', () => {
    expect(deriveBackupId('  Alice@Example.COM  ')).toBe(deriveBackupId('alice@example.com'));
    expect(deriveBackupId('alice@example.com')).toMatch(/^[0-9a-f]{64}$/);
    expect(deriveBackupId('alice@example.com')).not.toBe(deriveBackupId('bob@example.com'));
  });

  it('rejects passwords shorter than the minimum length', async () => {
    const shortPw = 'a'.repeat(BACKUP_MIN_PASSWORD_LENGTH - 1);
    await expect(
      createPasswordEnvelope(utf8ToBytes('secret'), shortPw, SCOPE, FAST_TEST_OPTS)
    ).rejects.toThrow(/at least 12/);
  });

  it('enforces production PBKDF2 iteration floor by default', async () => {
    await expect(
      createPasswordEnvelope(utf8ToBytes('secret'), 'correct-horse-battery-staple', SCOPE, {
        iterations: BACKUP_MIN_PBKDF2_ITERATIONS - 1
      })
    ).rejects.toThrow(/at least 600000/);
  });

  it('encrypts, readback-verifies, and decrypts with password', async () => {
    const payload = JSON.stringify({
      format: 'abcpay-seed-backup',
      version: 1,
      seeds: [{ seedId: SCOPE.walletId, walletName: 'Main', mnemonic: 'abandon '.repeat(11) + 'about' }]
    });
    const pw = 'correct-horse-battery-staple';
    const { envelope, dek } = await createPasswordEnvelope(
      utf8ToBytes(payload),
      pw,
      SCOPE,
      FAST_TEST_OPTS
    );

    const decoded = await decryptEnvelopeWithPassword(envelope, pw, SCOPE, {
      allowLowIterationsForTest: true
    });
    expect(bytesToUtf8(decoded.plaintext)).toBe(payload);
    expect(decoded.dek).toEqual(dek);

    zeroBytes(dek, decoded.dek, decoded.plaintext);
    expect(dek.every(b => b === 0)).toBe(true);
  });

  it('rejects wrong password and tampered AAD scope', async () => {
    const pw = 'correct-horse-battery-staple';
    const { envelope, dek } = await createPasswordEnvelope(
      utf8ToBytes('my secret seed'),
      pw,
      SCOPE,
      FAST_TEST_OPTS
    );
    zeroBytes(dek);

    await expect(
      decryptEnvelopeWithPassword(envelope, 'wrong-password-long-enough', SCOPE, {
        allowLowIterationsForTest: true
      })
    ).rejects.toThrow();

    await expect(
      decryptEnvelopeWithPassword(
        envelope,
        pw,
        { ...SCOPE, profileId: 'tampered-profile' },
        { allowLowIterationsForTest: true }
      )
    ).rejects.toThrow();

    await expect(
      decryptEnvelopeWithPassword(
        envelope,
        pw,
        { ...SCOPE, walletId: '03' + 'cd'.repeat(32) },
        { allowLowIterationsForTest: true }
      )
    ).rejects.toThrow();
  });

  it('supports adding WebAuthn PRF passkey wraps, rotating password, and prevents splicing', async () => {
    const pw1 = 'first-strong-passphrase-123';
    const pw2 = 'second-strong-passphrase-456';
    const prfSecret = new Uint8Array(32).fill(0x42);
    const credId = 'cred_abc1234567890_XYZ';

    const { envelope: env1, dek } = await createPasswordEnvelope(
      utf8ToBytes('seed-payload-v1'),
      pw1,
      SCOPE,
      FAST_TEST_OPTS
    );

    const env2 = await addPrfWrapToEnvelope(env1, dek, credId, prfSecret, SCOPE, {
      allowLowIterationsForTest: true
    });
    expect(env2.wraps).toHaveLength(2);

    const viaPrf = await decryptEnvelopeWithPrf(env2, credId, prfSecret, SCOPE, {
      allowLowIterationsForTest: true
    });
    expect(bytesToUtf8(viaPrf.plaintext)).toBe('seed-payload-v1');
    zeroBytes(viaPrf.plaintext, viaPrf.dek);

    // Rotate password wrap without disturbing passkey wrap.
    const env3 = await rotatePasswordWrapInEnvelope(env2, dek, pw2, SCOPE, FAST_TEST_OPTS);
    expect(env3.wraps.find(w => w.kind === 'password-pbkdf2')?.keyEpoch).toBe(2);

    await expect(
      decryptEnvelopeWithPassword(env3, pw1, SCOPE, { allowLowIterationsForTest: true })
    ).rejects.toThrow();

    const viaNewPw = await decryptEnvelopeWithPassword(env3, pw2, SCOPE, {
      allowLowIterationsForTest: true
    });
    expect(bytesToUtf8(viaNewPw.plaintext)).toBe('seed-payload-v1');
    zeroBytes(viaNewPw.plaintext, viaNewPw.dek);

    // Still decrypts via passkey after password rotation.
    const viaPrf2 = await decryptEnvelopeWithPrf(env3, credId, prfSecret, SCOPE, {
      allowLowIterationsForTest: true
    });
    expect(bytesToUtf8(viaPrf2.plaintext)).toBe('seed-payload-v1');
    zeroBytes(viaPrf2.plaintext, viaPrf2.dek);

    // Splicing wrap onto a different seedCiphertext fails AAD check!
    const { envelope: otherEnv, dek: otherDek } = await createPasswordEnvelope(
      utf8ToBytes('different-seed'),
      pw2,
      SCOPE,
      FAST_TEST_OPTS
    );
    const spliced = {
      ...otherEnv,
      wraps: env3.wraps
    };
    await expect(
      decryptEnvelopeWithPassword(spliced, pw2, SCOPE, { allowLowIterationsForTest: true })
    ).rejects.toThrow();
    await expect(
      decryptEnvelopeWithPrf(spliced, credId, prfSecret, SCOPE, {
        allowLowIterationsForTest: true
      })
    ).rejects.toThrow();

    // Removing passkey wrap works, but removing the last wrap is rejected.
    const env4 = removeWrapFromEnvelope(env3, 'webauthn-prf', credId);
    expect(env4.wraps).toHaveLength(1);
    expect(() => removeWrapFromEnvelope(env4, 'password-pbkdf2')).toThrow(/at least one/);

    zeroBytes(dek, otherDek);
  });

  it('derives deterministic domain-separated auth keypairs for password and PRF', async () => {
    const k1 = await derivePasswordBackupAuthKey('alice@example.com', 'strong-passphrase-1234', {
      iterations: 2_000
    });
    const k2 = await derivePasswordBackupAuthKey('ALICE@example.com', 'strong-passphrase-1234', {
      iterations: 2_000
    });
    expect(k1).toEqual(k2);
    expect(k1.pubKeyHex).toMatch(/^(02|03)[0-9a-f]{64}$/);

    const prfKey = await derivePrfBackupAuthKey(new Uint8Array(32).fill(0x99));
    expect(prfKey.pubKeyHex).toMatch(/^(02|03)[0-9a-f]{64}$/);
    expect(prfKey.pubKeyHex).not.toBe(k1.pubKeyHex);
  });

  it('validates production-strength envelopes against backupEnvelopeSchema', async () => {
    const { envelope, dek } = await createPasswordEnvelope(
      utf8ToBytes('real-strength-envelope-test'),
      'production-strength-password-99',
      SCOPE,
      { iterations: BACKUP_MIN_PBKDF2_ITERATIONS }
    );
    expect(() => backupEnvelopeSchema.parse(envelope)).not.toThrow();

    // Long WebAuthn credential IDs (>192 raw bytes -> 258+ base64url chars) must pass schema validation.
    const longCredId = bytesToBase64Url(new Uint8Array(193).fill(0x5a));
    expect(longCredId.length).toBe(258);
    const prfSecret = new Uint8Array(32).fill(0x33);
    const withLongCred = await addPrfWrapToEnvelope(envelope, dek, longCredId, prfSecret, SCOPE);
    expect(() => backupEnvelopeSchema.parse(withLongCred)).not.toThrow();

    // Exhausted keyEpoch boundary must be rejected before returning an invalid envelope.
    const maxedEpochEnv = {
      ...envelope,
      wraps: envelope.wraps.map(w => ({ ...w, keyEpoch: BACKUP_MAX_KEY_EPOCH }))
    };
    await expect(
      rotatePasswordWrapInEnvelope(
        maxedEpochEnv,
        dek,
        'another-strong-password-1234',
        SCOPE,
        FAST_TEST_OPTS
      )
    ).rejects.toThrow(/keyEpoch cannot exceed/);

    const maxedPrfEnv = {
      ...withLongCred,
      wraps: withLongCred.wraps.map(w =>
        w.kind === 'webauthn-prf' ? { ...w, keyEpoch: BACKUP_MAX_KEY_EPOCH } : w
      )
    };
    await expect(
      addPrfWrapToEnvelope(maxedPrfEnv, dek, longCredId, prfSecret, SCOPE)
    ).rejects.toThrow(/keyEpoch cannot exceed/);

    zeroBytes(dek);
  });
});
