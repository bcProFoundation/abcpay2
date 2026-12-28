import { defaultWalletCoinType, type SupportedCoin } from '@bcpros/abcpay-models';
import {
  createCredentials,
  isValidMnemonic,
  restoreCandidatesForMnemonic,
  seedIdForCredentials,
  signDiscoverCandidateProof,
  signMessage,
  singleSigRestoreCandidatesForMnemonic,
  sortAccounts
} from '@bcpros/abcpay-wallet-core';
import { api } from './api';
import { saveCredentials } from './credentials-store';
import { persistJoinRecord } from './proposal-verify';
import { walletFromResponse, type LocalAccount } from '../context/WalletContext';

function normalizePhrase(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, ' ');
}

async function materializeRecoveredAccounts(
  phrase: string,
  walletLabel: string,
  recovered: Array<{ id: string; copayerId: string; coin: SupportedCoin; coinType?: number; n: number }>
): Promise<LocalAccount[]> {
  const candidates = restoreCandidatesForMnemonic(phrase);
  const byCopayer = new Map(candidates.map(c => [c.copayerId, c]));
  const byXpub = new Map(candidates.map(c => [c.xPubKey, c]));
  const accounts: LocalAccount[] = [];

  for (const info of recovered) {
    const isMultisig = info.n > 1;
    const creds =
      byCopayer.get(info.copayerId) ??
      createCredentials({
        coin: info.coin,
        mnemonic: phrase,
        isMultisig,
        usePurpose48: isMultisig,
        coinType: info.coinType
      });

    let accountResponse;
    try {
      accountResponse = await api.getWallet({
        walletId: info.id,
        copayerId: info.copayerId,
        requestPrivKey: creds.requestPrivKey
      });
    } catch {
      const joined = await api.joinWallet(info.id, {
        name: walletLabel,
        coin: info.coin,
        xPubKey: creds.xPubKey,
        requestPubKey: creds.requestPubKey
      });
      accountResponse = 'wallet' in joined ? joined.wallet : joined;
    }

    const matchedCopayer = accountResponse.copayers?.find(c => c.id === info.copayerId);
    const effectiveCreds = (matchedCopayer && byXpub.get(matchedCopayer.xPubKey)) || creds;

    persistJoinRecord(info.id, [
      effectiveCreds.xPubKey,
      ...(accountResponse.copayers ?? []).map(c => c.xPubKey)
    ]);
    await saveCredentials(
      info.id,
      JSON.stringify({
        walletId: info.id,
        copayerId: info.copayerId,
        coin: info.coin,
        m: accountResponse.m,
        n: accountResponse.n,
        keys: {
          mnemonic: effectiveCreds.mnemonic,
          xPrivKey: effectiveCreds.xPrivKey,
          xPubKey: effectiveCreds.xPubKey,
          requestPrivKey: effectiveCreds.requestPrivKey,
          requestPubKey: effectiveCreds.requestPubKey,
          copayerId: info.copayerId,
          walletPrivKey: effectiveCreds.walletPrivKey,
          walletPubKey: effectiveCreds.walletPubKey,
          coinType: effectiveCreds.coinType ?? info.coinType,
          accountPath: effectiveCreds.accountPath
        }
      })
    );
    accounts.push(
      walletFromResponse(accountResponse, info.copayerId, walletLabel, {
        creds: effectiveCreds,
        coinType: effectiveCreds.coinType ?? info.coinType,
        seedId: seedIdForCredentials(effectiveCreds),
        walletName: walletLabel
      })
    );
  }

  return sortAccounts(accounts);
}

function discoverCandidatesFor(phrase: string, label: string) {
  return singleSigRestoreCandidatesForMnemonic(phrase).map(c => ({
    coin: c.coin,
    coinType: c.coinType!,
    xPubKey: c.xPubKey,
    requestPubKey: c.requestPubKey,
    walletPubKey: c.walletPubKey,
    name: label,
    copayerName: label,
    copayerSignature: signMessage([label, c.xPubKey, c.requestPubKey].join('|'), c.walletPrivKey),
    ownershipProof: signDiscoverCandidateProof(c)
  }));
}

/** Import every recoverable Account under a seed, including missing supported single-sig paths. */
export async function importSeedAccounts(
  rawPhrase: string,
  walletLabel: string,
  includeEmptyPaths = true
): Promise<LocalAccount[]> {
  const phrase = normalizePhrase(rawPhrase);
  if (!isValidMnemonic(phrase)) throw new Error('Invalid recovery phrase');
  const label = walletLabel.trim() || 'Imported';
  const candidates = restoreCandidatesForMnemonic(phrase);
  const recovered = (
    await api.recoverWallets({
      copayerIds: candidates.map(c => c.copayerId),
      xPubKeys: candidates.map(c => c.xPubKey),
      requestPubKeys: [seedIdForCredentials(candidates[0]!)],
      discoverCandidates: discoverCandidatesFor(phrase, label),
      includeEmptyPaths
    })
  ).wallets;
  if (recovered.length === 0) {
    throw new Error('No Accounts found for this seed');
  }
  return materializeRecoveredAccounts(phrase, label, recovered);
}

/** Create or recover the default single-sig Account for one supported coin under an existing seed. */
export async function enableCoinForSeed(opts: {
  mnemonic: string;
  coin: SupportedCoin;
  walletName: string;
  copayerName?: string;
}): Promise<LocalAccount> {
  const phrase = normalizePhrase(opts.mnemonic);
  if (!isValidMnemonic(phrase)) throw new Error('Invalid recovery phrase');
  const label = opts.walletName.trim() || 'Wallet';
  const coinType = defaultWalletCoinType(opts.coin, false);
  const creds = createCredentials({
    coin: opts.coin,
    mnemonic: phrase,
    isMultisig: false,
    coinType
  });
  const candidate = discoverCandidatesFor(phrase, label).find(
    c => c.coin === opts.coin && c.coinType === coinType
  );
  if (!candidate) throw new Error(`Unsupported coin ${opts.coin}`);

  const recovered = (
    await api.recoverWallets({
      copayerIds: [creds.copayerId],
      xPubKeys: [creds.xPubKey],
      requestPubKeys: [seedIdForCredentials(creds)],
      discoverCandidates: [candidate],
      includeEmptyPaths: true
    })
  ).wallets;

  const match = recovered.find(
    w => w.coin === opts.coin && (w.coinType ?? coinType) === coinType && w.n === 1
  );
  if (!match) throw new Error(`Could not enable ${opts.coin.toUpperCase()} for this seed`);

  const [account] = await materializeRecoveredAccounts(phrase, opts.copayerName?.trim() || label, [
    match
  ]);
  if (!account) throw new Error(`Could not enable ${opts.coin.toUpperCase()} for this seed`);
  return { ...account, walletName: label };
}
