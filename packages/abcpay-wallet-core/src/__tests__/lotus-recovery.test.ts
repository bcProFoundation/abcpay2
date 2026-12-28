import { describe, expect, it } from 'vitest';
import { HDKey } from '@scure/bip32';
import { deriveWalletAddress } from '../address';
import {
  LOTUS_MAINNET_RECOVERY_CHECKPOINT,
  createCredentialsFromLotusRecovery,
  createCredentialsFromLotusSeed,
  decodeLotusRecoveryInput,
  encodeLotusRecoveryCode,
  looksLikeLotusRecoveryInput
} from '../lotus-recovery';
import { encodeVaseRecoveryShares } from '@givelotus/recovery-code/vase';

const SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

describe('Lotus Recovery Codes', () => {
  it('round-trips a mainnet Vase Recovery Code', () => {
    const code = encodeLotusRecoveryCode(SEED);
    expect(code.startsWith('ms10vases')).toBe(true);
    expect(code).toHaveLength(127);
    expect(looksLikeLotusRecoveryInput(code)).toBe(true);

    const decoded = decodeLotusRecoveryInput(code);
    expect(decoded.checkpoint).toBe(LOTUS_MAINNET_RECOVERY_CHECKPOINT);
    expect(Array.from(decoded.seed)).toEqual(Array.from(SEED));
  });

  it('derives the Lotus account from the 32-byte seed, not a BIP39 phrase', () => {
    const creds = createCredentialsFromLotusSeed(SEED);
    expect(creds.coin).toBe('xpi');
    expect(creds.accountPath).toBe("m/44'/10605'/0'");
    expect(creds.mnemonic).toBe('');
    expect(creds.lotusSeedHex).toBe('0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20');

    const master = HDKey.fromMasterSeed(SEED);
    expect(creds.xPubKey).toBe(master.derive("m/44'/10605'/0'").publicExtendedKey);

    const address = deriveWalletAddress({
      coin: 'xpi',
      network: 'livenet',
      xPubKeys: [creds.xPubKey],
      m: 1,
      n: 1,
      path: 'm/0/0'
    });
    expect(address.address.startsWith('xpi1p')).toBe(true);

    const restored = createCredentialsFromLotusRecovery(creds.recoveryCode!);
    expect(restored.xPubKey).toBe(creds.xPubKey);
    expect(restored.copayerId).toBe(creds.copayerId);
  });

  it('restores from a threshold of Recovery Shares', () => {
    const shares = encodeVaseRecoveryShares({
      seed: SEED,
      checkpoint: LOTUS_MAINNET_RECOVERY_CHECKPOINT,
      threshold: 2,
      count: 3,
      randomBytes: length => Uint8Array.from({ length }, (_, i) => i + 3)
    });
    expect(shares.ok).toBe(true);
    if (!shares.ok) return;
    const creds = createCredentialsFromLotusRecovery(`${shares.value[0]} ${shares.value[2]}`);
    expect(creds.xPubKey).toBe(createCredentialsFromLotusSeed(SEED).xPubKey);
  });

  it('rejects a bad checksum and a non-mainnet checkpoint', () => {
    const code = encodeLotusRecoveryCode(SEED);
    const broken = `${code.slice(0, -1)}${code.endsWith('q') ? 'p' : 'q'}`;
    expect(() => decodeLotusRecoveryInput(broken)).toThrow(/Invalid Lotus Recovery Code/);

    const testnet = encodeLotusRecoveryCode(
      SEED,
      '000000024ba67bff413d883b6c59bb6239481e55f040c3fe47eab39151bc0868'
    );
    expect(() => decodeLotusRecoveryInput(testnet)).toThrow(/different Lotus network/);
  });
});
