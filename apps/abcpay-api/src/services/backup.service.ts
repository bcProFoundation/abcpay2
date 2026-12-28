import { and, eq, sql } from 'drizzle-orm';
import {
  BACKUP_ID_RE,
  BACKUP_MAX_ENVELOPE_BYTES,
  BACKUP_PROFILE_ID_RE,
  deleteBackupRequestSchema,
  putBackupRequestSchema,
  type BackupDeleteResponse,
  type BackupEnvelope,
  type BackupRecordResponse
} from '@bcpros/abcpay-models';
import { envelopeSha256Hex } from '@bcpros/abcpay-wallet-core';
import { db } from '../db';
import { encryptedSeedBackups } from '../db/schema';

export class BackupError extends Error {
  constructor(
    public readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 413,
    public readonly code: string,
    message: string,
    public readonly extra?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'BackupError';
  }
}

export interface StoredBackupRow {
  backupId: string;
  profileId: string;
  walletId: string;
  revision: number;
  deleted: boolean;
  envelope: BackupEnvelope | null;
  envelopeSha256: string | null;
  authPubKeys: string[];
  updatedAt: Date;
}

export interface BackupStore {
  get(backupId: string, profileId: string): Promise<StoredBackupRow | null>;
  insert(row: Omit<StoredBackupRow, 'updatedAt'>): Promise<StoredBackupRow | null>;
  compareAndSwap(
    backupId: string,
    profileId: string,
    expectedRevision: number,
    next: Pick<StoredBackupRow, 'walletId' | 'envelope' | 'envelopeSha256' | 'authPubKeys' | 'deleted'>
  ): Promise<StoredBackupRow | null>;
}

class PostgresBackupStore implements BackupStore {
  private ensured = false;
  private ensurePromise: Promise<void> | null = null;

  private async ensureTable(): Promise<void> {
    if (this.ensured) return;
    if (!this.ensurePromise) {
      this.ensurePromise = db
        .execute(sql`
          CREATE TABLE IF NOT EXISTS encrypted_seed_backups (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            backup_id varchar(64) NOT NULL,
            profile_id varchar(64) NOT NULL DEFAULT 'default',
            wallet_id varchar(128) NOT NULL,
            revision integer NOT NULL DEFAULT 1,
            deleted boolean NOT NULL DEFAULT false,
            envelope jsonb,
            envelope_sha256 varchar(64),
            auth_pub_keys jsonb NOT NULL DEFAULT '[]'::jsonb,
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS encrypted_seed_backups_slot_idx
            ON encrypted_seed_backups (backup_id, profile_id);
        `)
        .then(() => {
          this.ensured = true;
        })
        .catch(err => {
          this.ensurePromise = null;
          throw err;
        });
    }
    return this.ensurePromise;
  }

  private mapRow(row: typeof encryptedSeedBackups.$inferSelect): StoredBackupRow {
    return {
      backupId: row.backupId,
      profileId: row.profileId,
      walletId: row.walletId,
      revision: row.revision,
      deleted: row.deleted,
      envelope: (row.envelope as BackupEnvelope | null) ?? null,
      envelopeSha256: row.envelopeSha256 ?? null,
      authPubKeys: Array.isArray(row.authPubKeys) ? (row.authPubKeys as string[]) : [],
      updatedAt: row.updatedAt instanceof Date ? row.updatedAt : new Date(row.updatedAt)
    };
  }

  async get(backupId: string, profileId: string): Promise<StoredBackupRow | null> {
    await this.ensureTable();
    const [row] = await db
      .select()
      .from(encryptedSeedBackups)
      .where(
        and(
          eq(encryptedSeedBackups.backupId, backupId),
          eq(encryptedSeedBackups.profileId, profileId)
        )
      )
      .limit(1);
    return row ? this.mapRow(row) : null;
  }

  async insert(row: Omit<StoredBackupRow, 'updatedAt'>): Promise<StoredBackupRow | null> {
    await this.ensureTable();
    const [inserted] = await db
      .insert(encryptedSeedBackups)
      .values({
        backupId: row.backupId,
        profileId: row.profileId,
        walletId: row.walletId,
        revision: row.revision,
        deleted: row.deleted,
        envelope: row.envelope,
        envelopeSha256: row.envelopeSha256,
        authPubKeys: row.authPubKeys
      })
      .onConflictDoNothing({
        target: [encryptedSeedBackups.backupId, encryptedSeedBackups.profileId]
      })
      .returning();
    return inserted ? this.mapRow(inserted) : null;
  }

  async compareAndSwap(
    backupId: string,
    profileId: string,
    expectedRevision: number,
    next: Pick<StoredBackupRow, 'walletId' | 'envelope' | 'envelopeSha256' | 'authPubKeys' | 'deleted'>
  ): Promise<StoredBackupRow | null> {
    await this.ensureTable();
    const [updated] = await db
      .update(encryptedSeedBackups)
      .set({
        walletId: next.walletId,
        revision: expectedRevision + 1,
        deleted: next.deleted,
        envelope: next.envelope,
        envelopeSha256: next.envelopeSha256,
        authPubKeys: next.authPubKeys,
        updatedAt: new Date()
      })
      .where(
        and(
          eq(encryptedSeedBackups.backupId, backupId),
          eq(encryptedSeedBackups.profileId, profileId),
          eq(encryptedSeedBackups.revision, expectedRevision),
          eq(encryptedSeedBackups.deleted, false)
        )
      )
      .returning();
    return updated ? this.mapRow(updated) : null;
  }
}

export class InMemoryBackupStore implements BackupStore {
  private readonly rows = new Map<string, StoredBackupRow>();

  private key(backupId: string, profileId: string): string {
    return `${backupId}:${profileId}`;
  }

  clear(): void {
    this.rows.clear();
  }

  async get(backupId: string, profileId: string): Promise<StoredBackupRow | null> {
    return this.rows.get(this.key(backupId, profileId)) ?? null;
  }

  async insert(row: Omit<StoredBackupRow, 'updatedAt'>): Promise<StoredBackupRow | null> {
    const k = this.key(row.backupId, row.profileId);
    if (this.rows.has(k)) return null;
    const stored: StoredBackupRow = { ...row, updatedAt: new Date() };
    this.rows.set(k, stored);
    return stored;
  }

  async compareAndSwap(
    backupId: string,
    profileId: string,
    expectedRevision: number,
    next: Pick<StoredBackupRow, 'walletId' | 'envelope' | 'envelopeSha256' | 'authPubKeys' | 'deleted'>
  ): Promise<StoredBackupRow | null> {
    const k = this.key(backupId, profileId);
    const current = this.rows.get(k);
    if (!current || current.deleted || current.revision !== expectedRevision) {
      return null;
    }
    const updated: StoredBackupRow = {
      ...current,
      ...next,
      revision: expectedRevision + 1,
      updatedAt: new Date()
    };
    this.rows.set(k, updated);
    return updated;
  }
}

function validateBackupId(backupId: string): void {
  if (!BACKUP_ID_RE.test(backupId)) {
    throw new BackupError(400, 'BAD_REQUEST', 'backupId must be 64 lowercase hex characters');
  }
}

function validateProfileId(profileId: string): string {
  const effective = profileId || 'default';
  if (!BACKUP_PROFILE_ID_RE.test(effective)) {
    throw new BackupError(400, 'BAD_REQUEST', 'Invalid profileId');
  }
  return effective;
}

function toResponse(row: StoredBackupRow): BackupRecordResponse {
  return {
    backupId: row.backupId,
    walletId: row.walletId,
    profileId: row.profileId,
    revision: row.revision,
    envelope: row.envelope!,
    envelopeSha256: row.envelopeSha256!,
    authPubKeys: row.authPubKeys,
    updatedAt: row.updatedAt.toISOString()
  };
}

export class BackupService {
  constructor(private store: BackupStore) {}

  setStore(store: BackupStore): void {
    this.store = store;
  }

  async getBackup(
    backupId: string,
    profileId: string,
    callerPubKey: string
  ): Promise<BackupRecordResponse> {
    validateBackupId(backupId);
    const profile = validateProfileId(profileId);
    const row = await this.store.get(backupId, profile);
    if (!row) {
      throw new BackupError(404, 'NOT_FOUND', 'Backup not found');
    }
    if (!row.authPubKeys.includes(callerPubKey)) {
      throw new BackupError(401, 'NOT_AUTHORIZED', 'Caller key is not authorized for this backup');
    }
    if (row.deleted || !row.envelope) {
      throw new BackupError(410, 'BACKUP_DELETED', 'Backup has been permanently deleted', {
        revision: row.revision
      });
    }
    return toResponse(row);
  }

  async putBackup(
    backupId: string,
    rawBody: string,
    callerPubKey: string
  ): Promise<{ created: boolean; record: BackupRecordResponse }> {
    validateBackupId(backupId);
    if (Buffer.byteLength(rawBody, 'utf8') > BACKUP_MAX_ENVELOPE_BYTES) {
      throw new BackupError(
        413,
        'BACKUP_TOO_LARGE',
        `Backup request exceeds ${BACKUP_MAX_ENVELOPE_BYTES} byte limit`
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      throw new BackupError(400, 'BAD_REQUEST', 'Invalid JSON body');
    }

    const parsed = putBackupRequestSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new BackupError(400, 'BAD_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid backup payload');
    }

    const { walletId, profileId, expectedRevision, envelope, authPubKeys } = parsed.data;
    const envelopeSize = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
    if (envelopeSize > BACKUP_MAX_ENVELOPE_BYTES) {
      throw new BackupError(
        413,
        'BACKUP_TOO_LARGE',
        `Backup envelope exceeds ${BACKUP_MAX_ENVELOPE_BYTES} byte limit`
      );
    }

    const envelopeSha256 = envelopeSha256Hex(envelope);
    const existing = await this.store.get(backupId, profileId);

    if (!existing) {
      if (expectedRevision !== 0) {
        throw new BackupError(409, 'REVISION_CONFLICT', 'Backup revision mismatch', {
          currentRevision: 0
        });
      }
      if (!authPubKeys.includes(callerPubKey)) {
        throw new BackupError(
          403,
          'FORBIDDEN',
          'Initial backup creation must authorize the signing key in authPubKeys'
        );
      }
      const inserted = await this.store.insert({
        backupId,
        profileId,
        walletId,
        revision: 1,
        deleted: false,
        envelope,
        envelopeSha256,
        authPubKeys
      });
      if (!inserted) {
        const raced = await this.store.get(backupId, profileId);
        throw new BackupError(409, 'REVISION_CONFLICT', 'Backup was created concurrently', {
          currentRevision: raced?.revision ?? 1
        });
      }
      return { created: true, record: toResponse(inserted) };
    }

    if (!existing.authPubKeys.includes(callerPubKey)) {
      throw new BackupError(401, 'NOT_AUTHORIZED', 'Caller key is not authorized for this backup');
    }
    if (existing.deleted) {
      throw new BackupError(410, 'BACKUP_DELETED', 'Backup has been permanently deleted', {
        revision: existing.revision
      });
    }
    if (expectedRevision !== existing.revision) {
      throw new BackupError(409, 'REVISION_CONFLICT', 'Backup revision mismatch', {
        currentRevision: existing.revision
      });
    }

    const updated = await this.store.compareAndSwap(backupId, profileId, expectedRevision, {
      walletId,
      envelope,
      envelopeSha256,
      authPubKeys,
      deleted: false
    });
    if (!updated) {
      const latest = await this.store.get(backupId, profileId);
      if (latest?.deleted) {
        throw new BackupError(410, 'BACKUP_DELETED', 'Backup has been permanently deleted', {
          revision: latest.revision
        });
      }
      throw new BackupError(409, 'REVISION_CONFLICT', 'Backup revision changed concurrently', {
        currentRevision: latest?.revision ?? existing.revision
      });
    }
    return { created: false, record: toResponse(updated) };
  }

  async deleteBackup(
    backupId: string,
    params: { profileId?: string; expectedRevision?: number },
    callerPubKey: string
  ): Promise<BackupDeleteResponse> {
    validateBackupId(backupId);
    const parsed = deleteBackupRequestSchema.safeParse({
      profileId: params.profileId ?? 'default',
      expectedRevision: params.expectedRevision
    });
    if (!parsed.success) {
      throw new BackupError(
        400,
        'BAD_REQUEST',
        parsed.error.issues[0]?.message ?? 'Invalid delete backup parameters'
      );
    }

    const { profileId, expectedRevision } = parsed.data;
    const existing = await this.store.get(backupId, profileId);
    if (!existing) {
      throw new BackupError(404, 'NOT_FOUND', 'Backup not found');
    }
    if (!existing.authPubKeys.includes(callerPubKey)) {
      throw new BackupError(401, 'NOT_AUTHORIZED', 'Caller key is not authorized for this backup');
    }
    if (existing.deleted) {
      throw new BackupError(410, 'BACKUP_DELETED', 'Backup has already been deleted', {
        revision: existing.revision
      });
    }
    if (expectedRevision !== existing.revision) {
      throw new BackupError(409, 'REVISION_CONFLICT', 'Backup revision mismatch', {
        currentRevision: existing.revision
      });
    }

    const tombstoned = await this.store.compareAndSwap(backupId, profileId, expectedRevision, {
      walletId: existing.walletId,
      envelope: null,
      envelopeSha256: null,
      authPubKeys: existing.authPubKeys,
      deleted: true
    });
    if (!tombstoned) {
      const latest = await this.store.get(backupId, profileId);
      if (latest?.deleted) {
        throw new BackupError(410, 'BACKUP_DELETED', 'Backup has already been deleted', {
          revision: latest.revision
        });
      }
      throw new BackupError(409, 'REVISION_CONFLICT', 'Backup revision changed concurrently', {
        currentRevision: latest?.revision ?? existing.revision
      });
    }

    return {
      backupId,
      profileId,
      revision: tombstoned.revision,
      deleted: true
    };
  }
}

export const backupService = new BackupService(new PostgresBackupStore());
