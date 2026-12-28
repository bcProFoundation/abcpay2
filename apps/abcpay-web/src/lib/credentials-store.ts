const CREDENTIALS_KEY = 'abcpay_v2_credentials';
export const VAULT_STORAGE_KEY = 'abcpay_v2_vault';

type MutateListener = (snapshot: Record<string, string>) => void;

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
  return loadAllLegacyCredentials();
}

export function saveCredentials(walletId: string, credentials: string) {
  if (unlockedCredentials !== null) {
    unlockedCredentials[walletId] = credentials;
    mutateListener?.({ ...unlockedCredentials });
    return;
  }
  if (isVaultStored()) {
    throw new Error('Encrypted vault is locked; unlock before modifying credentials');
  }
  const all = loadAllLegacyCredentials();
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
  const all = loadAllLegacyCredentials();
  return all[walletId] ?? null;
}

export function removeCredentials(walletId: string) {
  if (unlockedCredentials !== null) {
    delete unlockedCredentials[walletId];
    mutateListener?.({ ...unlockedCredentials });
    return;
  }
  if (isVaultStored()) {
    throw new Error('Encrypted vault is locked; unlock before modifying credentials');
  }
  const all = loadAllLegacyCredentials();
  delete all[walletId];
  localStorage.setItem(CREDENTIALS_KEY, JSON.stringify(all));
}

function loadAllLegacyCredentials(): Record<string, string> {
  try {
    const raw = localStorage.getItem(CREDENTIALS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}
