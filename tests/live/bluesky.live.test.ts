/**
 * Opt-in live smoke test for Bluesky / AT Protocol (`npm run test:full` only).
 * Requires PUBKIT_BLUESKY_CREDENTIALS_FILE pointing to a valid `pubkit/bluesky-credentials@1` file.
 * Fails loudly when missing (never skips silently).
 */

import { describe, expect, it } from "vitest";
import { loadBlueskyCredentials } from "../../src/core/index.ts";
import { createBlueskyClient } from "../../src/platforms/bluesky/index.ts";

describe("Bluesky AT Protocol live smoke test", () => {
  it("resolves identity, posts a minimal disposable record, fetches it, and deletes it", async () => {
    const credPath = process.env["PUBKIT_BLUESKY_CREDENTIALS_FILE"];
    if (!credPath) {
      throw new Error(
        "PUBKIT_BLUESKY_CREDENTIALS_FILE is required to run tests/live/bluesky.live.test.ts. Set it to a pubkit/bluesky-credentials@1 JSON file.",
      );
    }

    const credentials = await loadBlueskyCredentials(credPath);
    const client = createBlueskyClient({ credentials });

    const identity = await client.resolveIdentity();
    expect(identity.did).toMatch(/^did:/);
    expect(identity.pdsEndpoint).toMatch(/^https:\/\//);

    const marker = `pubkit-bsky-live-${Date.now()}`;
    const created = await client.post({ text: `[live smoke test] ${marker} (auto-deleted)` });
    try {
      expect(created.uri).toMatch(/^at:\/\//);
      const posts = await client.getPosts([created.uri]);
      expect(posts).toHaveLength(1);
      expect(posts[0]?.text).toContain(marker);
    } finally {
      const del = await client.delete(created.uri);
      expect(del.deleted).toBe(true);
    }
  });
});
