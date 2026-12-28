import { z } from 'zod';

export const supportedChains = ['XEC', 'DOGE', 'XPI'] as const;
export type SupportedChain = (typeof supportedChains)[number];

export const supportedCoins = ['xec', 'doge', 'xpi'] as const;
export type SupportedCoin = (typeof supportedCoins)[number];

/** Coins that can be derived from a BIP39 mnemonic. Lotus v2 uses Recovery Codes only. */
export const mnemonicCoins = ['xec', 'doge'] as const satisfies readonly SupportedCoin[];
export type MnemonicCoin = (typeof mnemonicCoins)[number];

export function isMnemonicCoin(coin: string): coin is MnemonicCoin {
  return (mnemonicCoins as readonly string[]).includes(coin);
}

export const networkSchema = z.enum(['livenet', 'testnet']);
export type Network = z.infer<typeof networkSchema>;

export const addressTypeSchema = z.enum(['P2PKH', 'P2SH', 'P2WSH']);
export type AddressType = z.infer<typeof addressTypeSchema>;

export const coinConfigSchema = z.object({
  name: z.string(),
  chain: z.enum(supportedChains),
  coin: z.enum(supportedCoins),
  unitName: z.string(),
  unitToSatoshi: z.number(),
  unitDecimals: z.number(),
  hasMultiSig: z.boolean(),
  protocolPrefix: z.object({
    livenet: z.string(),
    testnet: z.string()
  }),
  coinColor: z.string(),
  backgroundColor: z.string(),
  bip44CoinType: z.number()
});

export type CoinConfig = z.infer<typeof coinConfigSchema>;

export const COIN_CONFIGS: Record<SupportedCoin, CoinConfig> = {
  xec: {
    name: 'eCash',
    chain: 'XEC',
    coin: 'xec',
    unitName: 'XEC',
    unitToSatoshi: 100,
    unitDecimals: 2,
    hasMultiSig: true,
    protocolPrefix: { livenet: 'ecash', testnet: 'ectest' },
    coinColor: '#016cbf',
    backgroundColor: '#0080CA',
    bip44CoinType: 899
  },
  doge: {
    name: 'Dogecoin',
    chain: 'DOGE',
    coin: 'doge',
    unitName: 'DOGE',
    unitToSatoshi: 100_000_000,
    unitDecimals: 8,
    hasMultiSig: true,
    protocolPrefix: { livenet: 'dogecoin', testnet: 'dogecoin' },
    coinColor: '#C2A633',
    backgroundColor: '#C2A633',
    bip44CoinType: 3
  },
  xpi: {
    name: 'Lotus v2',
    chain: 'XPI',
    coin: 'xpi',
    unitName: 'XPI',
    unitToSatoshi: 1_000_000,
    unitDecimals: 6,
    hasMultiSig: false,
    protocolPrefix: { livenet: 'xpi', testnet: 'txpi' },
    coinColor: '#ff1493',
    backgroundColor: '#6b0080',
    bip44CoinType: 10605
  }
};

export function isSupportedCoin(coin: string): coin is SupportedCoin {
  return (supportedCoins as readonly string[]).includes(coin);
}

export function isSupportedChain(chain: string): chain is SupportedChain {
  return (supportedChains as readonly string[]).includes(chain);
}

export const XEC_NATIVE_COIN_TYPE = 899;
export const XEC_TOKEN_AWARE_COIN_TYPE = 1899;
export const XEC_RAIPAY_COIN_TYPE = 145;

export function defaultWalletCoinType(coin: SupportedCoin, isMultisig: boolean): number {
  if (coin === 'xec') {
    return isMultisig ? XEC_NATIVE_COIN_TYPE : XEC_TOKEN_AWARE_COIN_TYPE;
  }
  return COIN_CONFIGS[coin].bip44CoinType;
}

/** Every XEC derivation variant held under one seed — single-sig and multisig alike. */
export const XEC_RESTORE_COIN_TYPES: readonly number[] = [
  XEC_TOKEN_AWARE_COIN_TYPE,
  XEC_NATIVE_COIN_TYPE,
  XEC_RAIPAY_COIN_TYPE
];

export function xecRestoreCoinTypes(_isMultisig?: boolean): number[] {
  // One seed can hold 1899, 899 and 145 wallets in both single-sig (44')
  // and multisig (48') form; restore must scan all of them for either kind.
  return [...XEC_RESTORE_COIN_TYPES];
}
