import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SESSION_FORMAT, SessionStore, type StoredSessionRecord } from "../../src/core/index.ts";
import { useTempDirs } from "../helpers.ts";

const makeTmp = useTempDirs("pubkit-session-");

describe("SessionStore", () => {
  it("persists sessions atomically with obf: encoding and 0600 permissions", async () => {
    const dir = makeTmp();
    const sessionFile = path.join(dir, "bsky-session.json");
    const store = new SessionStore({ platform: "bluesky", sessionFile });

    const rec: StoredSessionRecord = {
      format: SESSION_FORMAT,
      platform: "bluesky",
      accountId: "did:plc:123",
      accessToken: "jwt-access-plain-1234",
      refreshToken: "jwt-refresh-plain-5678",
      expiresAt: "2026-12-08T14:00:00.000Z",
      endpoint: "https://pds.example.com",
    };
    await store.save(rec);

    const raw = await readFile(sessionFile, "utf8");
    expect(raw).not.toContain("jwt-access-plain-1234");
    expect(raw).not.toContain("jwt-refresh-plain-5678");
    expect(raw).toContain('"format": "pubkit/session@1"');
    if (process.platform !== "win32") {
      const info = await stat(sessionFile);
      expect(info.mode & 0o077).toBe(0);
    }

    const store2 = new SessionStore({ platform: "bluesky", sessionFile });
    const loaded = await store2.load();
    expect(loaded).toEqual(rec);
  });

  it("serializes concurrent in-process refreshes on a single SessionStore instance", async () => {
    const dir = makeTmp();
    const sessionFile = path.join(dir, "shared-session.json");
    const store = new SessionStore({ platform: "bluesky", sessionFile });

    let refreshCount = 0;
    const isFresh = (s: StoredSessionRecord | null) => s?.accessToken === "rotated-access-token";

    const refreshFn = async (): Promise<StoredSessionRecord> => {
      refreshCount += 1;
      await new Promise((r) => setTimeout(r, 20));
      return {
        format: SESSION_FORMAT,
        platform: "bluesky",
        accountId: "did:plc:abc",
        accessToken: "rotated-access-token",
        refreshToken: "rotated-refresh-token",
      };
    };

    const [resA, resB] = await Promise.all([
      store.ensureSession(isFresh, refreshFn),
      store.ensureSession(isFresh, refreshFn),
    ]);

    expect(refreshCount).toBe(1);
    expect(resA.accessToken).toBe("rotated-access-token");
    expect(resB.accessToken).toBe("rotated-access-token");
  });

  it("rejects malformed obf: refreshToken with store.invalid instead of silently dropping it", async () => {
    const dir = makeTmp();
    const sessionFile = path.join(dir, "bad-refresh.json");
    await writeFile(
      sessionFile,
      JSON.stringify({
        format: SESSION_FORMAT,
        platform: "bluesky",
        accountId: "did:plc:abc",
        accessToken: "valid-access",
        refreshToken: "obf:!!!not-base64!!!",
      }),
      { mode: 0o600 },
    );

    const store = new SessionStore({ platform: "bluesky", sessionFile });
    await expect(store.load()).rejects.toMatchObject({ code: "store.invalid" });
  });
});
