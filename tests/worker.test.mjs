import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeNas } from './fake-nas.mjs';

const WORKER = join(dirname(dirname(fileURLToPath(import.meta.url))), 'plugin', 'node', 'worker.cjs');

function startWorker(t) {
  const child = spawn(process.execPath, [WORKER], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const waiting = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
  });
  let id = 0;
  return (method, config, secrets) =>
    new Promise((resolve) => {
      id += 1;
      waiting.set(id, resolve);
      const params = { tool: 'dsnote_notebooks', args: { action: 'list' }, config };
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params, cindy: { secrets } })}\n`);
    });
}

test('a one-time code is traded for a device token that survives a worker restart', async (t) => {
  const nas = await startFakeNas();
  t.after(() => nas.close());
  nas.store.requireOtp = true;
  nas.store.otp = '654321';
  const { port } = new URL(nas.url);
  const config = { mode: 'direct', host: '127.0.0.1', port: Number(port), https: false, account: nas.store.account };
  const password = nas.store.password;

  const first = await startWorker(t)('note/call', { ...config, otpCode: '654321' }, { dsm_password: password });
  assert.equal(first.result.ok, true, first.result.error);
  assert.ok(first.result.deviceToken, 'the brain gets the token to store');

  const again = startWorker(t);
  const refused = await again('note/call', config, { dsm_password: password });
  assert.equal(refused.result.ok, false, 'no code and no token: DSM asks for the code');
  const trusted = await again('note/call-trusted', config, {
    dsm_password: password,
    dsm_device_token: first.result.deviceToken,
  });
  assert.equal(trusted.result.ok, true, trusted.result.error);
  assert.equal(trusted.result.deviceToken, undefined, 'the token is handed over once');
});

test('a changed address opens a new session', async (t) => {
  const [one, two] = [await startFakeNas(), await startFakeNas()];
  t.after(() => Promise.all([one.close(), two.close()]));
  const call = startWorker(t);
  const at = (nas) => ({ mode: 'direct', host: '127.0.0.1', port: Number(new URL(nas.url).port), https: false, account: nas.store.account });
  const secrets = { dsm_password: one.store.password };
  assert.equal((await call('note/call', at(one), secrets)).result.ok, true);
  assert.equal((await call('note/call', at(two), secrets)).result.ok, true);
  assert.ok(two.store.sessions.size > 0, 'the second NAS saw a login');
});
