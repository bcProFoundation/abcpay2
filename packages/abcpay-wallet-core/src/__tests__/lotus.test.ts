import { describe, expect, it, vi } from 'vitest';
import { ChronikBroadcastRefusedError, ChronikClient, ChronikHttpError } from '@givelotus/chronik-client';
import { createCredentialsFromLotusSeed } from '../lotus-recovery';
import { deriveWalletAddress } from '../address';
import {
  broadcastLotusTx,
  decodeLotusWalletAddress,
  encodeLotusAddressFromPublicKey,
  lotusBroadcastUrls,
  lotusKeyhashFromPublicKey,
  lotusRelayFeeAtoms,
  lotusTransactionCostUnits,
  measureLotusPaymentRaw,
  priceLotusPayment,
  signLotusPayment,
  validateLotusAddress
} from '../lotus';
import { createLotusPaymentCodeSend, lotusPaymentCodeFromSeed } from '../lotus-payment-code';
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

  it('tries the next node when the first broadcast endpoint returns 404', async () => {
    const seen: string[] = [];
    const spy = vi.spyOn(ChronikClient.prototype, 'broadcastTx').mockImplementation(async function () {
      seen.push(this.baseUrl);
      if (this.baseUrl.includes('missing-route')) {
        throw new ChronikHttpError('Chronik POST /broadcast-tx failed: HTTP 404', { status: 404 });
      }
      return { txid: 'ab'.repeat(32) };
    });
    try {
      await expect(
        broadcastLotusTx('00', ['https://missing-route.example', 'https://mainnet.lotus.net'])
      ).resolves.toBe('ab'.repeat(32));
      expect(seen).toEqual(['https://missing-route.example', 'https://mainnet.lotus.net']);
    } finally {
      spy.mockRestore();
    }
  });

  it('stops when a node refuses the transaction', async () => {
    const seen: string[] = [];
    const spy = vi.spyOn(ChronikClient.prototype, 'broadcastTx').mockImplementation(async function () {
      seen.push(this.baseUrl);
      throw new ChronikBroadcastRefusedError('indexed-fee-too-low', { status: 400 });
    });
    try {
      await expect(
        broadcastLotusTx('00', ['https://refusing-node.example', 'https://mainnet.lotus.net'])
      ).rejects.toThrow(/indexed-fee-too-low/);
      expect(seen).toEqual(['https://refusing-node.example']);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('Lotus relay fee', () => {
  const quote = {
    atomsPerKcu: 77_208,
    floorAtomsPerKcu: 19_303,
    dustLimitAtoms: 52_166
  };

  function paymentFixture() {
    const creds = createCredentialsFromLotusSeed(LOTUS_SEED);
    const from = deriveWalletAddress({
      coin: 'xpi',
      network: 'livenet',
      xPubKeys: [creds.xPubKey],
      m: 1,
      n: 1,
      path: 'm/0/0'
    });
    const change = deriveWalletAddress({
      coin: 'xpi',
      network: 'livenet',
      xPubKeys: [creds.xPubKey],
      m: 1,
      n: 1,
      path: 'm/1/0'
    });
    return { creds, from, change };
  }

  it('prices the standard 1-in 2-out payment at the published 940 cost units', () => {
    const { creds, from, change } = paymentFixture();
    const signed = signLotusPayment(
      {
        coin: 'xpi',
        inputs: [
          {
            txid: '11'.repeat(32),
            vout: 0,
            satoshis: 1_000_000,
            path: 'm/0/0',
            address: from.address,
            publicKeys: from.publicKeys
          }
        ],
        outputs: [
          { address: change.address, satoshis: 500_000 },
          { address: from.address, satoshis: 459_098 }
        ]
      },
      creds.xPrivKey
    );
    expect(signed.raw.length / 2).toBe(287);
    expect(lotusTransactionCostUnits(signed.raw)).toBe(940);
    expect(
      lotusRelayFeeAtoms({
        costUnits: 940,
        ...quote,
        coinsSpent: 1,
        coinsCreated: 2
      })
    ).toBe(Math.ceil((940 * quote.atomsPerKcu) / 1000));
  });

  it('prices a payment-code send above the old 40,902 atom estimate', () => {
    const { creds, from, change } = paymentFixture();
    const recipient = lotusPaymentCodeFromSeed(new Uint8Array(32).fill(9));
    const payment = createLotusPaymentCodeSend(recipient.address, 500_000n, 'livenet');
    const tx = {
      coin: 'xpi' as const,
      inputs: [
        {
          txid: '11'.repeat(32),
          vout: 0,
          satoshis: 1_000_000,
          path: 'm/0/0',
          address: from.address,
          publicKeys: from.publicKeys
        }
      ],
      outputs: [
        { address: payment.destinationAddress, satoshis: 500_000 },
        { address: change.address, satoshis: 459_098 },
        { address: '', satoshis: 0, lotusBurnBranches: payment.notificationBranches }
      ]
    };
    const measured = measureLotusPaymentRaw(tx);
    const signed = signLotusPayment(tx, creds.xPrivKey);
    expect(measured.length).toBe(signed.raw.length);
    expect(lotusTransactionCostUnits(signed.raw)).toBe(1_154);
    const fee = priceLotusPayment(tx, quote);
    expect(fee).toBe(Math.ceil((1_154 * quote.atomsPerKcu) / 1000));
    expect(fee).toBeGreaterThan(40_902);
  });
});
