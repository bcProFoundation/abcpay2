import {
  decodeVaseRecoveryInput,
  encodeVaseRecoveryCode,
  isVaseRecoveryCode
} from '@givelotus/recovery-code/vase';
import { bytesToHex, hexToBytes } from './bytes';
import { credentialsFromMasterSeed, type WalletCredentials } from './keys';

/** Lotus mainnet Recovery Code checkpoint: RPC genesis hash, as Vase pins it. */
export const LOTUS_MAINNET_RECOVERY_CHECKPOINT =
  '00000000000079514549e150a0954d6345c16f71b8ce6989332eec5e3601d324';

export interface LotusRecoveryMaterial {
  seed: Uint8Array;
  checkpoint: string;
  recoveryCode: string;
}

function recoveryErrorMessage(code: string): string {
  if (code === 'wrong-network') {
    return 'This Recovery Code belongs to a different Lotus network';
  }
  if (code === 'insufficient-shares') {
    return 'Enter a Recovery Code or enough Recovery Shares';
  }
  if (code === 'conflicting-wallets') {
    return 'These Recovery Shares belong to different wallets';
  }
  return 'Invalid Lotus Recovery Code';
}

export function looksLikeLotusRecoveryInput(text: string): boolean {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  return tokens.length > 0 && tokens.every(token => /^ms1/i.test(token));
}

export function generateLotusSeed(): Uint8Array {
  const seed = new Uint8Array(32);
  crypto.getRandomValues(seed);
  return seed;
}

export function encodeLotusRecoveryCode(
  seed: Uint8Array,
  checkpoint = LOTUS_MAINNET_RECOVERY_CHECKPOINT
): string {
  const encoded = encodeVaseRecoveryCode(seed, checkpoint);
  if (!encoded.ok) {
    throw new Error(recoveryErrorMessage(encoded.error.code));
  }
  return encoded.value;
}

export function decodeLotusRecoveryInput(text: string): LotusRecoveryMaterial {
  const decoded = decodeVaseRecoveryInput(text, {
    expectedCheckpoint: LOTUS_MAINNET_RECOVERY_CHECKPOINT
  });
  if (!decoded.ok) {
    throw new Error(recoveryErrorMessage(decoded.error.code));
  }
  const seed = decoded.value.seed;
  const recoveryCode = isVaseRecoveryCode(text.trim())
    ? text.trim().toLowerCase()
    : encodeLotusRecoveryCode(seed, decoded.value.checkpoint);
  return {
    seed,
    checkpoint: decoded.value.checkpoint,
    recoveryCode
  };
}

export function createCredentialsFromLotusSeed(
  seed: Uint8Array,
  recoveryCode = encodeLotusRecoveryCode(seed)
): WalletCredentials {
  if (seed.length !== 32) {
    throw new Error('Lotus Recovery Code seed must be 32 bytes');
  }
  return credentialsFromMasterSeed({
    seed,
    mnemonic: '',
    coin: 'xpi',
    isMultisig: false,
    coinType: 10605,
    recoveryCode,
    lotusSeedHex: bytesToHex(seed)
  });
}

export function createCredentialsFromLotusRecovery(text: string): WalletCredentials {
  const material = decodeLotusRecoveryInput(text);
  try {
    return createCredentialsFromLotusSeed(material.seed, material.recoveryCode);
  } finally {
    material.seed.fill(0);
  }
}

export function lotusSeedFromCredentials(
  creds: Pick<WalletCredentials, 'lotusSeedHex' | 'recoveryCode'>
): Uint8Array | undefined {
  if (creds.lotusSeedHex) return hexToBytes(creds.lotusSeedHex);
  if (creds.recoveryCode) return decodeLotusRecoveryInput(creds.recoveryCode).seed;
  return undefined;
}
