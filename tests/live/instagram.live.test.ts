/**
 * Opt-in live smoke test for Meta Instagram Graph API (`npm run test:full` only).
 * Requires PUBKIT_INSTAGRAM_CREDENTIALS_FILE pointing to a valid `pubkit/instagram-credentials@1` file.
 * Fails loudly when missing (never skips silently).
 */

import { describe, expect, it } from "vitest";
import { loadInstagramCredentials } from "../../src/core/index.ts";
import { createInstagramClient } from "../../src/platforms/instagram/index.ts";

describe("Meta Instagram Graph API live smoke test", () => {
  it("fetches publishing quota and recent media activity cleanly", async () => {
    const credPath = process.env["PUBKIT_INSTAGRAM_CREDENTIALS_FILE"];
    if (!credPath) {
      throw new Error(
        "PUBKIT_INSTAGRAM_CREDENTIALS_FILE is required to run tests/live/instagram.live.test.ts. Set it to a pubkit/instagram-credentials@1 JSON file.",
      );
    }

    const credentials = await loadInstagramCredentials(credPath);
    const client = createInstagramClient({ credentials });

    const quota = await client.getQuota();
    expect(quota).toBeDefined();

    const activity = await client.getActivity({ maxPages: 1, maxItems: 5 });
    expect(Array.isArray(activity.items)).toBe(true);
  });
});
