import { chmod, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  REDACTED,
  collectCredentialSecrets,
  decodeStoredSecret,
  encodeObfSecret,
  isPubKitError,
  loadBlueskyCredentials,
  loadInstagramCredentials,
  loadThreadsCredentials,
  loadXCredentials,
  maskUrlCredentials,
  redactString,
  sanitizeDiagnosticValue,
} from "../../src/core/index.ts";
import { useTempDirs } from "../helpers.ts";

const makeTempDir = useTempDirs("pubkit-creds-");

describe("obf: encoding and decoding", () => {
  it("round-trips UTF-8 secrets and accepts unmarked plaintext", () => {
    const secret = "sk-live-secret-日本語-1234";
    const encoded = encodeObfSecret(secret);
    expect(encoded.startsWith("obf:")).toBe(true);
    expect(decodeStoredSecret(encoded)).toBe(secret);
    expect(decodeStoredSecret("plain-token-value")).toBe("plain-token-value");
  });

  it("rejects malformed obf: payloads and empty values", () => {
    expect(decodeStoredSecret("obf:not-valid-base64!!!")).toBeNull();
    expect(decodeStoredSecret("obf:")).toBeNull();
    expect(decodeStoredSecret("   ")).toBeNull();
    expect(decodeStoredSecret(12345)).toBeNull();
  });
});

describe("1-file-per-account credential loaders", () => {
  it("loads X credentials with only optional capability blocks present", async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, "x.json");
    await writeFile(
      file,
      JSON.stringify({
        format: "pubkit/x-credentials@1",
        account: { username: "alice", userId: "42", customNote: "ignored" },
        oauth1: {
          consumerKey: encodeObfSecret("ck-1234"),
          consumerSecret: encodeObfSecret("cs-5678"),
          accessToken: encodeObfSecret("at-9012"),
          accessTokenSecret: encodeObfSecret("as-3456"),
        },
      }),
      { mode: 0o600 },
    );

    const warnings: string[] = [];
    const creds = await loadXCredentials(file, (w) => warnings.push(w));
    expect(warnings).toEqual([]);
    expect(creds.account?.username).toBe("alice");
    expect(creds.oauth1?.consumerKey).toBe("ck-1234");
    expect(collectCredentialSecrets(creds)).toEqual(["ck-1234", "cs-5678", "at-9012", "as-3456"]);
  });

  it("warns on loose POSIX permissions and rejects newer major format versions", async () => {
    const dir = await makeTempDir();
    const looseFile = path.join(dir, "bsky.json");
    await writeFile(
      looseFile,
      JSON.stringify({
        format: "pubkit/bluesky-credentials@1",
        account: { handle: "alice.bsky.social", did: "did:plc:abc123" },
        auth: { appPassword: encodeObfSecret("abcd-efgh-ijkl-mnop") },
      }),
    );
    if (process.platform !== "win32") {
      await chmod(looseFile, 0o644);
    }

    const warnings: string[] = [];
    const bsky = await loadBlueskyCredentials(looseFile, (w) => warnings.push(w));
    expect(bsky.account.did).toBe("did:plc:abc123");
    expect(bsky.auth?.appPassword).toBe("abcd-efgh-ijkl-mnop");
    if (process.platform !== "win32") {
      expect(warnings.length).toBe(1);
      expect((await stat(looseFile)).mode & 0o777).toBe(0o600);
    }

    // Non-PubKit loose files must fail format validation WITHOUT having their permissions mutated,
    // while mentioning loose POSIX permissions in the error message.
    const foreignFile = path.join(dir, "foreign.json");
    await writeFile(foreignFile, JSON.stringify({ hello: "world" }));
    if (process.platform !== "win32") {
      await chmod(foreignFile, 0o644);
    }
    const foreignWarnings: string[] = [];
    await expect(loadBlueskyCredentials(foreignFile, (w) => foreignWarnings.push(w))).rejects.toSatisfy(
      (err: unknown) =>
        isPubKitError(err) &&
        err.code === "store.invalid" &&
        (process.platform === "win32" || err.message.includes("chmod 600")),
    );
    if (process.platform !== "win32") {
      expect(foreignWarnings).toEqual([]);
      expect((await stat(foreignFile)).mode & 0o777).toBe(0o644);
    }

    const newerFile = path.join(dir, "newer.json");
    await writeFile(
      newerFile,
      JSON.stringify({ format: "pubkit/threads-credentials@2", auth: { accessToken: "tok" } }),
      { mode: 0o600 },
    );
    await expect(loadThreadsCredentials(newerFile)).rejects.toSatisfy(
      (err: unknown) => isPubKitError(err) && err.code === "store.newerFormat",
    );
  });

  it("loads Threads and Instagram (Facebook Login) credentials", async () => {
    const dir = await makeTempDir();
    const thFile = path.join(dir, "threads.json");
    await writeFile(
      thFile,
      JSON.stringify({
        format: "pubkit/threads-credentials@1",
        auth: { accessToken: encodeObfSecret("th-token-9999") },
      }),
      { mode: 0o600 },
    );
    const th = await loadThreadsCredentials(thFile);
    expect(th.auth.accessToken).toBe("th-token-9999");

    const igFile = path.join(dir, "ig.json");
    await writeFile(
      igFile,
      JSON.stringify({
        format: "pubkit/instagram-credentials@1",
        account: { igUserId: "1784140000", facebookPageId: "9999" },
        auth: { accessToken: "ig-plain-token-1234" },
      }),
      { mode: 0o600 },
    );
    const ig = await loadInstagramCredentials(igFile);
    expect(ig.account.igUserId).toBe("1784140000");

    const badIgFile = path.join(dir, "ig-bad.json");
    await writeFile(
      badIgFile,
      JSON.stringify({
        format: "pubkit/instagram-credentials@1",
        account: {},
        auth: { accessToken: "tok" },
      }),
      { mode: 0o600 },
    );
    await expect(loadInstagramCredentials(badIgFile)).rejects.toSatisfy(
      (err: unknown) => isPubKitError(err) && err.code === "store.invalid",
    );

    const legacyIgFile = path.join(dir, "ig-legacy.json");
    await writeFile(
      legacyIgFile,
      JSON.stringify({
        format: "pubkit/instagram-credentials@1",
        authMode: "instagram-login",
        account: { igUserId: "1784140000" },
        auth: { accessToken: "tok" },
      }),
      { mode: 0o600 },
    );
    await expect(loadInstagramCredentials(legacyIgFile)).rejects.toSatisfy(
      (err: unknown) => isPubKitError(err) && err.code === "store.invalid",
    );

    const oauth2OnlyXFile = path.join(dir, "x-oauth2-only.json");
    await writeFile(
      oauth2OnlyXFile,
      JSON.stringify({
        format: "pubkit/x-credentials@1",
        oauth2: { clientId: "cid", accessToken: "tok" },
      }),
      { mode: 0o600 },
    );
    await expect(loadXCredentials(oauth2OnlyXFile)).rejects.toSatisfy(
      (err: unknown) => isPubKitError(err) && err.code === "auth.missing",
    );
  });
});

describe("credential redaction and user-content exclusion", () => {
  it("redacts configured secrets, Authorization schemes, and sensitive URL query params", () => {
    const secret = "super-secret-value-xyz";
    const msg = `Failed calling https://graph.threads.net/v1.0/me?access_token=${secret}&fields=id with Bearer abcd123456`;
    const masked = redactString(msg, [secret]);
    expect(masked).not.toContain(secret);
    expect(masked).not.toContain("abcd123456");
    expect(masked).toContain(`Bearer ${REDACTED}`);

    const urlMasked = maskUrlCredentials(`https://api.example.com/v1?access_token=tok999&limit=10`);
    expect(urlMasked).toContain("limit=10");
    expect(urlMasked).not.toContain("tok999");
  });

  it("strips user post bodies while keeping operational metadata", () => {
    const sanitized = sanitizeDiagnosticValue(
      {
        postId: "123",
        text: "Private user post body must never leak",
        caption: "Private caption",
        accessToken: "secret-abc",
        bytes: 420,
      },
      ["secret-abc"],
    ) as Record<string, unknown>;

    expect(sanitized["postId"]).toBe("123");
    expect(sanitized["bytes"]).toBe(420);
    expect(sanitized["accessToken"]).toBe(REDACTED);
    expect("text" in sanitized).toBe(false);
    expect("caption" in sanitized).toBe(false);
  });

  it("redacts spaced sensitive keys, nested SyntaxError causes, Map/Set, and preserves auth schemes with null-prototype output", () => {
    const syntaxErr = new SyntaxError('Unexpected token "sk-secret-raw-json" at position 0');
    const wrappedErr = new Error("parse failed", { cause: syntaxErr });
    const aggErr = new AggregateError([syntaxErr], "multiple failures");
    const input = JSON.parse(
      '{"__proto__":{"polluted":true},"Access Token":"top-secret","Authorization":"Bearer auth-tok-1234","Authorization ":"Bearer trailing-tok-5678","Proxy-Authorization":"Basic dXNlcjpwYXNz","Proxy Authorization ":"Custom proxy-secret"}',
    ) as Record<string, unknown>;
    const sanitized = sanitizeDiagnosticValue(
      {
        ...input,
        bag: {
          caption: "Secret draft caption",
          "Access Token": "tok-val",
          note: "contains my7char inside",
        },
        mapData: new Map<string, unknown>([
          ["caption", "hidden"],
          ["accessToken", "map-secret"],
          ["ok", "keep"],
        ]),
        setData: new Set<unknown>(["Bearer set-tok-9999", { text: "drop-me", id: "1" }]),
        wrappedErr,
        aggErr,
      },
      ["my7char"],
    ) as Record<string, unknown>;

    expect(Object.getPrototypeOf(sanitized)).toBeNull();
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    expect(sanitized["Access Token"]).toBe(REDACTED);
    expect(sanitized["Authorization"]).toBe(`Bearer ${REDACTED}`);
    expect(sanitized["Authorization "]).toBe(`Bearer ${REDACTED}`);
    expect(sanitized["Proxy-Authorization"]).toBe(`Basic ${REDACTED}`);
    expect(sanitized["Proxy Authorization "]).toBe(REDACTED);
    const opaqueAuth = sanitizeDiagnosticValue({ "Authorization ": "raw-opaque-token" }) as Record<string, unknown>;
    expect(opaqueAuth["Authorization "]).toBe(REDACTED);
    const bag = sanitized["bag"] as Record<string, unknown>;
    expect("caption" in bag).toBe(false);
    expect(bag["Access Token"]).toBe(REDACTED);
    expect(bag["note"]).toBe(`contains ${REDACTED} inside`);
    expect(sanitized["mapData"]).toEqual({ accessToken: REDACTED, ok: "keep" });
    expect(sanitized["setData"]).toEqual([`Bearer ${REDACTED}`, { id: "1" }]);
    expect(JSON.stringify(sanitized["wrappedErr"])).not.toContain("sk-secret-raw-json");
    expect(JSON.stringify(sanitized["aggErr"])).not.toContain("sk-secret-raw-json");
  });
});
