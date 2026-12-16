import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
import { runCli } from "../src/cli.ts";

/**
 * Registers an `afterEach` hook that cleans up every temp directory created via the returned factory.
 */
export function useTempDirs(prefix = "pubkit-test-"): () => string {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });
  return () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };
}

/**
 * Runs `runCli` capturing stdout and stderr as strings.
 */
export async function execCli(
  argv: readonly string[],
  signal?: AbortSignal,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    stdout: (s) => {
      stdout += s;
    },
    stderr: (s) => {
      stderr += s;
    },
    signal,
  });
  return { code, stdout, stderr };
}

/**
 * Temporarily overrides `globalThis.fetch` for CLI integration tests and restores it in `finally`.
 */
export async function withMockGlobalFetch<T>(
  mockFetch: typeof fetch,
  fn: () => Promise<T>,
): Promise<T> {
  const orig = globalThis.fetch;
  globalThis.fetch = mockFetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}
