import test from 'node:test';
import assert from 'node:assert/strict';
import { closingQuantity, kalshiShareLink, parsePrice, unitsFor } from '../shared/trade-entry.ts';
test('Prediction prices accept dollars or cents; other prices stay in dollars', () => {
  for (const [input, want] of [
    ['0.636', '0.636'],
    ['.64', '0.64'],
    ['64', '0.64'],
    ['63.6', '0.636'],
    ['64¢', '0.64'],
    ['0.5c', '0.005'],
    ['1', '1'],
    ['100', '1'],
    ['0', '0'],
  ])
    assert.equal(parsePrice(input, 'prediction'), want);
  assert.equal(parsePrice('$1,234.50', 'stock'), '1234.5');
  for (const bad of ['101', '', 'abc', '-5', '1e3'])
    assert.throws(() => parsePrice(bad, 'prediction'));
  assert.throws(() => parsePrice('64¢', 'stock'));
});
test('Dollar amounts convert to units without exceeding the money entered', () => {
  assert.equal(unitsFor('50', '0.636', 'prediction'), '78.61');
  assert.equal(unitsFor('$100', '3', 'stock'), '33.33333333');
  assert.throws(() => unitsFor('50', '0', 'prediction'));
  assert.throws(() => unitsFor('0.001', '0.9', 'prediction'));
});
test('Closing a position flips the sign and cannot exceed the holding', () => {
  assert.equal(closingQuantity('78.55', '78.55'), '-78.55');
  assert.equal(closingQuantity('-3', '2'), '2');
  for (const bad of ['79', '0', '']) assert.throws(() => closingQuantity('78.55', bad));
});
test('Kalshi links are found inside shared text and other hosts ignored', () => {
  assert.equal(
    kalshiShareLink(
      'Check this out: https://kalshi.com/markets/kxnfl/a/KXNFL-1?utm_source=app thanks',
    ),
    'https://kalshi.com/markets/kxnfl/a/KXNFL-1?utm_source=app',
  );
  assert.equal(kalshiShareLink('https://kalshi.com.evil.com/markets/a'), null);
  assert.equal(kalshiShareLink('KXNFL-1'), null);
  assert.equal(
    kalshiShareLink('kalshi.com/s/m/KXNFLGAME-26DEC25GBCHI?r=abc'),
    'https://kalshi.com/s/m/KXNFLGAME-26DEC25GBCHI?r=abc',
  );
  for (const bad of [
    'https://evilkalshi.com/s/m/A',
    'https://x.kalshi.com/s/m/A',
    'https://evil.com/kalshi.com/markets/a',
  ])
    assert.equal(kalshiShareLink(bad), null);
});
