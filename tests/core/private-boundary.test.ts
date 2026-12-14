import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

// Enforces public repository hygiene: no tracked file may embed machine-local home paths
// or local file:// URIs. Keeps the denylist strictly generic so zero private names appear in OSS.
const FORBIDDEN_PATTERNS: readonly RegExp[] = [
  /\/Users\/[a-zA-Z0-9._-]+\//,
  /\/home\/[a-zA-Z0-9._-]+\//,
  /[A-Za-z]:\\Users\\[a-zA-Z0-9._-]+\\/,
  /file:\/\/\//,
  /(?:~\/code|\/tmp|\/var|\/opt)\/(?:company|personal|j-vila|pub)\//,
  /(?:^|[\s"'`])(?:company|personal|j-vila|pub)\/(?:plans|conventions|workflows|research|secrets|drafts|sns|tools)\//,
];

describe("repository public boundary", () => {
  it("contains no machine-local home paths or file:// URIs", async () => {
    const stdout = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    const deleted = new Set(
      execFileSync("git", ["ls-files", "-d"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      })
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
    );
    const files = stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    expect(files.length).toBeGreaterThan(0);

    const selfRel = path.relative(REPO_ROOT, import.meta.filename).replace(/\\/g, "/");
    const violations: string[] = [];

    for (const rel of files) {
      if (rel === selfRel || rel.endsWith("package-lock.json")) continue;
      // If a tracked file is deleted on disk but still in the Git index, scan the indexed content
      // so a staged forbidden path cannot slip past the boundary check.
      const content = deleted.has(rel)
        ? execFileSync("git", ["show", `:${rel}`], { cwd: REPO_ROOT, encoding: "utf8" })
        : await readFile(path.join(REPO_ROOT, rel), "utf8");
      for (const pattern of FORBIDDEN_PATTERNS) {
        if (pattern.test(content)) {
          violations.push(`${rel} matched ${pattern}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
