import { defaultWalletCoinType, isMnemonicCoin, type SupportedCoin } from '@bcpros/abcpay-models';
import {
  createCredentials,
  createCredentialsFromLotusRecovery,
  createCredentialsFromLotusSeed,
  encodeLotusRecoveryCode,
  generateLotusSeed,
  isValidMnemonic,
  looksLikeLotusRecoveryInput,
  restoreCandidatesForMnemonic,
  seedIdForCredentials,
  signDiscoverCandidateProof,
  signMessage,
  singleSigRestoreCandidatesForMnemonic,
  sortAccounts,
  type WalletCredentials
} from '@bcpros/abcpay-wallet-core';
import { api, ApiError } from './api';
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
    if (!isMnemonicCoin(info.coin)) continue;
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
  ).wallets.filter(wallet => isMnemonicCoin(wallet.coin));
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
  if (!isMnemonicCoin(opts.coin)) {
    throw new Error('Lotus v2 wallets use a Recovery Code');
  }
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

async function materializeLotusRecoveryAccount(
  creds: WalletCredentials,
  walletLabel: string,
  copayerName = walletLabel
): Promise<LocalAccount> {
  const label = walletLabel.trim() || 'Lotus';
  const memberName = copayerName.trim() || label;
  const recovered = (
    await api.recoverWallets({
      copayerIds: [creds.copayerId],
      xPubKeys: [creds.xPubKey],
      requestPubKeys: [seedIdForCredentials(creds)],
      discoverCandidates: [
        {
          coin: 'xpi',
          coinType: 10605,
          xPubKey: creds.xPubKey,
          requestPubKey: creds.requestPubKey,
          walletPubKey: creds.walletPubKey,
          name: label,
          copayerName: memberName,
          copayerSignature: signMessage(
            [memberName, creds.xPubKey, creds.requestPubKey].join('|'),
            creds.walletPrivKey
          ),
          ownershipProof: signDiscoverCandidateProof(creds)
        }
      ],
      includeEmptyPaths: true
    })
  ).wallets;
  const match = recovered.find(
    wallet => wallet.coin === 'xpi' && wallet.n === 1 && wallet.copayerId === creds.copayerId
  );
  if (!match) throw new Error('Could not import this Lotus Recovery Code');

  let accountResponse;
  try {
    accountResponse = await api.getWallet({
      walletId: match.id,
      copayerId: match.copayerId,
      requestPrivKey: creds.requestPrivKey
    });
  } catch (err) {
    const missingCopayer =
      err instanceof ApiError && (err.status === 404 || err.status === 401 || err.status === 403);
    if (!missingCopayer) throw err;
    const joined = await api.joinWallet(match.id, {
      name: memberName,
      coin: 'xpi',
      xPubKey: creds.xPubKey,
      requestPubKey: creds.requestPubKey
    });
    accountResponse = 'wallet' in joined ? joined.wallet : joined;
  }

  persistJoinRecord(match.id, [
    creds.xPubKey,
    ...(accountResponse.copayers ?? []).map(c => c.xPubKey)
  ]);
  await saveCredentials(
    match.id,
    JSON.stringify({
      walletId: match.id,
      copayerId: match.copayerId,
      coin: 'xpi',
      m: accountResponse.m,
      n: accountResponse.n,
      keys: {
        mnemonic: '',
        recoveryCode: creds.recoveryCode,
        lotusSeedHex: creds.lotusSeedHex,
        xPrivKey: creds.xPrivKey,
        xPubKey: creds.xPubKey,
        requestPrivKey: creds.requestPrivKey,
        requestPubKey: creds.requestPubKey,
        copayerId: match.copayerId,
        walletPrivKey: creds.walletPrivKey,
        walletPubKey: creds.walletPubKey,
        coinType: 10605,
        accountPath: creds.accountPath
      }
    })
  );

  return {
    ...walletFromResponse(accountResponse, match.copayerId, memberName, {
      creds,
      coinType: 10605,
      seedId: seedIdForCredentials(creds),
      walletName: label
    }),
    copayerName: memberName
  };
}

/** Import a Lotus-only wallet from a Vase Recovery Code or Recovery Shares. */
export async function importLotusRecoveryWallet(
  recoveryInput: string,
  walletLabel: string,
  copayerName = walletLabel
): Promise<LocalAccount> {
  const creds = createCredentialsFromLotusRecovery(recoveryInput);
  return materializeLotusRecoveryAccount(creds, walletLabel, copayerName);
}

/** Create a new Lotus-only wallet and return its Vase Recovery Code. */
export async function createLotusRecoveryWallet(
  walletLabel: string,
  copayerName = walletLabel
): Promise<{
  account: LocalAccount;
  recoveryCode: string;
}> {
  const seed = generateLotusSeed();
  try {
    const recoveryCode = encodeLotusRecoveryCode(seed);
    const creds = createCredentialsFromLotusSeed(seed, recoveryCode);
    const account = await materializeLotusRecoveryAccount(creds, walletLabel, copayerName);
    return { account, recoveryCode };
  } finally {
    seed.fill(0);
  }
}

export function isLotusRecoveryInput(text: string): boolean {
  return looksLikeLotusRecoveryInput(text);
}
