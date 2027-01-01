import { describe, expect, it } from 'vitest';
import { createCredentials } from '../keys';
import { validateAddress } from '../address';
import {
  createXecPaymentCodeSend,
  decodeXecPaymentCode,
  parseXecPaymentCodeNotification,
  recognizeXecPaymentCodeNotifications,
  recoverXecPaymentCodeSecret,
  validateXecRecipient,
  verifyXecPaymentCodeSend,
  xecPaymentCodeFromMnemonic,
  xecPaymentCodeNotificationOutputSize
} from '../xec-payment-code';

const MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

describe('XEC payment codes', () => {
  it('encodes a reusable xec payment code without a colon', () => {
    const creds = createCredentials({ coin: 'xec', mnemonic: MNEMONIC });
    const derived = xecPaymentCodeFromMnemonic(creds.mnemonic, creds.accountPath);
    expect(derived.address.startsWith('xec1')).toBe(true);
    expect(derived.address.includes(':')).toBe(false);
    expect(derived.address).toHaveLength(114);
    expect(decodeXecPaymentCode(derived.address).address).toBe(derived.address);
    expect(decodeXecPaymentCode(derived.address.toUpperCase()).address).toBe(derived.address);
    expect(() => decodeXecPaymentCode(`X${derived.address.slice(1)}`)).toThrow(/Invalid XEC payment code/);
    expect(xecPaymentCodeFromMnemonic(creds.mnemonic, creds.accountPath, 'testnet').address).toHaveLength(115);
    expect(validateAddress('xec', derived.address)).toBe(false);
    expect(validateXecRecipient(derived.address)).toBe(true);
    expect(xecPaymentCodeFromMnemonic(creds.mnemonic, creds.accountPath).address).toBe(derived.address);
  });

  it('pays a payment code to a fresh address and recognizes the notification', () => {
    const creds = createCredentials({ coin: 'xec', mnemonic: MNEMONIC });
    const recipient = xecPaymentCodeFromMnemonic(creds.mnemonic, creds.accountPath);
    const ephemeral = new Uint8Array(32);
    ephemeral[31] = 7;
    const payment = createXecPaymentCodeSend(recipient.address, 'livenet', ephemeral);
    expect(payment.destinationAddress.startsWith('ecash:q')).toBe(true);
    expect(validateAddress('xec', payment.destinationAddress)).toBe(true);
    expect(parseXecPaymentCodeNotification(payment.notificationScriptHex)?.ephemeralPublicKey).toBe(
      payment.ephemeralPublicKey
    );
    expect(xecPaymentCodeNotificationOutputSize()).toBeGreaterThan(34);
    verifyXecPaymentCodeSend(payment);

    const recognized = recognizeXecPaymentCodeNotifications({
      mnemonic: creds.mnemonic,
      accountPath: creds.accountPath,
      notifications: [
        {
          txid: 'ab'.repeat(32),
          vout: 0,
          ephemeralPublicKey: payment.ephemeralPublicKey,
          recognitionTag: parseXecPaymentCodeNotification(payment.notificationScriptHex)!.recognitionTag,
          confirmed: true
        }
      ]
    });
    expect(recognized.targets).toHaveLength(1);
    expect(recognized.targets[0]?.destinationAddress).toBe(payment.destinationAddress);

    const recovered = recoverXecPaymentCodeSecret({
      mnemonic: creds.mnemonic,
      accountPath: creds.accountPath,
      ephemeralPublicKey: payment.ephemeralPublicKey
    });
    try {
      expect(recovered.address).toBe(payment.destinationAddress);
      expect(recovered.publicKey).toBe(payment.destinationPublicKey);
    } finally {
      recovered.secret.fill(0);
    }
  });

  it('ignores a notification meant for another payment code', () => {
    const recipient = createCredentials({ coin: 'xec', mnemonic: MNEMONIC });
    const other = createCredentials({ coin: 'xec' });
    const payment = createXecPaymentCodeSend(
      xecPaymentCodeFromMnemonic(recipient.mnemonic, recipient.accountPath).address
    );
    const recognized = recognizeXecPaymentCodeNotifications({
      mnemonic: other.mnemonic,
      accountPath: other.accountPath,
      notifications: [
        {
          txid: 'cd'.repeat(32),
          vout: 0,
          ephemeralPublicKey: payment.ephemeralPublicKey,
          recognitionTag: parseXecPaymentCodeNotification(payment.notificationScriptHex)!.recognitionTag,
          confirmed: true
        }
      ]
    });
    expect(recognized.targets).toHaveLength(0);
  });
});
