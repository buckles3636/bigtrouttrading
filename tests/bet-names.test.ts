import test from 'node:test';
import assert from 'node:assert/strict';
import { betLabel, describeBet, loadBetNames, withBetNames } from '../server/bet-names.ts';
const trade = (providerId: string, outcome = 'yes', provider = 'kalshi'): any => ({
  id: 'e',
  userId: 'u',
  publishedAt: '2026-12-25T00:00:00Z',
  data: {
    type: 'trade',
    instrument: {
      id: `kalshi:${providerId}:${outcome}`,
      label: providerId,
      kind: 'prediction',
      multiplier: '1',
      currency: 'USD',
      provider,
      providerId,
      outcome,
    },
    quantity: '1',
    price: '0.5',
    fee: '0',
    platform: 'Kalshi',
    executedAt: '2026-12-25T00:00:00Z',
    note: '',
  },
});
test('Combos read as their legs', () => {
  assert.deepEqual(
    describeBet({ title: 'yes Gen.G,yes T1,no Over 4.5 games' }, { title: 'Gen.G vs. IG' }),
    { bet: 'Combo: Gen.G + T1 + NOT Over 4.5 games', event: '' },
  );
  assert.equal(describeBet({}, {}), null);
});
test('Tickers become bet names, archived markets included, without touching recorded trades', async () => {
  const urls: string[] = [];
  const request = (async (url: any) => {
    const u = String(url).split('/v2/')[1];
    urls.push(u);
    if (u === 'markets/BUF')
      return Response.json({ market: { title: 'Buffalo wins', event_ticker: 'GAME' } });
    if (u === 'historical/markets/LAD')
      return Response.json({ market: { title: 'Los Angeles D wins', event_ticker: 'OLD' } });
    if (u === 'events/GAME') return Response.json({ event: { title: 'Buffalo vs Denver' } });
    if (u === 'events/OLD')
      return Response.json({ event: { title: 'Los Angeles D vs Milwaukee' } });
    if (u.includes('DOWN')) return new Response('', { status: 503 });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  const events = [
    trade('BUF'),
    trade('BUF', 'no'),
    trade('LAD', 'no'),
    trade('DOWN'),
    trade('DRAFTKINGS', 'yes', 'manual'),
  ];
  assert.equal(
    withBetNames(events)[0].data.type === 'trade' &&
      (withBetNames(events)[0].data as any).instrument.label,
    'BUF',
  );
  await loadBetNames(events, request);
  assert.deepEqual(
    withBetNames(events).map((e: any) => e.data.instrument.label),
    [
      'Buffalo wins (Buffalo vs Denver)',
      'NO: Buffalo wins (Buffalo vs Denver)',
      'NO: Los Angeles D wins (Los Angeles D vs Milwaukee)',
      'DOWN',
      'DRAFTKINGS',
    ],
  );
  assert.equal(events[0].data.instrument.label, 'BUF');
  assert.equal(betLabel(events[4].data.instrument), 'DRAFTKINGS');
  const count = urls.length;
  await loadBetNames(events, request);
  assert.equal(urls.length, count, 'known names are cached and failures wait before retrying');
});
