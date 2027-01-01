import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import zlib from "node:zlib";
import {
  hasFfmpegLibwebp,
  isAnimatedImageBuffer,
  parseArgs,
  parseWebpDimensions,
  runOptimizeImages,
} from "../scripts/optimize-images.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(__dirname, "../scripts/optimize-images.mjs");

function hasAnyWebpEncoder() {
  if (hasFfmpegLibwebp()) return true;
  for (const cmd of ["python3", "python"]) {
    try {
      execFileSync(
        cmd,
        ["-c", "from PIL import Image, ImageOps, features; assert features.check('webp')"],
        { stdio: "ignore", timeout: 4000 }
      );
      return true;
    } catch {
      // try next
    }
  }
  return false;
}

const HAS_ENCODER = hasAnyWebpEncoder();

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeSilentStream() {
  let text = "";
  return {
    stream: {
      write(chunk) {
        text += String(chunk);
      },
    },
    getText() {
      return text;
    },
  };
}

async function runOptQuiet(options) {
  const out = makeSilentStream();
  const err = makeSilentStream();
  const result = await runOptimizeImages({
    ...options,
    stdout: out.stream,
    stderr: err.stream,
  });
  return { result, stdout: out.getText(), stderr: err.getText() };
}

async function withTempRepo(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cat-emoji-opt-test-"));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function writeFileEnsured(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
}

// --- Synthetic image fixture builders (no local emoji files read) ---

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makePng(width = 1, height = 1, { animated = false, acTlAfterIdat = false, gradient = false } = {}) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB

  const rowStride = 1 + width * 3;
  const raw = Buffer.alloc(rowStride * height);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * rowStride;
    raw[rowOff] = 0; // filter: None
    for (let x = 0; x < width; x += 1) {
      const p = rowOff + 1 + x * 3;
      if (gradient) {
        // Pseudo-random gradient produces a compressible but non-trivial WebP.
        raw[p] = (x * 7 + y * 13) & 0xff;
        raw[p + 1] = ((x * y) ^ (x + y * 3)) & 0xff;
        raw[p + 2] = (x * 29 + y * 17) & 0xff;
      } else {
        raw[p] = 200;
        raw[p + 1] = 100;
        raw[p + 2] = 50;
      }
    }
  }
  const idat = zlib.deflateSync(raw);
  const acTl = Buffer.alloc(8);
  acTl.writeUInt32BE(2, 0); // num_frames
  acTl.writeUInt32BE(0, 4); // num_plays

  const chunks = [sig, pngChunk("IHDR", ihdr)];
  if (animated && !acTlAfterIdat) chunks.push(pngChunk("acTL", acTl));
  chunks.push(pngChunk("IDAT", idat));
  if (animated && acTlAfterIdat) chunks.push(pngChunk("acTL", acTl));
  chunks.push(pngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function makeWebpRiff(chunks) {
  const body = Buffer.concat([Buffer.from("WEBP", "ascii"), ...chunks]);
  const header = Buffer.alloc(8);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

function riffChunk(fourcc, payload) {
  const hdr = Buffer.alloc(8);
  hdr.write(fourcc, 0, "ascii");
  hdr.writeUInt32LE(payload.length, 4);
  const pad = payload.length & 1 ? Buffer.from([0]) : Buffer.alloc(0);
  return Buffer.concat([hdr, payload, pad]);
}

function makeVp8xWebp(width, height, flags = 0) {
  const payload = Buffer.alloc(10);
  payload[0] = flags;
  const w = width - 1;
  const h = height - 1;
  payload[4] = w & 0xff;
  payload[5] = (w >> 8) & 0xff;
  payload[6] = (w >> 16) & 0xff;
  payload[7] = h & 0xff;
  payload[8] = (h >> 8) & 0xff;
  payload[9] = (h >> 16) & 0xff;
  return makeWebpRiff([riffChunk("VP8X", payload)]);
}

function makeVp8lWebp(width, height) {
  const w = width - 1;
  const h = height - 1;
  const payload = Buffer.alloc(5);
  payload[0] = 0x2f;
  payload[1] = w & 0xff;
  payload[2] = ((w >> 8) & 0x3f) | ((h & 0x03) << 6);
  payload[3] = (h >> 2) & 0xff;
  payload[4] = (h >> 10) & 0x0f;
  return makeWebpRiff([riffChunk("VP8L", payload)]);
}

function makeVp8Webp(width, height) {
  const payload = Buffer.alloc(10);
  payload[3] = 0x9d;
  payload[4] = 0x01;
  payload[5] = 0x2a;
  payload.writeUInt16LE(width & 0x3fff, 6);
  payload.writeUInt16LE(height & 0x3fff, 8);
  return makeWebpRiff([riffChunk("VP8 ", payload)]);
}

function makeAnimChunkWebp(fourcc = "ANIM") {
  const payload = Buffer.alloc(fourcc === "ANIM" ? 6 : 16);
  return makeWebpRiff([riffChunk(fourcc, payload)]);
}

// --- Tests ---

test("parseArgs: parses valid flags and rejects invalid flags/values", () => {
  const parsed = parseArgs([
    "--target",
    "packs/p1",
    "--repo=/tmp/r",
    "--max-size",
    "512",
    "--quality",
    "90",
    "--method",
    "6",
    "-j",
    "2",
    "--encoder",
    "FFMPEG",
    "--dry-run",
    "--replace",
    "--no-backup",
    "--reencode-webp",
    "--help",
  ]);
  assert.deepEqual(parsed, {
    target: "packs/p1",
    repo: "/tmp/r",
    maxSize: 512,
    quality: 90,
    method: 6,
    concurrency: 2,
    encoder: "ffmpeg",
    dryRun: true,
    replace: true,
    noBackup: true,
    reencodeWebp: true,
    help: true,
  });

  assert.equal(parseArgs(["--concurrency=4"]).concurrency, 4);
  assert.equal(parseArgs(["--target=packs/a"]).target, "packs/a");
  assert.equal(parseArgs(["--encoder=auto"]).encoder, "auto");

  assert.throws(() => parseArgs(["--no-backups"]), /未知参数/);
  assert.throws(() => parseArgs(["--target"]), /缺少参数值/);
  assert.throws(() => parseArgs(["--target="]), /缺少参数值/);
  assert.throws(() => parseArgs(["--target", "--dry-run"]), /缺少参数值/);
  assert.throws(() => parseArgs(["--repo"]), /缺少参数值/);
  assert.throws(() => parseArgs(["--encoder", "webp"]), /非法值/);
  assert.throws(() => parseArgs(["--quality", "0"]), /超出合法范围/);
  assert.throws(() => parseArgs(["--quality", "101"]), /超出合法范围/);
  assert.throws(() => parseArgs(["--quality", "abc"]), /需要整数值/);
  assert.throws(() => parseArgs(["--max-size", "10"]), /超出合法范围/);
  assert.throws(() => parseArgs(["--method", "7"]), /超出合法范围/);
  assert.throws(() => parseArgs(["--concurrency", "0"]), /超出合法范围/);
});

test("isAnimatedImageBuffer: detects GIF, animated WebP, APNG, and handles corrupt buffers", () => {
  assert.equal(isAnimatedImageBuffer(Buffer.from("GIF87a\x01\x00")), true);
  assert.equal(isAnimatedImageBuffer(Buffer.from("GIF89a\x01\x00")), true);
  assert.equal(isAnimatedImageBuffer(makeVp8xWebp(10, 10, 0x02)), true);
  assert.equal(isAnimatedImageBuffer(makeAnimChunkWebp("ANIM")), true);
  assert.equal(isAnimatedImageBuffer(makeAnimChunkWebp("ANMF")), true);
  assert.equal(isAnimatedImageBuffer(makeVp8xWebp(10, 10, 0x00)), false);
  assert.equal(isAnimatedImageBuffer(makeVp8lWebp(10, 10)), false);
  assert.equal(isAnimatedImageBuffer(makeVp8Webp(10, 10)), false);
  assert.equal(isAnimatedImageBuffer(makePng(1, 1, { animated: true })), true);
  assert.equal(isAnimatedImageBuffer(makePng(1, 1, { animated: false })), false);
  assert.equal(isAnimatedImageBuffer(makePng(1, 1, { animated: true, acTlAfterIdat: true })), false);

  // Uint8Array slice with non-zero byteOffset
  const padded = Buffer.concat([Buffer.from("XXXX"), Buffer.from("GIF89a")]);
  const view = new Uint8Array(padded.buffer, padded.byteOffset + 4, 6);
  assert.equal(isAnimatedImageBuffer(view), true);

  // Truncated / corrupt / overflow buffers must return false without throwing
  assert.equal(isAnimatedImageBuffer(null), false);
  assert.equal(isAnimatedImageBuffer(Buffer.alloc(0)), false);
  assert.equal(isAnimatedImageBuffer(Buffer.from("RIFF")), false);
  assert.equal(isAnimatedImageBuffer(Buffer.from("RIFF\x00\x00\x00\x00WEBP")), false);
  const badWebpChunk = makeWebpRiff([
    Buffer.from([0x56, 0x50, 0x38, 0x58, 0xff, 0xff, 0xff, 0xff]),
  ]);
  assert.equal(isAnimatedImageBuffer(badWebpChunk), false);
  const badPngChunk = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from([0xff, 0xff, 0xff, 0xff, 0x49, 0x48, 0x44, 0x52]),
  ]);
  assert.equal(isAnimatedImageBuffer(badPngChunk), false);
});

test("parseWebpDimensions: parses VP8X, VP8L, VP8 and rejects invalid input", () => {
  assert.deepEqual(parseWebpDimensions(makeVp8xWebp(400, 320)), { width: 400, height: 320 });
  assert.deepEqual(parseWebpDimensions(makeVp8lWebp(256, 128)), { width: 256, height: 128 });
  assert.deepEqual(parseWebpDimensions(makeVp8Webp(192, 96)), { width: 192, height: 96 });
  assert.equal(parseWebpDimensions(Buffer.alloc(0)), null);
  assert.equal(parseWebpDimensions(Buffer.from("not-a-webp-file-at-all")), null);
  assert.equal(parseWebpDimensions(makeWebpRiff([riffChunk("VP8X", Buffer.alloc(4))])), null);
  assert.equal(parseWebpDimensions(makeWebpRiff([riffChunk("VP8L", Buffer.alloc(5))])), null);
  assert.equal(parseWebpDimensions(makeWebpRiff([riffChunk("VP8 ", Buffer.alloc(10))])), null);
});

test("H-01: already-optimized small WebP is skipped on --replace (bytes and mtime untouched)", async () => {
  await withTempRepo(async (repo) => {
    const webpPath = path.join(repo, "packs/p/small.webp");
    const webpBuf = makeVp8xWebp(128, 128, 0x00);
    await writeFileEnsured(webpPath, webpBuf);
    const oldTime = new Date("2025-01-01T00:00:00Z");
    await fs.utimes(webpPath, oldTime, oldTime);

    const { result } = await runOptQuiet({
      repoRoot: repo,
      argv: ["--target", "packs", "--replace", "--max-size", "400"],
    });
    if (!HAS_ENCODER) {
      assert.equal(result.ok, false);
      return;
    }
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.skippedAlreadyOptimized, 1);
    assert.equal(result.converted, 0);

    const afterBuf = await fs.readFile(webpPath);
    const afterStat = await fs.stat(webpPath);
    assert.deepEqual(afterBuf, webpBuf);
    assert.equal(Math.floor(afterStat.mtimeMs), Math.floor(oldTime.getTime()));
  });
});

test("H-01: backup safety preserves pre-existing .originals-backup master via COPYFILE_EXCL", async (t) => {
  if (!HAS_ENCODER) {
    t.skip("no WebP encoder available");
    return;
  }
  await withTempRepo(async (repo) => {
    // First generate a real 320x320 gradient WebP from synthetic PNG.
    const pngPath = path.join(repo, "packs/p/cat.png");
    await writeFileEnsured(pngPath, makePng(320, 320, { gradient: true }));
    const step1 = await runOptQuiet({
      repoRoot: repo,
      argv: ["--target", "packs", "--replace", "--max-size", "320", "--quality", "95", "--no-backup"],
    });
    assert.equal(step1.result.ok, true);
    assert.equal(step1.result.converted, 1);

    const webpPath = path.join(repo, "packs/p/cat.webp");
    const sizeBefore = (await fs.stat(webpPath)).size;

    // Pre-seed backup master with sentinel bytes.
    const backupPath = path.join(repo, ".originals-backup/packs/p/cat.webp");
    const sentinel = Buffer.from("ORIGINAL_MASTER", "utf8");
    await writeFileEnsured(backupPath, sentinel);

    // Re-encode to much smaller size/quality so replacement & COPYFILE_EXCL backup branch runs.
    const step2 = await runOptQuiet({
      repoRoot: repo,
      argv: [
        "--target",
        "packs",
        "--replace",
        "--reencode-webp",
        "--max-size",
        "128",
        "--quality",
        "40",
      ],
    });
    assert.equal(step2.result.ok, true);
    assert.equal(step2.result.converted, 1);
    const sizeAfter = (await fs.stat(webpPath)).size;
    assert.ok(sizeAfter < sizeBefore, `expected re-encoded WebP to shrink (${sizeAfter} < ${sizeBefore})`);

    const backupAfter = await fs.readFile(backupPath);
    assert.deepEqual(backupAfter, sentinel);
  });
});

test("H-02: failed conversion on corrupt PNG cleans up all temp files in packs/", async (t) => {
  if (!HAS_ENCODER) {
    t.skip("no WebP encoder available");
    return;
  }
  await withTempRepo(async (repo) => {
    const packDir = path.join(repo, "packs/p");
    await writeFileEnsured(path.join(packDir, "broken.png"), Buffer.from("NOT_A_REAL_PNG"));

    const { result } = await runOptQuiet({
      repoRoot: repo,
      argv: ["--target", "packs", "--replace"],
    });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.failed, 1);

    const entries = await fs.readdir(packDir);
    assert.deepEqual(entries, ["broken.png"]);
  });
});

test("H-03: animated WebP and APNG are skipped untouched", async (t) => {
  if (!HAS_ENCODER) {
    t.skip("no WebP encoder available");
    return;
  }
  await withTempRepo(async (repo) => {
    const animWebp = makeVp8xWebp(64, 64, 0x02);
    const apng = makePng(2, 2, { animated: true });
    const animWebpPath = path.join(repo, "packs/p/anim.webp");
    const apngPath = path.join(repo, "packs/p/anim.png");
    await writeFileEnsured(animWebpPath, animWebp);
    await writeFileEnsured(apngPath, apng);

    const { result } = await runOptQuiet({
      repoRoot: repo,
      argv: ["--target", "packs", "--replace", "--reencode-webp"],
    });
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.ok(result.skippedAnimated >= 2, `expected skippedAnimated >= 2, got ${result.skippedAnimated}`);
    assert.equal(result.converted, 0);

    assert.deepEqual(await fs.readFile(animWebpPath), animWebp);
    assert.deepEqual(await fs.readFile(apngPath), apng);
  });
});

test("M-02: output path collision (foo.png + foo.webp) aborts --replace", async (t) => {
  if (!HAS_ENCODER) {
    t.skip("no WebP encoder available");
    return;
  }
  await withTempRepo(async (repo) => {
    await writeFileEnsured(path.join(repo, "packs/p/foo.png"), makePng(64, 64));
    await writeFileEnsured(path.join(repo, "packs/p/foo.webp"), makeVp8xWebp(64, 64, 0x00));

    const { result } = await runOptQuiet({
      repoRoot: repo,
      argv: ["--target", "packs", "--replace"],
    });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.error, "output path collision");
    assert.ok(result.collisions.length >= 1);
  });
});

test("M-02: output path collision (Cat.png + cat.png on case-sensitive FS) aborts --replace", async (t) => {
  if (!HAS_ENCODER) {
    t.skip("no WebP encoder available");
    return;
  }
  await withTempRepo(async (repo) => {
    const packDir = path.join(repo, "packs/p");
    await fs.mkdir(packDir, { recursive: true });
    await fs.writeFile(path.join(packDir, "Cat.png"), makePng(64, 64));
    let supportsCaseDistinct = false;
    try {
      const handle = await fs.open(path.join(packDir, "cat.png"), "wx");
      await handle.writeFile(makePng(64, 64));
      await handle.close();
      supportsCaseDistinct = true;
    } catch {
      supportsCaseDistinct = false;
    }
    if (!supportsCaseDistinct) {
      t.skip("case-insensitive filesystem prevents creating Cat.png and cat.png together");
      return;
    }

    const { result } = await runOptQuiet({
      repoRoot: repo,
      argv: ["--target", "packs", "--replace"],
    });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.error, "output path collision");
  });
});

test("M-03: ..cat.png passes boundary check while external targets and symlinks are blocked/skipped", async () => {
  await withTempRepo(async (repo) => {
    await writeFileEnsured(path.join(repo, "..cat.png"), makePng(16, 16));
    await writeFileEnsured(path.join(repo, "packs/p/..cat.png"), makePng(16, 16));
    await writeFileEnsured(path.join(repo, "packs/p/visible.png"), makePng(16, 16));

    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "cat-emoji-opt-ext-"));
    try {
      const extPng = path.join(outsideDir, "secret.png");
      await fs.writeFile(extPng, makePng(16, 16));
      await fs.symlink(extPng, path.join(repo, "packs/p/ext-link.png"));
      await fs.symlink(outsideDir, path.join(repo, "ext-target"));

      // Boundary check accepts ..cat.png (rel starts with "..", not "../");
      // dot-prefixed filenames are skipped as hidden by H-02 collectFiles().
      const rootDotDot = await runOptQuiet({
        repoRoot: repo,
        argv: ["--target", "..cat.png", "--dry-run"],
      });
      assert.equal(rootDotDot.result.ok, true);
      assert.equal(rootDotDot.result.exitCode, 0);
      assert.equal(rootDotDot.result.candidates, 0);

      const nestedDotDot = await runOptQuiet({
        repoRoot: repo,
        argv: ["--target", "packs/p/..cat.png", "--dry-run"],
      });
      assert.equal(nestedDotDot.result.ok, true);
      assert.equal(nestedDotDot.result.exitCode, 0);
      assert.equal(nestedDotDot.result.candidates, 0);

      // Scanning packs/ includes visible.png and skips both ..cat.png and ext-link.png.
      const scanPacks = await runOptQuiet({
        repoRoot: repo,
        argv: ["--target", "packs", "--dry-run"],
      });
      assert.equal(scanPacks.result.ok, true);
      assert.equal(scanPacks.result.candidates, 1);
      assert.match(scanPacks.stdout, /visible\.png/);

      // Symlink target pointing outside repo is rejected.
      const extSymTarget = await runOptQuiet({
        repoRoot: repo,
        argv: ["--target", "ext-target", "--dry-run"],
      });
      assert.equal(extSymTarget.result.ok, false);
      assert.equal(extSymTarget.result.exitCode, 1);
      assert.equal(extSymTarget.result.error, "target symlink out of bounds");

      // Relative traversal target outside repo is rejected.
      const traversal = await runOptQuiet({
        repoRoot: repo,
        argv: ["--target", "../outside", "--dry-run"],
      });
      assert.equal(traversal.result.ok, false);
      assert.equal(traversal.result.exitCode, 1);
      assert.equal(traversal.result.error, "target out of bounds");
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });
});

test("M-04: --dry-run returns structured result and --replace refreshes manifest.json cleanly", async (t) => {
  await withTempRepo(async (repo) => {
    const pngBuf = makePng(64, 64, { gradient: true });
    const pngPath = path.join(repo, "packs/p/hero.png");
    await writeFileEnsured(pngPath, pngBuf);
    const manifestPath = path.join(repo, "manifest.json");
    await writeFileEnsured(
      manifestPath,
      JSON.stringify(
        {
          schemaVersion: 2,
          packs: [{ id: "p", name: "p", description: "" }],
          emojis: [
            {
              id: "hero",
              pack: "p",
              file: "packs/p/hero.png",
              caption: "hero",
              mood: "",
              tags: ["hero"],
              sha256: sha256(pngBuf),
              sizeBytes: pngBuf.length,
            },
          ],
        },
        null,
        2
      ) + "\n"
    );

    const dry = await runOptQuiet({
      repoRoot: repo,
      argv: ["--target", "packs", "--dry-run"],
    });
    assert.equal(dry.result.ok, true);
    assert.equal(dry.result.exitCode, 0);
    assert.equal(dry.result.dryRun, true);
    assert.equal(dry.result.candidates, 1);

    if (!HAS_ENCODER) {
      t.skip("no WebP encoder available for --replace manifest update assertion");
      return;
    }

    const rep = await runOptQuiet({
      repoRoot: repo,
      argv: ["--target", "packs", "--replace"],
    });
    assert.equal(rep.result.ok, true);
    assert.equal(rep.result.exitCode, 0);
    assert.equal(rep.result.converted, 1);
    assert.equal(rep.result.manifestUpdated, 1);

    const webpPath = path.join(repo, "packs/p/hero.webp");
    const webpBuf = await fs.readFile(webpPath);
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    assert.equal(manifest.emojis[0].file, "packs/p/hero.webp");
    assert.equal(manifest.emojis[0].sizeBytes, webpBuf.length);
    assert.equal(manifest.emojis[0].sha256, sha256(webpBuf));

    await assert.rejects(() => fs.access(pngPath));
  });
});

test("CLI subprocess: --help exits 0, --quality 0 exits 1, --no-backups exits 1", async () => {
  const help = await execFileAsync(process.execPath, [SCRIPT_PATH, "--help"]);
  assert.match(help.stdout, /用法:/);

  await assert.rejects(
    () => execFileAsync(process.execPath, [SCRIPT_PATH, "--quality", "0"]),
    (err) => err.code === 1 && /超出合法范围/.test(err.stderr)
  );

  await assert.rejects(
    () => execFileAsync(process.execPath, [SCRIPT_PATH, "--no-backups"]),
    (err) => err.code === 1 && /未知参数: --no-backups/.test(err.stderr)
  );
});
