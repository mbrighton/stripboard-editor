#!/usr/bin/env node
// Entry point the MCP client spawns. stdout carries the protocol, so
// nothing here or in the files it imports may write to it.

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { DEFAULT_ORIGINS, DEFAULT_PORTS } from "../../frontend/features/agent/protocol";
import { Relay } from "./relay";
import { createServer } from "./server";

async function main() {
  const port = Number(process.env.STRIPBOARD_MCP_PORT);
  const extra = (process.env.STRIPBOARD_MCP_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const timeout = Number(process.env.STRIPBOARD_MCP_TIMEOUT_MS);
  const slow = Number(process.env.STRIPBOARD_MCP_SLOW_TIMEOUT_MS);
  const relay = new Relay({
    ports: Number.isInteger(port) && port > 0 ? [port] : DEFAULT_PORTS,
    origins: [...DEFAULT_ORIGINS, ...extra],
    callTimeoutMs: timeout > 0 ? timeout : undefined,
    slowTimeoutMs: slow > 0 ? slow : undefined,
  });
  await relay.start();
  const server = createServer(relay);
  await server.connect(new StdioServerTransport());
  const quit = () => relay.close().finally(() => process.exit(0));
  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);
  process.stdin.on("close", quit);
}

main().catch((e) => {
  console.error(`[stripboard-mcp] ${e instanceof Error ? e.stack : e}`);
  process.exit(1);
});
