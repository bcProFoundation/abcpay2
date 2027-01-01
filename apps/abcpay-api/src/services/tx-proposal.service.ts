import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { CreateTxProposalRequest, ProposalInput, SupportedCoin } from '@bcpros/abcpay-models';
import {
  broadcastTx,
  bytesToHex,
  chainFromCoin,
  computeMaxSend,
  defaultFeePerKb,
  deriveWalletAddress,
  dustThreshold,
  estimateTxSize,
  getLotusFeeQuote,
  priceLotusPayment,
  type LotusFeeQuote,
  type UnsignedTx,
  getTokenMetadata,
  minRelayFeePerKb,
  planTokenSend,
  relativePath,
  selectUtxos,
  decodeLotusWalletAddress,
  isLotusPaymentCode,
  isLotusPaymentCodePath,
  lotusPaymentCodeNotificationMarker,
  isXecPaymentCode,
  isXecPaymentCodePath,
  parseXecPaymentCodeNotification,
  validateAddress,
  xecPaymentCodeNotificationOutputSize,
  xecPaymentCodePublicKeyMatchesAddress,
  xecPaymentCodeScriptPubKey
} from '@bcpros/abcpay-wallet-core';
import { db } from '../db';
import { addresses, copayers, txProposals, wallets } from '../db/schema';
import { config } from '../config';
import { walletService } from './wallet.service';
import { notificationService } from './notification.service';

function generateId(): string {
  return randomBytes(16).toString('hex');
}

export const COPAYER_NOT_IN_WALLET = 'Copayer is not a member of this wallet';

function lotusFeeTx(opts: {
  inputs: ProposalInput[];
  outputs: Array<{ toAddress: string; amount: number }>;
  changeAddress?: string;
  paymentCode?: { notificationBranches: [string, string, string] };
}): UnsignedTx {
  const outputs: UnsignedTx['outputs'] = opts.outputs.map(output => ({
    address: output.toAddress,
    satoshis: output.amount
  }));
  if (opts.paymentCode) {
    outputs.push({
      address: '',
      satoshis: 0,
      lotusBurnBranches: opts.paymentCode.notificationBranches
    });
  }
  if (opts.changeAddress) {
    outputs.push({ address: opts.changeAddress, satoshis: 1 });
  }
  return {
    coin: 'xpi',
    inputs: opts.inputs.map(input => ({
      txid: input.txid,
      vout: input.vout,
      satoshis: input.satoshis,
      address: input.address,
      path: input.path,
      publicKeys: input.publicKeys,
      redeemScript: input.redeemScript,
      scriptPubKey: input.scriptPubKey,
      ephemeralPublicKey: input.ephemeralPublicKey
    })),
    outputs
  };
}

function settleLotusFee(opts: {
  inputs: ProposalInput[];
  outputs: Array<{ toAddress: string; amount: number }>;
  amount: number;
  quote: LotusFeeQuote;
  network: 'livenet' | 'testnet';
  paymentCode?: { notificationBranches: [string, string, string] };
  changeStandIn: string;
}): { fee: number; keepChange: boolean } | null {
  const totalIn = opts.inputs.reduce((sum, input) => sum + input.satoshis, 0);
  const feeWithChange = priceLotusPayment(
    lotusFeeTx({ ...opts, changeAddress: opts.changeStandIn }),
    opts.quote,
    opts.network
  );
  if (totalIn - opts.amount - feeWithChange >= opts.quote.dustLimitAtoms) {
    return { fee: feeWithChange, keepChange: true };
  }
  const feeWithoutChange = priceLotusPayment(lotusFeeTx(opts), opts.quote, opts.network);
  if (totalIn - opts.amount >= feeWithoutChange) {
    return { fee: totalIn - opts.amount, keepChange: false };
  }
  return null;
}

export class TxProposalService {
  private async assertCopayerInWallet(copayerId: string, walletId: string) {
    const members = await db
      .select({ copayerId: copayers.copayerId })
      .from(copayers)
      .where(eq(copayers.walletId, walletId));
    if (!members.some(m => m.copayerId === copayerId)) {
      throw new Error(COPAYER_NOT_IN_WALLET);
    }
  }

  private async deriveProposalInputs(
    wallet: typeof wallets.$inferSelect,
    walletCopayers: (typeof copayers.$inferSelect)[],
    utxos: Array<{ txid: string; vout: number; satoshis: number; address: string; path?: string }>
  ): Promise<ProposalInput[]> {
    const addrRows = await db.select().from(addresses).where(eq(addresses.walletId, wallet.walletId));
    return utxos.map(utxo => {
      const row = addrRows.find(a => a.address === utxo.address);
      if (wallet.coin === 'xec' && isXecPaymentCodePath(row?.path ?? utxo.path)) {
        const publicKey = (row?.publicKeys as string[] | undefined)?.[0];
        if (!publicKey || !xecPaymentCodePublicKeyMatchesAddress(publicKey, utxo.address, wallet.network as 'livenet' | 'testnet')) {
          throw new Error('Payment-code destination is missing its public key');
        }
        return {
          txid: utxo.txid,
          vout: utxo.vout,
          satoshis: utxo.satoshis,
          address: utxo.address,
          path: row?.path ?? utxo.path ?? '',
          publicKeys: [publicKey],
          scriptPubKey: xecPaymentCodeScriptPubKey(utxo.address),
          ephemeralPublicKey: row?.ephemeralPublicKey ?? undefined
        };
      }
      if (wallet.coin === 'xpi' && isLotusPaymentCodePath(row?.path ?? utxo.path)) {
        const decoded = decodeLotusWalletAddress(
          utxo.address,
          wallet.network as 'livenet' | 'testnet'
        );
        return {
          txid: utxo.txid,
          vout: utxo.vout,
          satoshis: utxo.satoshis,
          address: decoded.address,
          path: row?.path ?? utxo.path ?? '',
          publicKeys: [],
          scriptPubKey: decoded.rootHex,
          ephemeralPublicKey: row?.ephemeralPublicKey ?? undefined
        };
      }
      const derived = deriveWalletAddress({
        coin: wallet.coin as SupportedCoin,
        network: wallet.network as 'livenet' | 'testnet',
        xPubKeys: walletCopayers.map(c => c.xPubKey),
        m: wallet.m,
        n: wallet.n,
        path: row?.path ?? utxo.path ?? relativePath(false, 0)
      });
      return {
        txid: utxo.txid,
        vout: utxo.vout,
        satoshis: utxo.satoshis,
        address: derived.address,
        path: derived.path,
        publicKeys: derived.publicKeys,
        redeemScript: derived.redeemScript,
        scriptPubKey: derived.scriptPubKey
      };
    });
  }

  private async planTokenProposal(
    wallet: typeof wallets.$inferSelect,
    walletCopayers: (typeof copayers.$inferSelect)[],
    proposal: CreateTxProposalRequest['proposals'][number],
    feePerKb: number
  ) {
    if (proposal.sendMax) throw new Error('sendMax is not supported for token sends');
    if (proposal.outputs.length !== 1) throw new Error('Token sends support exactly one recipient');

    const coin = wallet.coin as SupportedCoin;
    const tokenId = proposal.tokenId!.toLowerCase();
    const recipient = proposal.outputs[0];
    const atoms = BigInt(recipient.atoms ?? '0');
    if (atoms <= 0n) throw new Error('Token amount must be greater than zero');
    if (!validateAddress(coin, recipient.toAddress)) {
      throw new Error(`Invalid output address: ${recipient.toAddress}`);
    }

    const metadata = await getTokenMetadata(chainFromCoin(coin), tokenId, config.chronik);
    if (!metadata.protocol) throw new Error(`Token ${tokenId} is not indexed by Chronik`);
    const tokenType = metadata.tokenType ?? (metadata.protocol === 'SLP' ? 1 : 0);

    const dust = dustThreshold(coin);
    const utxos = await walletService.getUtxos(wallet.walletId);
    const plan = planTokenSend({
      coin,
      protocol: metadata.protocol,
      tokenId,
      tokenType,
      utxos,
      atoms,
      feePerKb,
      m: wallet.m,
      n: wallet.n,
      dustSats: dust
    });

    const inputs = await this.deriveProposalInputs(wallet, walletCopayers, plan.inputs);
    const change = await walletService.createAddress(wallet.walletId, true);
    const changeAddress = { address: change.address, path: change.path };

    const outputs: Array<CreateTxProposalRequest['proposals'][number]['outputs'][number] & {
      scriptHex?: string;
      tokenId?: string;
    }> = [
      { toAddress: '', amount: 0, scriptHex: bytesToHex(plan.opReturnScript) },
      {
        toAddress: recipient.toAddress,
        amount: Math.max(recipient.amount ?? dust, dust),
        atoms: atoms.toString(),
        tokenId
      }
    ];
    if (plan.changeAtoms > 0n) {
      outputs.push({ toAddress: change.address, amount: dust, atoms: plan.changeAtoms.toString(), tokenId });
    }
    if (plan.xecChange > 0) {
      outputs.push({ toAddress: change.address, amount: plan.xecChange });
    }

    return {
      inputs,
      changeAddress,
      outputs,
      amount: outputs.reduce((sum, output) => sum + output.amount, 0),
      fee: plan.fee,
      tokenColumns: { tokenId, protocol: metadata.protocol as string, tokenType }
    };
  }

  async createProposal(walletId: string, copayerId: string, req: CreateTxProposalRequest) {
    const [wallet] = await db.select().from(wallets).where(eq(wallets.walletId, walletId)).limit(1);
    if (!wallet) throw new Error('Wallet not found');
    if (wallet.status !== 'complete') throw new Error('Wallet is not complete');
    await this.assertCopayerInWallet(copayerId, walletId);

    const proposal = req.proposals[0];
    if (!proposal) throw new Error('No proposal provided');

    const paymentCode = proposal.lotusPaymentCode;
    const xecPaymentCode = proposal.xecPaymentCode;
    if (paymentCode && xecPaymentCode) {
      throw new Error('A proposal cannot carry both Lotus and XEC payment codes');
    }
    if (xecPaymentCode) {
      if (wallet.coin !== 'xec') throw new Error('XEC payment codes are only valid for XEC');
      if (wallet.n !== 1) throw new Error('XEC payment codes require a single-signature wallet');
      if (proposal.tokenId) throw new Error('XEC token payments require a direct address');
      const network = wallet.network as 'livenet' | 'testnet';
      if (!isXecPaymentCode(xecPaymentCode.paymentCode, network)) {
        throw new Error('Invalid XEC payment code');
      }
      if (!validateAddress('xec', xecPaymentCode.destinationAddress)) {
        throw new Error('Payment-code destination must be an XEC address');
      }
      if (proposal.outputs.length !== 1 || proposal.outputs[0]?.toAddress !== xecPaymentCode.destinationAddress) {
        throw new Error('Payment-code proposal must pay the derived destination');
      }
      const parsed = parseXecPaymentCodeNotification(xecPaymentCode.notificationScriptHex);
      if (!parsed || parsed.ephemeralPublicKey !== xecPaymentCode.ephemeralPublicKey.toLowerCase()) {
        throw new Error('Payment-code notification is invalid');
      }
    }
    if (paymentCode) {
      if (wallet.coin !== 'xpi') throw new Error('Payment codes are only valid for Lotus');
      if (proposal.tokenId) throw new Error('Lotus token payments require a direct address');
      if (!isLotusPaymentCode(paymentCode.paymentCode, wallet.network as 'livenet' | 'testnet')) {
        throw new Error('Invalid Lotus payment code');
      }
      const destination = decodeLotusWalletAddress(
        paymentCode.destinationAddress,
        wallet.network as 'livenet' | 'testnet'
      );
      if (destination.type !== 1) throw new Error('Payment-code destination must be a type-1 address');
      if (proposal.outputs.length !== 1 || proposal.outputs[0]?.toAddress !== destination.address) {
        throw new Error('Payment-code proposal must pay the derived destination');
      }
      const marker = lotusPaymentCodeNotificationMarker(wallet.network as 'livenet' | 'testnet');
      const branches = paymentCode.notificationBranches.map(branch => branch.toLowerCase());
      if (
        branches.length !== 3 ||
        branches[0] !== marker ||
        branches[1] !== paymentCode.ephemeralPublicKey.toLowerCase() ||
        !branches.every(branch => /^[0-9a-f]{64}$/.test(branch))
      ) {
        throw new Error('Payment-code notification is invalid');
      }
    }

    for (const output of proposal.outputs) {
      if (!validateAddress(wallet.coin as SupportedCoin, output.toAddress)) {
        throw new Error(`Invalid output address: ${output.toAddress}`);
      }
    }

    let amount = proposal.outputs.reduce((sum, o) => sum + o.amount, 0);
    const coin = wallet.coin as SupportedCoin;
    const feePerKb = Math.max(
      minRelayFeePerKb(coin),
      proposal.feePerKb ?? defaultFeePerKb(coin)
    );
    if (coin === 'xpi' && proposal.tokenId) {
      throw new Error('Lotus token sends are not supported yet');
    }
    const walletCopayers = await db.select().from(copayers).where(eq(copayers.walletId, walletId));

    if (proposal.tokenId) {
      return this.createTokenProposal(wallet, walletCopayers, copayerId, proposal, feePerKb);
    }

    let inputs = proposal.inputs as ProposalInput[] | undefined;
    let changeAddress = proposal.changeAddress;
    let fee = 0;

    if (proposal.sendMax) {
      if (proposal.outputs.length !== 1) {
        throw new Error('sendMax requires exactly one output');
      }
      const utxos = await walletService.getUtxos(walletId);
      const max = computeMaxSend({
        coin: wallet.coin as SupportedCoin,
        utxos,
        feePerKb,
        m: wallet.m,
        n: wallet.n,
        outputCount: paymentCode || xecPaymentCode ? 2 : 1,
        extraBytes: xecPaymentCode ? xecPaymentCodeNotificationOutputSize() - 34 : 0
      });
      fee = max.fee;
      amount = max.amount;
      proposal.outputs[0].amount = max.amount;
      inputs = await this.deriveProposalInputs(wallet, walletCopayers, max.inputs);
      changeAddress = undefined;
      if (coin === 'xpi' && inputs.length > 0) {
        const quote = await getLotusFeeQuote(config.chronik.xpiUrls);
        const network = wallet.network as 'livenet' | 'testnet';
        const totalIn = inputs.reduce((sum, i) => sum + i.satoshis, 0);
        fee = priceLotusPayment(
          lotusFeeTx({
            inputs,
            outputs: proposal.outputs,
            paymentCode: paymentCode ?? undefined
          }),
          quote,
          network
        );
        amount = totalIn - fee;
        if (amount < quote.dustLimitAtoms) {
          const used = new Set(inputs.map(input => `${input.txid}:${input.vout}`));
          const rest = utxos
            .filter(utxo => !utxo.token && !used.has(`${utxo.txid}:${utxo.vout}`))
            .sort((a, b) => b.satoshis - a.satoshis);
          for (const utxo of rest) {
            inputs = await this.deriveProposalInputs(wallet, walletCopayers, [
              ...inputs.map(input => ({
                txid: input.txid,
                vout: input.vout,
                satoshis: input.satoshis,
                address: input.address,
                path: input.path
              })),
              utxo
            ]);
            const nextTotal = inputs.reduce((sum, input) => sum + input.satoshis, 0);
            fee = priceLotusPayment(
              lotusFeeTx({
                inputs,
                outputs: proposal.outputs,
                paymentCode: paymentCode ?? undefined
              }),
              quote,
              network
            );
            amount = nextTotal - fee;
            if (amount >= quote.dustLimitAtoms) break;
          }
        }
        if (amount < quote.dustLimitAtoms) throw new Error('Insufficient funds');
        proposal.outputs[0].amount = amount;
      }
    } else if (!inputs || inputs.length === 0) {
      const utxos = await walletService.getUtxos(walletId);
      const selected = selectUtxos({
        coin: wallet.coin as SupportedCoin,
        utxos,
        amount,
        feePerKb,
        m: wallet.m,
        n: wallet.n,
        outputCount: proposal.outputs.length + 1 + (paymentCode || xecPaymentCode ? 1 : 0),
        extraBytes: xecPaymentCode ? xecPaymentCodeNotificationOutputSize() - 34 : 0
      });
      fee = selected.fee;
      inputs = await this.deriveProposalInputs(wallet, walletCopayers, selected.inputs);
      if (coin === 'xpi') {
        const quote = await getLotusFeeQuote(config.chronik.xpiUrls);
        const network = wallet.network as 'livenet' | 'testnet';
        const settled = settleLotusFee({
          inputs,
          outputs: proposal.outputs,
          amount,
          quote,
          network,
          paymentCode: paymentCode ?? undefined,
          changeStandIn: inputs[0]!.address
        });
        let priced = settled;
        if (!priced) {
          const used = new Set(inputs.map(input => `${input.txid}:${input.vout}`));
          const rest = utxos
            .filter(utxo => !utxo.token && !used.has(`${utxo.txid}:${utxo.vout}`))
            .sort((a, b) => b.satoshis - a.satoshis);
          for (const utxo of rest) {
            inputs = await this.deriveProposalInputs(wallet, walletCopayers, [
              ...inputs.map(input => ({
                txid: input.txid,
                vout: input.vout,
                satoshis: input.satoshis,
                address: input.address,
                path: input.path
              })),
              utxo
            ]);
            priced = settleLotusFee({
              inputs,
              outputs: proposal.outputs,
              amount,
              quote,
              network,
              paymentCode: paymentCode ?? undefined,
              changeStandIn: inputs[0]!.address
            });
            if (priced) break;
          }
        }
        if (!priced) throw new Error('Insufficient funds');
        fee = priced.fee;
        if (!priced.keepChange) {
          changeAddress = undefined;
        } else if (!changeAddress) {
          const created = await walletService.createAddress(walletId, true);
          changeAddress = { address: created.address, path: created.path };
        }
      } else if (selected.change > 0) {
        const change = await walletService.createAddress(walletId, true);
        changeAddress = { address: change.address, path: change.path };
      }
    } else {
      const addrRows = await db.select().from(addresses).where(eq(addresses.walletId, walletId));
      inputs = inputs.map(input => {
        const row = addrRows.find(a => a.address === input.address);
        if (
          (wallet.coin === 'xec' && isXecPaymentCodePath(row?.path ?? input.path)) ||
          (wallet.coin === 'xpi' && isLotusPaymentCodePath(row?.path ?? input.path))
        ) {
          return input;
        }
        const derived = deriveWalletAddress({
          coin: wallet.coin as SupportedCoin,
          network: wallet.network as 'livenet' | 'testnet',
          xPubKeys: walletCopayers.map(c => c.xPubKey),
          m: wallet.m,
          n: wallet.n,
          path: row?.path ?? input.path
        });
        return {
          ...input,
          path: derived.path,
          publicKeys: derived.publicKeys,
          redeemScript: derived.redeemScript,
          scriptPubKey: derived.scriptPubKey
        };
      });
      const totalIn = inputs.reduce((sum, i) => sum + i.satoshis, 0);
      if (coin === 'xpi') {
        const quote = await getLotusFeeQuote(config.chronik.xpiUrls);
        const settled = settleLotusFee({
          inputs,
          outputs: proposal.outputs,
          amount,
          quote,
          network: wallet.network as 'livenet' | 'testnet',
          paymentCode: paymentCode ?? undefined,
          changeStandIn: inputs[0]!.address
        });
        if (!settled) throw new Error('Insufficient funds');
        fee = settled.fee;
        if (!settled.keepChange) changeAddress = undefined;
      } else {
        const size =
          estimateTxSize(
            inputs.length,
            proposal.outputs.length + 1 + (xecPaymentCode ? 1 : 0),
            wallet.n,
            wallet.m
          ) + (xecPaymentCode ? xecPaymentCodeNotificationOutputSize() - 34 : 0);
        fee = Math.max(1, Math.ceil((size * feePerKb) / 1000));
      }
      const dust = dustThreshold(wallet.coin as SupportedCoin);
      const change = totalIn - amount - fee;
      if (change < 0) throw new Error('Insufficient funds');
      if (coin !== 'xpi' && change < dust) {
        // The omitted change becomes part of the fee, so report the actual fee.
        fee = totalIn - amount;
        changeAddress = undefined;
      } else if (!changeAddress) {
        const alternate = await walletService.createAddress(walletId, true);
        changeAddress = { address: alternate.address, path: alternate.path };
      }
    }

    const proposalId = generateId();
    const [created] = await db
      .insert(txProposals)
      .values({
        proposalId,
        walletId,
        creatorId: copayerId,
        coin: wallet.coin,
        chain: wallet.chain,
        network: wallet.network,
        outputs: proposal.outputs,
        amount,
        fee,
        feePerKb,
        message: proposal.message,
        changeAddress,
        lotusPaymentCode: paymentCode ?? null,
        xecPaymentCode: xecPaymentCode ?? null,
        inputs,
        status: 'pending',
        signatures: {},
        actions: []
      })
      .returning();

    notificationService.publish({
      type: 'proposal.created',
      walletId,
      proposalId,
      status: 'pending',
      copayerId
    });

    return this.toResponse(created, wallet.m);
  }

  private async createTokenProposal(
    wallet: typeof wallets.$inferSelect,
    walletCopayers: (typeof copayers.$inferSelect)[],
    copayerId: string,
    proposal: CreateTxProposalRequest['proposals'][number],
    feePerKb: number
  ) {
    const planned = await this.planTokenProposal(wallet, walletCopayers, proposal, feePerKb);
    const proposalId = generateId();

    const [created] = await db
      .insert(txProposals)
      .values({
        proposalId,
        walletId: wallet.walletId,
        creatorId: copayerId,
        coin: wallet.coin,
        chain: wallet.chain,
        network: wallet.network,
        outputs: planned.outputs,
        amount: planned.amount,
        fee: planned.fee,
        feePerKb,
        message: proposal.message,
        changeAddress: planned.changeAddress,
        inputs: planned.inputs,
        status: 'pending',
        signatures: {},
        actions: [],
        tokenId: planned.tokenColumns.tokenId,
        protocol: planned.tokenColumns.protocol,
        tokenType: planned.tokenColumns.tokenType
      })
      .returning();

    notificationService.publish({
      type: 'proposal.created',
      walletId: wallet.walletId,
      proposalId,
      status: 'pending',
      copayerId
    });

    return this.toResponse(created, wallet.m);
  }

  async getProposals(walletId: string) {
    const rows = await db.select().from(txProposals).where(eq(txProposals.walletId, walletId));
    const [wallet] = await db.select().from(wallets).where(eq(wallets.walletId, walletId)).limit(1);
    return rows.map(r => this.toResponse(r, wallet?.m ?? 1));
  }

  async getProposal(proposalId: string) {
    const [proposal] = await db.select().from(txProposals).where(eq(txProposals.proposalId, proposalId)).limit(1);
    if (!proposal) return null;
    const [wallet] = await db.select().from(wallets).where(eq(wallets.walletId, proposal.walletId)).limit(1);
    return this.toResponse(proposal, wallet?.m ?? 1);
  }

  async signProposal(proposalId: string, copayerId: string, signatures: string[]) {
    const [proposal] = await db.select().from(txProposals).where(eq(txProposals.proposalId, proposalId)).limit(1);
    if (!proposal) throw new Error('Proposal not found');
    await this.assertCopayerInWallet(copayerId, proposal.walletId);
    if (proposal.status === 'rejected' || proposal.status === 'broadcasted') {
      throw new Error('Proposal can no longer be signed');
    }

    const [copayer] = await db.select().from(copayers).where(eq(copayers.copayerId, copayerId)).limit(1);
    const sigs = { ...((proposal.signatures as Record<string, string[]>) ?? {}) };
    sigs[copayerId] = signatures;

    const actions = [
      ...((proposal.actions as Array<Record<string, unknown>>) ?? []).filter(a => a.copayerId !== copayerId),
      {
        type: 'accept',
        copayerId,
        copayerName: copayer?.name ?? copayerId,
        createdOn: Date.now()
      }
    ];

    const [wallet] = await db.select().from(wallets).where(eq(wallets.walletId, proposal.walletId)).limit(1);
    const sigCount = Object.keys(sigs).length;
    const status = sigCount >= (wallet?.m ?? 1) ? 'accepted' : 'pending';

    const [updated] = await db
      .update(txProposals)
      .set({ signatures: sigs, actions, status, updatedAt: new Date() })
      .where(eq(txProposals.proposalId, proposalId))
      .returning();

    notificationService.publish({
      type: 'proposal.signed',
      walletId: proposal.walletId,
      proposalId,
      status,
      copayerId,
      copayerName: copayer?.name ?? copayerId
    });

    return this.toResponse(updated, wallet?.m ?? 1);
  }

  async rejectProposal(proposalId: string, copayerId: string, comment?: string) {
    const [proposal] = await db.select().from(txProposals).where(eq(txProposals.proposalId, proposalId)).limit(1);
    if (!proposal) throw new Error('Proposal not found');
    await this.assertCopayerInWallet(copayerId, proposal.walletId);

    const [copayer] = await db.select().from(copayers).where(eq(copayers.copayerId, copayerId)).limit(1);
    const actions = [
      ...((proposal.actions as Array<Record<string, unknown>>) ?? []),
      {
        type: 'reject',
        copayerId,
        copayerName: copayer?.name ?? copayerId,
        comment,
        createdOn: Date.now()
      }
    ];

    const [updated] = await db
      .update(txProposals)
      .set({ actions, status: 'rejected', updatedAt: new Date() })
      .where(eq(txProposals.proposalId, proposalId))
      .returning();

    const [wallet] = await db.select().from(wallets).where(eq(wallets.walletId, proposal.walletId)).limit(1);

    notificationService.publish({
      type: 'proposal.rejected',
      walletId: proposal.walletId,
      proposalId,
      status: 'rejected',
      copayerId,
      copayerName: copayer?.name ?? copayerId,
      message: comment
    });

    return this.toResponse(updated, wallet?.m ?? 1);
  }

  async broadcastProposal(proposalId: string, copayerId: string, raw: string) {
    const [proposal] = await db.select().from(txProposals).where(eq(txProposals.proposalId, proposalId)).limit(1);
    if (!proposal) throw new Error('Proposal not found');
    await this.assertCopayerInWallet(copayerId, proposal.walletId);
    if (proposal.status !== 'accepted' && proposal.status !== 'pending') {
      throw new Error('Proposal is not ready to broadcast');
    }

    const chain = chainFromCoin(proposal.coin as SupportedCoin);
    let txid: string;
    try {
      txid = await broadcastTx(chain, raw, {
        xecUrls: config.chronik.xecUrls,
        dogeUrls: config.chronik.dogeUrls,
        xpiUrls: config.chronik.xpiUrls
      });
    } catch (err) {
      const [copayer] = await db.select().from(copayers).where(eq(copayers.copayerId, copayerId)).limit(1);
      const actions = [
        ...((proposal.actions as Array<Record<string, unknown>>) ?? []),
        {
          type: 'broadcast_error',
          copayerId,
          copayerName: copayer?.name ?? copayerId,
          comment: `Broadcast failed: ${(err as Error).message}`,
          createdOn: Date.now()
        }
      ];
      await db
        .update(txProposals)
        .set({ actions, status: 'rejected', updatedAt: new Date() })
        .where(eq(txProposals.proposalId, proposalId));

      notificationService.publish({
        type: 'proposal.rejected',
        walletId: proposal.walletId,
        proposalId,
        status: 'rejected',
        copayerId,
        copayerName: copayer?.name ?? copayerId,
        message: `Broadcast failed: ${(err as Error).message}`
      });
      throw err;
    }

    const [updated] = await db
      .update(txProposals)
      .set({ raw, txid, status: 'broadcasted', updatedAt: new Date() })
      .where(eq(txProposals.proposalId, proposalId))
      .returning();

    const [wallet] = await db.select().from(wallets).where(eq(wallets.walletId, proposal.walletId)).limit(1);

    notificationService.publish({
      type: 'proposal.broadcast',
      walletId: proposal.walletId,
      proposalId,
      status: 'broadcasted',
      txid,
      copayerId
    });

    return this.toResponse(updated, wallet?.m ?? 1);
  }

  async broadcastRaw(coin: SupportedCoin, raw: string) {
    const chain = chainFromCoin(coin);
    const txid = await broadcastTx(chain, raw, {
      xecUrls: config.chronik.xecUrls,
      dogeUrls: config.chronik.dogeUrls,
      xpiUrls: config.chronik.xpiUrls
    });
    return { txid };
  }

  private toResponse(proposal: typeof txProposals.$inferSelect, requiredM: number) {
    const sigs = (proposal.signatures as Record<string, string[]>) ?? {};
    return {
      id: proposal.proposalId,
      walletId: proposal.walletId,
      creatorId: proposal.creatorId,
      coin: proposal.coin,
      chain: proposal.chain,
      network: proposal.network,
      outputs: proposal.outputs,
      amount: proposal.amount,
      fee: proposal.fee,
      feePerKb: proposal.feePerKb,
      tokenId: proposal.tokenId ?? undefined,
      protocol: proposal.protocol ?? undefined,
      tokenType: proposal.tokenType ?? undefined,
      message: proposal.message ?? undefined,
      changeAddress: proposal.changeAddress ?? undefined,
      lotusPaymentCode: proposal.lotusPaymentCode ?? undefined,
      xecPaymentCode: proposal.xecPaymentCode ?? undefined,
      inputs: proposal.inputs ?? [],
      requiredSignatures: requiredM,
      requiredRejections: 1,
      status: proposal.status,
      createdOn: proposal.createdAt.getTime(),
      updatedOn: proposal.updatedAt.getTime(),
      txid: proposal.txid ?? undefined,
      raw: proposal.raw ?? undefined,
      actions: (proposal.actions as Array<Record<string, unknown>>) ?? [],
      signatures: sigs
    };
  }
}

export const txProposalService = new TxProposalService();
