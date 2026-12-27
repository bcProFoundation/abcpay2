import type { NotificationEvent, WalletNotificationSubscription } from '@bcpros/abcpay-models';
import { ENVELOPE_NOTIFICATION_PATH, NOTIFICATION_PATH } from '@bcpros/abcpay-models';
import { signRequest, signRequestV5 } from '@bcpros/abcpay-wallet-core';
import { API_URL, type AuthContext } from './api';

export type NotificationConnectionState = 'connecting' | 'connected' | 'offline';

interface SubscriptionHandlers {
  onEvent: (event: NotificationEvent) => void;
  onState?: (state: NotificationConnectionState) => void;
}

interface BatchSubscriptionHandlers {
  onEvent: (event: NotificationEvent) => void;
  onState?: (walletId: string, state: NotificationConnectionState) => void;
}

const MAX_BACKOFF_MS = 15000;
const STALE_STREAM_MS = 45000;
// Keep HTTP/1.1 connections under the browser's 6-per-origin pool limit when talking to an older server.
const MAX_LEGACY_SSE_STREAMS = 3;

async function readNotificationSseStream(
  body: ReadableStream<Uint8Array>,
  isStopped: () => boolean,
  onActivity: () => void,
  onEvent: (event: NotificationEvent) => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (!isStopped()) {
    const { value, done } = await reader.read();
    if (done) break;
    onActivity();
    buffer += decoder.decode(value, { stream: true });

    let separator: number;
    while ((separator = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, separator);
      buffer = buffer.slice(separator + 2);

      let eventName = 'message';
      const dataLines: string[] = [];
      for (const line of frame.split('\n')) {
        if (line.startsWith(':')) continue;
        if (line.startsWith('event:')) eventName = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
      if (eventName === 'ready' || dataLines.length === 0) continue;

      try {
        const payload = JSON.parse(dataLines.join('\n')) as NotificationEvent;
        onEvent({ ...payload, type: eventName as NotificationEvent['type'] });
      } catch {
        // ignore malformed frames
      }
    }
  }
}

export function subscribeToWalletNotifications(auth: AuthContext, handlers: SubscriptionHandlers): () => void {
  let stopped = false;
  let controller: AbortController | null = null;
  let retryTimer: number | undefined;
  let watchdogTimer: number | undefined;
  let attempt = 0;

  const clearTimers = () => {
    window.clearTimeout(retryTimer);
    window.clearTimeout(watchdogTimer);
  };

  async function connect() {
    if (stopped) return;
    controller = new AbortController();

    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
      'x-wallet-id': auth.walletId,
      'x-identity': auth.copayerId,
      'x-copayer-id': auth.copayerId,
      'x-signature': signRequest(auth.requestPrivKey, 'GET', NOTIFICATION_PATH, '{}')
    };

    try {
      handlers.onState?.('connecting');
      const res = await fetch(`${API_URL}${NOTIFICATION_PATH}`, { headers, signal: controller.signal });
      if (!res.ok || !res.body) throw new Error(`notifications status ${res.status}`);

      handlers.onState?.('connected');
      attempt = 0;

      const bumpWatchdog = () => {
        window.clearTimeout(watchdogTimer);
        watchdogTimer = window.setTimeout(() => controller?.abort(), STALE_STREAM_MS);
      };
      bumpWatchdog();

      await readNotificationSseStream(res.body, () => stopped, bumpWatchdog, handlers.onEvent);
    } catch {
      // network error, abort, or a closed stream
    }

    clearTimers();
    if (stopped) return;

    handlers.onState?.('offline');
    attempt += 1;
    const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(attempt, 4));
    retryTimer = window.setTimeout(() => void connect(), delay);
  }

  void connect();

  return () => {
    stopped = true;
    clearTimers();
    controller?.abort();
  };
}

/**
 * Subscribe to live events for all loaded accounts over a single multiplexed
 * POST /v1/notifications/ SSE stream so multi-account browsers never exhaust
 * the 6-connection-per-origin HTTP/1.1 pool.
 */
export function subscribeToWalletNotificationsBatch(
  auths: AuthContext[],
  handlers: BatchSubscriptionHandlers
): () => void {
  if (auths.length === 0) return () => {};
  if (auths.length === 1) {
    const single = auths[0];
    return subscribeToWalletNotifications(single, {
      onEvent: handlers.onEvent,
      onState: state => handlers.onState?.(single.walletId, state)
    });
  }

  let stopped = false;
  let controller: AbortController | null = null;
  let retryTimer: number | undefined;
  let watchdogTimer: number | undefined;
  let fallbackClosers: Array<() => void> = [];
  let attempt = 0;

  const setAllStates = (state: NotificationConnectionState) => {
    for (const auth of auths) handlers.onState?.(auth.walletId, state);
  };

  const clearTimers = () => {
    window.clearTimeout(retryTimer);
    window.clearTimeout(watchdogTimer);
  };

  const startLegacyFallback = () => {
    for (const close of fallbackClosers) close();
    fallbackClosers = auths.slice(0, MAX_LEGACY_SSE_STREAMS).map(auth =>
      subscribeToWalletNotifications(auth, {
        onEvent: handlers.onEvent,
        onState: state => handlers.onState?.(auth.walletId, state)
      })
    );
    for (const auth of auths.slice(MAX_LEGACY_SSE_STREAMS)) {
      handlers.onState?.(auth.walletId, 'offline');
    }
  };

  async function connect() {
    if (stopped) return;
    controller = new AbortController();

    const subscriptions: WalletNotificationSubscription[] = auths.map(auth => ({
      walletId: auth.walletId,
      copayerId: auth.copayerId,
      signature: signRequest(
        auth.requestPrivKey,
        'POST',
        NOTIFICATION_PATH,
        JSON.stringify({ walletId: auth.walletId, copayerId: auth.copayerId })
      )
    }));

    try {
      setAllStates('connecting');
      const res = await fetch(`${API_URL}${NOTIFICATION_PATH}`, {
        method: 'POST',
        headers: {
          Accept: 'text/event-stream',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ subscriptions }),
        signal: controller.signal
      });
      if (res.status === 404 || res.status === 405) {
        clearTimers();
        if (!stopped) startLegacyFallback();
        return;
      }
      if (!res.ok || !res.body) throw new Error(`notifications status ${res.status}`);

      setAllStates('connected');
      attempt = 0;

      const bumpWatchdog = () => {
        window.clearTimeout(watchdogTimer);
        watchdogTimer = window.setTimeout(() => controller?.abort(), STALE_STREAM_MS);
      };
      bumpWatchdog();

      await readNotificationSseStream(res.body, () => stopped, bumpWatchdog, handlers.onEvent);
    } catch {
      // network error, abort, or a closed stream
    }

    clearTimers();
    if (stopped) return;

    setAllStates('offline');
    attempt += 1;
    const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(attempt, 4));
    retryTimer = window.setTimeout(() => void connect(), delay);
  }

  void connect();

  return () => {
    stopped = true;
    clearTimers();
    controller?.abort();
    for (const close of fallbackClosers) close();
    fallbackClosers = [];
  };
}

export interface EnvelopeNotification {
  id: string;
  type: string;
  at: number;
}

interface EnvelopeSubscriptionHandlers {
  onEnvelope: (event: EnvelopeNotification) => void;
  onState?: (state: NotificationConnectionState) => void;
}

export function subscribeToEnvelopeNotifications(
  auth: AuthContext,
  handlers: EnvelopeSubscriptionHandlers
): () => void {
  let stopped = false;
  let controller: AbortController | null = null;
  let retryTimer: number | undefined;
  let watchdogTimer: number | undefined;
  let attempt = 0;

  const clearTimers = () => {
    window.clearTimeout(retryTimer);
    window.clearTimeout(watchdogTimer);
  };

  async function connect() {
    if (stopped) return;
    controller = new AbortController();

    const ts = Date.now();
    const nonce = crypto.randomUUID().replace(/-/g, '');
    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
      'x-identity': auth.copayerId,
      'x-copayer-id': auth.copayerId,
      'x-wallet-id': auth.walletId,
      'x-timestamp': String(ts),
      'x-nonce': nonce,
      'x-signature': signRequestV5(
        auth.requestPrivKey,
        'GET',
        ENVELOPE_NOTIFICATION_PATH,
        ts,
        nonce,
        ''
      )
    };

    try {
      handlers.onState?.('connecting');
      const res = await fetch(`${API_URL}${ENVELOPE_NOTIFICATION_PATH}`, {
        headers,
        signal: controller.signal
      });
      if (!res.ok || !res.body) throw new Error(`envelope notifications status ${res.status}`);

      handlers.onState?.('connected');
      attempt = 0;

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      const bumpWatchdog = () => {
        window.clearTimeout(watchdogTimer);
        watchdogTimer = window.setTimeout(() => controller?.abort(), STALE_STREAM_MS);
      };
      bumpWatchdog();

      while (!stopped) {
        const { value, done } = await reader.read();
        if (done) break;
        bumpWatchdog();
        buffer += decoder.decode(value, { stream: true });

        let separator: number;
        while ((separator = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);

          let eventName = 'message';
          const dataLines: string[] = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith(':')) continue;
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
          }
          if (eventName === 'ready' || dataLines.length === 0) continue;

          try {
            const payload = JSON.parse(dataLines.join('\n')) as EnvelopeNotification;
            if (eventName === 'envelope.received') handlers.onEnvelope(payload);
          } catch {
            // ignore malformed frames
          }
        }
      }
    } catch {
      // network error, abort, or a closed stream
    }

    clearTimers();
    if (stopped) return;

    handlers.onState?.('offline');
    attempt += 1;
    const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(attempt, 4));
    retryTimer = window.setTimeout(() => void connect(), delay);
  }

  void connect();

  return () => {
    stopped = true;
    clearTimers();
    controller?.abort();
  };
}
