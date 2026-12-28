import { describe, expect, it } from 'vitest';
import { uniqueAddressRows } from '../services/wallet.service';

describe('uniqueAddressRows', () => {
  it('counts a duplicated address once and keeps the first stored row', () => {
    const rows = [
      { address: 'ecash:qa', path: 'm/0/0', id: 'first' },
      { address: 'ecash:qa', path: 'm/0/0', id: 'second' },
      { address: 'ecash:qb', path: 'm/0/1', id: 'third' }
    ];
    expect(uniqueAddressRows(rows).map(r => r.id)).toEqual(['first', 'third']);
  });
});
