import test from 'node:test';import assert from 'node:assert/strict';
import {validateEnvironment} from '../server/environment.ts';
test('sandbox refuses to run against the competition database',()=>{assert.throws(()=>validateEnvironment({APP_ENV:'sandbox',DATABASE_URL:'postgres://u:p@db/bigtrout'}));});
test('sandbox session is scoped to /dev and has its own name',()=>{assert.deepEqual(validateEnvironment({APP_ENV:'sandbox',DATABASE_URL:'postgres://u:p@db/bigtrout_dev'}),{sandbox:true,cookieName:'trout_sandbox_session',cookiePath:'/dev'});});
test('production keeps normal cookie and deadline mode',()=>{assert.deepEqual(validateEnvironment({}),{sandbox:false,cookieName:'trout_session',cookiePath:'/'});});
