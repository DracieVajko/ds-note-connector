import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { startFakeNas } from './fake-nas.mjs';
import { createHttpServer } from '../variants/http/server.mjs';

const TOKEN = 'test-token-0123456789abcdef';

function nasConfig(nas) {
  return {
    mode: 'direct',
    host: '127.0.0.1',
    port: nas.port,
    https: false,
    account: 'tester',
    password: 'secret',
  };
}

function httpConfig(overrides = {}) {
  return {
    host: '127.0.0.1',
    port: 0,
    path: '/mcp',
    token: TOKEN,
    requireAuth: true,
    allowedOrigins: [],
    publicHosts: [],
    bodyLimit: 1024 * 1024,
    timeoutMs: 30_000,
    maxConcurrent: 8,
    ...overrides,
  };
}

async function start(nas, overrides = {}) {
  const app = createHttpServer({
    config: nas ? nasConfig(nas) : { mode: 'direct', host: '127.0.0.1', port: 1 },
    httpConfig: httpConfig(overrides),
    logger: () => {},
  });
  const { port } = await app.listen();
  return { app, port, url: `http://127.0.0.1:${port}` };
}

function headers(extra = {}) {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${TOKEN}`,
    ...extra,
  };
}

async function post(url, body, extra = {}) {
  return fetch(`${url}/mcp`, {
    method: 'POST',
    headers: headers(extra),
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function rpc(url, message, session, extra = {}) {
  return post(url, message, session ? { 'Mcp-Session-Id': session, ...extra } : extra);
}

async function initialization(url, extra = {}) {
  const response = await rpc(
    url,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    },
    null,
    extra,
  );
  assert.equal(response.status, 200);
  const session = response.headers.get('mcp-session-id');
  assert.match(session ?? '', /^[a-f0-9]{64}$/);
  return { response, session, body: await response.json() };
}

test('health is readable without credentials and leaks no configuration', async (t) => {
  const { app, url } = await start(null);
  t.after(() => app.close());

  const response = await fetch(`${url}/healthz`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.name, 'ds-note-http');
  assert.equal(body.auth, true);
  assert.equal(JSON.stringify(body).includes('tester'), false);
});

test('missing or wrong bearer token is rejected', async (t) => {
  const { app, url } = await start(null);
  t.after(() => app.close());

  const missing = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(missing.status, 401);
  assert.match(missing.headers.get('www-authenticate') ?? '', /Bearer/);

  const wrong = await post(
    url,
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    { Authorization: 'Bearer definitely-wrong-token' },
  );
  assert.equal(wrong.status, 401);
});

test('initialize creates a session and tools/list uses it', async (t) => {
  const nas = await startFakeNas();
  const { app, url } = await start(nas);
  t.after(() => nas.close());
  t.after(() => app.close());

  const { body, session } = await initialization(url);
  assert.equal(body.result.protocolVersion, '2025-06-18');
  assert.equal(body.result.serverInfo.name, 'ds-note-connector');

  const without = await rpc(url, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(without.status, 400);
  assert.match((await without.json()).error.message, /Mcp-Session-Id/);

  const unknown = await rpc(
    url,
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    'a'.repeat(64),
  );
  assert.equal(unknown.status, 404);

  const list = await rpc(url, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, session);
  assert.equal(list.status, 200);
  const tools = (await list.json()).result.tools;
  assert.ok(tools.some((tool) => tool.name === 'dsnote_status'));
  assert.ok(tools.every((tool) => tool.inputSchema.type === 'object'));
});

test('tool calls reach the same catalog and the fake NAS', async (t) => {
  const nas = await startFakeNas();
  const { app, url } = await start(nas);
  t.after(() => nas.close());
  t.after(() => app.close());

  const { session } = await initialization(url);
  const response = await rpc(
    url,
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'dsnote_status', arguments: {} },
    },
    session,
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.result.isError, false);
  const status = JSON.parse(body.result.content[0].text);
  assert.equal(status.session.authenticated, true);
  assert.equal(status.dsm.model, 'DS920+');
});

test('notifications get 202 and no body', async (t) => {
  const { app, url } = await start(null);
  t.after(() => app.close());

  const { session } = await initialization(url);
  const response = await rpc(
    url,
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    session,
  );
  assert.equal(response.status, 202);
  assert.equal(await response.text(), '');
});

test('Origin and Host are validated', async (t) => {
  const { app, url } = await start(null, { allowedOrigins: ['https://claude.ai'] });
  t.after(() => app.close());

  const denied = await post(
    url,
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { Origin: 'https://evil.example' },
  );
  assert.equal(denied.status, 403);

  const allowed = await post(
    url,
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { Origin: 'https://claude.ai' },
  );
  assert.equal(allowed.status, 200);

  const badHost = await new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: '127.0.0.1',
        port: new URL(url).port,
        path: '/mcp',
        method: 'POST',
        headers: {
          ...headers(),
          Host: 'evil.example',
          'Content-Length': 2,
        },
      },
      (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
      },
    );
    request.on('error', reject);
    request.end('{}');
  });
  assert.equal(badHost, 403);
});

test('DELETE ends the session; GET is not offered', async (t) => {
  const { app, url } = await start(null);
  t.after(() => app.close());

  const { session } = await initialization(url);
  const deleted = await fetch(`${url}/mcp`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Mcp-Session-Id': session },
  });
  assert.equal(deleted.status, 204);

  const after = await rpc(url, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, session);
  assert.equal(after.status, 404);

  const get = await fetch(`${url}/mcp`, {
    headers: { Authorization: `Bearer ${TOKEN}`, 'Mcp-Session-Id': session },
  });
  assert.equal(get.status, 405);
  assert.match(get.headers.get('allow') ?? '', /POST/);
});

test('malformed, batched and oversized bodies are refused', async (t) => {
  const { app, url } = await start(null, { bodyLimit: 512 });
  t.after(() => app.close());

  const malformed = await post(url, '{not json');
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error.code, -32700);

  const batched = await post(url, []);
  assert.equal(batched.status, 400);
  assert.equal((await batched.json()).error.code, -32600);

  const oversized = await post(url, 'x'.repeat(600));
  assert.equal(oversized.status, 413);
});

test('an unsupported MCP protocol version header is refused', async (t) => {
  const { app, url } = await start(null);
  t.after(() => app.close());

  const response = await post(
    url,
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { 'MCP-Protocol-Version': '1900-01-01' },
  );
  assert.equal(response.status, 400);
});
