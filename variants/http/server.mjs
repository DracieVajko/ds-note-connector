#!/usr/bin/env node
/**
 * Streamable HTTP MCP adapter for Synology Note Station.
 *
 * This is the transport Claude Web needs: one HTTPS-reachable MCP endpoint
 * that Anthropic's cloud can call. It reuses the same dispatcher, tool catalog,
 * authentication and safety rules as the stdio server; only framing, HTTP
 * sessions and the bearer-token gate are new.
 *
 * Security defaults:
 *   - binds 127.0.0.1, never 0.0.0.0
 *   - no token => loopback only; a non-loopback bind without a token refuses
 *     to start
 *   - Origin headers are rejected unless explicitly allowlisted
 *   - Host headers are checked against loopback, the bind host and any public
 *     hostname you add
 *   - request bodies are capped, requests time out, concurrency is bounded
 *   - credentials are never logged
 *
 * TLS is intentionally not implemented here. Put a user-operated HTTPS tunnel
 * or reverse proxy in front of it; see integrations/claude-web/README.md.
 */
import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname as osHostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createMcpDispatcher, SUPPORTED_PROTOCOLS } from '../mcp/dispatch.mjs';
import { configFromEnv, readConfigFromArgs } from '../mcp/server.mjs';
import { VERSION } from '../../core/version.mjs';

const SERVER_NAME = 'ds-note-http';
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8787;
const DEFAULT_PATH = '/mcp';
const DEFAULT_BODY_LIMIT = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_CONCURRENT = 8;
const SESSION_TTL_MS = 60 * 60 * 1000;
const MIN_TOKEN_LENGTH = 24;

function log(...args) {
  console.error('[ds-note-http]', ...args);
}

function truthy(value) {
  return /^(1|true|yes|on)$/i.test(String(value ?? ''));
}

function splitList(value) {
  if (!value) return [];
  return String(value)
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function normalisePath(value) {
  const path = String(value || DEFAULT_PATH).trim();
  if (!path.startsWith('/') || path.includes('?') || path.includes('#')) {
    throw new Error('HTTP path must start with "/" and contain no query or fragment');
  }
  return path.length > 1 ? path.replace(/\/+$/, '') : path;
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const take = () => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      index += 1;
      return value;
    };
    switch (arg) {
      case '--host':
        args.host = take();
        break;
      case '--port':
        args.port = take();
        break;
      case '--path':
        args.path = take();
        break;
      case '--token-file':
        args.tokenFile = take();
        break;
      case '--allow-origin':
        args.allowedOrigins = [...(args.allowedOrigins ?? []), take()];
        break;
      case '--public-host':
        args.publicHosts = [...(args.publicHosts ?? []), take()];
        break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      case '--version':
        args.version = true;
        break;
      case '--check':
        args.check = true;
        break;
      case '--generate-token':
        args.generateToken = true;
        break;
      case '--config':
        args.config = take();
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return args;
}

function readToken(tokenFile, tokenValue) {
  const token = tokenFile ? readFileSync(tokenFile, 'utf8').trim() : String(tokenValue ?? '').trim();
  if (!token) return null;
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`the HTTP bearer token must be at least ${MIN_TOKEN_LENGTH} characters`);
  }
  return token;
}

function isLoopback(host) {
  return ['127.0.0.1', '::1', 'localhost'].includes(host.toLowerCase());
}

export function resolveHttpConfig({ env = process.env, argv = [] } = {}) {
  const args = parseArgs(argv);
  if (args.help || args.version || args.generateToken) {
    return { args };
  }

  const host = args.host ?? env.DS_NOTE_HTTP_HOST ?? DEFAULT_HOST;
  const port = Number(args.port ?? env.DS_NOTE_HTTP_PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('HTTP port must be an integer from 0 to 65535');
  }

  const path = normalisePath(args.path ?? env.DS_NOTE_HTTP_PATH ?? DEFAULT_PATH);
  const token = readToken(
    args.tokenFile ?? env.DS_NOTE_HTTP_TOKEN_FILE,
    env.DS_NOTE_HTTP_TOKEN,
  );
  const requireAuth = truthy(env.DS_NOTE_HTTP_REQUIRE_AUTH) || Boolean(token);
  if (!isLoopback(host) && !token) {
    throw new Error(
      'Refusing to bind the HTTP MCP server to a non-loopback address without a bearer token. ' +
        'Set DS_NOTE_HTTP_TOKEN_FILE (preferred) or DS_NOTE_HTTP_TOKEN, or bind 127.0.0.1 and use a tunnel.',
    );
  }
  if (requireAuth && !token) {
    throw new Error(
      'DS_NOTE_HTTP_REQUIRE_AUTH is set but no token was provided. Set DS_NOTE_HTTP_TOKEN_FILE or DS_NOTE_HTTP_TOKEN.',
    );
  }

  const allowedOrigins = [
    ...splitList(env.DS_NOTE_HTTP_ALLOWED_ORIGINS),
    ...(args.allowedOrigins ?? []),
  ];
  const publicHosts = [
    ...splitList(env.DS_NOTE_HTTP_PUBLIC_HOST),
    ...(args.publicHosts ?? []),
  ];

  return {
    args,
    host,
    port,
    path,
    token,
    requireAuth,
    allowedOrigins,
    publicHosts,
    bodyLimit: DEFAULT_BODY_LIMIT,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxConcurrent: DEFAULT_MAX_CONCURRENT,
  };
}

function hostnameOf(hostHeader) {
  if (!hostHeader) return '';
  const value = String(hostHeader).trim();
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end === -1 ? '' : value.slice(1, end).toLowerCase();
  }
  return value.split(':')[0].toLowerCase();
}

function buildAllowedHosts(httpConfig) {
  const allowed = new Set(['127.0.0.1', 'localhost', '::1', osHostname().toLowerCase()]);
  if (httpConfig.host && httpConfig.host !== '0.0.0.0' && httpConfig.host !== '::') {
    allowed.add(httpConfig.host.toLowerCase());
  }
  for (const host of httpConfig.publicHosts) allowed.add(host.toLowerCase());
  return allowed;
}

function originAllowed(origin, allowedOrigins) {
  if (origin === undefined) return true;
  if (typeof origin !== 'string' || origin === '') return false;
  const normalized = origin.replace(/\/+$/, '').toLowerCase();
  return allowedOrigins.some((candidate) => candidate.replace(/\/+$/, '').toLowerCase() === normalized);
}

function bearerMatches(header, token) {
  if (!token) return true;
  if (typeof header !== 'string') return false;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return false;
  const presented = match[1].trim();
  const expected = token.trim();
  const left = createHash('sha256').update(presented).digest();
  const right = createHash('sha256').update(expected).digest();
  return timingSafeEqual(left, right);
}

function sendJson(response, status, body, extraHeaders = {}) {
  const data = JSON.stringify(body);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  response.end(data);
}

function sendEmpty(response, status, extraHeaders = {}) {
  response.writeHead(status, {
    'Content-Length': '0',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  response.end();
}

function readBody(request, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        // Keep draining instead of destroying the socket, so the 413 response
        // can still be delivered to the client.
        request.removeAllListeners('data');
        request.resume();
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

/**
 * @param {object} options
 * @param {object} options.config     Note Station connection configuration
 * @param {object} options.httpConfig resolved HTTP settings
 * @param {(...args: any[]) => void} [options.logger]
 */
export function createHttpServer({ config, httpConfig, logger = log }) {
  const allowedHosts = buildAllowedHosts(httpConfig);
  const dispatcher = createMcpDispatcher({ config, log: logger });
  const sessions = new Map();
  let active = 0;

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (now - session.lastSeen > SESSION_TTL_MS) sessions.delete(id);
    }
  }, 5 * 60 * 1000);
  cleanup.unref?.();

  const server = createServer(async (request, response) => {
    // Every response is JSON or empty; never let a proxy cache it.
    response.setHeader('Cache-Control', 'no-store');

    if (!hostnameOf(request.headers.host) || !allowedHosts.has(hostnameOf(request.headers.host))) {
      sendJson(response, 403, { error: 'invalid host' });
      return;
    }
    if (!originAllowed(request.headers.origin, httpConfig.allowedOrigins)) {
      sendJson(response, 403, { error: 'origin not allowed' });
      return;
    }
    if (request.headers.origin !== undefined) {
      // The origin passed the allowlist above. A browser client also needs to be
      // told so, and to be allowed to read the session id it must send back.
      response.setHeader('Access-Control-Allow-Origin', request.headers.origin);
      response.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
      response.setHeader('Vary', 'Origin');
    }

    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname === '/healthz' && request.method === 'GET') {
      sendJson(response, 200, {
        ok: true,
        name: SERVER_NAME,
        version: VERSION,
        auth: Boolean(httpConfig.token),
        sessions: sessions.size,
      });
      return;
    }

    if (url.pathname !== httpConfig.path) {
      sendJson(response, 404, { error: 'not found' });
      return;
    }

    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
        'Access-Control-Allow-Headers':
          'Authorization, Content-Type, Mcp-Session-Id, MCP-Protocol-Version',
        'Access-Control-Max-Age': '600',
        'Content-Length': '0',
      });
      response.end();
      return;
    }

    if (!bearerMatches(request.headers.authorization, httpConfig.token)) {
      sendJson(
        response,
        401,
        { error: 'unauthorized' },
        { 'WWW-Authenticate': 'Bearer realm="ds-note-mcp"' },
      );
      return;
    }

    if (request.method === 'GET') {
      // Server-initiated SSE streams are not offered. The MCP specification
      // allows a 405 here, and every request/response flow works without them.
      sendJson(response, 405, { error: 'method not allowed' }, { Allow: 'POST, DELETE, OPTIONS' });
      return;
    }

    if (request.method === 'DELETE') {
      const id = request.headers['mcp-session-id'];
      if (typeof id !== 'string' || !sessions.has(id)) {
        sendJson(response, 404, { error: 'unknown session' });
        return;
      }
      sessions.delete(id);
      sendEmpty(response, 204);
      return;
    }

    if (request.method !== 'POST') {
      sendJson(response, 405, { error: 'method not allowed' }, { Allow: 'POST, DELETE, OPTIONS' });
      return;
    }

    if (active >= httpConfig.maxConcurrent) {
      request.resume();
      sendJson(response, 429, { error: 'too many concurrent requests' }, { 'Retry-After': '1' });
      return;
    }
    active += 1;

    try {
      const declaredLength = Number(request.headers['content-length'] ?? 0);
      if (Number.isFinite(declaredLength) && declaredLength > httpConfig.bodyLimit) {
        request.resume();
        sendJson(response, 413, { error: 'request body too large' });
        return;
      }

      const protocolHeader = request.headers['mcp-protocol-version'];
      if (
        typeof protocolHeader === 'string' &&
        protocolHeader !== '' &&
        !SUPPORTED_PROTOCOLS.includes(protocolHeader)
      ) {
        sendJson(response, 400, { error: `unsupported MCP protocol version: ${protocolHeader}` });
        return;
      }

      let raw;
      try {
        raw = await readBody(request, httpConfig.bodyLimit);
      } catch (error) {
        if (!response.headersSent) {
          sendJson(response, error.status ?? 400, { error: error.message });
        }
        return;
      }

      let message;
      try {
        message = JSON.parse(raw);
      } catch {
        sendJson(response, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        });
        return;
      }

      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        sendJson(response, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request: expected one JSON-RPC object' },
        });
        return;
      }
      if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
        sendJson(response, 400, {
          jsonrpc: '2.0',
          id: message.id ?? null,
          error: { code: -32600, message: 'Invalid Request: jsonrpc 2.0 and method are required' },
        });
        return;
      }

      const isInitialize = message.method === 'initialize';
      let sessionId = request.headers['mcp-session-id'];

      if (isInitialize) {
        // A new initialize always starts a fresh session; an old header is
        // ignored rather than reused.
        sessionId = randomBytes(32).toString('hex');
        sessions.set(sessionId, { lastSeen: Date.now() });
      } else {
        if (typeof sessionId !== 'string' || !sessionId) {
          sendJson(response, 400, {
            jsonrpc: '2.0',
            id: message.id ?? null,
            error: { code: -32000, message: 'Mcp-Session-Id header is required' },
          });
          return;
        }
        const session = sessions.get(sessionId);
        if (!session) {
          sendJson(response, 404, {
            jsonrpc: '2.0',
            id: message.id ?? null,
            error: { code: -32001, message: 'Unknown or expired session' },
          });
          return;
        }
        if (Date.now() - session.lastSeen > SESSION_TTL_MS) {
          sessions.delete(sessionId);
          sendJson(response, 404, {
            jsonrpc: '2.0',
            id: message.id ?? null,
            error: { code: -32001, message: 'Session expired' },
          });
          return;
        }
        session.lastSeen = Date.now();
      }

      const responseMessage = await dispatcher.handle(message);
      const headers = isInitialize ? { 'Mcp-Session-Id': sessionId } : {};

      if (!responseMessage) {
        // Notifications and client responses get 202 with no body.
        sendEmpty(response, 202, headers);
        return;
      }

      sendJson(response, 200, responseMessage, headers);
    } catch (error) {
      logger(`request failed: ${error.message}`);
      if (!response.headersSent) {
        sendJson(response, 500, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32603, message: 'Internal error' },
        });
      }
    } finally {
      active -= 1;
    }
  });

  // Node's own guards, in addition to our body limit.
  server.requestTimeout = httpConfig.timeoutMs;
  server.headersTimeout = Math.min(30_000, httpConfig.timeoutMs);
  server.keepAliveTimeout = 65_000;

  return {
    server,
    sessions,
    listen() {
      return new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server.off('error', onError);
          const address = server.address();
          resolve({
            host: typeof address === 'object' && address ? address.address : httpConfig.host,
            port: typeof address === 'object' && address ? address.port : httpConfig.port,
          });
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(httpConfig.port, httpConfig.host);
      });
    },
    async close() {
      clearInterval(cleanup);
      sessions.clear();
      await new Promise((resolve) => server.close(resolve));
      await dispatcher.close();
    },
  };
}

function usage() {
  return `DS Note — Streamable HTTP MCP server

Usage: node variants/http/server.mjs [options]

Options:
  --host <address>        Bind address (default 127.0.0.1)
  --port <number>         Port, 0 picks a free one (default 8787)
  --path <path>           MCP endpoint path (default /mcp)
  --token-file <path>     File containing the bearer token (preferred)
  --allow-origin <url>    Allow this Origin (repeatable)
  --public-host <name>    Allow this Host when behind an HTTPS tunnel (repeatable)
  --check                 Validate configuration and exit
  --generate-token        Print a new random bearer token and exit
  --version               Print the version
  --help                  Show this help

Environment:
  DS_NOTE_HTTP_HOST, DS_NOTE_HTTP_PORT, DS_NOTE_HTTP_PATH
  DS_NOTE_HTTP_TOKEN_FILE (preferred), DS_NOTE_HTTP_TOKEN
  DS_NOTE_HTTP_REQUIRE_AUTH=1
  DS_NOTE_HTTP_ALLOWED_ORIGINS=https://claude.ai,https://claude.com
  DS_NOTE_HTTP_PUBLIC_HOST=notes.example.com

The Note Station connection uses the same DS_NOTE_* variables as the stdio
server. A non-loopback bind requires a bearer token. TLS terminates at a
user-operated tunnel or reverse proxy; this process speaks plain HTTP.
`;
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (invokedDirectly) {
  let httpConfig;
  try {
    httpConfig = resolveHttpConfig({ argv: process.argv.slice(2) });
  } catch (error) {
    log(`configuration error: ${error.message}`);
    process.exit(2);
  }

  if (httpConfig.args?.help) {
    process.stdout.write(usage());
    process.exit(0);
  }
  if (httpConfig.args?.version) {
    process.stdout.write(`${VERSION}\n`);
    process.exit(0);
  }
  if (httpConfig.args?.generateToken) {
    process.stdout.write(`${randomBytes(32).toString('base64url')}\n`);
    process.exit(0);
  }

  let config;
  try {
    config = readConfigFromArgs(process.argv.slice(2)) ?? configFromEnv();
  } catch (error) {
    log(`configuration error: ${error.message}`);
    process.exit(2);
  }

  if (httpConfig.args?.check) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          bind: `${httpConfig.host}:${httpConfig.port}`,
          path: httpConfig.path,
          authentication: httpConfig.token ? 'bearer' : 'none (loopback only)',
          allowedOrigins: httpConfig.allowedOrigins,
          publicHosts: httpConfig.publicHosts,
        },
        null,
        2,
      )}\n`,
    );
    process.exit(0);
  }

  const app = createHttpServer({ config, httpConfig });
  app
    .listen()
    .then(({ host, port }) => {
      log(`listening on http://${host}:${port}${httpConfig.path}`);
      log(`authentication: ${httpConfig.token ? 'bearer token required' : 'none (loopback only)'}`);
      log('TLS is provided by the tunnel or reverse proxy in front of this process.');
    })
    .catch((error) => {
      log(`could not start: ${error.message}`);
      process.exit(1);
    });

  const shutdown = () => {
    app.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
