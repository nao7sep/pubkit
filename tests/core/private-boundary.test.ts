import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

// Enforces one-way public repository boundary: no tracked file in pubkit may reference
// private repositories or machine-local home paths.
const FORBIDDEN_PATTERNS: readonly RegExp[] = [
  /\/Users\/[a-zA-Z0-9._-]+\//,
  /~\/code\/(company|personal|j-vila|tasks)\b/,
  /\bpubkit-(x|bluesky|threads|instagram|note)-api-and-workflows\b/,
  /\bsns-publishing-and-operations-ja\b/,
];

describe("repository public boundary", () => {
  it("contains no private repository paths or machine-local home paths", async () => {
    let files: string[];
    try {
      const stdout = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      });
      files = stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    } catch {
      files = [];
    }

    const selfRel = path.relative(REPO_ROOT, import.meta.filename).replace(/\\/g, "/");
    const violations: string[] = [];

    for (const rel of files) {
      if (rel === selfRel || rel.endsWith("package-lock.json")) continue;
      const content = await readFile(path.join(REPO_ROOT, rel), "utf8");
      for (const pattern of FORBIDDEN_PATTERNS) {
        if (pattern.test(content)) {
          violations.push(`${rel} matched ${pattern}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
