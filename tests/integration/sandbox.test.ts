import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Client, skip, startStack, type Stack } from './stack.ts';

describe('sandbox mode', { skip }, () => {
  let stack: Stack;
  before(async () => (stack = await startStack({ APP_ENV: 'sandbox' })));
  after(() => stack?.stop());

  test('serves under /dev/ with its own /dev cookies', async () => {
    const client = new Client(stack.origin + '/dev');
    const body = await client.registration('Odessa Quill');
    const headers = { Origin: stack.origin };
    assert.equal((await client.call('register', body, headers)).status, 200);
    const session = client.setCookies.find((c) => c.startsWith('trout_sandbox_session='));
    assert.match(session!, /Path=\/dev;.*HttpOnly.*SameSite=Strict/);
    assert.equal((await client.call('pond')).data.sandbox, true);
    // A proxy that strips the prefix reaches the same routes.
    assert.equal((await fetch(stack.origin + '/api/health')).status, 200);
  });
});
