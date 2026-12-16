import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import {
  OUTBOUND_IMAGE_MAX_EDGE,
  buildImageStepEdges,
  inspectOutboundVideo,
  parseFfmpegProbeStderr,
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

  it("passes animated GIFs, animated WebP, and APNG through untouched with single-frame height (not stacked)", async () => {
    const dir = await makeTempDir();
    const gifPath = path.join(dir, "anim.gif");
    // Build a real multi-frame 32x16 animated GIF via bundled ffmpeg
    execFileSync(resolveFfmpegBinary(), [
      "-y",
      "-hide_banner",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=duration=0.4:size=32x16:rate=5",
      gifPath,
    ]);

    const originalGif = await readFile(gifPath);
    const preparedGif = await prepareOutboundImage(gifPath, { maxBytes: 2_000_000 });
    expect(preparedGif.sanitized).toBe(false);
    expect(preparedGif.mimeType).toBe("image/gif");
    expect(preparedGif.width).toBe(32);
    expect(preparedGif.height).toBe(16);
    expect(preparedGif.bytes.equals(originalGif)).toBe(true);

    // Animated WebP must also pass through untouched with single-frame height
    const animWebpPath = path.join(dir, "anim.webp");
    await sharp(originalGif, { animated: true }).webp().toFile(animWebpPath);
    const originalWebp = await readFile(animWebpPath);
    const preparedWebp = await prepareOutboundImage(animWebpPath, { maxBytes: 2_000_000 });
    expect(preparedWebp.sanitized).toBe(false);
    expect(preparedWebp.mimeType).toBe("image/webp");
    expect(preparedWebp.width).toBe(32);
    expect(preparedWebp.height).toBe(16);
    expect(preparedWebp.bytes.equals(originalWebp)).toBe(true);

    // Multi-frame APNG must pass through untouched instead of silently collapsing to frame 0 WebP
    const apngPath = path.join(dir, "anim.png");
    execFileSync(resolveFfmpegBinary(), [
      "-y",
      "-hide_banner",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=duration=0.4:size=32x16:rate=5",
      "-plays",
      "0",
      "-f",
      "apng",
      apngPath,
    ]);
    const originalApng = await readFile(apngPath);
    const preparedApng = await prepareOutboundImage(apngPath, { maxBytes: 2_000_000 });
    expect(preparedApng.sanitized).toBe(false);
    expect(preparedApng.mimeType).toBe("image/png");
    expect(preparedApng.filename).toBe("anim.png");
    expect(preparedApng.width).toBe(32);
    expect(preparedApng.height).toBe(16);
    expect(preparedApng.bytes.equals(originalApng)).toBe(true);

    // Single-frame APNG with a distinct fallback IDAT + fdAT must pass through untouched
    const pngCrc32 = (buf: Buffer): number => {
      let crc = 0xffffffff;
      for (let i = 0; i < buf.length; i += 1) {
        crc ^= buf[i]!;
        for (let b = 0; b < 8; b += 1) {
          crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
        }
      }
      return (crc ^ 0xffffffff) >>> 0;
    };
    const makePngChunk = (type: string, data: Buffer): Buffer => {
      const lenBuf = Buffer.alloc(4);
      lenBuf.writeUInt32BE(data.byteLength, 0);
      const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(pngCrc32(typeAndData), 0);
      return Buffer.concat([lenBuf, typeAndData, crcBuf]);
    };
    const extractIdatData = (pngBuf: Buffer): Buffer => {
      const parts: Buffer[] = [];
      let off = 8;
      while (off + 12 <= pngBuf.byteLength) {
        const len = pngBuf.readUInt32BE(off);
        const type = pngBuf.toString("ascii", off + 4, off + 8);
        if (type === "IDAT") parts.push(pngBuf.subarray(off + 8, off + 8 + len));
        off += 12 + len;
      }
      return Buffer.concat(parts);
    };

    const basePng = await sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 220, g: 20, b: 20 } } })
      .png()
      .toBuffer();
    const framePng = await sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 20, g: 20, b: 220 } } })
      .png()
      .toBuffer();
    const ihdrEnd = 8 + 12 + basePng.readUInt32BE(8);
    const iendStart = basePng.byteLength - 12;

    const acTLData = Buffer.alloc(8);
    acTLData.writeUInt32BE(1, 0); // num_frames = 1
    acTLData.writeUInt32BE(0, 4); // num_plays = 0
    const acTLChunk = makePngChunk("acTL", acTLData);

    const fcTLData = Buffer.alloc(26);
    fcTLData.writeUInt32BE(0, 0); // sequence_number = 0
    fcTLData.writeUInt32BE(16, 4); // width
    fcTLData.writeUInt32BE(16, 8); // height
    const fcTLChunk = makePngChunk("fcTL", fcTLData);

    const fdATSeq = Buffer.alloc(4);
    fdATSeq.writeUInt32BE(1, 0); // sequence_number = 1
    const fdATChunk = makePngChunk("fdAT", Buffer.concat([fdATSeq, extractIdatData(framePng)]));

    const singleFrameApngPath = path.join(dir, "single-frame-apng.png");
    const singleFrameApngBuf = Buffer.concat([
      basePng.subarray(0, ihdrEnd),
      acTLChunk,
      basePng.subarray(ihdrEnd, iendStart),
      fcTLChunk,
      fdATChunk,
      basePng.subarray(iendStart),
    ]);
    await writeFile(singleFrameApngPath, singleFrameApngBuf);
    const preparedSingleApng = await prepareOutboundImage(singleFrameApngPath, { maxBytes: 2_000_000 });
    expect(preparedSingleApng.sanitized).toBe(false);
    expect(preparedSingleApng.mimeType).toBe("image/png");
    expect(preparedSingleApng.width).toBe(16);
    expect(preparedSingleApng.height).toBe(16);
    expect(preparedSingleApng.bytes.equals(singleFrameApngBuf)).toBe(true);

    // Single-frame PNG without fdAT (normal static PNG) continues to sanitize and encode to WebP normally
    const staticPngPath = path.join(dir, "static.png");
    await sharp({ create: { width: 32, height: 16, channels: 3, background: { r: 10, g: 20, b: 30 } } })
      .png()
      .toFile(staticPngPath);
    const preparedStatic = await prepareOutboundImage(staticPngPath, { maxBytes: 2_000_000 });
    expect(preparedStatic.sanitized).toBe(true);
    expect(preparedStatic.mimeType).toBe("image/webp");
  });

  it("leaves width/height undefined and fails early on cover-art-only MP4 inputs without a real video stream", async () => {
    const coverOnlyStderr = [
      "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'cover-only.mp4':",
      "  Duration: 00:00:02.00, start: 0.000000, bitrate: 128 kb/s",
      "  Stream #0:0[0x1](und): Audio: aac (LC), 44100 Hz, mono, fltp, 64 kb/s (default)",
      "  Stream #0:1[0x0]: Video: mjpeg (Baseline), yuvj420p(pc), 320x320 [SAR 1:1 DAR 1:1], 90k tbr, 90k tbn (attached pic)",
    ].join("\n");
    const parsed = parseFfmpegProbeStderr(coverOnlyStderr);
    expect(parsed.width).toBeUndefined();
    expect(parsed.height).toBeUndefined();
    expect(parsed.hasAudio).toBe(true);

    // Real audio + attached_pic cover-art-only MP4 must fail early before -map 0:V remuxing
    const dir = await makeTempDir();
    const ffmpegBin = resolveFfmpegBinary();
    const coverImg = path.join(dir, "cover.jpg");
    const coverOnlyMp4 = path.join(dir, "cover-only.mp4");
    execFileSync(ffmpegBin, [
      "-y",
      "-hide_banner",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=32x32:d=0.1",
      "-frames:v",
      "1",
      coverImg,
    ]);
    execFileSync(ffmpegBin, [
      "-y",
      "-hide_banner",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=44100:cl=mono",
      "-i",
      coverImg,
      "-t",
      "0.3",
      "-map",
      "0:a",
      "-map",
      "1:v",
      "-c:a",
      "aac",
      "-c:v",
      "copy",
      "-disposition:v:0",
      "attached_pic",
      coverOnlyMp4,
    ]);

    const probe = await inspectOutboundVideo(coverOnlyMp4);
    expect(probe.width).toBeUndefined();
    expect(probe.height).toBeUndefined();
    await expect(prepareOutboundVideo(coverOnlyMp4, { maxBytes: 10_000_000 })).rejects.toMatchObject({
      code: "media.processingFailed",
      message: expect.stringMatching(/does not contain a non-attached video stream/i),
    });
  });

  it("excludes attached_pic cover art thumbnails when remuxing video (-map 0:V)", async () => {
    const dir = await makeTempDir();
    const ffmpegBin = resolveFfmpegBinary();
    const rawVid = path.join(dir, "raw.mp4");
    const cover = path.join(dir, "cover.jpg");
    const withCover = path.join(dir, "with-cover.mp4");

    execFileSync(ffmpegBin, [
      "-y",
      "-hide_banner",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=96x64:d=0.4",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      rawVid,
    ]);
    execFileSync(ffmpegBin, [
      "-y",
      "-hide_banner",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=32x32:d=0.1",
      "-frames:v",
      "1",
      cover,
    ]);
    execFileSync(ffmpegBin, [
      "-y",
      "-hide_banner",
      "-v",
      "error",
      "-i",
      rawVid,
      "-i",
      cover,
      "-map",
      "0:v",
      "-map",
      "1:v",
      "-c",
      "copy",
      "-disposition:v:1",
      "attached_pic",
      withCover,
    ]);

    const prepared = await prepareOutboundVideo(withCover, { maxBytes: 10_000_000 });
    try {
      const probe = spawnSync(ffmpegBin, ["-hide_banner", "-i", prepared.path], { encoding: "utf8" });
      expect(probe.stderr).not.toContain("attached pic");
      expect(prepared.width).toBe(96);
      expect(prepared.height).toBe(64);
    } finally {
      await prepared.cleanup();
    }
  });

  it("inspects video and strips global + stream-level GPS/handler/creation_time metadata into a 0700 temp dir", async () => {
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
      "-metadata:s:v:0",
      "handler_name=PrivateCameraHandler",
      "-metadata:s:v:0",
      "creation_time=2026-12-14T00:00:00Z",
      mp4Path,
    ]);

    const probeBefore = await inspectOutboundVideo(mp4Path);
    expect(probeBefore.width).toBe(96);
    expect(probeBefore.height).toBe(64);
    expect(probeBefore.durationSec).toBeGreaterThan(0.4);
    expect(probeBefore.hasPrivacyMetadata).toBe(true);

    const prepared = await prepareOutboundVideo(mp4Path, { maxBytes: 10_000_000 });
    const stagedDir = path.dirname(prepared.path);
    try {
      expect(prepared.sanitized).toBe(true);
      expect(prepared.path).not.toBe(mp4Path);
      expect(prepared.mimeType).toBe("video/mp4");
      expect(prepared.width).toBe(96);
      expect(prepared.height).toBe(64);
      expect(prepared.bytes).toBeGreaterThan(0);

      if (process.platform !== "win32") {
        expect((await stat(stagedDir)).mode & 0o777).toBe(0o700);
      }

      const probeAfter = await inspectOutboundVideo(prepared.path);
      expect(probeAfter.hasPrivacyMetadata).toBe(false);
      expect(probeAfter.width).toBe(96);
      expect(probeAfter.height).toBe(64);

      // Verify stream-level custom handler_name was stripped as well
      const outBytes = await readFile(prepared.path);
      expect(outBytes.includes(Buffer.from("PrivateCameraHandler"))).toBe(false);
    } finally {
      await prepared.cleanup();
    }
    expect(existsSync(stagedDir)).toBe(false);

    // rawMedia: true bypasses ffmpeg completely (works even when ffmpegPath does not exist)
    const rawPrepared = await prepareOutboundVideo(mp4Path, {
      maxBytes: 10_000_000,
      rawMedia: true,
      ffmpegPath: "/nonexistent/ffmpeg-binary",
    });
    expect(rawPrepared.sanitized).toBe(false);
    expect(rawPrepared.path).toBe(mp4Path);
    await rawPrepared.cleanup();
    expect(existsSync(mp4Path)).toBe(true);
  });

  it("rejects non-boolean rawMedia values (e.g. string 'false') and unreadable non-image files", async () => {
    const dir = await makeTempDir();
    const junk = path.join(dir, "junk.jpg");
    await writeFile(junk, Buffer.from("not-an-image"));
    await expect(prepareOutboundImage(junk, { maxBytes: 1000 })).rejects.toThrow(/Unable to decode image/);
    await expect(
      prepareOutboundImage(junk, { maxBytes: 1000, rawMedia: "false" as unknown as boolean }),
    ).rejects.toThrow(/rawMedia must be a boolean/);
    await expect(
      prepareOutboundVideo(junk, { maxBytes: 1000, rawMedia: "false" as unknown as boolean }),
    ).rejects.toThrow(/rawMedia must be a boolean/);
  });
});
