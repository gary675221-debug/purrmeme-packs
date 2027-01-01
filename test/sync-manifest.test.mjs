import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { makeSafeId, parseSyncArgs, runSyncManifest } from "../scripts/sync-manifest.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(__dirname, "../scripts/sync-manifest.mjs");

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

async function withTempRepo(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cat-emoji-sync-test-"));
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

async function readManifest(repoRoot) {
  return JSON.parse(await fs.readFile(path.join(repoRoot, "manifest.json"), "utf8"));
}

async function writeManifest(repoRoot, manifest) {
  await writeFileEnsured(
    path.join(repoRoot, "manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n"
  );
}

function fakeImage(label) {
  // Unique deterministic bytes representing a tiny synthetic image fixture.
  return Buffer.from(`SYNTHETIC-IMG:${label}`, "utf8");
}

async function runSyncQuiet(options) {
  const out = makeSilentStream();
  const err = makeSilentStream();
  const result = await runSyncManifest({
    ...options,
    stdout: out.stream,
    stderr: err.stream,
  });
  return { result, stdout: out.getText(), stderr: err.getText() };
}

test("parseSyncArgs: parses valid flags and rejects invalid combinations", () => {
  assert.deepEqual(parseSyncArgs(["--check"]), {
    writeMode: false,
    checkMode: true,
    strictMode: false,
    repo: null,
    help: false,
  });
  assert.deepEqual(parseSyncArgs(["--write", "--strict", "--repo", "/tmp/repo"]), {
    writeMode: true,
    checkMode: false,
    strictMode: true,
    repo: "/tmp/repo",
    help: false,
  });
  assert.deepEqual(parseSyncArgs(["--repo=/tmp/repo2", "-h"]), {
    writeMode: false,
    checkMode: false,
    strictMode: false,
    repo: "/tmp/repo2",
    help: true,
  });
  assert.equal(parseSyncArgs(["--help"]).help, true);

  assert.throws(() => parseSyncArgs(["--chekc"]), /未知参数/);
  assert.throws(() => parseSyncArgs(["--repo"]), /缺少参数值/);
  assert.throws(() => parseSyncArgs(["--repo", "--check"]), /缺少参数值/);
  assert.throws(() => parseSyncArgs(["--repo="]), /缺少参数值/);
  assert.throws(() => parseSyncArgs(["--write", "--check"]), /互斥|不能同时/);
});

test("makeSafeId: sanitizes, preserves Chinese, trims hyphens, and falls back", () => {
  assert.equal(makeSafeId("My Cat!.png"), "my-cat");
  assert.equal(makeSafeId("  HELLO   WORLD  .WEBP "), "hello-world");
  assert.equal(makeSafeId("可爱猫猫_01!.webp"), "可爱猫猫_01");
  assert.equal(makeSafeId("---foo@bar---.jpg"), "foo-bar");
  assert.equal(makeSafeId("!!!.png"), "emoji");
  assert.equal(makeSafeId("   ", "custom-fallback"), "custom-fallback");
  assert.equal(makeSafeId(null, "empty"), "empty");
});

test("runSyncManifest --check: passes for a valid manifest and disk layout", async () => {
  await withTempRepo(async (repo) => {
    const img = fakeImage("ok-cat");
    await writeFileEnsured(path.join(repo, "packs/p1/cat.webp"), img);
    await writeManifest(repo, {
      schemaVersion: 2,
      packs: [{ id: "p1", name: "Pack 1", description: "" }],
      emojis: [
        {
          id: "cat",
          pack: "p1",
          file: "packs/p1/cat.webp",
          caption: "cat",
          mood: "",
          tags: ["cat"],
          sha256: sha256(img),
          sizeBytes: img.length,
        },
      ],
    });

    const { result, stdout } = await runSyncQuiet({ repoRoot: repo, writeMode: false });
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.diskCount, 1);
    assert.equal(result.emojiCount, 1);
    assert.match(stdout, /全部校验通过/);
  });
});

test("runSyncManifest --write: auto-indexes new files, sanitizes IDs, and resolves duplicates with pack-slug then -2", async () => {
  await withTempRepo(async (repo) => {
    await writeFileEnsured(path.join(repo, "packs/a/My Cat!.png"), fakeImage("a1"));
    await writeFileEnsured(path.join(repo, "packs/b/My Cat!.png"), fakeImage("b1"));
    await writeFileEnsured(path.join(repo, "packs/b/my_cat.png"), fakeImage("b2-diff-slug"));
    await writeFileEnsured(path.join(repo, "packs/b/My-Cat.png"), fakeImage("b3-dup-slug"));
    await writeManifest(repo, { schemaVersion: 2, packs: [], emojis: [] });

    const { result } = await runSyncQuiet({ repoRoot: repo, writeMode: true });
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.addedCount, 4);

    const manifest = await readManifest(repo);
    const byFile = new Map(manifest.emojis.map((e) => [e.file, e.id]));
    assert.equal(byFile.get("packs/a/My Cat!.png"), "my-cat");
    assert.equal(byFile.get("packs/b/My Cat!.png"), "b-my-cat");
    assert.equal(byFile.get("packs/b/My-Cat.png"), "b-my-cat-2");
    assert.equal(byFile.get("packs/b/my_cat.png"), "my_cat");

    const check = await runSyncQuiet({ repoRoot: repo, writeMode: false });
    assert.equal(check.result.ok, true);
    assert.equal(check.result.exitCode, 0);
  });
});

test("M-01: duplicate IDs (case-insensitive) fail --check and --write --strict", async () => {
  await withTempRepo(async (repo) => {
    const img1 = fakeImage("dup-id-1");
    const img2 = fakeImage("dup-id-2");
    await writeFileEnsured(path.join(repo, "packs/p/one.webp"), img1);
    await writeFileEnsured(path.join(repo, "packs/p/two.webp"), img2);
    await writeManifest(repo, {
      schemaVersion: 2,
      packs: [{ id: "p", name: "p", description: "" }],
      emojis: [
        { id: "Cat", pack: "p", file: "packs/p/one.webp", sha256: sha256(img1), sizeBytes: img1.length },
        { id: "cat", pack: "p", file: "packs/p/two.webp", sha256: sha256(img2), sizeBytes: img2.length },
      ],
    });

    const check = await runSyncQuiet({ repoRoot: repo, writeMode: false });
    assert.equal(check.result.ok, false);
    assert.equal(check.result.exitCode, 1);
    assert.equal(check.result.duplicateIds.length, 1);

    const writeStrict = await runSyncQuiet({ repoRoot: repo, writeMode: true, strictMode: true });
    assert.equal(writeStrict.result.ok, false);
    assert.equal(writeStrict.result.exitCode, 1);
    assert.equal(writeStrict.result.duplicateIds.length, 1);
  });
});

test("M-01: empty/whitespace IDs fail --check and --write --strict", async () => {
  await withTempRepo(async (repo) => {
    const img = fakeImage("empty-id");
    await writeFileEnsured(path.join(repo, "packs/p/empty.webp"), img);
    await writeManifest(repo, {
      schemaVersion: 2,
      packs: [{ id: "p", name: "p", description: "" }],
      emojis: [
        { id: "   ", pack: "p", file: "packs/p/empty.webp", sha256: sha256(img), sizeBytes: img.length },
      ],
    });

    const check = await runSyncQuiet({ repoRoot: repo, writeMode: false });
    assert.equal(check.result.ok, false);
    assert.equal(check.result.exitCode, 1);
    assert.equal(check.result.emptyIds.length, 1);

    const writeStrict = await runSyncQuiet({ repoRoot: repo, writeMode: true, strictMode: true });
    assert.equal(writeStrict.result.ok, false);
    assert.equal(writeStrict.result.exitCode, 1);
  });
});

test("M-01: duplicate file references (case-insensitive) fail --check and --write --strict", async () => {
  await withTempRepo(async (repo) => {
    const img = fakeImage("dup-file");
    await writeFileEnsured(path.join(repo, "packs/p/cat.webp"), img);
    await writeManifest(repo, {
      schemaVersion: 2,
      packs: [{ id: "p", name: "p", description: "" }],
      emojis: [
        { id: "cat-1", pack: "p", file: "packs/p/cat.webp", sha256: sha256(img), sizeBytes: img.length },
        { id: "cat-2", pack: "p", file: "packs/p/CAT.webp", sha256: sha256(img), sizeBytes: img.length },
      ],
    });

    const check = await runSyncQuiet({ repoRoot: repo, writeMode: false });
    assert.equal(check.result.ok, false);
    assert.equal(check.result.exitCode, 1);
    assert.equal(check.result.duplicateFiles.length, 1);

    const writeStrict = await runSyncQuiet({ repoRoot: repo, writeMode: true, strictMode: true });
    assert.equal(writeStrict.result.ok, false);
    assert.equal(writeStrict.result.exitCode, 1);
  });
});

test("M-01: entry.pack whitespace is flagged in --check and trimmed in --write", async () => {
  await withTempRepo(async (repo) => {
    const img = fakeImage("trim-pack");
    await writeFileEnsured(path.join(repo, "packs/pack-a/cat.webp"), img);
    await writeManifest(repo, {
      schemaVersion: 2,
      packs: [{ id: "pack-a", name: "Pack A", description: "" }],
      emojis: [
        {
          id: "cat",
          pack: " pack-a ",
          file: "packs/pack-a/cat.webp",
          sha256: sha256(img),
          sizeBytes: img.length,
        },
      ],
    });

    const check = await runSyncQuiet({ repoRoot: repo, writeMode: false });
    assert.equal(check.result.ok, false);
    assert.equal(check.result.exitCode, 1);
    assert.equal(check.result.staleMeta.length, 1);
    assert.equal(check.result.staleMeta[0].packMismatch, true);

    const write = await runSyncQuiet({ repoRoot: repo, writeMode: true });
    assert.equal(write.result.ok, true);
    assert.equal(write.result.updatedCount, 1);

    const manifest = await readManifest(repo);
    assert.equal(manifest.emojis[0].pack, "pack-a");

    const recheck = await runSyncQuiet({ repoRoot: repo, writeMode: false });
    assert.equal(recheck.result.ok, true);
  });
});

test('M-01: missing pack auto-creation ignores literal pack "fake" inside entry.id', async () => {
  await withTempRepo(async (repo) => {
    const img = fakeImage("real-pack");
    await writeFileEnsured(path.join(repo, "packs/real-pack/cat.webp"), img);
    await writeManifest(repo, {
      schemaVersion: 2,
      packs: [],
      emojis: [
        {
          id: 'cat pack "fake"',
          pack: "real-pack",
          file: "packs/real-pack/cat.webp",
          sha256: sha256(img),
          sizeBytes: img.length,
        },
      ],
    });

    const check = await runSyncQuiet({ repoRoot: repo, writeMode: false });
    assert.equal(check.result.ok, false);
    assert.deepEqual(check.result.missingPackIds, ["real-pack"]);

    const write = await runSyncQuiet({ repoRoot: repo, writeMode: true });
    assert.equal(write.result.ok, true);

    const manifest = await readManifest(repo);
    const packIds = manifest.packs.map((p) => p.id);
    assert.deepEqual(packIds, ["real-pack"]);
    assert.equal(packIds.includes("fake"), false);
  });
});

test("M-01: case-insensitive disk path collisions fail when OS allows distinct-case siblings", async (t) => {
  await withTempRepo(async (repo) => {
    const packDir = path.join(repo, "packs/p");
    await fs.mkdir(packDir, { recursive: true });
    const upperPath = path.join(packDir, "Cat.png");
    const lowerPath = path.join(packDir, "cat.png");
    await fs.writeFile(upperPath, fakeImage("upper"));
    let supportsCaseDistinct = false;
    try {
      const handle = await fs.open(lowerPath, "wx");
      await handle.writeFile(fakeImage("lower"));
      await handle.close();
      supportsCaseDistinct = true;
    } catch {
      supportsCaseDistinct = false;
    }
    if (!supportsCaseDistinct) {
      t.skip("case-insensitive filesystem prevents creating Cat.png and cat.png together");
      return;
    }

    await writeManifest(repo, { schemaVersion: 2, packs: [], emojis: [] });
    const check = await runSyncQuiet({ repoRoot: repo, writeMode: false });
    assert.equal(check.result.ok, false);
    assert.equal(check.result.exitCode, 1);
    assert.equal(check.result.caseCollisions.length, 1);

    const writeStrict = await runSyncQuiet({ repoRoot: repo, writeMode: true, strictMode: true });
    assert.equal(writeStrict.result.ok, false);
    assert.equal(writeStrict.result.exitCode, 1);
  });
});

test("M-01: duplicate hashes warn in --check, fail in --check --strict and --write --strict", async () => {
  await withTempRepo(async (repo) => {
    const sameBytes = fakeImage("identical");
    const h = sha256(sameBytes);
    await writeFileEnsured(path.join(repo, "packs/p/a.webp"), sameBytes);
    await writeFileEnsured(path.join(repo, "packs/p/b.webp"), sameBytes);
    await writeManifest(repo, {
      schemaVersion: 2,
      packs: [{ id: "p", name: "p", description: "" }],
      emojis: [
        { id: "a", pack: "p", file: "packs/p/a.webp", sha256: h, sizeBytes: sameBytes.length },
        { id: "b", pack: "p", file: "packs/p/b.webp", sha256: h, sizeBytes: sameBytes.length },
      ],
    });

    const check = await runSyncQuiet({ repoRoot: repo, writeMode: false, strictMode: false });
    assert.equal(check.result.ok, true);
    assert.equal(check.result.exitCode, 0);
    assert.equal(check.result.duplicateHashes.length, 1);
    assert.match(check.stdout, /重复哈希/);

    const checkStrict = await runSyncQuiet({ repoRoot: repo, writeMode: false, strictMode: true });
    assert.equal(checkStrict.result.ok, false);
    assert.equal(checkStrict.result.exitCode, 1);

    const writeStrict = await runSyncQuiet({ repoRoot: repo, writeMode: true, strictMode: true });
    assert.equal(writeStrict.result.ok, false);
    assert.equal(writeStrict.result.exitCode, 1);
  });
});

test("M-01: oversized (> 720 KiB) files fail --check and --write --strict", async () => {
  await withTempRepo(async (repo) => {
    const big = Buffer.alloc(720 * 1024 + 1, 0x41);
    await writeFileEnsured(path.join(repo, "packs/p/big.webp"), big);
    await writeManifest(repo, {
      schemaVersion: 2,
      packs: [{ id: "p", name: "p", description: "" }],
      emojis: [
        { id: "big", pack: "p", file: "packs/p/big.webp", sha256: sha256(big), sizeBytes: big.length },
      ],
    });

    const check = await runSyncQuiet({ repoRoot: repo, writeMode: false });
    assert.equal(check.result.ok, false);
    assert.equal(check.result.exitCode, 1);
    assert.equal(check.result.oversized.length, 1);

    const writeStrict = await runSyncQuiet({ repoRoot: repo, writeMode: true, strictMode: true });
    assert.equal(writeStrict.result.ok, false);
    assert.equal(writeStrict.result.exitCode, 1);
  });
});

test("H-02: scanner skips hidden files, *.tmp.webp, .*.webp.tmp, skipped dirs, and symlinks", async () => {
  await withTempRepo(async (repo) => {
    const realImg = fakeImage("real");
    await writeFileEnsured(path.join(repo, "packs/p/real.webp"), realImg);
    await writeFileEnsured(path.join(repo, "packs/p/.foo.webp"), fakeImage("hidden"));
    await writeFileEnsured(path.join(repo, "packs/p/bar.tmp.webp"), fakeImage("tmp1"));
    await writeFileEnsured(path.join(repo, "packs/p/.bar.123.webp.tmp"), fakeImage("tmp2"));
    await writeFileEnsured(path.join(repo, "packs/p/baz.webp.tmp"), fakeImage("tmp3"));
    await writeFileEnsured(path.join(repo, "scripts/ignored.png"), fakeImage("scripts"));
    await writeFileEnsured(path.join(repo, ".originals-backup/packs/p/old.png"), fakeImage("bak"));
    await writeFileEnsured(path.join(repo, "node_modules/pkg/icon.png"), fakeImage("nm"));
    await writeFileEnsured(path.join(repo, ".git/hooks/img.png"), fakeImage("git"));

    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "cat-emoji-sync-ext-"));
    try {
      const extImg = path.join(outsideDir, "ext.webp");
      await fs.writeFile(extImg, fakeImage("ext"));
      await fs.symlink(extImg, path.join(repo, "packs/p/link.webp"));

      await writeManifest(repo, { schemaVersion: 2, packs: [], emojis: [] });
      const write = await runSyncQuiet({ repoRoot: repo, writeMode: true });
      assert.equal(write.result.ok, true);
      assert.equal(write.result.diskCount, 1);
      assert.equal(write.result.addedCount, 1);

      const manifest = await readManifest(repo);
      assert.deepEqual(
        manifest.emojis.map((e) => e.file),
        ["packs/p/real.webp"]
      );
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });
});

test("invalid backslash paths fail --check", async () => {
  await withTempRepo(async (repo) => {
    const img = fakeImage("bs");
    await writeFileEnsured(path.join(repo, "packs/a/b.png"), img);
    await writeManifest(repo, {
      schemaVersion: 2,
      packs: [{ id: "a", name: "a", description: "" }],
      emojis: [
        { id: "b", pack: "a", file: "packs\\a\\b.png", sha256: sha256(img), sizeBytes: img.length },
      ],
    });

    const check = await runSyncQuiet({ repoRoot: repo, writeMode: false });
    assert.equal(check.result.ok, false);
    assert.equal(check.result.exitCode, 1);
    assert.deepEqual(check.result.invalidPaths, ["packs\\a\\b.png"]);
  });
});

test("CLI subprocess: --help exits 0 and --chekc exits 1", async () => {
  const help = await execFileAsync(process.execPath, [SCRIPT_PATH, "--help"]);
  assert.match(help.stdout, /用法:/);

  await assert.rejects(
    () => execFileAsync(process.execPath, [SCRIPT_PATH, "--chekc"]),
    (err) => err.code === 1 && /未知参数: --chekc/.test(err.stderr)
  );
});
