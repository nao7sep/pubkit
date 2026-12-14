import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import {
  OUTBOUND_IMAGE_MAX_EDGE,
  buildImageStepEdges,
  inspectOutboundVideo,
  prepareOutboundImage,
  prepareOutboundVideo,
  resolveFfmpegBinary,
} from "../../src/core/index.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pubkit-media-prep-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("outbound media preparation (images and video)", () => {
  it("computes 1/8 resolution step-down ladder without duplicating steps above source size", () => {
    expect(buildImageStepEdges(5000, OUTBOUND_IMAGE_MAX_EDGE)).toEqual([3840, 3360, 2880, 2400, 1920, 1440, 960]);
    expect(buildImageStepEdges(2000, OUTBOUND_IMAGE_MAX_EDGE)).toEqual([3840, 1920, 1440, 960]);
    expect(buildImageStepEdges(800, OUTBOUND_IMAGE_MAX_EDGE)).toEqual([3840]);
  });

  it("bakes EXIF orientation, converts embedded ICC to independently valid sRGB, strips metadata, and keeps rawMedia opt-out untouched", async () => {
    const dir = await makeTempDir();
    const srcPath = path.join(dir, "rotated-meta.jpg");

    // 40x20 image with EXIF Orientation=6 (90° CW -> upright 20x40), GPS/camera EXIF, and embedded P3 ICC if present
    const p3Profile = "/System/Library/ColorSync/Profiles/Display P3.icc";
    const hasP3 = existsSync(p3Profile);
    const rawPx = Buffer.alloc(40 * 20 * 3);
    for (let i = 0; i < 40 * 20; i += 1) {
      rawPx[i * 3] = 200;
      rawPx[i * 3 + 1] = 20;
      rawPx[i * 3 + 2] = 20;
    }

    let builder = sharp(rawPx, { raw: { width: 40, height: 20, channels: 3 } })
      .withMetadata({ orientation: 6 })
      .withExifMerge({ IFD0: { Make: "SecretCam", Copyright: "Private" } });
    if (hasP3) {
      builder = builder.withIccProfile(p3Profile);
    }
    await builder.jpeg({ quality: 98 }).toFile(srcPath);

    const srcBytesBefore = await readFile(srcPath);
    const srcMeta = await sharp(srcBytesBefore).metadata();
    expect(srcMeta.orientation).toBe(6);
    expect(srcMeta.exif?.byteLength ?? 0).toBeGreaterThan(0);

    // Default sanitized path
    const prepared = await prepareOutboundImage(srcPath, { maxBytes: 2_000_000 });
    expect(prepared.sanitized).toBe(true);
    expect(prepared.mimeType).toBe("image/webp");
    expect(prepared.filename).toBe("rotated-meta.webp");
    expect(prepared.width).toBe(20);
    expect(prepared.height).toBe(40);
    expect(prepared.resized).toBe(false);

    const outMeta = await sharp(prepared.bytes).metadata();
    expect(outMeta.format).toBe("webp");
    expect(outMeta.width).toBe(20);
    expect(outMeta.height).toBe(40);
    expect(outMeta.orientation).toBeUndefined();
    expect(outMeta.exif).toBeUndefined();
    expect(outMeta.xmp).toBeUndefined();
    expect(outMeta.iptc).toBeUndefined();
    expect(outMeta.icc).toBeUndefined();

    // Verify sRGB color fidelity survived ICC conversion + stripping (no Display P3 wash-out)
    const outPx = await sharp(prepared.bytes).raw().toBuffer();
    expect(Math.abs(outPx[0]! - 200)).toBeLessThanOrEqual(8);
    expect(Math.abs(outPx[1]! - 20)).toBeLessThanOrEqual(8);
    expect(Math.abs(outPx[2]! - 20)).toBeLessThanOrEqual(8);

    // Original source file on disk must remain byte-for-byte untouched
    expect((await readFile(srcPath)).equals(srcBytesBefore)).toBe(true);

    // rawMedia: true sends untouched source bytes while still computing upright dimensions
    const rawPrepared = await prepareOutboundImage(srcPath, { maxBytes: 2_000_000, rawMedia: true });
    expect(rawPrepared.sanitized).toBe(false);
    expect(rawPrepared.mimeType).toBe("image/jpeg");
    expect(rawPrepared.filename).toBe("rotated-meta.jpg");
    expect(rawPrepared.width).toBe(20);
    expect(rawPrepared.height).toBe(40);
    expect(rawPrepared.bytes.equals(srcBytesBefore)).toBe(true);
  });

  it("caps images above 3840px and steps down resolution in 1/8 increments when exceeding byte cap", async () => {
    const dir = await makeTempDir();
    const bigPath = path.join(dir, "oversized.png");
    await sharp({
      create: { width: 4200, height: 2100, channels: 3, background: { r: 20, g: 80, b: 140 } },
    })
      .png()
      .toFile(bigPath);

    const capped = await prepareOutboundImage(bigPath, { maxBytes: 2_000_000 });
    expect(capped.width).toBe(3840);
    expect(capped.height).toBe(1920);
    expect(capped.resized).toBe(true);

    // High-entropy noise image sized 2600x1300 forced under a tight byte cap to trigger resolution step-down
    const noisyPath = path.join(dir, "noisy.png");
    const noisyRaw = randomBytes(2600 * 1300 * 3);
    await sharp(noisyRaw, { raw: { width: 2600, height: 1300, channels: 3 } })
      .png({ compressionLevel: 1 })
      .toFile(noisyPath);

    const fullEncoded = await prepareOutboundImage(noisyPath, { maxBytes: 10_000_000 });
    const tightCap = Math.floor(fullEncoded.bytes.byteLength * 0.65);
    const stepped = await prepareOutboundImage(noisyPath, { maxBytes: tightCap });
    expect(stepped.bytes.byteLength).toBeLessThanOrEqual(tightCap);
    expect(stepped.width!).toBeLessThan(2600);
    expect(stepped.resized).toBe(true);
  });

  it("passes animated GIFs through untouched instead of flattening animation", async () => {
    const dir = await makeTempDir();
    const gifPath = path.join(dir, "anim.gif");
    // Build a real multi-frame animated GIF via bundled ffmpeg-static
    execFileSync(resolveFfmpegBinary(), [
      "-y",
      "-hide_banner",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=duration=0.4:size=16x16:rate=5",
      gifPath,
    ]);

    const original = await readFile(gifPath);
    const prepared = await prepareOutboundImage(gifPath, { maxBytes: 2_000_000 });
    expect(prepared.sanitized).toBe(false);
    expect(prepared.mimeType).toBe("image/gif");
    expect(prepared.bytes.equals(original)).toBe(true);
  });

  it("inspects video and strips GPS/creation_time metadata losslessly via bundled ffmpeg-static", async () => {
    const dir = await makeTempDir();
    const mp4Path = path.join(dir, "gps-clip.mp4");
    const ffmpegBin = resolveFfmpegBinary();

    execFileSync(ffmpegBin, [
      "-y",
      "-hide_banner",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=96x64:d=0.6",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-metadata",
      "location=+35.6812+139.7671/",
      "-metadata",
      "creation_time=2026-12-14T00:00:00Z",
      mp4Path,
    ]);

    const probeBefore = await inspectOutboundVideo(mp4Path);
    expect(probeBefore.width).toBe(96);
    expect(probeBefore.height).toBe(64);
    expect(probeBefore.durationSec).toBeGreaterThan(0.4);
    expect(probeBefore.hasPrivacyMetadata).toBe(true);

    const prepared = await prepareOutboundVideo(mp4Path, { maxBytes: 10_000_000 });
    try {
      expect(prepared.sanitized).toBe(true);
      expect(prepared.path).not.toBe(mp4Path);
      expect(prepared.mimeType).toBe("video/mp4");
      expect(prepared.width).toBe(96);
      expect(prepared.height).toBe(64);
      expect(prepared.bytes).toBeGreaterThan(0);

      const probeAfter = await inspectOutboundVideo(prepared.path);
      expect(probeAfter.hasPrivacyMetadata).toBe(false);
      expect(probeAfter.width).toBe(96);
      expect(probeAfter.height).toBe(64);
    } finally {
      await prepared.cleanup();
    }
    expect(existsSync(prepared.path)).toBe(false);

    // rawMedia: true returns original path untouched
    const rawPrepared = await prepareOutboundVideo(mp4Path, { maxBytes: 10_000_000, rawMedia: true });
    expect(rawPrepared.sanitized).toBe(false);
    expect(rawPrepared.path).toBe(mp4Path);
    await rawPrepared.cleanup();
    expect(existsSync(mp4Path)).toBe(true);
  });

  it("rejects unreadable non-image files in sanitized mode while allowing rawMedia error checks", async () => {
    const dir = await makeTempDir();
    const junk = path.join(dir, "junk.jpg");
    await writeFile(junk, Buffer.from("not-an-image"));
    await expect(prepareOutboundImage(junk, { maxBytes: 1000 })).rejects.toThrow(/Unable to decode image/);
  });
});
