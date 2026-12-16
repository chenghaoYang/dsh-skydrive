#!/usr/bin/env node
/**
 * Builds, audits, and packages this plugin into:
 *   dist/dsh-skydrive-v<version>.zip
 * with a clean top-level folder `dsh-skydrive/`.
 *
 * Excludes node_modules/, .DS_Store, .env*, *.log, .git/, and scratch artifacts.
 *
 * Usage:
 *   node scripts/package-zip.mjs [--skip-build]
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pluginDir = resolve(__dirname, '..');
const skipBuild = process.argv.includes('--skip-build');

function fail(msg) {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
}

// 1. Run build unless skipped
if (!skipBuild) {
  const buildRun = spawnSync(process.execPath, [join(__dirname, 'build.mjs')], {
    cwd: pluginDir,
    stdio: 'inherit',
  });
  if (buildRun.status !== 0) {
    fail(`build.mjs exited with status ${buildRun.status}`);
  }
}

// 2. Verify manifest, built artifacts, locales, and preview SVG
const pkgPath = join(pluginDir, 'package.json');
if (!existsSync(pkgPath)) fail(`Missing ${pkgPath}`);
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
const version = pkg.version;
const lock = JSON.parse(readFileSync(join(pluginDir, 'package-lock.json'), 'utf8'));
if (!version || lock.version !== version || lock.packages[''].version !== version) {
  fail('Set the release version in package.json and package-lock.json together with npm version --no-git-tag-version.');
}

const requiredFiles = [
  'package.json',
  'cordis.patch.yml',
  'icon.svg',
  'LICENSE',
  'NOTICE',
  'SECURITY.md',
  'lib/index.js',
  'lib/client.js',
  'locale/en.json',
  'locale/zh.json',
  'docs/DETAIL.md',
  'docs/DETAIL.zh.md',
  'docs/preview.svg',
];

for (const rel of requiredFiles) {
  const full = join(pluginDir, rel);
  if (!existsSync(full)) fail(`Required artifact missing: ${rel}`);
}

// Locale key parity check
function flattenKeys(obj, prefix = '', out = []) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flattenKeys(v, key, out);
    else out.push(key);
  }
  return out.sort();
}

const enLocale = JSON.parse(readFileSync(join(pluginDir, 'locale/en.json'), 'utf8'));
const zhLocale = JSON.parse(readFileSync(join(pluginDir, 'locale/zh.json'), 'utf8'));
const enKeys = flattenKeys(enLocale);
const zhKeys = flattenKeys(zhLocale);
if (JSON.stringify(enKeys) !== JSON.stringify(zhKeys)) {
  const missingInZh = enKeys.filter(k => !zhKeys.includes(k));
  const missingInEn = zhKeys.filter(k => !enKeys.includes(k));
  fail(`Locale key mismatch! Missing in zh: [${missingInZh.join(', ')}]; Missing in en: [${missingInEn.join(', ')}]`);
}
if (enLocale?.meta?.detail !== 'docs/DETAIL.md' || zhLocale?.meta?.detail !== 'docs/DETAIL.zh.md') {
  fail('locale meta.detail must point to "docs/DETAIL.md" and "docs/DETAIL.zh.md"');
}

// Preview SVG check
const previewSvg = readFileSync(join(pluginDir, 'docs/preview.svg'), 'utf8');
if (!/width="640"/.test(previewSvg) || !/height="300"/.test(previewSvg) || !/viewBox="0 0 640 300"/.test(previewSvg)) {
  fail('docs/preview.svg must have exact width="640" height="300" viewBox="0 0 640 300"');
}
if (/<\s*(text|script|style|foreignObject)\b/i.test(previewSvg)) {
  fail('docs/preview.svg contains forbidden <text>, <script>, <style>, or <foreignObject> tag');
}

// Ship only the installed plugin. Source, tests and promotional media belong
// in the repository, not in the user’s plugin directory.
const installDocs = {
  'README.md': 'docs/DETAIL.md',
  'README.zh-CN.md': 'docs/DETAIL.zh.md',
}

const distDir = join(pluginDir, 'dist');
mkdirSync(distDir, { recursive: true });
const zipOut = join(distDir, `dsh-skydrive-v${version}.zip`);
if (existsSync(zipOut)) rmSync(zipOut, { force: true });

const stagingBase = mkdtempSync(join(tmpdir(), 'skydrive-dsh-zip-'));
const topFolderName = 'dsh-skydrive';
const stagedRoot = join(stagingBase, topFolderName);

try {
  mkdirSync(stagedRoot, { recursive: true });
  for (const rel of requiredFiles) {
    mkdirSync(dirname(join(stagedRoot, rel)), { recursive: true })
    copyFileSync(join(pluginDir, rel), join(stagedRoot, rel))
  }
  for (const [target, file] of Object.entries(installDocs)) {
    copyFileSync(join(pluginDir, file), join(stagedRoot, target))
  }
  const { scripts, devDependencies, ...runtime } = pkg
  writeFileSync(join(stagedRoot, 'package.json'), JSON.stringify(runtime, null, 2) + '\n')
  const count = requiredFiles.length + Object.keys(installDocs).length
  // Create ZIP (prefer zip -r -X, fallback to python3 zipfile)
  const zipCheck = spawnSync('zip', ['-v'], { encoding: 'utf8' });
  if (zipCheck.status === 0) {
    const z = spawnSync('zip', ['-r', '-X', '-q', zipOut, topFolderName], {
      cwd: stagingBase,
      encoding: 'utf8',
    });
    if (z.status !== 0) fail(`zip command failed: ${z.stderr || z.stdout}`);
  } else {
    const pyScript = `
import os, sys, zipfile
base, folder, out = sys.argv[1], sys.argv[2], sys.argv[3]
root = os.path.join(base, folder)
with zipfile.ZipFile(out, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for fn in sorted(filenames):
            full = os.path.join(dirpath, fn)
            arc = os.path.relpath(full, base).replace(os.sep, '/')
            zf.write(full, arc)
`;
    const py = spawnSync('python3', ['-c', pyScript, stagingBase, topFolderName, zipOut], {
      encoding: 'utf8',
    });
    if (py.status !== 0) fail(`python3 zipfile failed: ${py.stderr || py.stdout}`);
  }

  const sizeKb = (statSync(zipOut).size / 1024).toFixed(1);
  console.log(`Packaged ${zipOut} (${sizeKb} KiB, ${count} files, top-level: ${topFolderName}/)`);
} finally {
  rmSync(stagingBase, { recursive: true, force: true });
}
