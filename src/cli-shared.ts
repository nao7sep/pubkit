/**
 * Shared CLI option parsing, validation, per-command help formatting, stdin reading,
 * JSON loading, storage flags, and thread-receipt exit-code mapping across platform CLIs.
 */

import { readFile } from "node:fs/promises";
import { parseArgs, type ParseArgsConfig } from "node:util";
import {
  CLI_EXIT_CODES,
  PubKitError,
  exitCodeForError,
  fsError,
  type StorageGrouping,
  type StorageLayout,
  type ThreadReceipt,
} from "./core/index.ts";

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

export const SHARED_FLAG_HELP: Record<string, string> = {
  "timeout-ms": "--timeout-ms <ms>            Per-request HTTP timeout in milliseconds",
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
  "download-media": "--download-media             Download media attachments during sync",
  "no-download-media": "--no-download-media          Skip media binary downloads even when --dir/--media-dir is set",
  "hydrate-metrics": "--hydrate-metrics            Fetch engagement metrics/insights during sync",
  "recent-days": "--recent-days <n>            Only refresh locally synced posts from the last <n> days",
  "max-items": "--max-items <n>              Target max items per stream (already-fetched pages are kept)",
  "max-pages": "--max-pages <n>              Max API pages to fetch per stream",
  "dry-run": "--dry-run                    Validate locally and print normalized input without calling the API",
  "no-file-check": "--no-file-check              Skip local media file existence/size checks during validation",
  "delay-ms": "--delay-ms <ms>              Delay between consecutive thread posts in milliseconds",
  cursor: "--cursor <token>             Pagination cursor to resume from",
};

export interface CommandHelpSpec {
  usage: string;
  summary: string;
}

export function formatCommandHelp(
  platform: string,
  command: string,
  spec: CommandHelpSpec,
  allowedFlags: Iterable<string>,
  flagHelp: Record<string, string>,
): string {
  const seen = new Set<string>();
  const optionLines: string[] = [];
  for (const flag of allowedFlags) {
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
  allowedFlags: Record<string, ReadonlySet<string>>,
  commandHelp: Record<string, CommandHelpSpec>,
  flagHelp: Record<string, string>,
  resolveHelpFlags?: (command: string, allowed: ReadonlySet<string>) => Iterable<string>,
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

  const allowed = Object.hasOwn(allowedFlags, command) ? allowedFlags[command] : undefined;
  if (!allowed) {
    throw new PubKitError("args.invalid", `Unknown ${platform} command "${command}". Run "pubkit ${platform} --help".`);
  }

  const terminatorIdx = rest.indexOf("--");
  const optionTokens = terminatorIdx === -1 ? rest : rest.slice(0, terminatorIdx);
  if (optionTokens.includes("-h") || optionTokens.includes("--help")) {
    const flags = resolveHelpFlags ? resolveHelpFlags(command, allowed) : allowed;
    writeHelpText(ctx, formatCommandHelp(platform, command, commandHelp[command]!, flags, flagHelp));
    return { exitCode: CLI_EXIT_CODES.SUCCESS };
  }

  return { command, rest, allowed };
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

async function readStdinAbortable(signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) {
    throw new PubKitError("cancelled", "Operation cancelled while reading stdin.");
  }
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const cleanup = () => {
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const onData = (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onError = (err: unknown) => {
      cleanup();
      reject(fsError("stdin", "reading standard input", err));
    };
    const onAbort = () => {
      cleanup();
      process.stdin.pause();
      reject(new PubKitError("cancelled", "Operation cancelled while reading stdin."));
    };
    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
    process.stdin.once("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
    process.stdin.resume();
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
      return readStdinAbortable(signal);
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
    throw new PubKitError("args.invalid", "--file path cannot be empty.");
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

function nonEmptyFlag(values: Record<string, unknown>, flag: string): string | undefined {
  const raw = values[flag];
  if (raw === undefined) return undefined;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    throw new PubKitError("args.invalid", `--${flag} cannot be empty.`);
  }
  return trimmed;
}

export function parseDownloadMediaFlag(values: Record<string, unknown>): boolean | undefined {
  const yes = values["download-media"] === true;
  const no = values["no-download-media"] === true;
  if (yes && no) {
    throw new PubKitError("args.invalid", "Specify either --download-media or --no-download-media, not both.");
  }
  if (no) return false;
  if (yes) return true;
  return undefined;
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
