#!/usr/bin/env node
/**
 * Dual-SDK Test Runner for dsh-skydrive.
 *
 * By default, runs all `test/*.test.mjs` suites inside DeepSeek Harness Desktop's
 * actual Electron Node runtime (`ELECTRON_RUN_AS_NODE=1`) against its bundled
 * `app.asar/dsh/node_modules` SDK (`0.3.0-rc.1`, Cordis 4.2).
 *
 * Pass `--cli` (or `DSH_SDK=cli`) to run the exact same suite against the local
 * CLI `dsh` SDK (`0.2.2-rc.5`, Cordis 4.1) using standard Node.
 *
 * Run after npm ci in the source repository. The release ZIP needs no Node installation.
 *
 * Usage:
 *   node test/run-desktop.mjs            # Desktop SDK (auto-fallback to CLI)
 *   node test/run-desktop.mjs --cli      # Force CLI dsh SDK
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pluginDir = resolve(__dirname, '..')
const forceCli = process.argv.includes('--cli') || process.env.DSH_SDK === 'cli'

const DESKTOP_CONTENTS = '/Applications/DeepSeek Harness.app/Contents'
const DESKTOP_EXE = join(DESKTOP_CONTENTS, 'MacOS/DeepSeek Harness')
const DESKTOP_ASAR = join(DESKTOP_CONTENTS, 'Resources/app.asar')
const DESKTOP_SDK = join(DESKTOP_ASAR, 'dsh/node_modules')

function locateCliSdk() {
  const which = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['dsh'], {
    encoding: 'utf8',
  })
  if (which.status === 0 && which.stdout.trim()) {
    try {
      const binPath = realpathSync(which.stdout.trim().split(/\r?\n/)[0])
      const candidate = resolve(dirname(binPath), '../node_modules')
      if (existsSync(join(candidate, '@deepseek-ai/cordis'))) {
        return candidate
      }
    } catch {
      // Fall through to common install locations.
    }
  }
  const common = [
    join(process.env.HOME || '', '.local/lib/node_modules/@deepseek-ai/dsh/node_modules'),
    '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules',
  ]
  for (const dir of common) {
    if (dir && existsSync(join(dir, '@deepseek-ai/cordis'))) return dir
  }
  return undefined
}

let executable = process.env.DSH_NODE_EXECUTABLE
let sdk = process.env.DSH_NODE_MODULES
let useElectronAsNode = false
let targetLabel = 'custom'

if (!executable && !sdk) {
  // Note: external Node sees app.asar as a file (not a directory), so check DESKTOP_ASAR here;
  // Electron's ELECTRON_RUN_AS_NODE child resolves DESKTOP_SDK inside app.asar natively.
  if (!forceCli && existsSync(DESKTOP_EXE) && existsSync(DESKTOP_ASAR)) {
    executable = DESKTOP_EXE
    sdk = DESKTOP_SDK
    useElectronAsNode = true
    targetLabel = 'Desktop SDK (ELECTRON_RUN_AS_NODE=1)'
  } else {
    executable = process.execPath
    sdk = locateCliSdk()
    targetLabel = sdk ? 'CLI dsh SDK' : 'Node (no local DSH SDK found)'
  }
} else {
  executable = executable || process.execPath
  if (executable.includes('DeepSeek Harness.app')) {
    useElectronAsNode = true
  }
}

const extraFiles = process.argv.slice(2).filter((a) => !a.startsWith('--'))
const tests =
  extraFiles.length > 0
    ? extraFiles.map((f) => resolve(process.cwd(), f))
    : readdirSync(__dirname)
        .filter((f) => f.endsWith('.test.js') || f.endsWith('.test.mjs'))
        .sort()
        .map((f) => join(__dirname, f))

if (tests.length === 0) {
  console.error(`ERROR: No test files found in ${__dirname}`)
  process.exit(1)
}

// Inline ESM resolver hook so `@deepseek-ai/*` resolves from DSH_NODE_MODULES
// (including inside Electron's app.asar) and relative `.js` imports inside
// TypeScript `src/**/*.ts` resolve cleanly to `.ts` under Node 24 type-stripping.
const hookSource = `
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const sdkDir = process.env.DSH_NODE_MODULES;
const sdkParent = sdkDir ? pathToFileURL(sdkDir + '/package.json').href : null;

if (typeof registerHooks === 'function') {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (sdkParent && specifier.startsWith('@deepseek-ai/')) {
        return nextResolve(specifier, { ...context, parentURL: sdkParent });
      }
      if (
        specifier.startsWith('.') &&
        context.parentURL &&
        (context.parentURL.endsWith('.ts') || context.parentURL.endsWith('.tsx'))
      ) {
        const parentDir = dirname(fileURLToPath(context.parentURL));
        const candidates = specifier.endsWith('.js')
          ? [resolve(parentDir, specifier.slice(0, -3) + '.ts')]
          : [resolve(parentDir, specifier + '.ts'), resolve(parentDir, specifier + '.tsx')];
        for (const candidate of candidates) {
          if (existsSync(candidate)) {
            return { url: pathToFileURL(candidate).href, shortCircuit: true };
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}
`
const hookDataUrl = `data:text/javascript;base64,${Buffer.from(hookSource, 'utf8').toString('base64')}`

let sdkSummary = sdk || '(none)'
if (sdk && !useElectronAsNode) {
  try {
    const cordisPkg = JSON.parse(readFileSync(join(sdk, '@deepseek-ai/cordis/package.json'), 'utf8'))
    const toolsPkg = JSON.parse(readFileSync(join(sdk, '@deepseek-ai/dsh-tools/package.json'), 'utf8'))
    sdkSummary = `${sdk} (cordis ${cordisPkg.version}, dsh-tools ${toolsPkg.version})`
  } catch {
    // Keep raw path.
  }
}

console.log(`Running ${tests.length} test file(s) via ${targetLabel}`)
console.log(`  executable : ${executable}`)
console.log(`  sdk        : ${sdkSummary}`)

const env = {
  ...process.env,
  ...(useElectronAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
  ...(sdk ? { NODE_PATH: sdk, DSH_NODE_MODULES: sdk } : {}),
  DSH_PLUGIN_ROOT: pluginDir,
}

const run = spawnSync(executable, ['--import', hookDataUrl, '--test', ...tests], {
  cwd: pluginDir,
  stdio: 'inherit',
  env,
})

process.exitCode = run.status ?? 1
