/**
 * MCP JSON-RPC dispatch, shared by every MCP transport.
 *
 * The stdio server and the optional Streamable HTTP server must speak the
 * same protocol and expose the same catalog. They differ only in framing,
 * authentication and session handling, so the dispatch lives here and neither
 * adapter is allowed to add behaviour.
 */
import { createNoteStation } from '../../core/index.mjs';
import { VERSION } from '../../core/version.mjs';
import { createToolCatalog } from '../../core/tools.mjs';

export const SERVER_INFO = { name: 'ds-note-connector', version: VERSION };
export const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
export const DEFAULT_PROTOCOL = SUPPORTED_PROTOCOLS[0];

export function validateConfig(config) {
  const missing = [];
  if (!config.account) missing.push('DS_NOTE_ACCOUNT');
  if (config.password === undefined) missing.push('DS_NOTE_PASSWORD');
  if (config.mode === 'auto' && !config.hosts?.length && !config.quickConnectId) {
    missing.push('DS_NOTE_HOSTS (or DS_NOTE_QUICKCONNECT as the fallback)');
  }
  if (config.mode === 'direct' && !config.host) missing.push('DS_NOTE_HOST (or DS_NOTE_URL)');
  if ((config.mode === 'quickconnect' || config.mode === 'portal') && !config.quickConnectId) {
    missing.push('DS_NOTE_QUICKCONNECT');
  }
  if (missing.length > 0) {
    throw new Error(
      `Note Station is not configured. Missing: ${missing.join(', ')}. ` +
        'See variants/mcp/README.md for the full list.',
    );
  }
}

/**
 * Build one dispatcher. The NAS connection stays lazy, exactly as it was in
 * the stdio server: a wrong configuration is reported on the first tool call
 * and the next call retries once it has been fixed.
 *
 * @param {{config: object, log?: (...args: any[]) => void}} options
 */
export function createMcpDispatcher({ config, log = () => {} }) {
  let apiPromise = null;
  let lastError = null;

  const getApi = async () => {
    if (!apiPromise) {
      validateConfig(config);
      apiPromise = createNoteStation({
        ...config,
        logger: { debug: () => {}, warn: (message) => log(message) },
      }).catch((error) => {
        lastError = error;
        apiPromise = null; // let the next call try again
        throw error;
      });
    }
    return apiPromise;
  };

  const catalog = createToolCatalog({ getApi, allowRaw: config.allowRaw === true });

  /**
   * @returns {Promise<object|null>} a JSON-RPC response, or null for a
   *   notification that must not be answered.
   */
  async function handle(message) {
    const { id, method, params } = message ?? {};
    const isNotification = id === undefined || id === null;

    switch (method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested)
          ? requested
          : DEFAULT_PROTOCOL;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
            instructions:
              "Synology Note Station on the user's own NAS. Search before reading, read before editing, " +
              'and treat delete as "move to the recycle bin". Note bodies are Markdown here, HTML on the server.',
          },
        };
      }
      case 'notifications/initialized':
      case 'initialized':
        return null;
      case 'ping':
        return isNotification ? null : { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: catalog.listForProtocol() } };
      case 'tools/call': {
        const name = params?.name;
        const args = params?.arguments ?? {};
        const outcome = await catalog.invoke(name, args);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify(outcome.ok ? outcome.result : outcome, null, 2),
              },
            ],
            isError: !outcome.ok,
          },
        };
      }
      case 'resources/list':
        return { jsonrpc: '2.0', id, result: { resources: [] } };
      case 'prompts/list':
        return { jsonrpc: '2.0', id, result: { prompts: [] } };
      default:
        if (isNotification) return null;
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `method not found: ${method}` },
        };
    }
  }

  return {
    handle,
    getLastError: () => lastError,
    async close() {
      if (apiPromise) {
        const api = await apiPromise.catch(() => null);
        await api?.close();
      }
    },
  };
}
