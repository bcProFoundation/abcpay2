import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BACKUP_MIN_PBKDF2_ITERATIONS,
  type BackupScope
} from '@bcpros/abcpay-models';
import {
  addPrfWrapToEnvelope,
  createPasswordEnvelope,
  decryptEnvelopeWithPassword,
  decryptEnvelopeWithPrf,
  deriveBackupId,
  derivePasswordBackupAuthKey,
  derivePrfBackupAuthKey,
  rotatePasswordWrapInEnvelope,
  signRequestV5,
  utf8ToBytes,
  zeroBytes
} from '@bcpros/abcpay-wallet-core';

vi.mock('../db', () => ({
  db: {}
}));

vi.mock('../services/chain-watcher.service', () => ({
  chainWatcher: {
    watchWallet: vi.fn(async () => ({ watched: 0, chain: 'XEC' })),
    unwatchWallet: vi.fn(async () => undefined),
    addAddress: vi.fn(async () => true)
  }
}));

import { createApp } from '../routes';
import { backupService, InMemoryBackupStore } from '../services/backup.service';
import { config } from '../config';

let nonceSeq = 0;

function signedV5Headers(
  auth: { privKeyHex: string; pubKeyHex: string },
  method: string,
  path: string,
  body = ''
) {
  const ts = Date.now();
  const nonce = `nonce-${Date.now()}-${++nonceSeq}`;
  const sig = signRequestV5(auth.privKeyHex, method, path, ts, nonce, body);
  return {
    'Content-Type': 'application/json',
    'x-identity': auth.pubKeyHex,
    'x-timestamp': String(ts),
    'x-nonce': nonce,
    'x-signature': sig
  };
}

describe('/v5/backups zero-knowledge encrypted seed backup API', () => {
  const prevRequireAuth = config.requireAuth;
  const store = new InMemoryBackupStore();
  const handle = 'alice@abcpay.cash';
  const backupId = deriveBackupId(handle);
  const walletId = '02' + '11'.repeat(32);
  const scope: BackupScope = { backupId, walletId, profileId: 'default' };
  const pw1 = 'correct-horse-battery-staple-1';
  const pw2 = 'correct-horse-battery-staple-2';
  const prfSecret = new Uint8Array(32).fill(0x7a);
  const credId = 'cred_webauthn_test_0001';

  beforeEach(() => {
    config.requireAuth = true;
    store.clear();
    backupService.setStore(store);
  });

  afterEach(() => {
    config.requireAuth = prevRequireAuth;
    store.clear();
  });

  it('advertises encryptedBackups in /v5/node-info with hardened headers', async () => {
    const app = createApp();
    const res = await app.request('/cws/api/v5/node-info');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    const json = await res.json();
    expect(json.features.encryptedBackups).toBe(true);
    expect(json.limits.maxBackupEnvelopeBytes).toBe(16384);
    expect(json.limits.maxBackupWraps).toBe(16);
  });

  it('supports create, get, passkey enrollment, password rotation, CAS conflict, and deletion tombstones', async () => {
    const app = createApp();
    const auth1 = await derivePasswordBackupAuthKey(handle, pw1, { iterations: 2_000 });
    const auth2 = await derivePasswordBackupAuthKey(handle, pw2, { iterations: 2_000 });
    const prfAuth = await derivePrfBackupAuthKey(prfSecret);
    const attacker = await derivePasswordBackupAuthKey('eve@evil.test', 'attacker-passphrase-999', {
      iterations: 2_000
    });

    const plaintext = JSON.stringify({
      format: 'abcpay-seed-backup',
      version: 1,
      createdAt: '2026-12-28T00:00:00.000Z',
      seeds: [{ seedId: walletId, walletName: 'Main', mnemonic: 'abandon '.repeat(11) + 'about' }]
    });

    const { envelope: env1, dek } = await createPasswordEnvelope(
      utf8ToBytes(plaintext),
      pw1,
      scope,
      { iterations: BACKUP_MIN_PBKDF2_ITERATIONS }
    );

    const path = `/v5/backups/${backupId}`;

    // 1. Initial create (expectedRevision: 0) -> 201
    const put1Body = JSON.stringify({
      walletId,
      profileId: 'default',
      expectedRevision: 0,
      envelope: env1,
      authPubKeys: [auth1.pubKeyHex]
    });
    const put1Headers = signedV5Headers(auth1, 'PUT', path, put1Body);
    const put1Res = await app.request(`/cws/api${path}`, {
      method: 'PUT',
      headers: put1Headers,
      body: put1Body
    });
    expect(put1Res.status).toBe(201);
    expect(put1Res.headers.get('cache-control')).toBe('no-store');
    const created = await put1Res.json();
    expect(created.revision).toBe(1);
    expect(created.envelopeSha256).toMatch(/^[0-9a-f]{64}$/);

    // 2. Replay of exact same V5 nonce must fail with 401
    const replayRes = await app.request(`/cws/api${path}`, {
      method: 'PUT',
      headers: put1Headers,
      body: put1Body
    });
    expect(replayRes.status).toBe(401);

    // 3. Unauthorized caller cannot GET ciphertext (401)
    const attackerGet = await app.request(`/cws/api${path}`, {
      method: 'GET',
      headers: signedV5Headers(attacker, 'GET', path)
    });
    expect(attackerGet.status).toBe(401);

    // 4. Authorized GET returns envelope and client decrypts cleanly
    const get1Res = await app.request(`/cws/api${path}`, {
      method: 'GET',
      headers: signedV5Headers(auth1, 'GET', path)
    });
    expect(get1Res.status).toBe(200);
    const fetched1 = await get1Res.json();
    const dec1 = await decryptEnvelopeWithPassword(fetched1.envelope, pw1, {
      backupId: fetched1.backupId,
      walletId: fetched1.walletId,
      profileId: fetched1.profileId
    });
    expect(new TextDecoder().decode(dec1.plaintext)).toBe(plaintext);
    zeroBytes(dec1.plaintext, dec1.dek);

    // 5. Stale expectedRevision (0 instead of 1) -> 409 Conflict with currentRevision
    const staleBody = JSON.stringify({
      walletId,
      profileId: 'default',
      expectedRevision: 0,
      envelope: env1,
      authPubKeys: [auth1.pubKeyHex]
    });
    const staleRes = await app.request(`/cws/api${path}`, {
      method: 'PUT',
      headers: signedV5Headers(auth1, 'PUT', path, staleBody),
      body: staleBody
    });
    expect(staleRes.status).toBe(409);
    const staleJson = await staleRes.json();
    expect(staleJson.code).toBe('REVISION_CONFLICT');
    expect(staleJson.currentRevision).toBe(1);

    // 6. Add WebAuthn PRF passkey wrap + authorize prfAuth pubkey (revision 1 -> 2)
    const env2 = await addPrfWrapToEnvelope(env1, dek, credId, prfSecret, scope);
    const put2Body = JSON.stringify({
      walletId,
      profileId: 'default',
      expectedRevision: 1,
      envelope: env2,
      authPubKeys: [auth1.pubKeyHex, prfAuth.pubKeyHex]
    });
    const put2Res = await app.request(`/cws/api${path}`, {
      method: 'PUT',
      headers: signedV5Headers(auth1, 'PUT', path, put2Body),
      body: put2Body
    });
    expect(put2Res.status).toBe(200);
    expect((await put2Res.json()).revision).toBe(2);

    // 7. Passkey auth key can now GET and decrypt envelope via PRF!
    const getPrfRes = await app.request(`/cws/api${path}`, {
      method: 'GET',
      headers: signedV5Headers(prfAuth, 'GET', path)
    });
    expect(getPrfRes.status).toBe(200);
    const fetchedPrf = await getPrfRes.json();
    const decPrf = await decryptEnvelopeWithPrf(fetchedPrf.envelope, credId, prfSecret, scope);
    expect(new TextDecoder().decode(decPrf.plaintext)).toBe(plaintext);
    zeroBytes(decPrf.plaintext, decPrf.dek);

    // 8. Rotate password wrap + rotate auth key from auth1 -> auth2 (revision 2 -> 3)
    const env3 = await rotatePasswordWrapInEnvelope(env2, dek, pw2, scope, {
      iterations: BACKUP_MIN_PBKDF2_ITERATIONS
    });
    const put3Body = JSON.stringify({
      walletId,
      profileId: 'default',
      expectedRevision: 2,
      envelope: env3,
      authPubKeys: [auth2.pubKeyHex, prfAuth.pubKeyHex]
    });
    const put3Res = await app.request(`/cws/api${path}`, {
      method: 'PUT',
      headers: signedV5Headers(auth1, 'PUT', path, put3Body),
      body: put3Body
    });
    expect(put3Res.status).toBe(200);
    expect((await put3Res.json()).revision).toBe(3);

    // Old password auth key is now rejected (401)
    const oldAuthGet = await app.request(`/cws/api${path}`, {
      method: 'GET',
      headers: signedV5Headers(auth1, 'GET', path)
    });
    expect(oldAuthGet.status).toBe(401);

    // 9. Delete with wrong revision -> 409, then delete with revision 3 -> 200 tombstone
    const delWrongBody = JSON.stringify({ profileId: 'default', expectedRevision: 2 });
    const delWrongRes = await app.request(`/cws/api${path}`, {
      method: 'DELETE',
      headers: signedV5Headers(auth2, 'DELETE', path, delWrongBody),
      body: delWrongBody
    });
    expect(delWrongRes.status).toBe(409);

    const delBody = JSON.stringify({ profileId: 'default', expectedRevision: 3 });
    const delRes = await app.request(`/cws/api${path}`, {
      method: 'DELETE',
      headers: signedV5Headers(auth2, 'DELETE', path, delBody),
      body: delBody
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toMatchObject({ backupId, revision: 4, deleted: true });

    // 10. Tombstoned slot returns 410 Gone on GET, PUT, and DELETE (cannot resurrect)
    const getAfterDel = await app.request(`/cws/api${path}`, {
      method: 'GET',
      headers: signedV5Headers(auth2, 'GET', path)
    });
    expect(getAfterDel.status).toBe(410);

    const putAfterDelBody = JSON.stringify({
      walletId,
      profileId: 'default',
      expectedRevision: 4,
      envelope: env3,
      authPubKeys: [auth2.pubKeyHex]
    });
    const putAfterDel = await app.request(`/cws/api${path}`, {
      method: 'PUT',
      headers: signedV5Headers(auth2, 'PUT', path, putAfterDelBody),
      body: putAfterDelBody
    });
    expect(putAfterDel.status).toBe(410);

    zeroBytes(dek);
  });

  it('rejects oversized payloads with 413 and malformed envelopes with 400', async () => {
    const app = createApp();
    const auth = await derivePasswordBackupAuthKey(handle, pw1, { iterations: 2_000 });
    const path = `/v5/backups/${backupId}`;

    const hugeBody = JSON.stringify({ padding: 'x'.repeat(20_000) });
    const hugeRes = await app.request(`/cws/api${path}`, {
      method: 'PUT',
      headers: signedV5Headers(auth, 'PUT', path, hugeBody),
      body: hugeBody
    });
    expect(hugeRes.status).toBe(413);

    const badBody = JSON.stringify({
      walletId,
      profileId: 'default',
      expectedRevision: 0,
      envelope: { version: 1, seedNonce: 'not-valid', seedCiphertext: 'bad', wraps: [] },
      authPubKeys: [auth.pubKeyHex]
    });
    const badRes = await app.request(`/cws/api${path}`, {
      method: 'PUT',
      headers: signedV5Headers(auth, 'PUT', path, badBody),
      body: badBody
    });
    expect(badRes.status).toBe(400);
  });
});
