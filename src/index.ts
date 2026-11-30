#!/usr/bin/env node

import { createRequire } from "node:module";

import {
  fromJsonSchema,
  McpServer,
  ResourceTemplate,
  type JsonSchemaType,
  type ReadResourceResult,
} from "@modelcontextprotocol/server";
import { startStdioServer } from "ultra-mcp-toolkit/stdio";
import {
  getConfig,
  getToolFilterConfig,
  getTrimConfig,
  ToolFilterConfig,
  TrimConfig,
} from "./config.js";
import { ConfluenceClient, ConfluenceApiError } from "./auth/confluence-client.js";
import { getFilteredTools, handleTool } from "./tools/index.js";
import { prunePageCache } from "./core/page-cache.js";
import {
  resourceDefinitions,
  resourceTemplates,
  handleResource,
} from "./resources/index.js";

// Reported to clients in `initialize`; read from package.json (one level
// up from both src/ and build/). It was hard-coded as "1.0.0".
const SERVER_VERSION: string = (
  createRequire(import.meta.url)("../package.json") as { version: string }
).version;

// Initialize Confluence client (will be created on first use)
let confluenceClient: ConfluenceClient | null = null;

function getClient(): ConfluenceClient {
  if (!confluenceClient) {
    const config = getConfig();
    confluenceClient = new ConfluenceClient(config);
  }
  return confluenceClient;
}

// Cache tool filter and trim config at startup
const toolFilterConfig: ToolFilterConfig = getToolFilterConfig();
const trimConfig: TrimConfig = getTrimConfig();
const filteredTools = getFilteredTools(toolFilterConfig);

if (trimConfig.disabled) {
  console.error("Response trimming disabled (CONFLUENCE_DISABLE_TRIM)");
}

// Log filtering info if any filtering is active
if (toolFilterConfig.enabledCategories.length > 0) {
  console.error(
    `Tool categories enabled: ${toolFilterConfig.enabledCategories.join(", ")}`
  );
}
if (toolFilterConfig.disabledTools.length > 0) {
  console.error(
    `Tools disabled: ${toolFilterConfig.disabledTools.join(", ")}`
  );
}
if (filteredTools.length < 50) {
  // Only log if significantly filtered
  console.error(`Total tools available: ${filteredTools.length}`);
}

// Builds one MCP server (SDK v2 `McpServer`). The toolkit's stdio helper
// calls it per connection, plus once for a discarded `server/discover`
// probe, and serves both the 2025-11-25 and 2026-07-28 protocol
// revisions. The client and configs above are shared. McpServer
// validates arguments against each tool's schema before the handler
// runs (tests/schema-validation.test.ts) and answers unknown tools itself.
function createServer(): McpServer {
  const mcp = new McpServer({ name: "ultra-confluence-mcp", version: SERVER_VERSION });

  for (const tool of filteredTools) {
    mcp.registerTool(
      tool.name,
      { description: tool.description, inputSchema: fromJsonSchema(tool.inputSchema as JsonSchemaType) },
      async (args) => {
        try {
          const result = await handleTool(
            getClient(),
            tool.name,
            (args ?? {}) as Record<string, unknown>,
            toolFilterConfig,
            trimConfig
          );
          return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
        } catch (error) {
          return toolError(error);
        }
      }
    );
  }

  const read = async (uri: URL): Promise<ReadResourceResult> => {
    try {
      return await handleResource(getClient(), uri.href);
    } catch (error) {
      if (error instanceof ConfluenceApiError) {
        throw new Error(`Confluence API error (${error.statusCode}): ${error.message}`);
      }
      throw error;
    }
  };
  for (const r of resourceDefinitions) {
    mcp.registerResource(r.name, r.uri, { description: r.description, mimeType: r.mimeType }, read);
  }
  for (const t of resourceTemplates) {
    mcp.registerResource(
      t.name,
      new ResourceTemplate(t.uriTemplate, { list: undefined }),
      { description: t.description, mimeType: t.mimeType },
      (uri) => read(uri)
    );
  }

  return mcp;
}

function toolError(error: unknown) {
  const payload =
    error instanceof ConfluenceApiError
      ? { error: error.message, statusCode: error.statusCode, details: error.response }
      : { error: error instanceof Error ? error.message : "Unknown error occurred" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    isError: true,
  };
}

// Start the server
async function main() {
  await startStdioServer({
    createServer,
    banner: "Confluence MCP server running on stdio",
  });

  // Best-effort prune of stale on-disk page cache entries. Fire-and-
  // forget so a cold cache with thousands of entries can't delay the
  // MCP transport from accepting traffic. Errors are logged inside
  // prunePageCache.
  void prunePageCache().catch((err) => {
    console.error("[ultra-confluence-mcp] prunePageCache rejected:", err);
  });
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
