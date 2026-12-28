import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

const connectionString = process.env.DATABASE_URL ?? 'postgresql://abcpay:abcpay@localhost:5433/abcpay';

const client = postgres(connectionString, { max: 10 });
export const db = drizzle(client, { schema });

export type Database = typeof db;

/**
 * Older builds could store the same wallet address twice when two requests
 * materialized it at once, which doubled the reported balance. Remove any
 * such duplicates and enforce one row per wallet address.
 */
export async function ensureUniqueWalletAddresses(): Promise<void> {
  await client`
    DELETE FROM addresses a
    USING addresses b
    WHERE a.wallet_id = b.wallet_id
      AND a.address = b.address
      AND (a.created_at, a.id) > (b.created_at, b.id)
  `;
  await client`
    CREATE UNIQUE INDEX IF NOT EXISTS addresses_wallet_address_idx
    ON addresses (wallet_id, address)
  `;
}
