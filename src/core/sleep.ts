/**
 * Shared abortable sleep helper (single source of truth across core and platform adapters).
 */

import { setTimeout as delay } from "node:timers/promises";
import { PubKitError, throwIfAborted } from "./errors.ts";

export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  throwIfAborted(signal);
  try {
    await delay(ms, undefined, signal ? { signal } : undefined);
  } catch (cause) {
    if (signal?.aborted || (cause instanceof Error && cause.name === "AbortError")) {
      throw new PubKitError("cancelled", "Operation cancelled during wait.", {
        cause: signal?.reason ?? cause,
      });
    }
    throw cause;
  }
}
