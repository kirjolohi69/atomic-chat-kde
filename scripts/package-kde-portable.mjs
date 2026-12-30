#!/usr/bin/env node
// Assemble a self-contained single-folder KDE Plasma install directly from a
// native `tauri build --no-bundle` (no AppImage, no linuxdeploy, no deb/rpm).
//
// Usage:
//   node scripts/package-kde-portable.mjs \
//     --out /path/to/atomic-chat-kde \
//     [--binary src-tauri/target/release/Atomic-Chat] \
//     [--target-triple x86_64-unknown-linux-gnu] \
//     [--archive dist/atomic-chat-kde-linux-x86_64.tar.zst]
//
// Upgrading an existing folder replaces `bin/`, `lib/`, `share/`, and launcher
// scripts while preserving `profile/` (models, chats, settings, webview state)
// and any customized `kde.env`.

import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CORE_BINARIES,
  MAIN_BINARY,
  PACKAGE_MANAGED_MARKER,
  PRODUCT_NAME,
  SIDECARS,
  hicolorPath,
} from './linux-packaging.mjs'

export const PORTABLE_MARKER = 'atomic-chat-portable'

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

function fail(message) {
  console.error(`package-kde-portable: ${message}`)
  process.exit(1)
}

function option(argv, name, fallback) {
  const at = argv.indexOf(`--${name}`)
  if (at < 0) return fallback
  const value = argv[at + 1]
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`--${name} requires a value`)
  }
  return value
}

export function defaultTargetTriple(arch = process.arch) {
  if (arch === 'x64') return 'x86_64-unknown-linux-gnu'
  if (arch === 'arm64') return 'aarch64-unknown-linux-gnu'
  throw new Error(`Unsupported Linux architecture: ${arch}`)
}

function copyTree(src, dst) {
  const res = spawnSync('cp', ['-a', src, dst], { encoding: 'utf8' })
  if (res.error) throw res.error
  if (res.status !== 0) {
    throw new Error(`cp -a ${src} ${dst} failed: ${res.stderr ?? ''}`)
  }
}

function findSidecar(binDir, name, triple) {
  const withTriple = join(binDir, `${name}-${triple}`)
  if (existsSync(withTriple)) return withTriple
  const bare = join(binDir, name)
  if (existsSync(bare)) return bare
  return null
}

function installIcons(iconsDir, outShareDir) {
  if (!existsSync(iconsDir)) return 0
  const entries = readdirSync(iconsDir)
  let count = 0
  for (const name of entries) {
    if (!name.endsWith('.png')) continue
    const full = join(iconsDir, name)
    if (!lstatSync(full).isFile()) continue
    const buf = readFileSync(full)
    // Only PNGs matching the icon sizes hicolorPath expects.
    if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) continue
    const width = buf.readUInt32BE(16)
    const height = buf.readUInt32BE(20)
    if (width !== height || width === 0) continue
    const rel = hicolorPath(buf)
    const dest = join(outShareDir, 'icons', rel)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(full, dest)
    chmodSync(dest, 0o644)
    count += 1
  }
  return count
}

/**
 * Assemble (or upgrade in-place) a single-folder KDE portable install at `outDir`.
 */
export function assemblePortableBundle({
  repoRoot = DEFAULT_REPO_ROOT,
  outDir,
  binaryPath,
  targetTriple = defaultTargetTriple(),
  verifyBinaries = true,
}) {
  if (!outDir) throw new Error('outDir is required')
  const root = resolve(repoRoot)
  const dest = resolve(outDir)
  const mainBin = resolve(
    binaryPath ?? join(root, 'src-tauri/target/release', MAIN_BINARY)
  )
  const resourcesSrc = join(root, 'src-tauri/resources')
  const binSrcDir = join(resourcesSrc, 'bin')
  const licensesSrc = join(root, 'src-tauri/licenses')
  const kdeTemplatesDir = join(root, 'packaging/kde')

  if (!existsSync(mainBin)) {
    throw new Error(
      `Main binary not found at ${mainBin}. Build it first with \`yarn tauri build --no-bundle\`.`
    )
  }

  mkdirSync(dest, { recursive: true })

  // Replace managed payload directories cleanly while leaving `profile/` and `kde.env` intact.
  const destBin = join(dest, 'bin')
  const destLib = join(dest, 'lib')
  const destShare = join(dest, 'share')
  const destAtomicAgent = join(dest, 'atomic-agent')
  rmSync(destBin, { recursive: true, force: true })
  rmSync(destLib, { recursive: true, force: true })
  rmSync(destShare, { recursive: true, force: true })
  rmSync(destAtomicAgent, { recursive: true, force: true })

  const destProductLib = join(destLib, PRODUCT_NAME)
  const destRes = join(destProductLib, 'resources')
  const destResBin = join(destRes, 'bin')
  const destLicenses = join(destProductLib, 'licenses')

  mkdirSync(destBin, { recursive: true })
  mkdirSync(destResBin, { recursive: true })
  mkdirSync(destLicenses, { recursive: true })

  // 1. Main Tauri binary
  const installedMain = join(destBin, MAIN_BINARY)
  copyFileSync(mainBin, installedMain)
  chmodSync(installedMain, 0o755)

  // 2. External sidecars (uv, cloudflared) + bundled bun next to Atomic-Chat
  for (const sidecar of SIDECARS) {
    const src = findSidecar(binSrcDir, sidecar, targetTriple)
    if (!src) {
      throw new Error(
        `Required sidecar '${sidecar}' not found in ${binSrcDir} (run \`yarn download:bin\`)`
      )
    }
    const target = join(destBin, sidecar)
    copyFileSync(src, target)
    chmodSync(target, 0o755)
  }

  const bunSrc = join(binSrcDir, 'bun')
  if (existsSync(bunSrc)) {
    const target = join(destBin, 'bun')
    copyFileSync(bunSrc, target)
    chmodSync(target, 0o755)
  }

  // 3. Bundled core binaries inside `<dest>/lib/Atomic Chat/resources/bin/`
  for (const coreBin of CORE_BINARIES) {
    const src = join(binSrcDir, coreBin)
    if (!existsSync(src)) {
      throw new Error(
        `Required core binary '${coreBin}' not found at ${src} (run \`yarn download:core\`)`
      )
    }
    const target = join(destResBin, coreBin)
    copyFileSync(src, target)
    chmodSync(target, 0o755)
  }

  // Expose `atomic-chat-cli` inside `<dest>/bin` as a relative symlink so the
  // install never needs to touch `~/.local/bin`.
  const cliLink = join(destBin, 'atomic-chat-cli')
  symlinkSync(`../lib/${PRODUCT_NAME}/resources/bin/atomic-chat-core`, cliLink)

  // 4. sqlite-vec.so
  const sqliteVecSrc = join(binSrcDir, 'sqlite-vec.so')
  if (existsSync(sqliteVecSrc)) {
    copyFileSync(sqliteVecSrc, join(destResBin, 'sqlite-vec.so'))
    chmodSync(join(destResBin, 'sqlite-vec.so'), 0o644)
  }

  // 5. Resource trees (pre-install without local inference engines, agent-skills, pi, LICENSE)
  const localEngineTarballPattern =
    /(?:llamacpp(?:-upstream)?|atomic-engine|atomic-prism|strata|splash|mlx|tensorrt-llm|vllm|sglang|fastflowlm|foundry-local|geniex|litert-lm|foundation-models)-extension/i
  const preInstallSrc = join(resourcesSrc, 'pre-install')
  if (existsSync(preInstallSrc)) {
    const preInstallDest = join(destRes, 'pre-install')
    mkdirSync(preInstallDest, { recursive: true })
    for (const entry of readdirSync(preInstallSrc)) {
      if (localEngineTarballPattern.test(entry)) continue
      copyTree(join(preInstallSrc, entry), join(preInstallDest, entry))
    }
  }
  for (const relDir of ['agent-skills', 'pi']) {
    const src = join(resourcesSrc, relDir)
    if (existsSync(src)) {
      copyTree(src, join(destRes, relDir))
    }
  }

  // 5b. Bundled Atomic Agent (standalone Linux release tree under `<dest>/atomic-agent/`)
  const atomicAgentSrc = join(resourcesSrc, 'atomic-agent')
  if (existsSync(join(atomicAgentSrc, 'atomic-agent'))) {
    copyTree(atomicAgentSrc, destAtomicAgent)
    chmodSync(join(destAtomicAgent, 'atomic-agent'), 0o755)
    const vendorRg = join(destAtomicAgent, 'vendor/rg')
    if (existsSync(vendorRg)) {
      chmodSync(vendorRg, 0o755)
    }
  }

  const licenseFile = existsSync(join(resourcesSrc, 'LICENSE'))
    ? join(resourcesSrc, 'LICENSE')
    : join(root, 'LICENSE')
  if (existsSync(licenseFile)) {
    copyFileSync(licenseFile, join(destRes, 'LICENSE'))
  }

  for (const licenseName of ['cloudflared-LICENSE.txt', 'pi-LICENSE.txt']) {
    const src = join(licensesSrc, licenseName)
    if (existsSync(src)) {
      copyFileSync(src, join(destLicenses, licenseName))
    }
  }

  // 6. Icons under `<dest>/share/icons/hicolor/...`
  installIcons(join(root, 'src-tauri/icons'), destShare)

  // 7. Markers:
  //    - `atomic-chat-portable` enables native single-folder containment in Rust
  //    - `bin/atomic-chat-package-managed` disables upstream AppImage/GitHub self-updater
  writeFileSync(
    join(dest, PORTABLE_MARKER),
    'Atomic Chat KDE single-folder portable install marker. Do not remove.\n'
  )
  writeFileSync(join(destBin, PACKAGE_MANAGED_MARKER), '')

  // 8. Launcher, optional KDE desktop integration script, and default kde.env
  for (const scriptName of ['atomic-chat-kde', 'desktop-integration.sh']) {
    const src = join(kdeTemplatesDir, scriptName)
    const target = join(dest, scriptName)
    copyFileSync(src, target)
    chmodSync(target, 0o755)
  }

  const kdeEnvTarget = join(dest, 'kde.env')
  if (!existsSync(kdeEnvTarget)) {
    copyFileSync(join(kdeTemplatesDir, 'kde.env.template'), kdeEnvTarget)
    chmodSync(kdeEnvTarget, 0o644)
  }

  // 9. Smoke-check Bun-compiled core binary wasn't truncated
  if (verifyBinaries) {
    const coreCheck = spawnSync(
      join(destResBin, 'atomic-chat-core'),
      ['--version'],
      { encoding: 'utf8' }
    )
    if (coreCheck.status !== 0) {
      throw new Error(
        `Bundled atomic-chat-core failed --version check: ${coreCheck.stderr ?? ''}`
      )
    }
  }

  return {
    outDir: dest,
    launcher: join(dest, 'atomic-chat-kde'),
    binary: installedMain,
    kdeEnv: kdeEnvTarget,
  }
}

function createArchive(outDir, archivePath) {
  const archive = resolve(archivePath)
  mkdirSync(dirname(archive), { recursive: true })
  const parent = dirname(outDir)
  const folder = basename(outDir)
  const args = archive.endsWith('.tar.zst')
    ? ['-C', parent, '--zstd', '-cf', archive, folder]
    : ['-C', parent, '-czf', archive, folder]
  const res = spawnSync('tar', args, { encoding: 'utf8' })
  if (res.error) throw res.error
  if (res.status !== 0) {
    throw new Error(`tar ${args.join(' ')} failed: ${res.stderr ?? ''}`)
  }
  return archive
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const argv = process.argv.slice(2)
    const outDir = option(argv, 'out')
    if (!outDir) {
      fail('--out <install-dir> is required')
    }
    const binaryPath = option(argv, 'binary')
    const targetTriple = option(argv, 'target-triple', defaultTargetTriple())
    const archivePath = option(argv, 'archive')
    const verifyBinaries = !argv.includes('--no-verify')

    const result = assemblePortableBundle({
      outDir,
      binaryPath,
      targetTriple,
      verifyBinaries,
    })
    console.log(`Assembled single-folder KDE install at: ${result.outDir}`)
    console.log(`  Launcher : ${result.launcher}`)
    console.log(`  Config   : ${result.kdeEnv}`)

    if (archivePath) {
      const created = createArchive(result.outDir, archivePath)
      console.log(`  Archive  : ${created}`)
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err))
  }
}
