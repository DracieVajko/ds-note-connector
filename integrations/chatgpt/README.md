# ChatGPT Web via the official OpenAI Secure MCP Tunnel

This connector already speaks MCP over stdio, which is exactly what the official
`openai/tunnel-client` can expose to ChatGPT Web. No custom tunnel protocol is
implemented here; the steps below use the published `tunnel-client` binary.

## Prerequisites

- A ChatGPT plan with custom MCP connectors enabled.
- `tunnel-client` installed (`brew install openai/tap/tunnel-client` or the
  release archive from https://github.com/openai/tunnel-client/releases).
- An OpenAI control-plane API key (`CONTROL_PLANE_API_KEY`) and a tunnel id
  (`CONTROL_PLANE_TUNNEL_ID`, format `tunnel_` + 32 characters).
- This connector installed locally and working over stdio (see the root README).

## One-time setup

```bash
# 1. Generate a profile from the official stdio sample.
tunnel-client init \
  --sample sample_mcp_stdio_local \
  --profile ds-note \
  --tunnel-id tunnel_<32 characters> \
  --mcp-command "node /absolute/path/to/ds-note-connector/variants/mcp/server.mjs"

# 2. Export the control-plane credentials.
export CONTROL_PLANE_API_KEY=sk-...
export CONTROL_PLANE_TUNNEL_ID=tunnel_<32 characters>

# 3. Verify the local target and the tunnel configuration.
tunnel-client doctor --profile ds-note --explain

# 4. Start the tunnel (keep this process running).
tunnel-client run --profile ds-note
```

The stdio target must receive its own configuration through environment
variables (DS_NOTE_*). Put them in the shell that runs `tunnel-client run`, or
in a wrapper script referenced by `--mcp-command`.

## Verification

- `tunnel-client doctor --profile ds-note --explain` reports a healthy local
  target.
- ChatGPT Web shows the connector as connected and lists the connector's tools.
- A read-only tool call (for example `dsnote_status`) succeeds.

## Removal

- Stop `tunnel-client run`.
- Delete the profile: `tunnel-client profile delete ds-note` (or remove the
  profile file under the tunnel-client config directory).
- Remove the connector from ChatGPT Web's connector list.

## Notes

- One active ChatGPT client per tunnel id. Use a distinct tunnel id per
  connector or per machine.
- Never put DSM passwords, TickTick tokens or Tuya API keys in the tunnel
  profile. They stay in the local environment of the stdio process.
- Live verification against ChatGPT Web requires the credentials above and has
  not been performed in this repository.
