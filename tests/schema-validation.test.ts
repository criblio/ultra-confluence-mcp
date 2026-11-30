// MCP SDK v2's McpServer validates tool arguments against the listed
// inputSchema before the handler runs (v1 never did). Every tool's
// schema here is hand-written, so run each one through the SDK's own
// validator with the smallest arguments the schema itself says are valid.

import { fromJsonSchema, type JsonSchemaType } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";

import { getFilteredTools } from "../src/tools/index.js";

type Schema = Record<string, unknown>;

// A value the schema accepts: enum/const first, then the first anyOf or
// oneOf branch, then by type. Objects get their required properties only.
function sample(schema: Schema | undefined): unknown {
  if (!schema) return "x";
  if (Array.isArray(schema.enum)) return schema.enum[0];
  if ("const" in schema) return schema.const;
  for (const key of ["anyOf", "oneOf"] as const) {
    if (Array.isArray(schema[key])) return sample((schema[key] as Schema[])[0]);
  }
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case "string":
      return "x";
    case "integer":
    case "number":
      return typeof schema.minimum === "number" ? schema.minimum : 1;
    case "boolean":
      return true;
    case "array":
      return typeof schema.minItems === "number" && schema.minItems > 0 ? [sample(schema.items as Schema)] : [];
    case "object":
    default: {
      const props = (schema.properties ?? {}) as Record<string, Schema>;
      const required = (schema.required ?? []) as string[];
      return Object.fromEntries(required.map((k) => [k, sample(props[k])]));
    }
  }
}

async function issues(schema: unknown, args: unknown): Promise<string[]> {
  const r = await fromJsonSchema(schema as JsonSchemaType)["~standard"].validate(args);
  return "issues" in r && r.issues ? r.issues.map((i) => `${i.path?.join(".") ?? ""} ${i.message}`) : [];
}

const tools = getFilteredTools({ enabledCategories: [], disabledTools: [] });

describe("tool schemas under SDK v2 argument validation", () => {
  it("has tools to check", () => {
    expect(tools.length).toBeGreaterThan(10);
  });

  it("accept the minimal valid arguments for every tool", async () => {
    const failures: string[] = [];
    for (const tool of tools) {
      const args = sample(tool.inputSchema as Schema);
      const found = await issues(tool.inputSchema, args);
      if (found.length) failures.push(`${tool.name} ${JSON.stringify(args)}: ${found.join("; ")}`);
    }
    expect(failures).toEqual([]);
  });

  it("accept full=true on every tool that declares it", async () => {
    const failures: string[] = [];
    for (const tool of tools) {
      const schema = tool.inputSchema as Schema;
      if (!(schema.properties as Schema | undefined)?.full) continue;
      const found = await issues(schema, { ...(sample(schema) as object), full: true });
      if (found.length) failures.push(`${tool.name}: ${found.join("; ")}`);
    }
    expect(failures).toEqual([]);
  });

  it("still reject a missing required argument", async () => {
    const tool = tools.find((t) => ((t.inputSchema as Schema).required as string[] | undefined)?.length);
    expect(tool).toBeDefined();
    expect(await issues(tool!.inputSchema, {})).not.toEqual([]);
  });
});
