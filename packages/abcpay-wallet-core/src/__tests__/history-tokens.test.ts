import { describe, expect, it } from 'vitest';
import { summarizeWalletHistoryTx } from '../chronik';

const WALLET = '76a9141111111111111111111111111111111111111188ac';
const OTHER = '76a9142222222222222222222222222222222222222288ac';
const TOKEN = '0c8d48bb808cf84705cd4c7cf27807d439a5dd032f662116966263226424805a';

describe('wallet history token amounts', () => {
  it('reports the token atoms on a receive instead of only the 546-sat dust output', () => {
    const item = summarizeWalletHistoryTx(
      {
        txid: 'fd'.repeat(32),
        block: { height: 981844, timestamp: 1_700_000_000 },
        inputs: [{ outputScript: OTHER, sats: 2000 }],
        outputs: [
          { outputScript: '6a', sats: 0 },
          {
            outputScript: WALLET,
            sats: 546,
            token: { tokenId: TOKEN, atoms: 4_850_000n }
          },
          { outputScript: OTHER, sats: 1742 }
        ]
      },
      new Set([WALLET])
    );

    expect(item.action).toBe('received');
    expect(item.amount).toBe(546);
    expect(item.tokenChanges).toEqual([
      {
        tokenId: TOKEN,
        atoms: '4850000',
        action: 'received',
        isMintBaton: false
      }
    ]);
  });

  it('reports tokens sent by the wallet, not only the XEC fee and dust', () => {
    const item = summarizeWalletHistoryTx(
      {
        txid: '26'.repeat(32),
        block: { height: 980606, timestamp: 1_700_000_100 },
        inputs: [
          {
            outputScript: WALLET,
            sats: 546,
            token: { tokenId: TOKEN, atoms: 10_000_000n }
          },
          { outputScript: WALLET, sats: 3000 }
        ],
        outputs: [
          { outputScript: '6a', sats: 0 },
          {
            outputScript: OTHER,
            sats: 546,
            token: { tokenId: TOKEN, atoms: 8_000_000n }
          },
          {
            outputScript: WALLET,
            sats: 546,
            token: { tokenId: TOKEN, atoms: 2_000_000n }
          },
          { outputScript: WALLET, sats: 1200 }
        ]
      },
      new Set([WALLET])
    );

    expect(item.action).toBe('sent');
    expect(item.tokenChanges).toEqual([
      {
        tokenId: TOKEN,
        atoms: '8000000',
        action: 'sent',
        isMintBaton: false
      }
    ]);
  });
});
