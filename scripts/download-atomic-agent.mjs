#!/usr/bin/env node
// Download and verify the official Linux release of AtomicBot-ai/atomic-agent
// into `src-tauri/resources/atomic-agent/` for single-folder KDE portable bundling.
//
// Usage:
//   node scripts/download-atomic-agent.mjs [--dest <dir>] [--tag v0.12.0] [--arch x64|arm64] [--verify-only]

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const REPO = 'AtomicBot-ai/atomic-agent'
const FALLBACK_TAG = 'v0.12.0'
const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const DEFAULT_DEST = join(REPO_ROOT, 'src-tauri/resources/atomic-agent')

function option(argv, name, fallback) {
  const at = argv.indexOf(`--${name}`)
  if (at < 0) return fallback
  const value = argv[at + 1]
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`--${name} requires a value`)
  }
  return value
}

function githubHeaders() {
  const headers = {
    'User-Agent': 'atomic-chat-kde-installer',
    Accept: 'application/vnd.github+json',
  }
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  return headers
}

async function resolveLatestTag() {
  const explicit = process.env.ATOMIC_AGENT_VERSION?.trim()
  if (explicit) return explicit.startsWith('v') ? explicit : `v${explicit}`

  try {
    const res = await fetch(
      `https://api.github.com/repos/${REPO}/releases?per_page=20`,
      { headers: githubHeaders() }
    )
    if (!res.ok) {
      console.warn(
        `download-atomic-agent: GitHub API returned ${res.status}; falling back to ${FALLBACK_TAG}`
      )
      return FALLBACK_TAG
    }
    const releases = await res.json()
    if (Array.isArray(releases)) {
      const cliRelease = releases.find(
        (r) =>
          !r?.draft &&
          !r?.prerelease &&
          typeof r?.tag_name === 'string' &&
          /^v\d+\.\d+\.\d+/.test(r.tag_name)
      )
      if (cliRelease?.tag_name) {
        return cliRelease.tag_name
      }
    }
  } catch (err) {
    console.warn(
      `download-atomic-agent: could not query latest release (${err instanceof Error ? err.message : String(err)}); falling back to ${FALLBACK_TAG}`
    )
  }
  return FALLBACK_TAG
}

async function downloadFile(url, destPath) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'atomic-chat-kde-installer' },
    redirect: 'follow',
  })
  if (!res.ok || !res.body) {
    throw new Error(`Failed to download ${url}: HTTP ${res.status}`)
  }
  await pipeline(res.body, createWriteStream(destPath))
}

function sha256File(filePath) {
  const hash = createHash('sha256')
  hash.update(readFileSync(filePath))
  return hash.digest('hex')
}

function isExecutable(filePath) {
  try {
    const st = statSync(filePath)
    return st.isFile() && st.size > 0 && (st.mode & 0o111) !== 0
  } catch {
    return false
  }
}

export async function downloadAtomicAgent({
  destDir = DEFAULT_DEST,
  tag,
  arch = process.arch === 'arm64' ? 'arm64' : 'x64',
  verifyOnly = false,
} = {}) {
  const dest = resolve(destDir)
  const binPath = join(dest, 'atomic-agent')
  const stampPath = join(dest, '.version')

  if (verifyOnly) {
    if (!isExecutable(binPath)) {
      throw new Error(`atomic-agent binary missing or not executable at ${binPath}`)
    }
    const stamp = existsSync(stampPath) ? readFileSync(stampPath, 'utf8').trim() : 'unknown'
    return { dest, binPath, version: stamp, skipped: true }
  }

  const resolvedTag = tag || (await resolveLatestTag())
  const stampValue = `${resolvedTag}-linux-${arch}`

  if (
    isExecutable(binPath) &&
    existsSync(stampPath) &&
    readFileSync(stampPath, 'utf8').trim() === stampValue
  ) {
    console.log(`==> Atomic Agent ${resolvedTag} (linux-${arch}) already cached at ${dest}`)
    return { dest, binPath, version: stampValue, skipped: true }
  }

  const archiveName = `atomic-agent-linux-${arch}.tar.gz`
  const baseUrl = `https://github.com/${REPO}/releases/download/${resolvedTag}`
  const archiveUrl = `${baseUrl}/${archiveName}`
  const shaUrl = `${baseUrl}/${archiveName}.sha256`

  const workDir = mkdtempSync(join(tmpdir(), 'atomic-agent-dl-'))
  try {
    const archivePath = join(workDir, archiveName)
    const shaPath = join(workDir, `${archiveName}.sha256`)
    const extractDir = join(workDir, 'extracted')
    mkdirSync(extractDir, { recursive: true })

    console.log(`==> Downloading Atomic Agent ${resolvedTag} (${archiveName})...`)
    await downloadFile(archiveUrl, archivePath)

    // Verify SHA-256 checksum published alongside the release archive.
    let expectedSha = null
    try {
      await downloadFile(shaUrl, shaPath)
      const raw = readFileSync(shaPath, 'utf8').trim()
      const match = raw.match(/([a-fA-F0-9]{64})/)
      if (match) expectedSha = match[1].toLowerCase()
    } catch (err) {
      throw new Error(
        `Could not download SHA-256 checksum (${shaUrl}): ${err instanceof Error ? err.message : String(err)}`
      )
    }

    if (!expectedSha) {
      throw new Error(`Invalid checksum file format from ${shaUrl}`)
    }

    const actualSha = sha256File(archivePath)
    if (actualSha !== expectedSha) {
      throw new Error(
        `SHA-256 mismatch for ${archiveName}: expected ${expectedSha}, got ${actualSha}`
      )
    }

    const tarRes = spawnSync('tar', ['-xzf', archivePath, '-C', extractDir], {
      encoding: 'utf8',
    })
    if (tarRes.error) throw tarRes.error
    if (tarRes.status !== 0) {
      throw new Error(`tar extraction failed: ${tarRes.stderr ?? ''}`)
    }

    // Official release tarballs nest files under `linux-x64/` or `linux-arm64/`.
    let payloadDir = extractDir
    if (!existsSync(join(payloadDir, 'atomic-agent'))) {
      const entries = readdirSync(extractDir)
      if (entries.length === 1) {
        const nested = join(extractDir, entries[0])
        if (existsSync(join(nested, 'atomic-agent'))) {
          payloadDir = nested
        }
      }
    }

    const extractedBin = join(payloadDir, 'atomic-agent')
    if (!existsSync(extractedBin)) {
      throw new Error(
        `Expected 'atomic-agent' executable inside ${archiveName}, found: ${readdirSync(extractDir).join(', ')}`
      )
    }

    chmodSync(extractedBin, 0o755)
    const vendorRg = join(payloadDir, 'vendor/rg')
    if (existsSync(vendorRg)) {
      chmodSync(vendorRg, 0o755)
    }
    writeFileSync(join(payloadDir, '.version'), `${stampValue}\n`)

    mkdirSync(dirname(dest), { recursive: true })
    const stagingDest = `${dest}.staging-${process.pid}`
    rmSync(stagingDest, { recursive: true, force: true })
    const cpRes = spawnSync('cp', ['-a', payloadDir, stagingDest], {
      encoding: 'utf8',
    })
    if (cpRes.error) throw cpRes.error
    if (cpRes.status !== 0) {
      throw new Error(`Failed staging atomic-agent into ${stagingDest}: ${cpRes.stderr ?? ''}`)
    }

    rmSync(dest, { recursive: true, force: true })
    renameSync(stagingDest, dest)

    console.log(`==> Installed Atomic Agent ${resolvedTag} into ${dest}`)
    return { dest, binPath, version: stampValue, skipped: false }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const argv = process.argv.slice(2)
    const destDir = option(argv, 'dest', DEFAULT_DEST)
    const tag = option(argv, 'tag')
    const arch = option(argv, 'arch', process.arch === 'arm64' ? 'arm64' : 'x64')
    const verifyOnly = argv.includes('--verify-only')
    await downloadAtomicAgent({ destDir, tag, arch, verifyOnly })
  } catch (err) {
    console.error(
      `download-atomic-agent: ${err instanceof Error ? err.message : String(err)}`
    )
    process.exit(1)
  }
}
