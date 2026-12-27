export type NotificationEventType =
  | 'proposal.created'
  | 'proposal.signed'
  | 'proposal.rejected'
  | 'proposal.broadcast'
  | 'wallet.joined'
  | 'wallet.complete'
  | 'wallet.activity';

export interface NotificationEvent {
  type: NotificationEventType;
  walletId: string;
  at: number;
  proposalId?: string;
  status?: string;
  txid?: string;
  copayerId?: string;
  copayerName?: string;
  message?: string;
  /** Chain watcher messages: TX_ADDED_TO_MEMPOOL, TX_CONFIRMED, TX_FINALIZED, ... */
  msgType?: string;
  direction?: 'sent' | 'received';
  /** Chain watcher activity amount in satoshis (absolute net for the wallet). */
  amount?: number;
}

export const NOTIFICATION_PATH = '/v1/notifications/';

export interface WalletNotificationSubscription {
  walletId: string;
  copayerId: string;
  signature: string;
}

export interface MultiplexedNotificationRequest {
  subscriptions: WalletNotificationSubscription[];
}

export interface EnvelopeNotificationEvent {
  type: 'envelope.received';
  identity: string;
  envelopeId: string;
  envelopeType: string;
  at: number;
}

export const ENVELOPE_NOTIFICATION_PATH = '/v5/notifications/';
