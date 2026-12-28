const CREDENTIALS_KEY = 'abcpay_v2_credentials';
export const VAULT_STORAGE_KEY = 'abcpay_v2_vault';

export type CredentialMutation =
  | { type: 'set'; walletId: string; value: string }
  | { type: 'remove'; walletId: string };

type MutateListener = (mutation: CredentialMutation) => Promise<void>;

let unlockedCredentials: Record<string, string> | null = null;
let mutateListener: MutateListener | null = null;

function isVaultStored(): boolean {
  try {
    return localStorage.getItem(VAULT_STORAGE_KEY) !== null;
  } catch {
    return false;
  }
}

export function setUnlockedCredentialsStore(
  credentials: Record<string, string>,
  onMutate: MutateListener
): void {
  unlockedCredentials = { ...credentials };
  mutateListener = onMutate;
}

export function replaceUnlockedCredentialsCache(credentials: Record<string, string>): void {
  if (unlockedCredentials !== null) {
    unlockedCredentials = { ...credentials };
  }
}

export function clearUnlockedCredentialsStore(): void {
  if (unlockedCredentials) {
    for (const key of Object.keys(unlockedCredentials)) {
      unlockedCredentials[key] = '';
      delete unlockedCredentials[key];
    }
  }
  unlockedCredentials = null;
  mutateListener = null;
}

export function hasLegacyPlaintextCredentials(): boolean {
  try {
    const raw = localStorage.getItem(CREDENTIALS_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return Object.keys(parsed).length > 0;
  } catch {
    return false;
  }
}

export function loadLegacyPlaintextCredentials(): Record<string, string> {
  try {
    const raw = localStorage.getItem(CREDENTIALS_KEY);
    return raw ? (JSON.parse(raw) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function clearLegacyPlaintextCredentials(): void {
  try {
    localStorage.removeItem(CREDENTIALS_KEY);
  } catch {
    // ignore storage failures
  }
}

export function getAllCredentialsSnapshot(): Record<string, string> {
  if (unlockedCredentials !== null) {
    return { ...unlockedCredentials };
  }
  if (isVaultStored()) {
    return {};
  }
  return loadLegacyPlaintextCredentials();
}

export async function saveCredentials(walletId: string, credentials: string): Promise<void> {
  if (unlockedCredentials !== null) {
    const hadPrev = Object.prototype.hasOwnProperty.call(unlockedCredentials, walletId);
    const prevValue = unlockedCredentials[walletId];
    unlockedCredentials[walletId] = credentials;
    try {
      if (!mutateListener) {
        throw new Error('Encrypted vault persistence handler is unavailable');
      }
      await mutateListener({ type: 'set', walletId, value: credentials });
    } catch (err) {
      if (unlockedCredentials !== null) {
        if (hadPrev) {
          unlockedCredentials[walletId] = prevValue;
        } else {
          delete unlockedCredentials[walletId];
        }
      }
      throw err;
    }
    return;
  }
  if (isVaultStored()) {
    throw new Error('Encrypted vault is locked; unlock before modifying credentials');
  }
  const all = loadLegacyPlaintextCredentials();
  all[walletId] = credentials;
  localStorage.setItem(CREDENTIALS_KEY, JSON.stringify(all));
}

export function getCredentials(walletId: string): string | null {
  if (unlockedCredentials !== null) {
    return unlockedCredentials[walletId] ?? null;
  }
  if (isVaultStored()) {
    return null;
  }
  const all = loadLegacyPlaintextCredentials();
  return all[walletId] ?? null;
}

export async function removeCredentials(walletId: string): Promise<void> {
  if (unlockedCredentials !== null) {
    const hadPrev = Object.prototype.hasOwnProperty.call(unlockedCredentials, walletId);
    const prevValue = unlockedCredentials[walletId];
    delete unlockedCredentials[walletId];
    try {
      if (!mutateListener) {
        throw new Error('Encrypted vault persistence handler is unavailable');
      }
      await mutateListener({ type: 'remove', walletId });
    } catch (err) {
      if (unlockedCredentials !== null && hadPrev) {
        unlockedCredentials[walletId] = prevValue;
      }
      throw err;
    }
    return;
  }
  if (isVaultStored()) {
    throw new Error('Encrypted vault is locked; unlock before modifying credentials');
  }
  const all = loadLegacyPlaintextCredentials();
  delete all[walletId];
  localStorage.setItem(CREDENTIALS_KEY, JSON.stringify(all));
}
