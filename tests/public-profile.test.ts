import { test } from 'node:test';
import assert from 'node:assert/strict';
import { publicTrade } from '../server/public-profile.ts';
test('public trade projection includes corrections and excludes notes/account fields', () => {
  const trade = publicTrade({
    id: 'trade',
    user_id: 'private',
    request_id: 'private',
    published_at: '2026-10-01T00:00:00Z',
    voided_at: '2026-10-02T00:00:00Z',
    void_reason: 'private reason',
    data: {
      type: 'trade',
      note: 'private note',
      quantity: '-2',
      price: '10',
      fee: '1',
      platform: 'Test',
      executedAt: '2026-10-01T00:00:00Z',
      instrument: {
        id: 'internal',
        providerId: 'internal',
        label: 'Example',
        kind: 'stock',
        multiplier: '1',
      },
    },
  });
  assert.equal(trade.quantity, '-2');
  assert.equal(trade.voidedAt, '2026-10-02T00:00:00.000Z');
  assert.equal(trade.instrument.label, 'Example');
  assert(!JSON.stringify(trade).includes('private'));
  assert(!JSON.stringify(trade).includes('internal'));
});
