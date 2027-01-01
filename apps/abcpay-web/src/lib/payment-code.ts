import {
  lotusSeedFromCredentials,
  recognizeLotusPaymentCodeNotifications,
  recognizeXecPaymentCodeNotifications,
  type WalletCredentials
} from '@bcpros/abcpay-wallet-core';
import { api, type AuthContext } from './api';

const KNOWN_KEY = 'abcpay_v2_payment_code_outpoints';

function loadKnown(walletId: string): string[] {
  try {
    const all = JSON.parse(localStorage.getItem(KNOWN_KEY) ?? '{}') as Record<string, string[]>;
    return Array.isArray(all[walletId]) ? all[walletId]! : [];
  } catch {
    return [];
  }
}

function saveKnown(walletId: string, outpoints: string[]): void {
  try {
    const all = JSON.parse(localStorage.getItem(KNOWN_KEY) ?? '{}') as Record<string, string[]>;
    all[walletId] = outpoints;
    localStorage.setItem(KNOWN_KEY, JSON.stringify(all));
  } catch {
    // Discovery still works on the next scan if local storage is unavailable.
  }
}

async function registerDestinations(
  auth: AuthContext,
  destinations: Array<{
    address: string;
    notificationOutpoint: string;
    ephemeralPublicKey: string;
    destinationPublicKey?: string;
  }>
): Promise<void> {
  for (let offset = 0; offset < destinations.length; offset += 100) {
    await api.registerPaymentCodeAddresses(auth, destinations.slice(offset, offset + 100));
  }
}

/** Scan public payment-code notifications and register any destinations this wallet recognizes. */
export async function syncLotusPaymentCode(opts: {
  auth: AuthContext;
  creds: Pick<WalletCredentials, 'lotusSeedHex' | 'recoveryCode'>;
  network?: 'livenet' | 'testnet';
}): Promise<number> {
  const seed = lotusSeedFromCredentials(opts.creds);
  if (!seed) return 0;
  try {
    const { notifications } = await api.getPaymentCodeNotifications(opts.auth);
    const recognized = recognizeLotusPaymentCodeNotifications({
      seed,
      notifications: notifications.filter(
        (item): item is typeof item & { branches: [string, string, string] } => Array.isArray(item.branches)
      ),
      network: opts.network ?? 'livenet',
      knownOutpoints: loadKnown(opts.auth.walletId)
    });
    if (recognized.targets.length > 0) {
      await registerDestinations(
        opts.auth,
        recognized.targets.map(target => ({
          address: target.destinationAddress,
          notificationOutpoint: target.notificationOutpoint,
          ephemeralPublicKey: target.ephemeralPublicKey
        }))
      );
    }
    saveKnown(opts.auth.walletId, recognized.activeOutpoints);
    return recognized.targets.length;
  } finally {
    seed.fill(0);
  }
}

/** Scan XEC payment-code notifications and register destinations this account recognizes. */
export async function syncXecPaymentCode(opts: {
  auth: AuthContext;
  creds: Pick<WalletCredentials, 'mnemonic' | 'accountPath'>;
  network?: 'livenet' | 'testnet';
}): Promise<number> {
  if (!opts.creds.mnemonic || !opts.creds.accountPath) return 0;
  const { notifications } = await api.getPaymentCodeNotifications(opts.auth);
  const recognized = recognizeXecPaymentCodeNotifications({
    mnemonic: opts.creds.mnemonic,
    accountPath: opts.creds.accountPath,
    notifications: notifications.flatMap(item =>
      item.ephemeralPublicKey && item.recognitionTag
        ? [
            {
              txid: item.txid,
              vout: item.vout,
              ephemeralPublicKey: item.ephemeralPublicKey,
              recognitionTag: item.recognitionTag,
              confirmed: item.confirmed
            }
          ]
        : []
    ),
    network: opts.network ?? 'livenet',
    knownOutpoints: loadKnown(opts.auth.walletId)
  });
  if (recognized.targets.length > 0) {
    await registerDestinations(
      opts.auth,
      recognized.targets.map(target => ({
        address: target.destinationAddress,
        notificationOutpoint: target.notificationOutpoint,
        ephemeralPublicKey: target.ephemeralPublicKey,
        destinationPublicKey: target.destinationPublicKey
      }))
    );
  }
  saveKnown(opts.auth.walletId, recognized.activeOutpoints);
  return recognized.targets.length;
}
