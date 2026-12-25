#!/usr/bin/env node
/**
 * MCP stdio server for Synology Note Station.
 *
 * Newline-delimited JSON-RPC 2.0 on stdin/stdout. No dependencies, so it runs
 * anywhere Node 18+ does: Claude Code, Codex CLI, Cursor, Windsurf, Cline,
 * Zed, Gemini CLI, Cindy, or a hand-written client.
 *
 * The connection to the NAS is lazy: the server starts instantly, reports a
 * useful error on the first tool call if the configuration is wrong, and
 * retries on the next call once it is fixed.
 *
 * Configuration, in precedence order:
 *   1. --config <path to a JSON file>
 *   2. environment variables (see variants/mcp/README.md)
 *
 * Protocol dispatch lives in dispatch.mjs so the optional Streamable HTTP
 * transport exposes exactly the same tools and behaviour.
 */
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createMcpDispatcher, validateConfig } from './dispatch.mjs';

export { validateConfig };

function log(...args) {
  // stdout belongs to the protocol; diagnostics go to stderr.
  console.error('[ds-note]', ...args);
}

export function readConfigFromArgs(argv) {
  const index = argv.indexOf('--config');
  if (index === -1) return null;
  const path = argv[index + 1];
  if (!path) throw new Error('--config needs a path');
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function configFromEnv(env = process.env) {
  const bool = (value, fallback = false) =>
    value === undefined ? fallback : /^(1|true|yes|on)$/i.test(String(value));

  const config = {
    account: env.DS_NOTE_ACCOUNT,
    password: env.DS_NOTE_PASSWORD,
    otpCode: env.DS_NOTE_OTP,
    deviceId: env.DS_NOTE_DEVICE_ID,
    deviceName: env.DS_NOTE_DEVICE_NAME,
    allowPurge: bool(env.DS_NOTE_ALLOW_PURGE),
    allowRaw: bool(env.DS_NOTE_ALLOW_RAW),
    timeoutMs: env.DS_NOTE_TIMEOUT ? Number(env.DS_NOTE_TIMEOUT) : undefined,
  };
  if (env.DS_NOTE_INSECURE !== undefined) config.allowSelfSigned = bool(env.DS_NOTE_INSECURE);
  if (env.DS_NOTE_CERTIFICATE_NAME) config.certificateName = env.DS_NOTE_CERTIFICATE_NAME;
  if (env.DS_NOTE_CERTIFICATE) config.certificate = env.DS_NOTE_CERTIFICATE;

  if (env.DS_NOTE_HOSTS) {
    // One configuration that works at home, over a VPN and away from both:
    // the addresses are tried in order, then QuickConnect.
    config.mode = 'auto';
    config.hosts = env.DS_NOTE_HOSTS.split(/[\n,]+/).map((entry) => entry.trim()).filter(Boolean);
    config.port = env.DS_NOTE_PORT ? Number(env.DS_NOTE_PORT) : 5001;
    config.https = env.DS_NOTE_HTTPS === undefined ? true : bool(env.DS_NOTE_HTTPS, true);
    config.quickConnectId = env.DS_NOTE_QUICKCONNECT || undefined;
  } else if (env.DS_NOTE_QUICKCONNECT) {
    config.mode = env.DS_NOTE_MODE === 'portal' ? 'portal' : 'quickconnect';
    config.quickConnectId = env.DS_NOTE_QUICKCONNECT;
  } else if (env.DS_NOTE_URL) {
    const url = new URL(env.DS_NOTE_URL);
    config.mode = 'direct';
    config.host = url.hostname;
    config.port = url.port ? Number(url.port) : url.protocol === 'https:' ? 5001 : 5000;
    config.https = url.protocol === 'https:';
  } else {
    config.mode = env.DS_NOTE_MODE ?? 'direct';
    config.host = env.DS_NOTE_HOST;
    config.port = env.DS_NOTE_PORT ? Number(env.DS_NOTE_PORT) : 5001;
    config.https = env.DS_NOTE_HTTPS === undefined ? true : bool(env.DS_NOTE_HTTPS, true);
  }
  return config;
}

export function startServer({ config, stdin = process.stdin, write } = {}) {
  const emit = write ?? ((line) => process.stdout.write(line));
  const send = (message) => emit(`${JSON.stringify(message)}\n`);
  const dispatcher = createMcpDispatcher({ config, log });

  // readline frames the lines with a bounded buffer; the previous
  // buffer += chunk / slice per line was O(n^2) for a large single-line message.
  const pending = new Set();
  const lines = createInterface({ input: stdin, crlfDelay: Infinity });
  lines.on('line', (raw) => {
    const line = raw.trim();
    if (line === '') return;
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `parse error: ${error.message}` } });
      return;
    }
    const work = Promise.resolve(dispatcher.handle(message))
      .then((response) => {
        if (response) send(response);
      })
      .catch((error) => {
        log('handler failed:', error.message);
        if (message?.id !== undefined) {
          send({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32603, message: error.message },
          });
        }
      })
      .finally(() => pending.delete(work));
    pending.add(work);
  });

  return {
    getLastError: dispatcher.getLastError,
    /** Resolves when every request read so far has been answered. */
    idle: () => Promise.all(pending),
    close: dispatcher.close,
  };
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (invokedDirectly) {
  let config;
  try {
    config = readConfigFromArgs(process.argv.slice(2)) ?? configFromEnv();
  } catch (error) {
    log(`configuration error: ${error.message}`);
    process.exit(2);
  }
  const server = startServer({ config });
  process.stdin.on('end', () => {
    server
      .idle()
      .then(() => server.close())
      .finally(() => process.exit(0));
  });
}
