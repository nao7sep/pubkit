#!/usr/bin/env node
/**
 * PubKit CLI — thin platform-namespaced runner (`pubkit <platform> <command> [options]`).
 */

import { realpathSync } from "node:fs";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import {
  CLI_EXIT_CODES,
  PubKitError,
  createLogger,
  exitCodeForError,
  isPubKitError,
  redactString,
  type DiagnosticLogger,
  type PlatformId,
} from "./core/index.ts";
import { runBlueskyCli } from "./platforms/bluesky/cli.ts";
import { runInstagramCli } from "./platforms/instagram/cli.ts";
import { runThreadsCli } from "./platforms/threads/cli.ts";
import { runXCli } from "./platforms/x/cli.ts";

export interface PlatformCliContext {
  args: string[];
  logger: DiagnosticLogger;
  signal: AbortSignal;
  writeStdout: (payload: unknown) => void;
  writeRawStdout?: (text: string) => void;
  writeStderr: (line: string) => void;
}

export type PlatformCliHandler = (ctx: PlatformCliContext) => Promise<number>;

const HELP = `PubKit — multi-platform official-API social publishing, sync, and validation CLI

Usage:
  pubkit <platform> <command> [options]

Platforms:
  x          X API v2 (OAuth 1.0a + optional App Bearer)
  bluesky    Bluesky AT Protocol (App Password + DID/PDS discovery)
  threads    Meta Threads API (OAuth 2.0)
  instagram  Meta Instagram Graph API (Facebook Login)

Global options:
  --compact            Emit single-line JSON on stdout
  --log-file <path>    Append Universal JSON Lines diagnostics to <path>
  -h, --help           Show help
`;

const PLATFORMS = new Set<PlatformId>(["x", "bluesky", "threads", "instagram"]);

function extractGlobalFlags(argv: readonly string[]): {
  platform?: string;
  rest: string[];
  compact: boolean;
  logFile?: string;
  help: boolean;
} {
  const rest: string[] = [];
  let compact = false;
  let logFile: string | undefined;
  let help = false;
  let platform: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      if (platform) {
        rest.push(...argv.slice(i));
      } else {
        const remaining = argv.slice(i + 1);
        if (remaining.length > 0) {
          platform = remaining[0];
          rest.push(...remaining.slice(1));
        }
      }
      break;
    }
    if (arg === "--compact") {
      compact = true;
      continue;
    }
    if (arg === "--log-file") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new PubKitError("args.invalid", "--log-file requires a file path.");
      }
      logFile = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--log-file=")) {
      const val = arg.slice("--log-file=".length);
      if (!val) {
        throw new PubKitError("args.invalid", "--log-file requires a non-empty file path.");
      }
      logFile = val;
      continue;
    }
    if (!platform && (arg === "-h" || arg === "--help")) {
      help = true;
      continue;
    }
    if (!platform) {
      if (arg.startsWith("-")) {
        throw new PubKitError("args.invalid", `Unknown global option "${arg}". Run "pubkit --help".`);
      }
      platform = arg;
      continue;
    }
    rest.push(arg);
  }
  return { platform, rest, compact, logFile, help };
}

const DEFAULT_HANDLERS: Partial<Record<PlatformId, PlatformCliHandler>> = {
  x: runXCli,
  bluesky: runBlueskyCli,
  threads: runThreadsCli,
  instagram: runInstagramCli,
};

export async function runCli(
  argv: readonly string[],
  handlers: Partial<Record<PlatformId, PlatformCliHandler>> = DEFAULT_HANDLERS,
  io: {
    stdout?: (text: string) => void;
    stderr?: (text: string) => void;
    signal?: AbortSignal;
  } = {},
): Promise<number> {
  const writeRawStdout = io.stdout ?? ((s: string) => process.stdout.write(s));
  const writeRawStderr = io.stderr ?? ((s: string) => process.stderr.write(s));

  let parsed;
  try {
    parsed = extractGlobalFlags(argv);
  } catch (err) {
    const msg = isPubKitError(err) ? err.message : String(err);
    writeRawStderr(`Error: ${msg}\n`);
    return exitCodeForError(err);
  }

  if (parsed.help) {
    writeRawStdout(HELP);
    return CLI_EXIT_CODES.SUCCESS;
  }
  if (!parsed.platform) {
    writeRawStderr(HELP);
    return CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  if (!PLATFORMS.has(parsed.platform as PlatformId)) {
    writeRawStderr(
      `Error: Unknown platform "${parsed.platform}". Expected one of: x, bluesky, threads, instagram.\n`,
    );
    return CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  const platform = parsed.platform as PlatformId;
  const handler = handlers[platform];
  if (!handler) {
    writeRawStderr(`Error: Platform "${platform}" CLI adapter is not registered yet.\n`);
    return CLI_EXIT_CODES.RUNTIME_ERROR;
  }

  const logger = createLogger({
    logFile: parsed.logFile,
    stderr: (line) => writeRawStderr(`${line}\n`),
  });
  const writeStdout = (payload: unknown) => {
    const json = parsed.compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2);
    writeRawStdout(`${json}\n`);
  };
  const writeStderr = (line: string) => writeRawStderr(`${line}\n`);

  const ac = new AbortController();
  const signal = io.signal ? AbortSignal.any([io.signal, ac.signal]) : ac.signal;
  const onSignal = () => ac.abort(new Error("Interrupted"));
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    return await handler({
      args: parsed.rest,
      logger,
      signal,
      writeStdout,
      writeRawStdout,
      writeStderr,
    });
  } catch (err) {
    const code = isPubKitError(err) ? err.code : "runtime.error";
    const secrets = logger.getSecrets();
    const rawMsg = err instanceof SyntaxError ? "Invalid JSON syntax" : (err instanceof Error ? err.message : String(err));
    const safeMsg = redactString(rawMsg, secrets);
    const rateHint =
      isPubKitError(err) && err.rateLimit
        ? [
            err.rateLimit.retryAfterMs !== undefined ? `retryAfterMs=${err.rateLimit.retryAfterMs}` : "",
            err.rateLimit.resetAt ? `resetAt=${err.rateLimit.resetAt}` : "",
          ]
            .filter(Boolean)
            .join(", ")
        : "";
    logger.error("cli.failed", `CLI command failed for ${platform}`, { platform, code }, err);
    writeStderr(`Error [${code}]: ${safeMsg}${rateHint ? ` (${rateHint})` : ""}`);
    return exitCodeForError(err);
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    await logger.flush();
  }
}

export function isDirectInvocation(
  entry: string | undefined = process.argv[1],
  moduleUrl: string = import.meta.url,
  platform: NodeJS.Platform = process.platform,
  resolvePath: (p: string) => string = realpathSync,
): boolean {
  if (!entry) return false;
  try {
    const resolvedEntry = resolvePath(entry);
    const resolvedSelf = resolvePath(fileURLToPath(moduleUrl));
    if (platform === "win32") {
      return resolvedEntry.toLowerCase() === resolvedSelf.toLowerCase();
    }
    return resolvedEntry === resolvedSelf;
  } catch {
    return false;
  }
}

if (isSea() || isDirectInvocation()) {
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") process.exit(0);
  });
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`Fatal error: ${redactString(err instanceof Error ? err.message : String(err))}\n`);
      process.exitCode = CLI_EXIT_CODES.RUNTIME_ERROR;
    },
  );
}
