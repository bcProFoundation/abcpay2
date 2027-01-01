import { isXecPaymentCode, validateAddress, validateLotusRecipient } from '@bcpros/abcpay-wallet-core';

export interface ScannedPayload {
  kind: 'address' | 'wallet';
  value: string;
  amount?: string;
  coin?: 'xec' | 'doge' | 'xpi';
  network?: 'livenet' | 'testnet';
}

const LOTUS_UNIVERSAL_HOSTS: Record<string, ReadonlySet<string>> = {
  'xpi.cash': new Set(['/s', '/send']),
  'wallet.lotus.net': new Set(['/send'])
};

function lotusNetwork(address: string): 'livenet' | 'testnet' | undefined {
  const normalized = address.trim().toLowerCase();
  if (normalized.startsWith('txpi1') && validateLotusRecipient(address, 'testnet')) return 'testnet';
  if (validateLotusRecipient(address, 'livenet')) return 'livenet';
  return undefined;
}

function lotusPayload(address: string, amount?: string): ScannedPayload | null {
  const network = lotusNetwork(address);
  if (!network) return null;
  return { kind: 'address', value: address.trim(), amount, coin: 'xpi', network };
}

/** Lotus QR codes use `XPI:` plus the uppercase address, and may carry `?amount=`. */
function parseLotusPayload(text: string): ScannedPayload | null {
  const uri = text.match(/^(?:web\+)?(?:lotus|xpi):(?!\/\/)([^?]+)(?:\?(.*))?$/i);
  const address = (uri ? uri[1] : text).trim();
  const amount = uri?.[2] ? new URLSearchParams(uri[2]).get('amount') ?? undefined : undefined;
  return lotusPayload(address, amount);
}

/**
 * Current Vase receive QR codes are universal links:
 * `https://xpi.cash/s?to=<address>` and `https://wallet.lotus.net/send?to=<address>`.
 */
function parseLotusUniversalLink(text: string): ScannedPayload | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  const paths = LOTUS_UNIVERSAL_HOSTS[url.hostname.toLowerCase()];
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (!paths?.has(path)) return null;

  const embedded = url.searchParams.get('uri')?.trim();
  if (embedded) return parseLotusPayload(embedded);

  const to = url.searchParams.get('to')?.trim() ?? '';
  const addressParam = url.searchParams.get('address')?.trim() ?? '';
  if (to && addressParam && to.toLowerCase() !== addressParam.toLowerCase()) return null;
  const address = to || addressParam;
  if (!address) return null;
  return lotusPayload(address, url.searchParams.get('amount') ?? undefined);
}

export function parseScanPayload(raw: string): ScannedPayload | null {
  const text = raw.trim();
  if (/^[a-f0-9]{32}$/i.test(text)) return { kind: 'wallet', value: text };

  const universal = parseLotusUniversalLink(text);
  if (universal) return universal;

  const lotus = parseLotusPayload(text);
  if (lotus) return lotus;

  try {
    const url = new URL(text.includes(':') && !text.startsWith('http') ? text.replace(/^([^:]+):/, '$1://') : text);
    const amount = url.searchParams.get('amount') ?? undefined;
    const hostAndPath = `${url.hostname}${url.pathname}`.replace(/^\/*/, '');
    const address = text.includes('?') ? text.split('?')[0] : text;
    const xecNetwork = isXecPaymentCode(address, 'livenet')
      ? 'livenet'
      : isXecPaymentCode(address, 'testnet')
        ? 'testnet'
        : undefined;
    if (xecNetwork || validateAddress('xec', address) || text.toLowerCase().startsWith('ecash:')) {
      return { kind: 'address', value: address, amount, coin: 'xec', network: xecNetwork };
    }
    if (validateAddress('doge', hostAndPath) || text.toLowerCase().startsWith('dogecoin:')) {
      return { kind: 'address', value: hostAndPath, amount, coin: 'doge' };
    }
  } catch {
    const xecNetwork = isXecPaymentCode(text, 'livenet')
      ? 'livenet'
      : isXecPaymentCode(text, 'testnet')
        ? 'testnet'
        : undefined;
    if (xecNetwork || validateAddress('xec', text)) {
      return { kind: 'address', value: text, coin: 'xec', network: xecNetwork };
    }
    if (validateAddress('doge', text)) return { kind: 'address', value: text, coin: 'doge' };
  }
  return null;
}
