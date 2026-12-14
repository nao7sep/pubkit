#!/usr/bin/env node
/**
 * Builds standalone portable PubKit distributions (`macOS arm64` + `Windows x64`)
 * using Rolldown + Node 26 `--build-sea`, alongside bundled pure-GPLv3 FFmpeg
 * and production `sharp` runtime packages.
 */

import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FFMPEG_BUNDLE_MANIFEST,
  FFMPEG_BUNDLE_VERSION,
  currentFfmpegPlatformKey,
  sha256Hex,
  verifyBundledFfmpegBinary,
} from "appkit-ts/node";
import { rolldown } from "rolldown";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function targetMetadata(platformKey) {
  if (platformKey === "darwin-arm64") {
    return {
      suffix: "mac",
      exeName: "pubkit",
      ffmpegName: "ffmpeg",
      platform: "darwin",
      arch: "arm64",
    };
  }
  if (platformKey === "win32-x64") {
    return {
      suffix: "win",
      exeName: "pubkit.exe",
      ffmpegName: "ffmpeg.exe",
      platform: "win32",
      arch: "x64",
    };
  }
  throw new Error(`Unsupported packaging target: ${platformKey}`);
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function resolvePackageDir(pkgName) {
  const pkgDir = path.join(repoRoot, "node_modules", ...pkgName.split("/"));
  const pkgJsonPath = path.join(pkgDir, "package.json");
  if (!existsSync(pkgJsonPath)) {
    throw new Error(`Required runtime package "${pkgName}" not found at ${pkgDir}. Run "npm install" first.`);
  }
  return { pkgDir, pkgJson: readJson(pkgJsonPath) };
}

function matchesTargetPlatform(pkgJson, platform, arch) {
  if (Array.isArray(pkgJson.os) && !pkgJson.os.includes(platform)) return false;
  if (Array.isArray(pkgJson.cpu) && !pkgJson.cpu.includes(arch)) return false;
  return true;
}

function collectSharpRuntimePackages(platform, arch) {
  const collected = new Map();
  const queue = ["sharp"];

  while (queue.length > 0) {
    const pkgName = queue.shift();
    if (!pkgName || collected.has(pkgName)) continue;

    const { pkgDir, pkgJson } = resolvePackageDir(pkgName);
    if (!matchesTargetPlatform(pkgJson, platform, arch)) continue;

    collected.set(pkgName, pkgDir);

    for (const depName of Object.keys(pkgJson.dependencies ?? {})) {
      if (!collected.has(depName)) {
        queue.push(depName);
      }
    }

    for (const optName of Object.keys(pkgJson.optionalDependencies ?? {})) {
      if (collected.has(optName)) continue;
      const optPkgJsonPath = path.join(repoRoot, "node_modules", ...optName.split("/"), "package.json");
      if (!existsSync(optPkgJsonPath)) continue;
      const optPkgJson = readJson(optPkgJsonPath);
      if (matchesTargetPlatform(optPkgJson, platform, arch)) {
        queue.push(optName);
      }
    }
  }

  return collected;
}

function assertSeaCapableNode(nodeBin) {
  const supported =
    execFileSync(nodeBin, ["-p", "Boolean(process.config?.variables?.single_executable_application)"], {
      encoding: "utf8",
    }).trim() === "true";

  if (!supported) {
    throw new Error(
      `Node binary "${nodeBin}" was built without Single Executable Application (--build-sea) support (for example, Homebrew's node formula disables SEA). Run with an official Node.js 26+ binary or set PUBKIT_NODE_SEA_BIN=/path/to/official/node.`,
    );
  }
}

function resolveNodeLicensePath(nodeBin) {
  const resolvedBin = existsSync(nodeBin) ? realpathSync(nodeBin) : nodeBin;
  const binDir = path.dirname(resolvedBin);
  const candidates = [
    path.resolve(binDir, "LICENSE"),
    path.resolve(binDir, "..", "LICENSE"),
    path.resolve(binDir, "..", "share", "doc", "node", "LICENSE"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Could not locate upstream Node.js LICENSE file beside "${resolvedBin}" (checked: ${candidates.join(", ")}).`,
  );
}

async function main() {
  const platformKey = currentFfmpegPlatformKey();
  const target = targetMetadata(platformKey);
  const pkg = readJson(path.join(repoRoot, "package.json"));
  const version = String(pkg.version);

  const vendorFfmpegDir = path.join(repoRoot, "vendor", "ffmpeg");
  const ffmpegSrc = path.join(vendorFfmpegDir, target.ffmpegName);
  const pinnedPath = path.join(vendorFfmpegDir, "PINNED");
  if (!existsSync(ffmpegSrc) || !existsSync(pinnedPath)) {
    throw new Error(
      `Bundled FFmpeg not found in ${vendorFfmpegDir}. Run "npm run fetch:ffmpeg" first.`,
    );
  }
  const pinnedText = readFileSync(pinnedPath, "utf8");
  const expectedArchiveSha = FFMPEG_BUNDLE_MANIFEST[platformKey].ffmpeg.sha256;
  const actualBinarySha = sha256Hex(readFileSync(ffmpegSrc));
  if (
    !pinnedText.includes(`version=${FFMPEG_BUNDLE_VERSION}\n`) ||
    !pinnedText.includes(`platform=${platformKey}\n`) ||
    !pinnedText.includes(`archive.ffmpeg=${expectedArchiveSha}\n`) ||
    !pinnedText.includes(`binary.ffmpeg=${actualBinarySha}\n`) ||
    !pinnedText.includes(`verified=true\n`)
  ) {
    throw new Error(
      `Bundled FFmpeg marker ${pinnedPath} does not match pinned version=${FFMPEG_BUNDLE_VERSION} platform=${platformKey} or binary digest. Re-run "npm run fetch:ffmpeg".`,
    );
  }
  await verifyBundledFfmpegBinary(ffmpegSrc, "ffmpeg");

  const seaNodeBin = process.env.PUBKIT_NODE_SEA_BIN?.trim() || process.execPath;
  assertSeaCapableNode(seaNodeBin);
  const nodeLicenseSrc = resolveNodeLicensePath(seaNodeBin);

  const distReleaseDir = path.join(repoRoot, "dist-release");
  const bundleName = `pubkit-${version}-${target.suffix}`;
  const bundleDir = path.join(distReleaseDir, bundleName);
  const stageDir = path.join(distReleaseDir, `.stage-${target.suffix}`);
  const zipPath = path.join(distReleaseDir, `${bundleName}.zip`);

  rmSync(bundleDir, { recursive: true, force: true });
  rmSync(stageDir, { recursive: true, force: true });
  rmSync(zipPath, { force: true });
  mkdirSync(bundleDir, { recursive: true });
  mkdirSync(stageDir, { recursive: true });

  try {
    const bundledCliPath = path.join(stageDir, "pubkit.cjs");
    const bundle = await rolldown({
      input: path.join(repoRoot, "src", "cli.ts"),
      platform: "node",
      external: [/^node:/, "sharp"],
    });
    await bundle.write({
      file: bundledCliPath,
      format: "cjs",
      codeSplitting: false,
    });
    await bundle.close();

    const exeDest = path.join(bundleDir, target.exeName);
    const seaConfigPath = path.join(stageDir, "sea-config.json");
    writeFileSync(
      seaConfigPath,
      `${JSON.stringify(
        {
          // Use a relative main filename so build-host home paths never embed into SEA stack traces.
          main: "pubkit.cjs",
          mainFormat: "commonjs",
          output: exeDest,
          disableExperimentalSEAWarning: true,
          useCodeCache: false,
          useSnapshot: false,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    execFileSync(seaNodeBin, ["--build-sea", "sea-config.json"], { cwd: stageDir, stdio: "inherit" });

    if (target.platform === "darwin") {
      chmodSync(exeDest, 0o755);
      execFileSync("codesign", ["--force", "--sign", "-", exeDest], { stdio: "inherit" });
      execFileSync("codesign", ["--verify", "--strict", exeDest], { stdio: "inherit" });
    }

    const ffmpegDest = path.join(bundleDir, target.ffmpegName);
    cpSync(ffmpegSrc, ffmpegDest);
    if (target.platform !== "win32") {
      chmodSync(ffmpegDest, 0o755);
    }

    const sharpPackages = collectSharpRuntimePackages(target.platform, target.arch);
    for (const [pkgName, srcPkgDir] of sharpPackages) {
      const destPkgDir = path.join(bundleDir, "node_modules", ...pkgName.split("/"));
      mkdirSync(path.dirname(destPkgDir), { recursive: true });
      cpSync(srcPkgDir, destPkgDir, { recursive: true, dereference: true });
    }

    for (const relDoc of ["LICENSE", "THIRD_PARTY_NOTICES.md", "CHANGELOG.md", "docs/credentials-format.md"]) {
      const srcDoc = path.join(repoRoot, relDoc);
      const destDoc = path.join(bundleDir, relDoc);
      mkdirSync(path.dirname(destDoc), { recursive: true });
      cpSync(srcDoc, destDoc);
    }
    cpSync(nodeLicenseSrc, path.join(bundleDir, "NODE-LICENSE.txt"));

    if (target.platform === "darwin") {
      execFileSync("ditto", ["-c", "-k", "--keepParent", bundleDir, zipPath], { stdio: "inherit" });
    } else {
      const escapedSrc = bundleDir.replace(/'/g, "''");
      const escapedZip = zipPath.replace(/'/g, "''");
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Compress-Archive -LiteralPath '${escapedSrc}' -DestinationPath '${escapedZip}' -Force`,
        ],
        { stdio: "inherit" },
      );
    }

    process.stdout.write(`Packaged ${bundleDir}\nArchive: ${zipPath}\n`);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`package:binary failed: ${msg}\n`);
  process.exitCode = 1;
});
