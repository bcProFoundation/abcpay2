import { z } from 'zod';

export const BACKUP_ENVELOPE_VERSION = 1 as const;
export const BACKUP_MIN_WRAPS = 1;
export const BACKUP_MAX_WRAPS = 16;
export const BACKUP_MAX_ENVELOPE_BYTES = 16384;
export const BACKUP_MIN_PASSWORD_LENGTH = 12;
export const BACKUP_PBKDF2_ITERATIONS = 900_000;
export const BACKUP_MIN_PBKDF2_ITERATIONS = 600_000;
export const BACKUP_MAX_PBKDF2_ITERATIONS = 2_000_000;
export const BACKUP_MAX_KEY_EPOCH = 1_000_000;
export const BACKUP_MAX_AUTH_PUBKEYS = 16;

export const BACKUP_ID_RE = /^[0-9a-f]{64}$/;
export const BACKUP_PUBKEY_RE = /^(02|03)[0-9a-f]{64}$/;
export const BACKUP_PROFILE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
// WebAuthn allows credential IDs up to 1023 raw bytes (~1364 base64url chars).
const BASE64URL_RE = /^[A-Za-z0-9_-]{8,1400}$/;

function isBase64OfByteLength(val: string, minBytes: number, maxBytes: number): boolean {
  if (!BASE64_RE.test(val) || val.length % 4 !== 0) return false;
  const padding = val.endsWith('==') ? 2 : val.endsWith('=') ? 1 : 0;
  const byteLength = (val.length / 4) * 3 - padding;
  return byteLength >= minBytes && byteLength <= maxBytes;
}

export const backupWrapKindSchema = z.enum(['password-pbkdf2', 'webauthn-prf']);
export type BackupWrapKind = z.infer<typeof backupWrapKindSchema>;

export const backupWrapSchema = z
  .object({
    kind: backupWrapKindSchema,
    credentialId: z.string().regex(BASE64URL_RE, 'Invalid base64url credentialId').optional(),
    keyEpoch: z.number().int().min(1).max(BACKUP_MAX_KEY_EPOCH),
    iterations: z
      .number()
      .int()
      .min(BACKUP_MIN_PBKDF2_ITERATIONS)
      .max(BACKUP_MAX_PBKDF2_ITERATIONS)
      .optional(),
    salt: z.string().refine(v => isBase64OfByteLength(v, 16, 64), 'salt must be 16..64 bytes base64'),
    nonce: z.string().refine(v => isBase64OfByteLength(v, 12, 12), 'nonce must be 12 bytes base64'),
    ciphertext: z
      .string()
      .refine(v => isBase64OfByteLength(v, 48, 48), 'wrapped DEK ciphertext must be 48 bytes base64')
  })
  .superRefine((wrap, ctx) => {
    if (wrap.kind === 'webauthn-prf') {
      if (!wrap.credentialId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['credentialId'],
          message: 'webauthn-prf wrap requires credentialId'
        });
      }
      if (wrap.iterations !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['iterations'],
          message: 'webauthn-prf wrap must not specify PBKDF2 iterations'
        });
      }
    } else if (wrap.kind === 'password-pbkdf2') {
      if (wrap.credentialId !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['credentialId'],
          message: 'password-pbkdf2 wrap must not specify credentialId'
        });
      }
      if (wrap.iterations === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['iterations'],
          message: 'password-pbkdf2 wrap requires iterations'
        });
      }
    }
  });

export type BackupWrap = z.infer<typeof backupWrapSchema>;

export const backupEnvelopeSchema = z
  .object({
    version: z.literal(BACKUP_ENVELOPE_VERSION),
    seedNonce: z
      .string()
      .refine(v => isBase64OfByteLength(v, 12, 12), 'seedNonce must be 12 bytes base64'),
    seedCiphertext: z
      .string()
      .refine(
        v => isBase64OfByteLength(v, 17, 12288),
        'seedCiphertext must be 17..12288 bytes base64'
      ),
    wraps: z.array(backupWrapSchema).min(BACKUP_MIN_WRAPS).max(BACKUP_MAX_WRAPS)
  })
  .superRefine((env, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < env.wraps.length; i++) {
      const w = env.wraps[i];
      const key = `${w.kind}:${w.credentialId ?? ''}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['wraps', i],
          message: `Duplicate wrap target ${key}`
        });
      }
      seen.add(key);
    }
  });

export type BackupEnvelope = z.infer<typeof backupEnvelopeSchema>;

export interface BackupScope {
  /** 64-hex zero-knowledge backup slot id (or 'local-vault' / 'local-file' for offline envelopes). */
  backupId: string;
  /** Wallet seed identity (compressed pubkey hex or 'multi' for multi-wallet vaults). */
  walletId: string;
  /** Profile namespace, e.g. 'default'. */
  profileId: string;
}

export const putBackupRequestSchema = z.object({
  walletId: z.string().min(1).max(128),
  profileId: z.string().regex(BACKUP_PROFILE_ID_RE).default('default'),
  expectedRevision: z.number().int().min(0),
  envelope: backupEnvelopeSchema,
  authPubKeys: z
    .array(z.string().regex(BACKUP_PUBKEY_RE, 'Invalid compressed secp256k1 pubkey'))
    .min(1)
    .max(BACKUP_MAX_AUTH_PUBKEYS)
    .refine(keys => new Set(keys).size === keys.length, 'Duplicate authPubKeys')
});

export type PutBackupRequest = z.infer<typeof putBackupRequestSchema>;

export const deleteBackupRequestSchema = z.object({
  profileId: z.string().regex(BACKUP_PROFILE_ID_RE).default('default'),
  expectedRevision: z.number().int().min(1)
});

export type DeleteBackupRequest = z.infer<typeof deleteBackupRequestSchema>;

export interface BackupRecordResponse {
  backupId: string;
  walletId: string;
  profileId: string;
  revision: number;
  envelope: BackupEnvelope;
  envelopeSha256: string;
  authPubKeys: string[];
  updatedAt: string;
}

export interface BackupDeleteResponse {
  backupId: string;
  profileId: string;
  revision: number;
  deleted: true;
}

export interface EncryptedSeedPayload {
  format: 'abcpay-seed-backup';
  version: 1;
  createdAt: string;
  seeds: Array<{
    seedId: string;
    walletName: string;
    mnemonic: string;
    /** Lotus-only Vase Recovery Code. Present when this Wallet has no 12-word seed. */
    recoveryCode?: string;
  }>;
}
