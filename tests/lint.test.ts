import { relative } from "node:path";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

describe("Obsidian ESLint (eslint-plugin-obsidianmd)", () => {
  it(
    "passes with zero errors and zero warnings across plugin source and metadata",
    async () => {
      const eslint = new ESLint({ cwd: process.cwd() });
      const results = await eslint.lintFiles(["."]);

      // Guard against misconfigured ignores silently skipping plugin files.
      expect(results.length).toBeGreaterThan(0);

      const problems: string[] = [];
      for (const result of results) {
        const rel = relative(process.cwd(), result.filePath).replace(/\\/g, "/");
        for (const msg of result.messages) {
          const level = msg.severity === 2 ? "error" : "warn";
          problems.push(
            `${rel}:${msg.line}:${msg.column} [${level}] ${msg.message} (${msg.ruleId ?? "unknown"})`,
          );
        }
      }

      expect(problems).toEqual([]);
    },
    30_000,
  );
});
