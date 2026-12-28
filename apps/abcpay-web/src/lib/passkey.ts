import {
  base64UrlToBytes,
  bytesToBase64Url,
  sha256Bytes,
  utf8ToBytes
} from '@bcpros/abcpay-wallet-core';

function bufferSourceToBytes(src: BufferSource): Uint8Array {
  if (src instanceof ArrayBuffer) {
    return new Uint8Array(src.slice(0));
  }
  return new Uint8Array(src.buffer.slice(src.byteOffset, src.byteOffset + src.byteLength));
}

function toBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

export function isPasskeySupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.credentials?.create === 'function' &&
    typeof navigator.credentials?.get === 'function' &&
    window.isSecureContext
  );
}

export function localVaultPrfSalt(vaultId: string): Uint8Array {
  return sha256Bytes(utf8ToBytes(`abcpay:prf-eval:local-vault:v1:${vaultId}`));
}

export function cloudBackupPrfSalt(backupId: string): Uint8Array {
  return sha256Bytes(utf8ToBytes(`abcpay:prf-eval:cloud-backup:v1:${backupId}`));
}

export interface PasskeyPrfResult {
  credentialId: string;
  prfOutput: Uint8Array;
}

export async function assertPasskeyPrf(opts: {
  credentialIds?: string[];
  prfEvalSalt: Uint8Array;
}): Promise<PasskeyPrfResult> {
  if (!isPasskeySupported()) {
    throw new Error('Passkeys require a secure (HTTPS) browser with WebAuthn support');
  }

  const allowCredentials: PublicKeyCredentialDescriptor[] | undefined =
    opts.credentialIds && opts.credentialIds.length > 0
      ? opts.credentialIds.map(id => ({
          type: 'public-key',
          id: toBufferSource(base64UrlToBytes(id))
        }))
      : undefined;

  const assertion = (await navigator.credentials.get({
    publicKey: {
      challenge: toBufferSource(randomBytes(32)),
      rpId: window.location.hostname,
      allowCredentials,
      userVerification: 'required',
      timeout: 60_000,
      extensions: {
        prf: {
          eval: {
            first: toBufferSource(opts.prfEvalSalt)
          }
        }
      } as AuthenticationExtensionsClientInputs
    }
  })) as PublicKeyCredential | null;

  if (!assertion) {
    throw new Error('Passkey authentication was cancelled');
  }

  const ext = assertion.getClientExtensionResults();
  const first = ext?.prf?.results?.first;
  if (!first || first.byteLength < 32) {
    throw new Error('This passkey authenticator did not return a WebAuthn PRF secret');
  }

  return {
    credentialId: bytesToBase64Url(new Uint8Array(assertion.rawId)),
    prfOutput: bufferSourceToBytes(first)
  };
}

export async function enrollPasskeyPrf(opts: {
  label: string;
  prfEvalSalt: Uint8Array;
  excludeCredentialIds?: string[];
  residentKey?: ResidentKeyRequirement;
}): Promise<PasskeyPrfResult> {
  if (!isPasskeySupported()) {
    throw new Error('Passkeys require a secure (HTTPS) browser with WebAuthn support');
  }

  const userId = randomBytes(32);
  const excludeCredentials: PublicKeyCredentialDescriptor[] | undefined =
    opts.excludeCredentialIds && opts.excludeCredentialIds.length > 0
      ? opts.excludeCredentialIds.map(id => ({
          type: 'public-key',
          id: toBufferSource(base64UrlToBytes(id))
        }))
      : undefined;

  const created = (await navigator.credentials.create({
    publicKey: {
      challenge: toBufferSource(randomBytes(32)),
      rp: {
        name: 'AbcPay',
        id: window.location.hostname
      },
      user: {
        id: toBufferSource(userId),
        name: opts.label || 'AbcPay Vault',
        displayName: opts.label || 'AbcPay Vault'
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 }
      ],
      authenticatorSelection: {
        residentKey: opts.residentKey ?? 'preferred',
        userVerification: 'required'
      },
      excludeCredentials,
      timeout: 60_000,
      extensions: {
        prf: {
          eval: {
            first: toBufferSource(opts.prfEvalSalt)
          }
        }
      } as AuthenticationExtensionsClientInputs
    }
  })) as PublicKeyCredential | null;

  if (!created) {
    throw new Error('Passkey registration was cancelled');
  }

  const credentialId = bytesToBase64Url(new Uint8Array(created.rawId));
  const ext = created.getClientExtensionResults();
  const directFirst = ext?.prf?.results?.first;

  if (directFirst && directFirst.byteLength >= 32) {
    return {
      credentialId,
      prfOutput: bufferSourceToBytes(directFirst)
    };
  }

  if (ext?.prf?.enabled === false) {
    throw new Error('This authenticator or browser does not support WebAuthn PRF encryption keys');
  }

  // Some authenticators report prf.enabled=true on create() and return PRF bytes on first get().
  return assertPasskeyPrf({
    credentialIds: [credentialId],
    prfEvalSalt: opts.prfEvalSalt
  });
}
