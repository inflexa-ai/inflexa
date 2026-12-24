"use strict";
// Fallback binary delivery for installs that skipped optionalDependencies
// (--no-optional/--omit=optional, or a node_modules/lockfile carried across
// operating systems): downloads this exact version's binary from the GitHub
// release and verifies it against the release's SHA256SUMS — the file the
// release workflow generated and attested — before placing it in
// bin-fallback/ for the launcher.
//
// With no binary the install fails, because npm shows the output of a script
// only for a failure: a warning would leave an `inflexa` that cannot run, and
// nobody would see why. After a failed update, npm puts the old version back.
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const REPO = "inflexa-ai/inflexa";

async function main() {
  const key = `${process.platform}-${process.arch}`;
  const binName = process.platform === "win32" ? "inflexa.exe" : "inflexa";

  // Fast path: the platform optionalDependency delivered the binary, nothing
  // to download.
  try {
    const manifest = require.resolve(`@inflexa-ai/inflexa-${key}/package.json`);
    if (fs.existsSync(path.join(path.dirname(manifest), "bin", binName))) return;
  } catch {
    // fall through to the download
  }

  // assemble.ts writes the release asset of each platform package into the manifest.
  const { version, releaseAssets } = require(path.join(__dirname, "package.json"));
  const asset = releaseAssets[key];
  if (!asset) throw new Error(`no prebuilt binary exists for ${key}`);

  const base = `https://github.com/${REPO}/releases/download/v${version}`;

  const binRes = await fetch(`${base}/${asset}`);
  if (!binRes.ok) throw new Error(`download failed (HTTP ${binRes.status}): ${base}/${asset}`);
  const bin = Buffer.from(await binRes.arrayBuffer());

  const sumsRes = await fetch(`${base}/SHA256SUMS`);
  if (!sumsRes.ok) throw new Error(`download failed (HTTP ${sumsRes.status}): ${base}/SHA256SUMS`);
  const sums = await sumsRes.text();
  let expected = null;
  for (const line of sums.split("\n")) {
    const [hash, name] = line.trim().split(/\s+/);
    if (name === asset) {
      expected = hash;
      break;
    }
  }
  if (!expected) throw new Error(`${asset} is not listed in the release's SHA256SUMS`);
  const actual = createHash("sha256").update(bin).digest("hex");
  if (actual !== expected) throw new Error(`checksum mismatch for ${asset} — expected ${expected}, got ${actual}`);

  // Stage-then-rename so the launcher never sees a half-written binary.
  const dir = path.join(__dirname, "bin-fallback");
  fs.mkdirSync(dir, { recursive: true });
  const staged = path.join(dir, `.${binName}.tmp`);
  fs.writeFileSync(staged, bin, { mode: 0o755 });
  fs.renameSync(staged, path.join(dir, binName));
  console.log(`inflexa: optionalDependencies were skipped — downloaded and verified ${asset} instead`);
}

main().catch(function (err) {
  console.error(`inflexa: the install has no binary for ${process.platform}-${process.arch}: ${err.message}`);
  console.error(`inflexa: other ways to install it: https://github.com/${REPO}#quick-start`);
  process.exit(1);
});
