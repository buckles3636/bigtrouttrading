import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../src/api.ts';
function fixture(responses: Response[]) {
  let calls = 0;
  const api = createApi('/', (async () => {
    calls++;
    return responses.shift()!;
  }) as typeof fetch);
  return { api, calls: () => calls };
}
test('plain-text proxy failure retries a read and recovers', async () => {
  const f = fixture([
    new Response('An error occurred', { status: 502 }),
    Response.json({ ok: true }),
  ]);
  assert.deepEqual(await f.api('health'), { ok: true });
  assert.equal(f.calls(), 2);
});
test('persistent HTML errors retain HTTP status without JSON syntax or raw text', async () => {
  const f = fixture([
    new Response('<html>secret upstream</html>', { status: 504 }),
    new Response('An error occurred', { status: 504 }),
  ]);
  await assert.rejects(
    f.api('pond'),
    (e: any) =>
      e.status === 504 &&
      e.message.includes('temporarily unavailable') &&
      !e.message.includes('Unexpected'),
  );
});
test('401 plain text preserves auth status and does not retry', async () => {
  const f = fixture([new Response('Unauthorized', { status: 401 })]);
  await assert.rejects(f.api('pond'), (e: any) => e.status === 401);
  assert.equal(f.calls(), 1);
});
test('writes are never automatically replayed', async () => {
  const f = fixture([new Response('An error occurred', { status: 502 })]);
  await assert.rejects(f.api('events', {}));
  assert.equal(f.calls(), 1);
});
test('malformed successful response gets a safe retry', async () => {
  const f = fixture([new Response('An error occurred'), Response.json({ ok: true })]);
  assert.deepEqual(await f.api('rules'), { ok: true });
});
test('ETag cache supports 304 and invalidates on writes', async () => {
  const f = fixture([
    Response.json({ ok: true }, { headers: { ETag: '"one"' } }),
    new Response(null, { status: 304 }),
    Response.json({ ok: true }),
    Response.json({ ok: false }),
  ]);
  assert.deepEqual(await f.api('pond'), { ok: true });
  assert.deepEqual(await f.api('pond'), { ok: true });
  await f.api('logout', {});
  assert.deepEqual(await f.api('pond'), { ok: false });
});
