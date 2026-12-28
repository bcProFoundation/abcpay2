import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { startAutoLockMonitor } from '../lib/auto-lock';
import { hasLegacyPlaintextCredentials } from '../lib/credentials-store';
import { isPasskeySupported } from '../lib/passkey';
import {
  changeVaultPassword,
  enableVault,
  enrollVaultPasskey,
  getEnrolledVaultPasskeys,
  getVaultAutoLockMinutes,
  isVaultEnabled,
  isVaultUnlocked,
  lockVault,
  lockVaultGraceful,
  removeVaultPasskey,
  setVaultAutoLockMinutes,
  unlockVaultWithPasskey,
  unlockVaultWithPassword
} from '../lib/vault';

interface VaultContextValue {
  vaultEnabled: boolean;
  unlocked: boolean;
  hasLegacyPlaintext: boolean;
  autoLockMinutes: number;
  passkeys: Array<{ credentialId: string; label: string }>;
  passkeySupported: boolean;
  enable: (password: string, autoLockMinutes?: number) => Promise<void>;
  unlockWithPassword: (password: string) => Promise<void>;
  unlockWithPasskey: () => Promise<void>;
  lock: () => void;
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  enrollPasskey: (label: string) => Promise<void>;
  removePasskey: (credentialId: string) => Promise<void>;
  updateAutoLockMinutes: (minutes: number) => Promise<void>;
}

const VaultContext = createContext<VaultContextValue | null>(null);

export function VaultProvider({ children }: { children: ReactNode }) {
  const [vaultEnabled, setVaultEnabled] = useState<boolean>(() => isVaultEnabled());
  const [unlocked, setUnlocked] = useState<boolean>(() =>
    isVaultEnabled() ? isVaultUnlocked() : true
  );
  const [hasLegacyPlaintext, setHasLegacyPlaintext] = useState<boolean>(() =>
    hasLegacyPlaintextCredentials()
  );
  const [autoLockMinutes, setAutoLockMinutesState] = useState<number>(() =>
    getVaultAutoLockMinutes()
  );
  const [passkeys, setPasskeys] = useState<Array<{ credentialId: string; label: string }>>(() =>
    getEnrolledVaultPasskeys()
  );

  const timeoutRef = useRef(autoLockMinutes);
  timeoutRef.current = autoLockMinutes;
  const unlockedRef = useRef(vaultEnabled && unlocked);
  unlockedRef.current = vaultEnabled && unlocked;

  const syncState = useCallback(() => {
    const enabled = isVaultEnabled();
    setVaultEnabled(enabled);
    setUnlocked(enabled ? isVaultUnlocked() : true);
    setHasLegacyPlaintext(hasLegacyPlaintextCredentials());
    setAutoLockMinutesState(getVaultAutoLockMinutes());
    setPasskeys(getEnrolledVaultPasskeys());
  }, []);

  const lock = useCallback(() => {
    if (!isVaultEnabled()) return;
    void lockVaultGraceful().finally(syncState);
  }, [syncState]);

  useEffect(() => {
    return startAutoLockMonitor({
      getTimeoutMinutes: () => timeoutRef.current,
      isUnlocked: () => unlockedRef.current,
      onLock: () => {
        void lockVaultGraceful().finally(syncState);
      },
      onPageHide: () => {
        // Always wipe in-memory key buffers immediately when the tab unloads.
        if (isVaultEnabled()) {
          lockVault();
        }
      }
    });
  }, [syncState]);

  const enable = useCallback(
    async (password: string, minutes = 15) => {
      await enableVault(password, minutes);
      syncState();
    },
    [syncState]
  );

  const unlockWithPassword = useCallback(
    async (password: string) => {
      await unlockVaultWithPassword(password);
      syncState();
    },
    [syncState]
  );

  const unlockWithPasskey = useCallback(async () => {
    await unlockVaultWithPasskey();
    syncState();
  }, [syncState]);

  const changePassword = useCallback(
    async (currentPassword: string, newPassword: string) => {
      await changeVaultPassword(currentPassword, newPassword);
      syncState();
    },
    [syncState]
  );

  const enrollPasskey = useCallback(
    async (label: string) => {
      await enrollVaultPasskey(label);
      syncState();
    },
    [syncState]
  );

  const removePasskey = useCallback(
    async (credentialId: string) => {
      await removeVaultPasskey(credentialId);
      syncState();
    },
    [syncState]
  );

  const updateAutoLockMinutes = useCallback(
    async (minutes: number) => {
      await setVaultAutoLockMinutes(minutes);
      syncState();
    },
    [syncState]
  );

  return (
    <VaultContext.Provider
      value={{
        vaultEnabled,
        unlocked,
        hasLegacyPlaintext,
        autoLockMinutes,
        passkeys,
        passkeySupported: isPasskeySupported(),
        enable,
        unlockWithPassword,
        unlockWithPasskey,
        lock,
        changePassword,
        enrollPasskey,
        removePasskey,
        updateAutoLockMinutes
      }}
    >
      {children}
    </VaultContext.Provider>
  );
}

export function useVault(): VaultContextValue {
  const ctx = useContext(VaultContext);
  if (!ctx) throw new Error('useVault must be used within VaultProvider');
  return ctx;
}
