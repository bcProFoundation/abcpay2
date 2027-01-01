import { describe, expect, it } from 'vitest';
import { createCredentialsFromLotusSeed } from '../lotus-recovery';
import { deriveWalletAddress } from '../address';
import {
  decodeLotusWalletAddress,
  encodeLotusAddressFromPublicKey,
  lotusBroadcastUrls,
  lotusKeyhashFromPublicKey,
  validateLotusAddress
} from '../lotus';
import { bytesToHex } from '../bytes';

const LOTUS_SEED = new Uint8Array(32).fill(7);

describe('Lotus v2 addresses', () => {
  it('encodes the published type-1 regtest vector for scalar 1', () => {
    // Public scalar 1 x-only key from addresses.md.
    const xonly = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
    const keyhash = lotusKeyhashFromPublicKey(`02${xonly}`);
    expect(bytesToHex(keyhash)).toBe('f9f2a0b353f482f415281da3a00929d08a7d9a6498054f5ef6623b5580e607f7');
  });

  it('derives a mainnet xpi1 receive address from a seed', () => {
    const creds = createCredentialsFromLotusSeed(LOTUS_SEED);
    expect(creds.accountPath).toBe("m/44'/10605'/0'");
    const derived = deriveWalletAddress({
      coin: 'xpi',
      network: 'livenet',
      xPubKeys: [creds.xPubKey],
      m: 1,
      n: 1,
      path: 'm/0/0'
    });
    expect(derived.address.startsWith('xpi1p')).toBe(true);
    expect(validateLotusAddress(derived.address)).toBe(true);
    const decoded = decodeLotusWalletAddress(derived.address);
    expect(decoded.type).toBe(1);
    expect(decoded.rootHex).toBe(derived.scriptPubKey);
    expect(encodeLotusAddressFromPublicKey(derived.publicKeys[0]!)).toBe(derived.address);
  });

  it('rejects a Lotus legacy lotus_ address', () => {
    expect(validateLotusAddress('lotus_16PSJMStv9sve3DfhDpiwUCa7RtqkyNBoS8RjFZSt')).toBe(false);
  });
});

describe('Lotus broadcast nodes', () => {
  it('drops the explorer gateway and keeps a public Chronik node for broadcast', () => {
    expect(lotusBroadcastUrls(['http://lotusnode:10606', 'https://explorer.lotus.net'])).toEqual([
      'http://lotusnode:10606',
      'https://mainnet.lotus.net'
    ]);
    expect(lotusBroadcastUrls(['https://explorer.lotus.net'])).toEqual(['https://mainnet.lotus.net']);
  });
});
