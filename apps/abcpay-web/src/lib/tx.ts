import type { TxProposal } from '@bcpros/abcpay-models';
import {
  assembleTxHex,
  mergeCopayerSignatures,
  createLotusPaymentCodeSend,
  createXecPaymentCodeSend,
  isLotusPaymentCode,
  isXecPaymentCode,
  isXecPaymentCodePath,
  recoverXecPaymentCodeSecret,
  signLotusPayment,
  signTxInputs,
  unsignedTxFromProposal,
  type UnsignedInput,
  type UnsignedTx
} from '@bcpros/abcpay-wallet-core';
import type { StoredCredentials } from '../context/WalletContext';
import { api, type AuthContext } from './api';
import {
  rememberProposalChangeAddress,
  verifyProposalBeforeSign,
  type SendIntent
} from './proposal-verify';

export function proposalToUnsignedTx(proposal: TxProposal) {
  return unsignedTxFromProposal({
    coin: proposal.coin,
    inputs: (proposal.inputs ?? []) as UnsignedInput[],
    outputs: proposal.outputs,
    amount: proposal.amount,
    fee: proposal.fee,
    changeAddress: proposal.changeAddress,
    lotusPaymentCode: proposal.lotusPaymentCode,
    xecPaymentCode: proposal.xecPaymentCode
  });
}

export async function broadcastProposal(
  proposal: TxProposal,
  auth: AuthContext,
  copayers: Array<{ copayerId?: string; id?: string; xPubKey: string }>,
  unsignedOverride?: UnsignedTx
): Promise<TxProposal> {
  const unsigned = unsignedOverride ?? proposalToUnsignedTx(proposal);
  const merged = mergeCopayerSignatures({
    tx: unsigned,
    copayers: copayers.map(c => ({ copayerId: c.copayerId ?? c.id ?? '', xPubKey: c.xPubKey })),
    signatures: proposal.signatures ?? {}
  });
  const raw = assembleTxHex(unsigned, merged);
  return api.broadcastTxProposal(auth, proposal.id, raw);
}

export async function signAndMaybeBroadcast(
  proposal: TxProposal,
  creds: StoredCredentials,
  auth: AuthContext,
  copayers: Array<{ copayerId?: string; id?: string; xPubKey: string }>,
  intent: SendIntent
): Promise<TxProposal> {
  const wallet = await api.getWallet(auth);
  const verified = await verifyProposalBeforeSign({ proposal, intent, auth, wallet });
  if (proposal.coin === 'xpi') {
    const signedLotus = signLotusPayment(
      verified.verifiedTx,
      creds.xPrivKey,
      proposal.network as 'livenet' | 'testnet',
      creds.lotusSeedHex
    );
    const signed = await api.signTxProposal(auth, proposal.id, [signedLotus.raw]);
    rememberProposalChangeAddress(auth.walletId, proposal);
    if (signed.status !== 'accepted') return signed;
    return api.broadcastTxProposal(auth, signed.id, signedLotus.raw);
  }

  const signatures = signTxInputs(verified.verifiedTx, creds.xPrivKey, input => {
    if (!isXecPaymentCodePath(input.path)) return undefined;
    if (!input.ephemeralPublicKey) throw new Error('Payment-code input is missing its notification key');
    return recoverXecPaymentCodeSecret({
      mnemonic: creds.mnemonic,
      accountPath: creds.accountPath,
      ephemeralPublicKey: input.ephemeralPublicKey,
      network: proposal.network as 'livenet' | 'testnet'
    }).secret;
  });
  const signed = await api.signTxProposal(auth, proposal.id, signatures);
  rememberProposalChangeAddress(auth.walletId, proposal);

  if (signed.status !== 'accepted') return signed;
  return broadcastProposal(signed, auth, copayers, verified.verifiedTx);
}

export async function createAndSendPayment(opts: {
  auth: AuthContext;
  creds: StoredCredentials;
  toAddress: string;
  satoshis: number;
  message?: string;
  sendMax?: boolean;
  feePerKb?: number;
}): Promise<{ proposal: TxProposal; txid?: string }> {
  const wallet = await api.getWallet(opts.auth);
  const network = (wallet.network as 'livenet' | 'testnet') ?? 'livenet';
  const lotusPaymentCodeSend =
    wallet.coin === 'xpi' && isLotusPaymentCode(opts.toAddress, network)
      ? createLotusPaymentCodeSend(opts.toAddress, BigInt(Math.max(opts.satoshis, 1)), network)
      : undefined;
  const xecPaymentCodeSend =
    wallet.coin === 'xec' && isXecPaymentCode(opts.toAddress, network)
      ? createXecPaymentCodeSend(opts.toAddress, network)
      : undefined;
  const destination =
    lotusPaymentCodeSend?.destinationAddress ?? xecPaymentCodeSend?.destinationAddress ?? opts.toAddress;
  const created = await api.createTxProposal(opts.auth, {
    proposals: [
      {
        outputs: [
          {
            toAddress: destination,
            amount: opts.sendMax ? 0 : opts.satoshis,
            message: opts.message
          }
        ],
        sendMax: opts.sendMax,
        feePerKb: opts.feePerKb,
        lotusPaymentCode: lotusPaymentCodeSend
          ? {
              paymentCode: lotusPaymentCodeSend.paymentCode,
              ephemeralPublicKey: lotusPaymentCodeSend.ephemeralPublicKey,
              destinationAddress: lotusPaymentCodeSend.destinationAddress,
              notificationBranches: lotusPaymentCodeSend.notificationBranches
            }
          : undefined,
        xecPaymentCode: xecPaymentCodeSend
          ? {
              paymentCode: xecPaymentCodeSend.paymentCode,
              ephemeralPublicKey: xecPaymentCodeSend.ephemeralPublicKey,
              destinationAddress: xecPaymentCodeSend.destinationAddress,
              notificationScriptHex: xecPaymentCodeSend.notificationScriptHex
            }
          : undefined
      }
    ]
  });
  const intent: SendIntent = {
    toAddress: destination,
    amountSat: opts.sendMax ? undefined : opts.satoshis,
    sendMax: opts.sendMax,
    feePerKb: opts.feePerKb,
    lotusPaymentCode: lotusPaymentCodeSend
      ? {
          paymentCode: lotusPaymentCodeSend.paymentCode,
          destinationAddress: lotusPaymentCodeSend.destinationAddress,
          ephemeralPublicKey: lotusPaymentCodeSend.ephemeralPublicKey,
          ephemeralSecretHex: lotusPaymentCodeSend.ephemeralSecretHex,
          notificationBranches: lotusPaymentCodeSend.notificationBranches
        }
      : undefined,
    xecPaymentCode: xecPaymentCodeSend
      ? {
          paymentCode: xecPaymentCodeSend.paymentCode,
          destinationAddress: xecPaymentCodeSend.destinationAddress,
          ephemeralPublicKey: xecPaymentCodeSend.ephemeralPublicKey,
          ephemeralSecretHex: xecPaymentCodeSend.ephemeralSecretHex,
          notificationScriptHex: xecPaymentCodeSend.notificationScriptHex
        }
      : undefined
  };
  const proposal = await signAndMaybeBroadcast(
    created,
    opts.creds,
    opts.auth,
    wallet.copayers,
    intent
  );
  return { proposal, txid: proposal.txid };
}

/** Sends `atoms` of a token to a single recipient. XEC dust and fees come from the wallet. */
export async function createAndSendToken(opts: {
  auth: AuthContext;
  creds: StoredCredentials;
  tokenId: string;
  toAddress: string;
  atoms: string;
  message?: string;
  protocol?: 'SLP' | 'ALP';
  tokenType?: number;
}): Promise<{ proposal: TxProposal; txid?: string }> {
  if (opts.protocol === undefined || opts.tokenType === undefined) {
    throw new Error('Token protocol and tokenType are required from client metadata');
  }
  const wallet = await api.getWallet(opts.auth);
  const created = await api.createTxProposal(opts.auth, {
    proposals: [
      {
        tokenId: opts.tokenId,
        outputs: [
          {
            toAddress: opts.toAddress,
            amount: 546,
            atoms: opts.atoms,
            message: opts.message
          }
        ]
      }
    ]
  });
  const intent: SendIntent = {
    toAddress: opts.toAddress,
    tokenId: opts.tokenId.toLowerCase(),
    protocol: opts.protocol,
    tokenType: opts.tokenType,
    atoms: opts.atoms
  };
  const proposal = await signAndMaybeBroadcast(
    created,
    opts.creds,
    opts.auth,
    wallet.copayers,
    intent
  );
  return { proposal, txid: proposal.txid };
}
