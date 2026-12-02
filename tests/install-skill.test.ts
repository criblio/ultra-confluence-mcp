import { describe, it, expect } from "vitest";
import { SKILL_CONTENT } from "../src/cli/install-skill.js";

describe("install-skill content", () => {
  // The npm package, not a github: spec: npx reinstalls a github: spec
  // from its branch head, whose dependencies a lagging registry mirror
  // may not have yet.
  it("runs the CLI from the npm package", () => {
    expect(SKILL_CONTENT).toContain("npx -y -p ultra-confluence-mcp confluence-cli");
    expect(SKILL_CONTENT).toContain("npm install -g ultra-confluence-mcp");
    expect(SKILL_CONTENT).not.toContain("github:");
  });
});
