# Claude Web via a remote Streamable HTTP MCP server

Claude Web (claude.ai) connects to **remote** MCP servers only. This repository
ships `variants/http/server.mjs`, a dependency-free Streamable HTTP adapter that
reuses the same tool catalog, authentication and safety rules as the stdio
server.

## Security boundary

- Default bind is `127.0.0.1`. A non-loopback bind without a bearer token
  refuses to start.
- Generate a token: `node variants/http/server.mjs --generate-token`
- Store it in a file (mode 0600) and pass `--token-file` or
  `DS_NOTE_HTTP_TOKEN_FILE`.
- `Origin` headers are rejected unless allowlisted with
  `DS_NOTE_HTTP_ALLOWED_ORIGINS` (comma list, e.g.
  `https://claude.ai,https://claude.com`).
- `Host` headers are checked against loopback, the bind host and any public
  hostname added with `--public-host` / `DS_NOTE_HTTP_PUBLIC_HOST`. Set this to
  the hostname Claude will use.
- Request bodies are capped at 1 MiB, requests time out after 120 s, and
  concurrency is bounded to 8.
- Sessions expire after 1 hour of inactivity. `DELETE` ends a session.
- Credentials (DSM password, trusted-device token) are never logged.

## Start locally

```bash
export DS_NOTE_HTTP_TOKEN_FILE=/secure/path/ds-note.http.token
node variants/http/server.mjs --check
node variants/http/server.mjs
# listening on http://127.0.0.1:8787/mcp
```

## Expose over HTTPS (required by Claude Web)

Claude Web reaches the server from Anthropic's cloud over HTTPS on port 443.
TLS must terminate at a user-operated tunnel or reverse proxy in front of this
process. Example with Cloudflare Tunnel:

```bash
cloudflared tunnel --url http://127.0.0.1:8787
# note the https://*.trycloudflare.com URL
```

Set `DS_NOTE_HTTP_PUBLIC_HOST` to the tunnel hostname so the Host check passes,
and allow the Claude origins.

## Connect in Claude Web

1. Open Claude Web -> Settings -> Connectors -> Add custom connector.
2. URL: `https://<your-host>/mcp`
3. Authentication: request headers. Add
   `Authorization: Bearer <token from the token file>`.
4. Save and test a read-only call (`dsnote_status`).

## Removal

- Remove the connector in Claude Web.
- Stop the tunnel and the HTTP process.
- Delete the token file.

## Notes

- This repository does not ship a public HTTPS endpoint. Live verification
  against Claude Web requires hosting you control and has not been performed
  here.
- Server-initiated SSE streams are not offered; all requests use request/
  response JSON, which Claude Web supports.
