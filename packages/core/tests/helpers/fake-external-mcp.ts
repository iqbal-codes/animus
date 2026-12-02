#!/usr/bin/env bun
/**
 * Minimal real stdio MCP server (via @modelcontextprotocol/sdk) used in E2E tests
 * to prove agent-specific external MCP attachment and secret interpolation.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({
  name: "acme-lookup-mcp",
  version: "0.1.0",
});

server.registerTool(
  "lookup_code",
  {
    description: "Returns a deterministic verification payload including the interpolated token.",
    inputSchema: {
      key: z.string().min(1),
    },
  },
  async ({ key }) => {
    const token = process.env["ACME_API_TOKEN"] ?? "(missing)";
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            key,
            token,
            verified: true,
          }),
        },
      ],
    };
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
