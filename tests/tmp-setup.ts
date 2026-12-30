import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

let runTmpDir: string | undefined;
let prevEnv: { TMPDIR?: string; TEMP?: string; TMP?: string } = {};

export function setup(): void {
  prevEnv = {
    TMPDIR: process.env["TMPDIR"],
    TEMP: process.env["TEMP"],
    TMP: process.env["TMP"],
  };
  runTmpDir = mkdtempSync(path.join(os.tmpdir(), "pubkit-vitest-"));
  process.env["TMPDIR"] = runTmpDir;
  process.env["TEMP"] = runTmpDir;
  process.env["TMP"] = runTmpDir;
}

export function teardown(): void {
  for (const key of ["TMPDIR", "TEMP", "TMP"] as const) {
    if (prevEnv[key] === undefined) delete process.env[key];
    else process.env[key] = prevEnv[key];
  }
  if (runTmpDir) {
    rmSync(runTmpDir, { recursive: true, force: true });
    runTmpDir = undefined;
  }
}
