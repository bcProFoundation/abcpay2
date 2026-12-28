import { useMemo, useState, type FormEvent } from 'react';
import { BACKUP_MIN_PASSWORD_LENGTH, type EncryptedSeedPayload } from '@bcpros/abcpay-models';
import { useVault } from '../context/VaultContext';
import { useWallets } from '../context/WalletContext';
import { AUTO_LOCK_PRESETS } from '../lib/auto-lock';
import {
  createEncryptedBackupFile,
  loadCloudBackupMeta,
  type CloudBackupMeta
} from '../lib/vault';
import {
  PasskeyReenrollRequiredError,
  createOrUpdateCloudBackup,
  deleteCloudBackup,
  enrollPasskeyForCloudBackup,
  rotateCloudBackupPassword
} from '../lib/cloud-backup';

export function SecuritySettingsSection() {
  const {
    vaultEnabled,
    hasLegacyPlaintext,
    autoLockMinutes,
    passkeys,
    passkeySupported,
    enable,
    lock,
    changePassword,
    enrollPasskey,
    removePasskey,
    updateAutoLockMinutes
  } = useVault();
  const { seedWallets, credentialsFor } = useWallets();

  // Extract unique wallet seeds available in this app.
  const exportableSeeds = useMemo<EncryptedSeedPayload['seeds']>(() => {
    const out: EncryptedSeedPayload['seeds'] = [];
    const seen = new Set<string>();
    for (const wallet of seedWallets) {
      if (seen.has(wallet.id)) continue;
      for (const account of wallet.accounts) {
        const creds = credentialsFor(account.id);
        if (creds?.recoveryCode) {
          seen.add(wallet.id);
          out.push({
            seedId: wallet.id,
            walletName: wallet.name,
            mnemonic: '',
            recoveryCode: creds.recoveryCode
          });
          break;
        }
        if (creds?.mnemonic) {
          seen.add(wallet.id);
          out.push({
            seedId: wallet.id,
            walletName: wallet.name,
            mnemonic: creds.mnemonic
          });
          break;
        }
      }
    }
    return out;
  }, [seedWallets, credentialsFor]);

  // Local vault setup / password change
  const [vaultPw, setVaultPw] = useState('');
  const [vaultPwConfirm, setVaultPwConfirm] = useState('');
  const [currentVaultPw, setCurrentVaultPw] = useState('');
  const [newVaultPw, setNewVaultPw] = useState('');
  const [newVaultPwConfirm, setNewVaultPwConfirm] = useState('');
  const [passkeyLabel, setPasskeyLabel] = useState('This Device');
  const [vaultBusy, setVaultBusy] = useState(false);
  const [vaultMsg, setVaultMsg] = useState('');
  const [vaultErr, setVaultErr] = useState('');

  // Encrypted file export
  const [exportPw, setExportPw] = useState('');
  const [exportPwConfirm, setExportPwConfirm] = useState('');
  const [exportBusy, setExportBusy] = useState(false);
  const [exportMsg, setExportMsg] = useState('');
  const [exportErr, setExportErr] = useState('');

  // Zero-knowledge cloud backup
  const [cloudMeta, setCloudMeta] = useState<CloudBackupMeta | null>(() => loadCloudBackupMeta());
  const [cloudHandle, setCloudHandle] = useState(() => loadCloudBackupMeta()?.handle ?? '');
  const [cloudPw, setCloudPw] = useState('');
  const [cloudPwConfirm, setCloudPwConfirm] = useState('');
  const [cloudNewPw, setCloudNewPw] = useState('');
  const [cloudNewPwConfirm, setCloudNewPwConfirm] = useState('');
  const [cloudBusy, setCloudBusy] = useState(false);
  const [cloudMsg, setCloudMsg] = useState('');
  const [cloudErr, setCloudErr] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmPasskeyReset, setConfirmPasskeyReset] = useState(false);

  const handleEnableVault = async (e: FormEvent) => {
    e.preventDefault();
    setVaultErr('');
    setVaultMsg('');
    if (vaultPw.length < BACKUP_MIN_PASSWORD_LENGTH) {
      setVaultErr(`Password must be at least ${BACKUP_MIN_PASSWORD_LENGTH} characters`);
      return;
    }
    if (vaultPw !== vaultPwConfirm) {
      setVaultErr('Passwords do not match');
      return;
    }
    setVaultBusy(true);
    try {
      await enable(vaultPw, autoLockMinutes || 15);
      setVaultPw('');
      setVaultPwConfirm('');
      setVaultMsg('Encrypted vault enabled. Plaintext seed storage has been wiped.');
    } catch (err) {
      setVaultErr((err as Error).message);
    } finally {
      setVaultBusy(false);
    }
  };

  const handleChangeVaultPassword = async (e: FormEvent) => {
    e.preventDefault();
    setVaultErr('');
    setVaultMsg('');
    if (newVaultPw.length < BACKUP_MIN_PASSWORD_LENGTH) {
      setVaultErr(`New password must be at least ${BACKUP_MIN_PASSWORD_LENGTH} characters`);
      return;
    }
    if (newVaultPw !== newVaultPwConfirm) {
      setVaultErr('New passwords do not match');
      return;
    }
    setVaultBusy(true);
    try {
      await changePassword(currentVaultPw, newVaultPw);
      setCurrentVaultPw('');
      setNewVaultPw('');
      setNewVaultPwConfirm('');
      setVaultMsg('Vault password rotated successfully.');
    } catch (err) {
      setVaultErr((err as Error).message || 'Failed to rotate password');
    } finally {
      setVaultBusy(false);
    }
  };

  const handleEnrollVaultPasskey = async () => {
    setVaultErr('');
    setVaultMsg('');
    setVaultBusy(true);
    try {
      await enrollPasskey(passkeyLabel);
      setVaultMsg('Passkey enrolled for local vault unlock.');
    } catch (err) {
      setVaultErr((err as Error).message);
    } finally {
      setVaultBusy(false);
    }
  };

  const handleRemoveVaultPasskey = async (credentialId: string) => {
    setVaultErr('');
    setVaultMsg('');
    setVaultBusy(true);
    try {
      await removePasskey(credentialId);
      setVaultMsg('Passkey removed from local vault.');
    } catch (err) {
      setVaultErr((err as Error).message);
    } finally {
      setVaultBusy(false);
    }
  };

  const handleExportFile = async (e: FormEvent) => {
    e.preventDefault();
    setExportErr('');
    setExportMsg('');
    if (exportPw.length < BACKUP_MIN_PASSWORD_LENGTH) {
      setExportErr(`Password must be at least ${BACKUP_MIN_PASSWORD_LENGTH} characters`);
      return;
    }
    if (exportPw !== exportPwConfirm) {
      setExportErr('Passwords do not match');
      return;
    }
    setExportBusy(true);
    try {
      const { filename, content } = await createEncryptedBackupFile(exportableSeeds, exportPw);
      const blob = new Blob([content], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setExportPw('');
      setExportPwConfirm('');
      setExportMsg(`Exported and verified ${filename} (${exportableSeeds.length} wallet seed(s)).`);
    } catch (err) {
      setExportErr((err as Error).message);
    } finally {
      setExportBusy(false);
    }
  };

  const runSyncCloudBackup = async (confirmResetPasskeys: boolean) => {
    setCloudErr('');
    setCloudMsg('');
    if (!cloudHandle.trim()) {
      setCloudErr('Enter a recovery handle (e.g. your email or username)');
      return;
    }
    if (cloudPw.length < BACKUP_MIN_PASSWORD_LENGTH) {
      setCloudErr(`Password must be at least ${BACKUP_MIN_PASSWORD_LENGTH} characters`);
      return;
    }
    if (!cloudMeta && cloudPw !== cloudPwConfirm) {
      setCloudErr('Passwords do not match');
      return;
    }
    setCloudBusy(true);
    try {
      const meta = await createOrUpdateCloudBackup({
        handle: cloudHandle,
        password: cloudPw,
        seeds: exportableSeeds,
        confirmResetPasskeys
      });
      setCloudMeta(meta);
      setCloudPw('');
      setCloudPwConfirm('');
      setConfirmPasskeyReset(false);
      setCloudMsg(`Encrypted cloud backup synced (revision #${meta.revision}).`);
    } catch (err) {
      if (err instanceof PasskeyReenrollRequiredError) {
        setConfirmPasskeyReset(true);
      }
      setCloudErr((err as Error).message);
    } finally {
      setCloudBusy(false);
    }
  };

  const handleSyncCloudBackup = async (e: FormEvent) => {
    e.preventDefault();
    await runSyncCloudBackup(false);
  };

  const handleEnrollCloudPasskey = async () => {
    setCloudErr('');
    setCloudMsg('');
    if (!cloudHandle.trim() || cloudPw.length < BACKUP_MIN_PASSWORD_LENGTH) {
      setCloudErr('Enter your recovery handle and current cloud backup password first');
      return;
    }
    setCloudBusy(true);
    try {
      const meta = await enrollPasskeyForCloudBackup({
        handle: cloudHandle,
        password: cloudPw
      });
      setCloudMeta(meta);
      setCloudPw('');
      setCloudMsg(`Passkey wrap added to cloud backup (revision #${meta.revision}).`);
    } catch (err) {
      setCloudErr((err as Error).message);
    } finally {
      setCloudBusy(false);
    }
  };

  const handleRotateCloudPassword = async (e: FormEvent) => {
    e.preventDefault();
    setCloudErr('');
    setCloudMsg('');
    if (cloudNewPw.length < BACKUP_MIN_PASSWORD_LENGTH) {
      setCloudErr(`New password must be at least ${BACKUP_MIN_PASSWORD_LENGTH} characters`);
      return;
    }
    if (cloudNewPw !== cloudNewPwConfirm) {
      setCloudErr('New passwords do not match');
      return;
    }
    setCloudBusy(true);
    try {
      const meta = await rotateCloudBackupPassword({
        handle: cloudHandle,
        currentPassword: cloudPw,
        newPassword: cloudNewPw
      });
      setCloudMeta(meta);
      setCloudPw('');
      setCloudNewPw('');
      setCloudNewPwConfirm('');
      setCloudMsg(`Cloud backup password rotated (revision #${meta.revision}).`);
    } catch (err) {
      setCloudErr((err as Error).message);
    } finally {
      setCloudBusy(false);
    }
  };

  const handleDeleteCloudBackup = async () => {
    setCloudErr('');
    setCloudMsg('');
    if (!cloudHandle.trim() || cloudPw.length < BACKUP_MIN_PASSWORD_LENGTH) {
      setCloudErr('Enter your recovery handle and current cloud backup password to delete');
      return;
    }
    setCloudBusy(true);
    try {
      await deleteCloudBackup({ handle: cloudHandle, password: cloudPw });
      setCloudMeta(null);
      setCloudPw('');
      setConfirmDelete(false);
      setCloudMsg('Cloud backup permanently deleted and tombstoned on the server.');
    } catch (err) {
      setCloudErr((err as Error).message);
    } finally {
      setCloudBusy(false);
    }
  };

  return (
    <div className="space-y-2">
      {/* 1. Local Encrypted Seed Vault */}
      <div className="p-4 bg-[var(--abcpay-surface)] rounded-xl space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div>
            <p className="font-medium">Encrypted Local Seed Vault</p>
            <p className="text-xs text-[var(--abcpay-muted)] mt-0.5">
              {vaultEnabled
                ? 'Active · AES-256-GCM + PBKDF2-SHA256 (900k iterations)'
                : hasLegacyPlaintext
                  ? 'Not enabled · seeds are currently unencrypted in browser storage'
                  : 'Protect local seeds with a strong vault password and optional passkey'}
            </p>
          </div>
          {vaultEnabled && (
            <button
              type="button"
              onClick={lock}
              className="text-xs px-3 py-1.5 rounded-full border border-white/10 text-[var(--abcpay-accent)] shrink-0"
            >
              Lock Now
            </button>
          )}
        </div>

        {!vaultEnabled ? (
          <form onSubmit={handleEnableVault} className="space-y-2.5 pt-1">
            <input
              type="password"
              value={vaultPw}
              onChange={e => setVaultPw(e.target.value)}
              placeholder={`New vault password (min ${BACKUP_MIN_PASSWORD_LENGTH} chars)`}
              autoComplete="new-password"
              disabled={vaultBusy}
              className="w-full px-3 py-2 text-sm bg-[var(--abcpay-surface-2)] rounded-lg border border-white/10 outline-none focus:border-[var(--abcpay-accent)]"
            />
            <input
              type="password"
              value={vaultPwConfirm}
              onChange={e => setVaultPwConfirm(e.target.value)}
              placeholder="Confirm vault password"
              autoComplete="new-password"
              disabled={vaultBusy}
              className="w-full px-3 py-2 text-sm bg-[var(--abcpay-surface-2)] rounded-lg border border-white/10 outline-none focus:border-[var(--abcpay-accent)]"
            />
            <button
              type="submit"
              disabled={vaultBusy}
              className="w-full py-2 rounded-full bg-[var(--abcpay-accent)] text-black font-medium text-xs disabled:opacity-50"
            >
              {vaultBusy ? 'Encrypting & verifying…' : 'Enable Encrypted Vault'}
            </button>
          </form>
        ) : (
          <div className="space-y-3 pt-1 border-t border-white/10">
            {/* Auto-lock selector */}
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs text-[var(--abcpay-muted)]">Idle auto-lock</span>
              <div className="flex gap-1.5">
                {AUTO_LOCK_PRESETS.map(mins => (
                  <button
                    key={mins}
                    type="button"
                    onClick={() => void updateAutoLockMinutes(mins)}
                    className={`text-xs px-2.5 py-1 rounded-full border ${
                      autoLockMinutes === mins
                        ? 'border-[var(--abcpay-accent)] text-[var(--abcpay-accent)]'
                        : 'border-white/10 text-[var(--abcpay-muted)]'
                    }`}
                  >
                    {mins === 0 ? 'Off' : `${mins}m`}
                  </button>
                ))}
              </div>
            </div>

            {/* WebAuthn PRF Passkey local unlock */}
            <div className="space-y-2 pt-2 border-t border-white/10">
              <p className="text-xs font-medium">Passkey Local Unlock (WebAuthn PRF)</p>
              {passkeys.length > 0 && (
                <div className="space-y-1.5">
                  {passkeys.map(pk => (
                    <div
                      key={pk.credentialId}
                      className="flex items-center justify-between text-xs bg-[var(--abcpay-surface-2)] px-3 py-2 rounded-lg"
                    >
                      <span className="truncate">
                        {pk.label}{' '}
                        <span className="font-mono text-[var(--abcpay-muted)]">
                          ({pk.credentialId.slice(0, 10)}…)
                        </span>
                      </span>
                      <button
                        type="button"
                        disabled={vaultBusy}
                        onClick={() => void handleRemoveVaultPasskey(pk.credentialId)}
                        className="text-red-400 shrink-0 ml-2"
                      >
                        Remove
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {passkeySupported ? (
                <div className="flex gap-2">
                  <input
                    value={passkeyLabel}
                    onChange={e => setPasskeyLabel(e.target.value)}
                    placeholder="Passkey label"
                    disabled={vaultBusy}
                    className="flex-1 px-3 py-1.5 text-xs bg-[var(--abcpay-surface-2)] rounded-lg border border-white/10 outline-none"
                  />
                  <button
                    type="button"
                    disabled={vaultBusy}
                    onClick={() => void handleEnrollVaultPasskey()}
                    className="text-xs px-3 py-1.5 rounded-full border border-white/15 text-[var(--abcpay-accent)] shrink-0 disabled:opacity-50"
                  >
                    Add Passkey
                  </button>
                </div>
              ) : (
                <p className="text-xs text-[var(--abcpay-muted)]">
                  Passkey unlock requires HTTPS and a WebAuthn PRF-capable browser/authenticator.
                </p>
              )}
            </div>

            {/* Change vault password */}
            <details className="pt-2 border-t border-white/10 text-xs">
              <summary className="cursor-pointer text-[var(--abcpay-muted)]">
                Change vault password
              </summary>
              <form onSubmit={handleChangeVaultPassword} className="space-y-2 mt-2">
                <input
                  type="password"
                  value={currentVaultPw}
                  onChange={e => setCurrentVaultPw(e.target.value)}
                  placeholder="Current vault password"
                  autoComplete="current-password"
                  disabled={vaultBusy}
                  className="w-full px-3 py-2 text-xs bg-[var(--abcpay-surface-2)] rounded-lg border border-white/10 outline-none"
                />
                <input
                  type="password"
                  value={newVaultPw}
                  onChange={e => setNewVaultPw(e.target.value)}
                  placeholder={`New password (min ${BACKUP_MIN_PASSWORD_LENGTH} chars)`}
                  autoComplete="new-password"
                  disabled={vaultBusy}
                  className="w-full px-3 py-2 text-xs bg-[var(--abcpay-surface-2)] rounded-lg border border-white/10 outline-none"
                />
                <input
                  type="password"
                  value={newVaultPwConfirm}
                  onChange={e => setNewVaultPwConfirm(e.target.value)}
                  placeholder="Confirm new password"
                  autoComplete="new-password"
                  disabled={vaultBusy}
                  className="w-full px-3 py-2 text-xs bg-[var(--abcpay-surface-2)] rounded-lg border border-white/10 outline-none"
                />
                <button
                  type="submit"
                  disabled={vaultBusy}
                  className="px-4 py-1.5 rounded-full bg-[var(--abcpay-accent)] text-black font-medium text-xs disabled:opacity-50"
                >
                  {vaultBusy ? 'Rotating…' : 'Rotate Vault Password'}
                </button>
              </form>
            </details>
          </div>
        )}

        {vaultErr && <p className="text-xs text-red-400">{vaultErr}</p>}
        {vaultMsg && <p className="text-xs text-emerald-400">{vaultMsg}</p>}
      </div>

      {/* 2. Encrypted File Export (.abcpay.enc) */}
      <div className="p-4 bg-[var(--abcpay-surface)] rounded-xl space-y-3">
        <div>
          <p className="font-medium">Encrypted Backup File (.abcpay.enc)</p>
          <p className="text-xs text-[var(--abcpay-muted)] mt-0.5">
            Download a readback-verified AES-256-GCM backup file containing all{' '}
            {exportableSeeds.length} local wallet seed(s). Restore from the Restore page.
          </p>
        </div>

        <details className="text-xs">
          <summary className="cursor-pointer text-[var(--abcpay-accent)]">
            Export encrypted backup file
          </summary>
          <form onSubmit={handleExportFile} className="space-y-2 mt-2.5">
            <input
              type="password"
              value={exportPw}
              onChange={e => setExportPw(e.target.value)}
              placeholder={`Backup file password (min ${BACKUP_MIN_PASSWORD_LENGTH} chars)`}
              autoComplete="new-password"
              disabled={exportBusy}
              className="w-full px-3 py-2 text-xs bg-[var(--abcpay-surface-2)] rounded-lg border border-white/10 outline-none"
            />
            <input
              type="password"
              value={exportPwConfirm}
              onChange={e => setExportPwConfirm(e.target.value)}
              placeholder="Confirm backup file password"
              autoComplete="new-password"
              disabled={exportBusy}
              className="w-full px-3 py-2 text-xs bg-[var(--abcpay-surface-2)] rounded-lg border border-white/10 outline-none"
            />
            <button
              type="submit"
              disabled={exportBusy || exportableSeeds.length === 0}
              className="px-4 py-2 rounded-full bg-[var(--abcpay-accent)] text-black font-medium text-xs disabled:opacity-50"
            >
              {exportBusy ? 'Encrypting…' : 'Download .abcpay.enc'}
            </button>
          </form>
        </details>

        {exportErr && <p className="text-xs text-red-400">{exportErr}</p>}
        {exportMsg && <p className="text-xs text-emerald-400">{exportMsg}</p>}
      </div>

      {/* 3. Zero-Knowledge Server Encrypted Seed Backup */}
      <div className="p-4 bg-[var(--abcpay-surface)] rounded-xl space-y-3">
        <div>
          <p className="font-medium">Zero-Knowledge Cloud Backup</p>
          <p className="text-xs text-[var(--abcpay-muted)] mt-0.5">
            {cloudMeta
              ? `Synced as ${cloudMeta.handle} · rev #${cloudMeta.revision}${
                  cloudMeta.passkeyCredentialIds.length > 0
                    ? ` · ${cloudMeta.passkeyCredentialIds.length} passkey(s)`
                    : ''
                }`
              : 'Encrypt your seed(s) client-side before uploading ciphertext to the server. The server never sees your handle, password, or seed.'}
          </p>
        </div>

        <details className="text-xs">
          <summary className="cursor-pointer text-[var(--abcpay-accent)]">
            {cloudMeta ? 'Manage cloud backup (sync, passkey, rotate, delete)' : 'Set up cloud backup'}
          </summary>
          <div className="space-y-3 mt-2.5">
            <form onSubmit={handleSyncCloudBackup} className="space-y-2">
              <input
                value={cloudHandle}
                onChange={e => setCloudHandle(e.target.value)}
                placeholder="Recovery handle (email or memorable label)"
                disabled={cloudBusy}
                className="w-full px-3 py-2 text-xs bg-[var(--abcpay-surface-2)] rounded-lg border border-white/10 outline-none"
              />
              <input
                type="password"
                value={cloudPw}
                onChange={e => setCloudPw(e.target.value)}
                placeholder={`Cloud backup password (min ${BACKUP_MIN_PASSWORD_LENGTH} chars)`}
                autoComplete="current-password"
                disabled={cloudBusy}
                className="w-full px-3 py-2 text-xs bg-[var(--abcpay-surface-2)] rounded-lg border border-white/10 outline-none"
              />
              {!cloudMeta && (
                <input
                  type="password"
                  value={cloudPwConfirm}
                  onChange={e => setCloudPwConfirm(e.target.value)}
                  placeholder="Confirm cloud backup password"
                  autoComplete="new-password"
                  disabled={cloudBusy}
                  className="w-full px-3 py-2 text-xs bg-[var(--abcpay-surface-2)] rounded-lg border border-white/10 outline-none"
                />
              )}
              <div className="flex flex-wrap gap-2">
                <button
                  type="submit"
                  disabled={cloudBusy || exportableSeeds.length === 0}
                  className="px-4 py-1.5 rounded-full bg-[var(--abcpay-accent)] text-black font-medium text-xs disabled:opacity-50"
                >
                  {cloudBusy ? 'Syncing…' : cloudMeta ? 'Update Cloud Backup' : 'Create Cloud Backup'}
                </button>
                {cloudMeta && passkeySupported && (
                  <button
                    type="button"
                    disabled={cloudBusy}
                    onClick={() => void handleEnrollCloudPasskey()}
                    className="px-3 py-1.5 rounded-full border border-white/15 text-[var(--abcpay-accent)] text-xs disabled:opacity-50"
                  >
                    Add Passkey Wrap
                  </button>
                )}
              </div>
              {confirmPasskeyReset && (
                <div className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-400/30 space-y-2">
                  <p className="text-xs text-amber-200">
                    Re-encrypting your updated seed set removes existing cloud passkey wraps. You
                    can re-add passkeys after updating.
                  </p>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={cloudBusy}
                      onClick={() => void runSyncCloudBackup(true)}
                      className="px-3 py-1 rounded-full bg-amber-400 text-black font-medium text-xs disabled:opacity-50"
                    >
                      Confirm Update & Reset Passkeys
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmPasskeyReset(false);
                        setCloudErr('');
                      }}
                      className="px-3 py-1 rounded-full border border-white/15 text-xs"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </form>

            {cloudMeta && (
              <>
                <form
                  onSubmit={handleRotateCloudPassword}
                  className="space-y-2 pt-2 border-t border-white/10"
                >
                  <p className="text-[var(--abcpay-muted)]">Rotate cloud backup password</p>
                  <input
                    type="password"
                    value={cloudNewPw}
                    onChange={e => setCloudNewPw(e.target.value)}
                    placeholder={`New cloud password (min ${BACKUP_MIN_PASSWORD_LENGTH} chars)`}
                    autoComplete="new-password"
                    disabled={cloudBusy}
                    className="w-full px-3 py-2 text-xs bg-[var(--abcpay-surface-2)] rounded-lg border border-white/10 outline-none"
                  />
                  <input
                    type="password"
                    value={cloudNewPwConfirm}
                    onChange={e => setCloudNewPwConfirm(e.target.value)}
                    placeholder="Confirm new cloud password"
                    autoComplete="new-password"
                    disabled={cloudBusy}
                    className="w-full px-3 py-2 text-xs bg-[var(--abcpay-surface-2)] rounded-lg border border-white/10 outline-none"
                  />
                  <button
                    type="submit"
                    disabled={cloudBusy}
                    className="px-3 py-1.5 rounded-full border border-white/15 text-[var(--abcpay-accent)] text-xs disabled:opacity-50"
                  >
                    Rotate Password
                  </button>
                </form>

                <div className="pt-2 border-t border-white/10">
                  {!confirmDelete ? (
                    <button
                      type="button"
                      disabled={cloudBusy}
                      onClick={() => setConfirmDelete(true)}
                      className="text-xs text-red-400"
                    >
                      Permanently delete cloud backup…
                    </button>
                  ) : (
                    <div className="space-y-2">
                      <p className="text-xs text-red-300">
                        This permanently wipes ciphertext on the server and tombstones this backup
                        slot. Enter your current cloud password above, then confirm.
                      </p>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          disabled={cloudBusy}
                          onClick={() => void handleDeleteCloudBackup()}
                          className="px-3 py-1.5 rounded-full bg-red-500/80 text-white text-xs"
                        >
                          Confirm Permanent Delete
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDelete(false)}
                          className="px-3 py-1.5 rounded-full border border-white/15 text-xs"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </details>

        {cloudErr && <p className="text-xs text-red-400">{cloudErr}</p>}
        {cloudMsg && <p className="text-xs text-emerald-400">{cloudMsg}</p>}
      </div>
    </div>
  );
}
