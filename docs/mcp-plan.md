# MCP integration plan

Goal: let an LLM client (Claude Code, Claude Desktop) work on a design together with the user, using the user's own Claude account. No API key is held by this project, and no chat window is built into the editor.

## Why the design looks like this

The editor's state lives in the browser. `useProjectStore` (Zustand) holds the live design, and the auto-layout solver runs in a browser Web Worker. The Django backend only stores JSON blobs. An MCP server that edited the stored JSON would have to reimplement net inference, placement and the solver on the server, and it would never see the user's unsaved edits.

A browser tab cannot be an MCP server, because MCP clients connect inward and a tab cannot accept inbound connections. But the tab can do all the work, with a thin relay in between.

```
Claude Code / Claude Desktop   (user's own login, user's own window)
        |  MCP over stdio
        v
stripboard-mcp relay           (small Node process the client spawns locally)
        |  WebSocket, 127.0.0.1 only
        v
Editor tab --> features/agent/tools.ts --> useProjectStore   (undo, nets, solver, branches)
```

- Every tool runs in the tab, so it sees unsaved edits and can use auto-layout, undo and branches.
- The relay holds no design logic. It lists the tools and forwards calls. Its tool schemas are generated from the same source as the tab's, so the two cannot drift.
- The conversation happens in the client's own window. The editor shows status and an activity feed only.
- Design data travels tab -> local relay -> the user's Claude client -> Anthropic. Nothing passes through the site's server.

## Connection options

| | Local relay (build first) | Hosted relay on the site (later, optional) |
|---|---|---|
| Client | Claude Code, Claude Desktop | Claude.ai custom connector |
| Needs | `node` on the user's machine | OAuth, an async Node service, accounts |
| Policy risk | Low, the user configures it | The account's admin must allow custom connectors |
| Privacy | Design stays on the machine | Design passes through the site's server |
| Effort | Small | Large |

## Pairing and security

- The tab's "Connect agent" button shows a pairing code (16 letters and digits, 80 bits, with a Copy button). The user gives Claude that code, and a `pair_editor` tool call hands it to the relay. No secrets live in config files. Neither side ever sends the code: each proves it with an HMAC over fresh nonces, in both directions. The relay accepts one tab, bound to that code, and locks pairing for a minute after five wrong codes.
- The relay listens on 127.0.0.1 only and checks the WebSocket `Origin` against stripboard-editor.com and localhost:3000.
- A read-only toggle in the tab disables every write tool.
- Project text (part names, notes) is untrusted. Tool results return it as data. No tool can delete projects, touch accounts or make network calls.

## Risks to check early

- **Browser rules.** The hosted site is HTTPS and the relay is plain `ws://127.0.0.1`. Chrome and Firefox allow that, and Chrome may show a local-network permission prompt. Safari blocks it, so Safari users would run the editor locally.
- **Data classification.** Keep designs with the login that created them.  

## Tool design

Tools speak in component labels and pin names, never coordinates. Hand-building a project file in coordinates is the error-prone part.

**Read:** `get_design_summary`, `list_components`, `get_netlist`, `get_board_state`, `get_strips`, `get_schematic`, `search_parts`, `check_design`, `get_selection`, `render_view`.

**Status:** the tool layer in `features/agent/` implements every tool below except `get_selection`, `render_view`, `run_auto_layout` and `highlight`. Those four need editor UI state (selection, canvas, the auto-layout worker) and arrive with the editor panel in phase 3.

**Write:** `add_component` (automatic free-spot placement), `connect` (net labels rather than routed wires), `set_value`, `set_package`, `rename_net`, `remove_component`, `place_on_board`, `add_board_wire`, `remove_board_wire`, `add_cut`, `remove_cut`, `run_auto_layout`, `highlight`, `undo`.

**Compound:** `add_circuit({parts, connections})` takes a netlist-style spec and lays it out in one step.

**Every write:**
- goes through `transact`, so one tool call is one undo step;
- is validated with `recalculateNets` before it commits;
- returns the new state revision, and rejects stale revisions with a fresh summary, so a user edit made mid-turn is never overwritten.

Also exposed over MCP: the existing guide and auto-layout docs as resources, and prompts such as "review my design".

## Editor panel

A status and control view, not a chat: connection state and the pairing code, an activity feed of what Claude changed with a per-step Undo, an Apply/Reject queue for approval mode, a read-only toggle and a Disconnect button.

## Phases

1. **Tool layer** in `src/frontend/features/agent/`, with unit tests in the style of `tests/*`.
2. **Relay** (done, see `src/mcp/README.md`) in `src/mcp/` using `@modelcontextprotocol/sdk`, with pairing, the origin check and a fake-tab test harness. Setup snippets for Claude Code (`claude mcp add`) and Desktop.
3. **Editor panel:** status, activity feed, approvals, read-only. First slice done: the Agent button and drawer (`features/agent/AgentPanel.tsx`, `features/agent/useAgentStore.ts`) with the pairing code and Copy, connection state, a read-only switch, an activity feed and Undo last change. `run_auto_layout` is done: the editor page registers its own auto-layout through `features/agent/browser.ts`, and the relay waits up to ten minutes for it. The approval queue is done: with "Ask me before each change" on (the default), each write waits in the panel for Apply or Reject; the relay is told the call is held and waits up to ten minutes. `propose_changes` bundles related steps into one approval, one undo step and one all-or-nothing rollback. Still to do: `get_selection`, `render_view` (`highlight` is done; it reuses the editor's own part and net highlight) (which fits with phase 4's branch mode).
4. **Collaboration:** branch mode through the existing merge review, revision checks, the agent's work highlighted on screen.
5. **Docs and ship:** agent docs, a What's New entry, an end-to-end test with the MCP Inspector.
6. **Hosted relay:** optional, only if Claude.ai connectors are wanted.

## Phase 1 scope

Read tools plus `add_circuit` first, since that is the path that replaces hand-built project JSON. Then the remaining write tools.
