/**
 * Opt-in live smoke test for Meta Threads API (`npm run test:full` only).
 * Requires PUBKIT_THREADS_CREDENTIALS_FILE pointing to a valid `pubkit/threads-credentials@1` file.
 * Fails loudly when missing (never skips silently).
 */

import { describe, expect, it } from "vitest";
import { loadThreadsCredentials } from "../../src/core/index.ts";
import { createThreadsClient } from "../../src/platforms/threads/index.ts";

describe("Meta Threads API live smoke test", () => {
  it("fetches /me, posts a minimal disposable text post, checks insights, and deletes it", async () => {
    const credPath = process.env["PUBKIT_THREADS_CREDENTIALS_FILE"];
    if (!credPath) {
      throw new Error(
        "PUBKIT_THREADS_CREDENTIALS_FILE is required to run tests/live/threads.live.test.ts. Set it to a pubkit/threads-credentials@1 JSON file.",
      );
    }

    const credentials = await loadThreadsCredentials(credPath);
    const client = createThreadsClient({ credentials });

    const me = await client.getMe();
    expect(me.id.length).toBeGreaterThan(0);

    const marker = `pubkit-threads-live-${Date.now()}`;
    const created = await client.post({ text: `[live smoke test] ${marker} (auto-deleted)` });
    try {
      expect(created.id.length).toBeGreaterThan(0);
      const metrics = await client.getInsights(created.id);
      expect(metrics.saves).toBeNull();
    } finally {
      const del = await client.delete(created.id);
      expect(del.deleted).toBe(true);
    }
  });
});
