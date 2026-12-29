import { describe, expect, it } from 'vitest';
import { publicKeyFromPrivate } from '../keys';
import { encodeLotusAddressFromPublicKey, validateLotusAddress } from '../lotus';
import {
  createLotusPaymentCodeSend,
  decodeLotusPaymentCode,
  lotusPaymentCodeFromSeed,
  recognizeLotusPaymentCodeNotifications,
  recoverLotusPaymentCodeSecret,
  validateLotusRecipient,
  verifyLotusPaymentCodeSend
} from '../lotus-payment-code';

const VECTOR_SEED = (() => {
  const seed = new Uint8Array(32);
  seed[31] = 0x29;
  return seed;
})();

describe('Lotus payment codes', () => {
  it('derives the published scan and spend keys from the recovery seed', () => {
    const derived = lotusPaymentCodeFromSeed(VECTOR_SEED);
    expect(derived.scanPublicKey).toBe('3ed7ed9b6c0be727d2cb89ac730e1321cb4245f76c2ee137ef105928667386e1');
    expect(derived.spendPublicKey).toBe('91effef81f471ddc8bcc4235899dc725f33279027fd45f4d4ad83adb66ace573');
    expect(derived.address.startsWith('xpi1z')).toBe(true);
    expect(derived.address).toHaveLength(116);
    expect(decodeLotusPaymentCode(derived.address).address).toBe(derived.address);
    expect(validateLotusAddress(derived.address)).toBe(false);
    expect(validateLotusRecipient(derived.address)).toBe(true);
  });

  it('pays a payment code to a fresh type-1 destination and recognizes the notification', () => {
    const recipient = lotusPaymentCodeFromSeed(VECTOR_SEED);
    const ephemeral = new Uint8Array(32);
    ephemeral[31] = 7;
    const payment = createLotusPaymentCodeSend(recipient.address, 50_000n, 'livenet', ephemeral);
    expect(payment.destinationAddress.startsWith('xpi1p')).toBe(true);
    expect(validateLotusAddress(payment.destinationAddress)).toBe(true);
    expect(payment.notificationBranches[1]).toBe(payment.ephemeralPublicKey);
    verifyLotusPaymentCodeSend(payment);

    const recognized = recognizeLotusPaymentCodeNotifications({
      seed: VECTOR_SEED,
      notifications: [
        {
          txid: 'ab'.repeat(32),
          vout: 0,
          branches: payment.notificationBranches,
          confirmed: true
        }
      ]
    });
    expect(recognized.targets).toHaveLength(1);
    expect(recognized.targets[0]?.destinationAddress).toBe(payment.destinationAddress);

    const secret = recoverLotusPaymentCodeSecret({
      seed: VECTOR_SEED,
      ephemeralPublicKey: payment.ephemeralPublicKey
    });
    try {
      expect(encodeLotusAddressFromPublicKey(publicKeyFromPrivate(secret))).toBe(payment.destinationAddress);
    } finally {
      secret.fill(0);
    }
  });
});
