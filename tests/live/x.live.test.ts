/**
 * Opt-in live/paid smoke test for X API v2 (`npm run test:full` only).
 * Requires PUBKIT_X_CREDENTIALS_FILE pointing to a valid `pubkit/x-credentials@1` file.
 * Fails loudly when missing (never skips silently).
 */

import { describe, expect, it } from "vitest";
import { loadXCredentials } from "../../src/core/index.ts";
import { createXClient } from "../../src/platforms/x/index.ts";

describe("X API v2 live smoke test", () => {
  it("authenticates, posts a minimal disposable tweet, reads it back, and deletes it", async () => {
    const credPath = process.env["PUBKIT_X_CREDENTIALS_FILE"];
    if (!credPath) {
      throw new Error(
        "PUBKIT_X_CREDENTIALS_FILE is required to run tests/live/x.live.test.ts. Set it to a pubkit/x-credentials@1 JSON file.",
      );
    }

    const credentials = await loadXCredentials(credPath);
    const client = createXClient({ credentials });

    const me = await client.getMe();
    expect(me.id).toMatch(/^\d+$/);

    const marker = `pubkit-live-smoke-${Date.now()}`;
    const created = await client.post({ text: `[live smoke test] ${marker} (auto-deleted)` });
    try {
      expect(created.id).toMatch(/^\d+$/);
      const fetched = await client.getTweets([created.id]);
      expect(fetched.items).toHaveLength(1);
      expect(fetched.items[0]?.text).toContain(marker);
    } finally {
      const del = await client.delete(created.id);
      expect(del.deleted).toBe(true);
    }
  });
});
