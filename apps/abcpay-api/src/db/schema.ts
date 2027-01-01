import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar
} from 'drizzle-orm/pg-core';

export const wallets = pgTable('wallets', {
  id: uuid('id').primaryKey().defaultRandom(),
  walletId: varchar('wallet_id', { length: 64 }).notNull().unique(),
  name: varchar('name', { length: 100 }).notNull(),
  m: integer('m').notNull(),
  n: integer('n').notNull(),
  coin: varchar('coin', { length: 10 }).notNull(),
  chain: varchar('chain', { length: 10 }).notNull(),
  network: varchar('network', { length: 20 }).notNull().default('livenet'),
  addressType: varchar('address_type', { length: 10 }).notNull().default('P2SH'),
  coinType: integer('coin_type'),
  status: varchar('status', { length: 20 }).notNull().default('pending'),
  pubKey: text('pub_key').notNull(),
  publicKeyRing: jsonb('public_key_ring').notNull().default([]),
  singleAddress: boolean('single_address').default(false),
  nativeCashAddr: boolean('native_cash_addr').default(true),
  usePurpose48: boolean('use_purpose48').default(false),
  addressIndex: integer('address_index').notNull().default(0),
  changeAddressIndex: integer('change_address_index').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
});

export const copayers = pgTable('copayers', {
  id: uuid('id').primaryKey().defaultRandom(),
  copayerId: varchar('copayer_id', { length: 64 }).notNull().unique(),
  walletId: varchar('wallet_id', { length: 64 }).notNull(),
  name: varchar('name', { length: 100 }).notNull(),
  xPubKey: text('x_pub_key').notNull(),
  requestPubKey: text('request_pub_key').notNull(),
  signature: text('signature'),
  customData: text('custom_data'),
  envelopeIdentity: varchar('envelope_identity', { length: 66 }),
  encryptionPubKey: text('encryption_pub_key'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
});

export const identities = pgTable('identities', {
  id: uuid('id').primaryKey().defaultRandom(),
  identityKey: varchar('identity_key', { length: 66 }).notNull().unique(),
  requestPubKey: text('request_pub_key').notNull(),
  encryptionPubKey: text('encryption_pub_key').notNull(),
  kind: varchar('kind', { length: 16 }).notNull().default('copayer'),
  label: varchar('label', { length: 100 }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true })
});

export const envelopes = pgTable(
  'envelopes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    envelopeId: varchar('envelope_id', { length: 64 }).notNull().unique(),
    recipientIdentity: varchar('recipient_identity', { length: 66 }).notNull(),
    senderIdentity: varchar('sender_identity', { length: 66 }).notNull(),
    typeTag: varchar('type_tag', { length: 32 }).notNull(),
    blob: text('blob').notNull(),
    size: integer('size').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    ackedAt: timestamp('acked_at', { withTimezone: true })
  },
  table => ({
    recipientCreatedIdx: index('envelopes_recipient_created_idx').on(
      table.recipientIdentity,
      table.createdAt
    ),
    expiresIdx: index('envelopes_expires_idx').on(table.expiresAt)
  })
);

export const addresses = pgTable('addresses', {
  id: uuid('id').primaryKey().defaultRandom(),
  walletId: varchar('wallet_id', { length: 64 }).notNull(),
  address: varchar('address', { length: 128 }).notNull(),
  path: varchar('path', { length: 160 }).notNull(),
  publicKeys: jsonb('public_keys').notNull().default([]),
  ephemeralPublicKey: varchar('ephemeral_public_key', { length: 64 }),
  coin: varchar('coin', { length: 10 }).notNull(),
  network: varchar('network', { length: 20 }).notNull(),
  type: varchar('type', { length: 10 }).notNull(),
  isChange: boolean('is_change').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
}, table => [
  // One row per address: balance, UTXO, and history lookups count every row.
  uniqueIndex('addresses_wallet_address_idx').on(table.walletId, table.address)
]);

export const txProposals = pgTable('tx_proposals', {
  id: uuid('id').primaryKey().defaultRandom(),
  proposalId: varchar('proposal_id', { length: 64 }).notNull().unique(),
  walletId: varchar('wallet_id', { length: 64 }).notNull(),
  creatorId: varchar('creator_id', { length: 64 }).notNull(),
  coin: varchar('coin', { length: 10 }).notNull(),
  chain: varchar('chain', { length: 10 }).notNull(),
  network: varchar('network', { length: 20 }).notNull(),
  outputs: jsonb('outputs').notNull(),
  amount: bigint('amount', { mode: 'number' }).notNull(),
  fee: bigint('fee', { mode: 'number' }).notNull().default(0),
  feePerKb: integer('fee_per_kb').notNull(),
  tokenId: varchar('token_id', { length: 64 }),
  protocol: varchar('protocol', { length: 4 }),
  tokenType: integer('token_type'),
  message: text('message'),
  changeAddress: jsonb('change_address'),
  lotusPaymentCode: jsonb('lotus_payment_code'),
  xecPaymentCode: jsonb('xec_payment_code'),
  inputs: jsonb('inputs').notNull().default([]),
  status: varchar('status', { length: 20 }).notNull().default('pending'),
  raw: text('raw'),
  txid: varchar('txid', { length: 128 }),
  signatures: jsonb('signatures').default({}),
  actions: jsonb('actions').default([]),
  psbt: text('psbt'),
  psbtSha256: varchar('psbt_sha256', { length: 64 }),
  format: varchar('format', { length: 16 }).notNull().default('json'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
});

export const fiatRates = pgTable('fiat_rates', {
  id: uuid('id').primaryKey().defaultRandom(),
  coin: varchar('coin', { length: 10 }).notNull(),
  code: varchar('code', { length: 10 }).notNull(),
  rate: varchar('rate', { length: 32 }).notNull(),
  fetchedAt: timestamp('fetched_at', { withTimezone: true }).defaultNow().notNull()
});

export const copayerLookup = pgTable('copayer_lookup', {
  id: uuid('id').primaryKey().defaultRandom(),
  copayerId: varchar('copayer_id', { length: 64 }).notNull().unique(),
  walletId: varchar('wallet_id', { length: 64 }).notNull()
});

export const encryptedSeedBackups = pgTable(
  'encrypted_seed_backups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    backupId: varchar('backup_id', { length: 64 }).notNull(),
    profileId: varchar('profile_id', { length: 64 }).notNull().default('default'),
    walletId: varchar('wallet_id', { length: 128 }).notNull(),
    revision: integer('revision').notNull().default(1),
    deleted: boolean('deleted').notNull().default(false),
    envelope: jsonb('envelope'),
    envelopeSha256: varchar('envelope_sha256', { length: 64 }),
    authPubKeys: jsonb('auth_pub_keys').notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => ({
    slotUniqueIdx: uniqueIndex('encrypted_seed_backups_slot_idx').on(
      table.backupId,
      table.profileId
    )
  })
);
