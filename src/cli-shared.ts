/**
 * Shared CLI option parsing, validation, per-command help formatting, stdin reading,
 * JSON loading, client setup, storage flags, and thread-receipt helpers across platform CLIs.
 */

import { readFile } from "node:fs/promises";
import { parseArgs, type ParseArgsConfig } from "node:util";
import type { PlatformCliContext } from "./cli.ts";
import { collectCredentialSecrets, type AnyPlatformCredentials } from "./core/credentials.ts";
import { CLI_EXIT_CODES, PubKitError, exitCodeForError, fsError, throwIfAborted } from "./core/errors.ts";
import { SessionStore } from "./core/session-store.ts";
import type {
  PlatformId,
  StorageGrouping,
  StorageLayout,
  ThreadReceipt,
  ValidationResult,
} from "./core/types.ts";

export const COMMON_CLI_OPTIONS = {
  credentials: { type: "string" as const },
  "timeout-ms": { type: "string" as const },
};

export const SESSION_CLI_OPTIONS = {
  ...COMMON_CLI_OPTIONS,
  "session-file": { type: "string" as const },
};

export const PAGINATION_CLI_OPTIONS = {
  cursor: { type: "string" as const },
  "max-items": { type: "string" as const },
  "max-pages": { type: "string" as const },
};

export const SHARED_STORAGE_OPTIONS = {
  dir: { type: "string" as const },
  "posts-dir": { type: "string" as const },
  "metadata-dir": { type: "string" as const },
  "state-file": { type: "string" as const },
  "media-dir": { type: "string" as const },
  "images-dir": { type: "string" as const },
  "videos-dir": { type: "string" as const },
  grouping: { type: "string" as const },
};

export const SYNC_CLI_OPTIONS = {
  ...SHARED_STORAGE_OPTIONS,
  ...PAGINATION_CLI_OPTIONS,
  "full-sync": { type: "boolean" as const },
  "refresh-existing": { type: "boolean" as const },
  "no-download-media": { type: "boolean" as const },
  "hydrate-metrics": { type: "boolean" as const },
  "recent-days": { type: "string" as const },
};

export const DRY_RUN_CLI_OPTIONS = {
  "dry-run": { type: "boolean" as const },
  "no-file-check": { type: "boolean" as const },
};

export const STORAGE_FLAG_NAMES = Object.keys(SHARED_STORAGE_OPTIONS);
export const SYNC_FLAG_NAMES = [
  ...STORAGE_FLAG_NAMES,
  "cursor",
  "full-sync",
  "refresh-existing",
  "no-download-media",
  "max-items",
  "max-pages",
] as const;

export const SHARED_FLAG_HELP: Record<string, string> = {
  "timeout-ms": "--timeout-ms <ms>            Per-request HTTP timeout in milliseconds",
  "text-file": "--text-file <path|->         Read post text from UTF-8 file (or '-' for stdin)",
  image: "--image <path>               Attach a local image file (repeatable, up to 4)",
  alt: "--alt <text>                 Alt text matching each --image flag in order (repeatable)",
  "raw-media": "--raw-media                  Upload local image/video bytes untouched (skip sanitization & resize)",
  dir: "--dir <path>                 Root storage dir (derives posts/, meta/, media/, sync-state.json)",
  "posts-dir": "--posts-dir <path>           Directory for canonical post JSON files",
  "metadata-dir": "--metadata-dir <path>        Directory for separate metadata JSON files (distinct from --posts-dir)",
  "state-file": "--state-file <path>          Path to sync-state.json watermark file",
  "media-dir": "--media-dir <path>           Base directory for downloaded media binaries",
  "images-dir": "--images-dir <path>          Override directory for downloaded images",
  "videos-dir": "--videos-dir <path>          Override directory for downloaded videos",
  grouping: "--grouping <ym|flat>         Bucket archived files by UTC YYYY/MM (default: ym) or flat",
  "full-sync": "--full-sync                  Walk full timeline window and hydrate missing items only",
  "refresh-existing": "--refresh-existing           Re-fetch and merge already-archived items",
  "no-download-media": "--no-download-media          Skip media binary downloads even when --dir/--media-dir is set",
  "hydrate-metrics": "--hydrate-metrics            Fetch engagement metrics/insights during sync",
  "recent-days": "--recent-days <n>            Only refresh locally synced posts from the last <n> days",
  "max-items": "--max-items <n>              Target max items per stream (already-fetched pages are kept)",
  "max-pages": "--max-pages <n>              Max API pages to fetch per stream",
  "dry-run": "--dry-run                    Validate locally and print normalized input without calling the API",
  "no-file-check": "--no-file-check              Skip local media file existence/size checks during validation",
  cursor: "--cursor <token>             Pagination cursor to resume from",
};

export interface CommandSpec {
  usage: string;
  summary: string;
  flags: readonly string[];
}

export function formatCommandHelp(
  platform: string,
  command: string,
  spec: CommandSpec,
  flagHelp: Record<string, string>,
): string {
  const seen = new Set<string>();
  const optionLines: string[] = [];
  for (const flag of spec.flags) {
    if (seen.has(flag)) continue;
    seen.add(flag);
    const line = flagHelp[flag] ?? SHARED_FLAG_HELP[flag] ?? `--${flag}`;
    optionLines.push(`  ${line}`);
  }
  optionLines.push("  -h, --help                   Show command help");
  return [
    `PubKit ${platform} ${command} — ${spec.summary}`,
    "",
    "Usage:",
    `  pubkit ${platform} ${spec.usage}`,
    "",
    "Options:",
    ...optionLines,
    "",
    "Global options:",
    "  --compact                    Emit single-line JSON on stdout",
    "  --log-file <path>            Append Universal JSON Lines diagnostics to <path>",
  ].join("\n");
}

function writeHelpText(
  ctx: { writeRawStdout?: (text: string) => void },
  text: string,
): void {
  const normalized = `${text.trimEnd()}\n`;
  if (ctx.writeRawStdout) {
    ctx.writeRawStdout(normalized);
  } else {
    process.stdout.write(normalized);
  }
}

/**
 * Resolves platform-level or subcommand `--help` / `-h` requests (written to stdout, exit 0),
 * missing command errors (written to stderr, exit 2), and unknown commands (`args.invalid`).
 */
export function resolvePlatformCommandHelp(
  platform: string,
  ctx: { args: readonly string[]; writeRawStdout?: (text: string) => void; writeStderr: (line: string) => void },
  platformHelp: string,
  commands: Record<string, CommandSpec>,
  flagHelp: Record<string, string>,
): { exitCode: number } | { command: string; rest: string[]; allowed: ReadonlySet<string> } {
  const [command, ...rest] = ctx.args;
  if (!command) {
    ctx.writeStderr(platformHelp.trimEnd());
    return { exitCode: CLI_EXIT_CODES.USAGE_OR_VALIDATION };
  }
  if (command === "-h" || command === "--help") {
    writeHelpText(ctx, platformHelp);
    return { exitCode: CLI_EXIT_CODES.SUCCESS };
  }

  const spec = Object.hasOwn(commands, command) ? commands[command] : undefined;
  if (!spec) {
    throw new PubKitError("args.invalid", `Unknown ${platform} command "${command}". Run "pubkit ${platform} --help".`);
  }

  const terminatorIdx = rest.indexOf("--");
  const optionTokens = terminatorIdx === -1 ? rest : rest.slice(0, terminatorIdx);
  if (optionTokens.includes("-h") || optionTokens.includes("--help")) {
    writeHelpText(ctx, formatCommandHelp(platform, command, spec, flagHelp));
    return { exitCode: CLI_EXIT_CODES.SUCCESS };
  }

  return { command, rest, allowed: new Set(spec.flags) };
}

export function parseCommandArgs<T extends NonNullable<ParseArgsConfig["options"]>>(
  args: string[],
  options: T,
  allowPositionals = true,
): ReturnType<typeof parseArgs<{ options: T; strict: true; allowPositionals: boolean }>> {
  try {
    return parseArgs({
      args,
      options,
      strict: true,
      allowPositionals,
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code ?? "";
    if (code.startsWith("ERR_PARSE_ARGS")) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new PubKitError("args.invalid", msg);
    }
    throw err;
  }
}

export function rejectExtraPositionals(
  positionals: readonly string[],
  maxAllowed: number,
  command: string,
): void {
  if (positionals.length > maxAllowed) {
    const extraCount = positionals.length - maxAllowed;
    throw new PubKitError(
      "args.invalid",
      `Command "${command}" received ${extraCount} unexpected extra positional argument(s) (expected at most ${maxAllowed}).`,
    );
  }
}

export function rejectUnsupportedFlags(
  values: Record<string, unknown>,
  allowedFlags: ReadonlySet<string>,
  command: string,
): void {
  for (const [key, val] of Object.entries(values)) {
    if (val === undefined) continue;
    if (!allowedFlags.has(key)) {
      throw new PubKitError(
        "args.invalid",
        `Option "--${key}" is not supported by command "${command}".`,
      );
    }
  }
}

export function intOpt(
  val: string | undefined,
  name: string,
  bounds: { min?: number; max?: number } = {},
): number | undefined {
  if (val === undefined) return undefined;
  const trimmed = val.trim();
  if (!trimmed || !/^-?\d+$/.test(trimmed)) {
    throw new PubKitError("args.invalid", `--${name} must be an integer (got "${val}").`);
  }
  const n = Number(trimmed);
  const min = bounds.min ?? 0;
  if (!Number.isSafeInteger(n) || n < min) {
    throw new PubKitError("args.invalid", `--${name} must be an integer >= ${min} (got "${val}").`);
  }
  if (bounds.max !== undefined && n > bounds.max) {
    throw new PubKitError("args.invalid", `--${name} must be <= ${bounds.max} (got "${val}").`);
  }
  return n;
}

export function enumOpt<const T extends readonly string[]>(
  val: string | undefined,
  name: string,
  allowed: T,
): T[number] | undefined {
  if (val === undefined) return undefined;
  if (!allowed.includes(val)) {
    throw new PubKitError(
      "args.invalid",
      `--${name} must be one of: ${allowed.join(", ")} (got "${val}").`,
    );
  }
  return val as T[number];
}

export function requirePositional(
  positionals: readonly string[],
  command: string,
  label: string,
): string {
  rejectExtraPositionals(positionals, 1, command);
  const value = positionals[0];
  if (!value) {
    throw new PubKitError("args.invalid", `${command.split(" ").pop()} requires ${label}.`);
  }
  return value;
}

export function parsePaginationFlags(values: Record<string, unknown>, signal: AbortSignal) {
  return {
    cursor: typeof values["cursor"] === "string" ? values["cursor"] : undefined,
    maxItems: intOpt(typeof values["max-items"] === "string" ? values["max-items"] : undefined, "max-items", { min: 1 }),
    maxPages: intOpt(typeof values["max-pages"] === "string" ? values["max-pages"] : undefined, "max-pages", { min: 1 }),
    signal,
  };
}

export function parseSyncFlags(values: Record<string, unknown>, signal: AbortSignal) {
  return {
    fullSync: Boolean(values["full-sync"]) || undefined,
    refreshExisting: Boolean(values["refresh-existing"]) || undefined,
    downloadMedia: values["no-download-media"] ? false : undefined,
    ...parsePaginationFlags(values, signal),
  };
}

export function parseIndexedImages<T>(
  images: readonly string[] | undefined,
  alts: readonly string[] | undefined,
  mapItem: (path: string, alt: string | undefined) => T,
): T[] | undefined {
  if (alts && alts.length > (images?.length ?? 0)) {
    throw new PubKitError("args.invalid", `Received ${alts.length} --alt flag(s) for only ${images?.length ?? 0} --image flag(s).`);
  }
  if (!images || images.length === 0) return undefined;
  return images.map((p, idx) => mapItem(p, alts?.[idx]));
}

export function runPostDryRun(
  input: Record<string, unknown>,
  validation: ValidationResult,
  ctx: PlatformCliContext,
  textKey: "text" | "caption" = "text",
): number {
  ctx.writeStdout({ dryRun: true, validation, input: { ...input, [textKey]: validation.normalizedText } });
  return validation.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
}

function readStdinWithSignal(signal?: AbortSignal): Promise<string> {
  const stdin = process.stdin;
  if (stdin.readableEnded) {
    return Promise.resolve("");
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const decoder = new TextDecoder("utf-8");

    const cleanup = () => {
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const onData = (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    };
    const onEnd = () => {
      cleanup();
      resolve(decoder.decode(Buffer.concat(chunks)));
    };
    const onError = (cause: unknown) => {
      cleanup();
      reject(cause);
    };
    const onAbort = () => {
      cleanup();
      stdin.pause();
      reject(new PubKitError("cancelled", "Operation cancelled.", { cause: signal?.reason }));
    };

    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function readTextOption(
  textOpt: string | undefined,
  textFileOpt: string | undefined,
  signal?: AbortSignal,
  names: { textFlag: string; fileFlag: string } = { textFlag: "--text", fileFlag: "--text-file" },
): Promise<string> {
  if (textOpt !== undefined && textFileOpt !== undefined) {
    throw new PubKitError("args.invalid", `Specify either ${names.textFlag} or ${names.fileFlag}, not both.`);
  }
  if (textOpt !== undefined) return textOpt;
  if (textFileOpt !== undefined) {
    if (textFileOpt.trim().length === 0) {
      throw new PubKitError("args.invalid", `${names.fileFlag} path cannot be empty.`);
    }
    if (textFileOpt === "-") {
      throwIfAborted(signal);
      try {
        return await readStdinWithSignal(signal);
      } catch (cause) {
        if (cause instanceof PubKitError) throw cause;
        throw fsError("stdin", "reading standard input", cause);
      }
    }
    try {
      return await readFile(textFileOpt, "utf8");
    } catch (cause) {
      throw fsError(textFileOpt, `reading ${names.fileFlag}`, cause);
    }
  }
  return "";
}

export async function loadJsonFile(filePath: string): Promise<unknown> {
  if (!filePath.trim()) {
    throw new PubKitError("args.invalid", "JSON file path cannot be empty.");
  }
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (cause) {
    throw fsError(filePath, "reading JSON input file", cause);
  }
  try {
    return JSON.parse(raw);
  } catch {
    // Never leak raw V8 SyntaxError draft text snippets into stderr/logs.
    throw new PubKitError("args.invalid", `Input file is not valid JSON: ${filePath}`);
  }
}

export async function loadThreadFileItems<T extends object>(
  pos: readonly string[],
  command: string,
  rawMedia?: boolean,
): Promise<T[]> {
  rejectExtraPositionals(pos, 1, command);
  const threadFile = pos[0];
  if (!threadFile) {
    throw new PubKitError("args.invalid", "thread requires <items.json>.");
  }
  const items = await loadJsonFile(threadFile);
  if (!Array.isArray(items) || items.length === 0) {
    throw new PubKitError("args.invalid", "Thread file must contain a non-empty JSON array of post objects.");
  }
  return (items as T[]).map((item) =>
    rawMedia && item && typeof item === "object" && !Array.isArray(item)
      ? ({ ...item, rawMedia: true } as T)
      : item,
  );
}

export function runThreadDryRun<T>(
  items: readonly T[],
  validateItem: (item: T) => ValidationResult,
  ctx: PlatformCliContext,
): number {
  const results = items.map((item) => validateItem(item));
  const valid = results.every((r) => r.valid);
  ctx.writeStdout({ dryRun: true, valid, results });
  return valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
}

export async function resolvePlatformClientConfig<TCreds extends AnyPlatformCredentials>(params: {
  platform: PlatformId;
  label: string;
  envVar: string;
  loadCredentials: (filePath: string, onWarn?: (message: string) => void) => Promise<TCreds>;
  values: Record<string, unknown>;
  ctx: PlatformCliContext;
  withSession?: boolean;
}): Promise<{ credentials: TCreds; sessionStore?: SessionStore; timeoutMs?: number }> {
  const credPath =
    (typeof params.values["credentials"] === "string" ? params.values["credentials"] : undefined) ??
    process.env[params.envVar];
  if (!credPath) {
    throw new PubKitError(
      "auth.missing",
      `${params.label} credentials file required: pass --credentials <path> or set ${params.envVar}.`,
    );
  }
  const onWarn = (w: string) => params.ctx.writeStderr(`Warning: ${w}`);
  const credentials = await params.loadCredentials(credPath, onWarn);
  params.ctx.logger.addSecrets(collectCredentialSecrets(credentials));
  const sessionFile =
    params.withSession && typeof params.values["session-file"] === "string"
      ? params.values["session-file"]
      : undefined;
  const sessionStore = sessionFile
    ? new SessionStore({ platform: params.platform, sessionFile, onWarn })
    : undefined;
  const timeoutMs = intOpt(
    typeof params.values["timeout-ms"] === "string" ? params.values["timeout-ms"] : undefined,
    "timeout-ms",
    { min: 1 },
  );
  return { credentials, sessionStore, timeoutMs };
}

function nonEmptyFlag(values: Record<string, unknown>, flag: string): string | undefined {
  const raw = values[flag];
  if (raw === undefined) return undefined;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    throw new PubKitError("args.invalid", `--${flag} cannot be empty.`);
  }
  return trimmed;
}

export function parseStorage(values: Record<string, unknown>): StorageLayout {
  const dir = nonEmptyFlag(values, "dir");
  const postsDir = nonEmptyFlag(values, "posts-dir");
  if (!dir && !postsDir) {
    throw new PubKitError("args.invalid", "--dir or --posts-dir is required.");
  }
  const grouping = enumOpt(
    typeof values["grouping"] === "string" ? values["grouping"] : undefined,
    "grouping",
    ["ym", "flat"] as const,
  );
  return {
    ...(dir ? { dir } : {}),
    ...(postsDir ? { postsDir } : {}),
    metadataDir: nonEmptyFlag(values, "metadata-dir"),
    stateFile: nonEmptyFlag(values, "state-file"),
    mediaDir: nonEmptyFlag(values, "media-dir"),
    imagesDir: nonEmptyFlag(values, "images-dir"),
    videosDir: nonEmptyFlag(values, "videos-dir"),
    grouping: (grouping ?? "ym") as StorageGrouping,
  };
}

export function exitCodeForThreadReceipt<T>(receipt: ThreadReceipt<T>): number {
  if (receipt.ok) return CLI_EXIT_CODES.SUCCESS;
  if (receipt.partial) return CLI_EXIT_CODES.PARTIAL_FAILURE;
  if (receipt.error?.code) {
    return exitCodeForError(new PubKitError(receipt.error.code as never, receipt.error.message));
  }
  return CLI_EXIT_CODES.RUNTIME_ERROR;
}
