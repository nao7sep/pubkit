import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SESSION_FORMAT, SessionStore, type StoredSessionRecord } from "../../src/core/index.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pubkit-session-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("SessionStore", () => {
  it("persists sessions atomically with obf: encoding and 0600 permissions", async () => {
    const dir = await makeTempDir();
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

  it("serializes concurrent single-use refreshes across separate SessionStore instances via lockfile", async () => {
    const dir = await makeTempDir();
    const sessionFile = path.join(dir, "shared-session.json");

    const storeA = new SessionStore({ platform: "bluesky", sessionFile });
    const storeB = new SessionStore({ platform: "bluesky", sessionFile });

    let refreshCount = 0;
    const isFresh = (s: StoredSessionRecord | null) => s?.accessToken === "rotated-access-token";

    const refreshFn = async (): Promise<StoredSessionRecord> => {
      refreshCount += 1;
      await new Promise((r) => setTimeout(r, 40));
      return {
        format: SESSION_FORMAT,
        platform: "bluesky",
        accountId: "did:plc:abc",
        accessToken: "rotated-access-token",
        refreshToken: "rotated-refresh-token",
      };
    };

    const [resA, resB] = await Promise.all([
      storeA.ensureSession(isFresh, refreshFn),
      storeB.ensureSession(isFresh, refreshFn),
    ]);

    expect(refreshCount).toBe(1);
    expect(resA.accessToken).toBe("rotated-access-token");
    expect(resB.accessToken).toBe("rotated-access-token");
  });

  it("recovers cleanly from a stale lockfile left by a crashed process", async () => {
    const dir = await makeTempDir();
    const sessionFile = path.join(dir, "stale-session.json");
    const lockPath = `${sessionFile}.lock`;
    await writeFile(lockPath, "99999:0\n");
    const oldTime = new Date(Date.now() - 60_000);
    await utimes(lockPath, oldTime, oldTime);

    const store = new SessionStore({ platform: "x", sessionFile, staleLockMs: 5_000 });
    const res = await store.ensureSession(
      () => false,
      async () => ({
        format: SESSION_FORMAT,
        platform: "x",
        accountId: "123",
        accessToken: "fresh-token",
      }),
    );
    expect(res.accessToken).toBe("fresh-token");
  });

  it("rejects malformed obf: refreshToken with store.invalid instead of silently dropping it", async () => {
    const dir = await makeTempDir();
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
