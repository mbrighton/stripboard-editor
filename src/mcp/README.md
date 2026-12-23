# stripboard-mcp

A small local MCP server that lets an LLM client (Claude Code, Claude Desktop) edit the design open in a Stripboard Editor browser tab. It uses the client's own login. This project holds no API key.

```
MCP client --stdio--> stripboard-mcp --WebSocket, 127.0.0.1--> editor tab (features/agent/bridge.ts)
```

The relay holds no design logic. It lists the tools from `src/frontend/features/agent/schema.ts`, forwards each call to the paired tab, and returns the tab's answer. The tab runs the call against the live project store.

## Build and test

```
cd src/mcp
npm install
npm run build     # writes dist/ (ignored by git)
npm test          # builds, then runs the end-to-end test
```

## Set up a client

Use absolute paths. Replace `/path/to/stripboard-editor` with the folder you cloned this repo into.

Claude Code:

```
claude mcp add stripboard -- node /path/to/stripboard-editor/src/mcp/dist/mcp/src/index.js
```

Claude Desktop, in `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "stripboard": {
      "command": "node",
      "args": ["/path/to/stripboard-editor/src/mcp/dist/mcp/src/index.js"]
    }
  }
}
```

The editor shows the Agent button only when it is built with `NEXT_PUBLIC_AGENT=1` (`start_dev.sh` sets it; with plain `npm run dev`, set it yourself). A build without it ships none of the feature.

Then, in the client, ask it to connect to the editor and give it the pairing code the editor shows under Connect agent (16 letters and digits in groups of four, copied or read out). The editor panel is phase 3; until then the code comes from `Bridge.code` (`features/agent/bridge.ts`).

## Approving changes

The editor panel has an **Ask me before each change** switch, on by default. While it is on, every write the assistant asks for (including wires, cuts and auto-layout) waits in the panel with a plain description and Apply and Reject buttons; nothing changes until you choose. A rejected change is reported back to the assistant as a refusal. Each change carries a short reason from the assistant, shown on the card as "Why:" and in the feed. Related changes can be bundled by the assistant (`propose_changes`): you see one card listing every step and approve once; it is applied all or nothing and undone as one step. Reads are never held. If you edit the design while a change waits, the change is refused as out of date rather than overwriting your edit. Switch it off to let the assistant work without asking, or use Read only to stop all changes.

## Settings (environment variables)

| Variable | Meaning |
|---|---|
| `STRIPBOARD_MCP_PORT` | Listen on this one port. Default: the first free port in 47890-47899. The tab dials all of them. |
| `STRIPBOARD_MCP_ORIGINS` | Extra page origins to accept, comma separated. Default: `https://stripboard-editor.com`, `http://localhost:3000`, `http://127.0.0.1:3000`. |
| `STRIPBOARD_MCP_TIMEOUT_MS` | How long to wait for the tab to answer one call. Default 30000. |
| `STRIPBOARD_MCP_SLOW_TIMEOUT_MS` | The same for slow tools (auto-layout). Default 600000. |

## Security

- Listens on `127.0.0.1` only. A page from any other origin, or a client that sends no origin, is refused.
- One tab at a time, bound by the pairing code. Five wrong codes lock pairing for a minute.
- The code carries 80 bits and never leaves the tab or the relay. Both sides prove they know it with HMAC-SHA256 over fresh nonces, in both directions: the tab checks the relay's proof, and the relay checks the tab's, before anything runs. A program that only listens on a relay port cannot drive the editor. A program that fakes an origin cannot pair, and any proof it is sent is useless for guessing the code offline, because 80 bits is out of reach.
- The proofs also cover the relay port. A program that listens on another port and forwards the handshake to the real relay (a relay-in-the-middle) changes the port, so neither side accepts.
- Five wrong proofs make the tab show a new code, so a confused user gets a fresh one.
- Calls and results are not signed with a session key. A program that could take over the very same `127.0.0.1` port the relay uses could still read the link; the OS does not allow two listeners on one port.
- Anything running as the same user on this machine can still open the relay's port; the code is what stops it pairing.
- Logs go to stderr. stdout carries the MCP protocol, so nothing may write to it.
- Browser notes: Chrome and Firefox allow an HTTPS page to open `ws://127.0.0.1`; Chrome may ask for local-network permission. Safari blocks it, so Safari users run the editor locally.
