#!/usr/bin/env node
/**
 * Build script for dsh-skydrive:
 *  1. Compiles Host Cordis v4 plugin src/index.ts -> lib/index.js (ESM, @deepseek-ai/* external)
 *  2. Compiles Client TSX + CSS src/client/index.tsx -> lib/client.js wrapped in
 *     window.__ModuleLoader__.load({ id, factory(require) }) with HMR-tagged <style>
 *     injection and zero bundled React / host singletons.
 *
 * Usage:
 *   node scripts/build.mjs [--minify]
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pluginDir = resolve(__dirname, '..');
const minify = process.argv.includes('--minify');

const pkgPath = join(pluginDir, 'package.json');
if (!existsSync(pkgPath)) {
  console.error(`ERROR: package.json not found at ${pkgPath}`);
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
const pkgName = pkg.name || 'dsh-skydrive';

function findEsbuildBin(cwd) {
  const localBin = join(cwd, 'node_modules/.bin/esbuild');
  if (existsSync(localBin)) return { cmd: localBin, prefixArgs: [] };
  try {
    const req = createRequire(join(cwd, 'package.json'));
    const esbPkg = req.resolve('esbuild/package.json');
    const bin = join(dirname(esbPkg), 'bin/esbuild');
    if (existsSync(bin)) return { cmd: bin, prefixArgs: [] };
  } catch {}
  const which = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['esbuild'], { encoding: 'utf8' });
  if (which.status === 0 && which.stdout.trim()) {
    return { cmd: which.stdout.trim().split(/\r?\n/)[0], prefixArgs: [] };
  }
  throw new Error('Missing esbuild. Run npm ci in the plugin source directory first.');
}

const esb = findEsbuildBin(pluginDir);

function runEsbuild(args, label) {
  const res = spawnSync(esb.cmd, [...esb.prefixArgs, ...args], {
    cwd: pluginDir,
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    console.error(`ERROR: esbuild failed (${label}):\n${res.stderr || res.stdout}`);
    process.exit(res.status || 1);
  }
}

// 1. Build Host ESM bundle (src/index.ts -> lib/index.js)
const hostEntry = join(pluginDir, 'src/index.ts');
const hostOut = join(pluginDir, 'lib/index.js');
if (!existsSync(hostEntry)) {
  console.error(`ERROR: Host entry not found: ${hostEntry}`);
  process.exit(1);
}

mkdirSync(dirname(hostOut), { recursive: true });
runEsbuild(
  [
    hostEntry,
    '--bundle',
    '--format=esm',
    '--platform=node',
    '--target=node22',
    `--outfile=${hostOut}`,
    '--external:@deepseek-ai/*',
    ...(minify ? ['--minify'] : []),
  ],
  'host',
);

const hostCode = readFileSync(hostOut, 'utf8');
if (/\bexport\s+default\b/.test(hostCode)) {
  console.error('ERROR: Purity check failed — lib/index.js contains "export default" (forbidden by Cordis v4 Loader)!');
  process.exit(1);
}
const hostKb = (Buffer.byteLength(hostCode, 'utf8') / 1024).toFixed(1);
console.log(`Built DSH host bundle:   ${hostOut} (${hostKb} KiB, ESM)`);

// `--host-only`: leave lib/client.js as it is (DSH hot-reloads it on every write).
if (process.argv.includes('--host-only')) process.exit(0);

// 2. Build Client ModuleLoader bundle (src/client/index.tsx -> lib/client.js)
const clientEntry = join(pluginDir, 'src/client/index.tsx');
const clientOut = join(pluginDir, 'lib/client.js');
if (!existsSync(clientEntry)) {
  console.error(`ERROR: Client entry not found: ${clientEntry}`);
  process.exit(1);
}

const clientExternals = [
  'react',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-*',
  ...(Array.isArray(pkg?.dsh?.client?.external) ? pkg.dsh.client.external : []),
];

const scratch = mkdtempSync(join(tmpdir(), 'skydrive-dsh-build-'));
try {
  const tmpJs = join(scratch, 'client.cjs');
  runEsbuild(
    [
      clientEntry,
      '--bundle',
      '--format=cjs',
      '--platform=browser',
      '--target=es2022',
      '--jsx=automatic',
      `--outfile=${tmpJs}`,
      ...clientExternals.map(ext => `--external:${ext}`),
      ...(minify ? ['--minify'] : []),
    ],
    'client',
  );

  const rawJs = readFileSync(tmpJs, 'utf8');
  const tmpCss = join(scratch, 'client.css');
  const rawCss = existsSync(tmpCss) ? readFileSync(tmpCss, 'utf8') : '';

  const cssInjection = rawCss.trim()
    ? [
        `    const __css = ${JSON.stringify(rawCss)};`,
        `    const __tagId = ${JSON.stringify(`${pkgName}/client.css`)};`,
        `    if (typeof document !== 'undefined') {`,
        `      // Replace on hot reload: a stale tag from the previous bundle must not win.`,
        `      let __tag = document.querySelector('style[data-plugin-css=' + JSON.stringify(__tagId) + ']');`,
        `      if (__tag === null) {`,
        `        __tag = document.createElement('style');`,
        `        __tag.dataset.plugin = ${JSON.stringify(pkgName)};`,
        `        __tag.dataset.pluginCss = __tagId;`,
        `        document.head.appendChild(__tag);`,
        `      }`,
        `      if (__tag.textContent !== __css) __tag.textContent = __css;`,
        `    }`,
      ].join('\n') + '\n'
    : '';

  const wrapped = [
    `// Generated by scripts/build.mjs — do not edit by hand.`,
    `window.__ModuleLoader__.load({`,
    `  id: ${JSON.stringify(pkgName)},`,
    `  factory(require) {`,
    `    const module = { exports: {} };`,
    `    const exports = module.exports;`,
    cssInjection + rawJs,
    `    return module.exports;`,
    `  },`,
    `});`,
    ``,
  ].join('\n');

  // Purity gates on client bundle
  if (
    wrapped.includes('SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED') ||
    wrapped.includes('__REACT_DEVTOOLS_GLOBAL_HOOK__')
  ) {
    console.error('ERROR: Purity check failed — React runtime was accidentally bundled inside lib/client.js!');
    process.exit(1);
  }
  if (/['"`]\/api\/[A-Za-z0-9._-]+/.test(wrapped)) {
    console.error('ERROR: Purity check failed — lib/client.js contains a leading-slash "/api/..." URL! Use document-relative "api/..." instead.');
    process.exit(1);
  }

  mkdirSync(dirname(clientOut), { recursive: true });
  writeFileSync(clientOut, wrapped, 'utf8');
  const clientKb = (Buffer.byteLength(wrapped, 'utf8') / 1024).toFixed(1);
  console.log(`Built DSH client bundle: ${clientOut} (${clientKb} KiB${rawCss ? ', CSS HMR-tagged' : ''})`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
