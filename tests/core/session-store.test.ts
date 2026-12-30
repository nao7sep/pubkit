import { chmod, readFile, stat, writeFile } from "node:fs/promises";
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
    let releaseRefresh!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const isFresh = (s: StoredSessionRecord | null) => s?.accessToken === "rotated-access-token";

    const refreshFn = async (): Promise<StoredSessionRecord> => {
      refreshCount += 1;
      await gate;
      return {
        format: SESSION_FORMAT,
        platform: "bluesky",
        accountId: "did:plc:abc",
        accessToken: "rotated-access-token",
        refreshToken: "rotated-refresh-token",
      };
    };

    const p1 = store.ensureSession(isFresh, refreshFn);
    const p2 = store.ensureSession(isFresh, refreshFn);
    releaseRefresh();
    const [resA, resB] = await Promise.all([p1, p2]);

    expect(refreshCount).toBe(1);
    expect(resA.accessToken).toBe("rotated-access-token");
    expect(resB.accessToken).toBe("rotated-access-token");
  });

  it("keeps the in-memory cache when save() fails on disk and mentions loose POSIX mode on invalid session header", async () => {
    const dir = makeTmp();
    const store = new SessionStore({ platform: "bluesky", sessionFile: dir });
    const unsaved: StoredSessionRecord = {
      format: SESSION_FORMAT,
      platform: "bluesky",
      accountId: "did:plc:abc",
      accessToken: "unsaved-token",
    };
    await expect(store.save(unsaved)).rejects.toMatchObject({ code: "fs.failed" });
    await expect(store.load()).resolves.toEqual(unsaved);

    const foreignSession = path.join(dir, "foreign.json");
    await writeFile(foreignSession, JSON.stringify({ hello: "world" }));
    if (process.platform !== "win32") {
      await chmod(foreignSession, 0o644);
    }
    const foreignStore = new SessionStore({ platform: "bluesky", sessionFile: foreignSession });
    await expect(foreignStore.load()).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof Error &&
        (process.platform === "win32" || err.message.includes("chmod 600")),
    );
    if (process.platform !== "win32") {
      expect((await stat(foreignSession)).mode & 0o777).toBe(0o644);
    }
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
