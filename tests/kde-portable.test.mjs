import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  PORTABLE_MARKER,
  assemblePortableBundle,
} from '../scripts/package-kde-portable.mjs'

function makeTinyPng(width, height) {
  const buf = Buffer.alloc(24)
  buf.writeUInt32BE(0x89504e47, 0)
  buf.writeUInt32BE(0x0d0a1a0a, 4)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

function makeFakeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'atomic-kde-repo-'))
  const realRoot = new URL('..', import.meta.url).pathname

  mkdirSync(join(root, 'src-tauri/target/release'), { recursive: true })
  mkdirSync(join(root, 'src-tauri/resources/bin'), { recursive: true })
  mkdirSync(join(root, 'src-tauri/resources/pre-install'), { recursive: true })
  mkdirSync(join(root, 'src-tauri/resources/agent-skills'), { recursive: true })
  mkdirSync(join(root, 'src-tauri/resources/llamacpp-backend-upstream'), {
    recursive: true,
  })
  mkdirSync(join(root, 'src-tauri/resources/pi'), { recursive: true })
  mkdirSync(join(root, 'src-tauri/resources/atomic-agent/vendor'), {
    recursive: true,
  })
  mkdirSync(join(root, 'src-tauri/licenses'), { recursive: true })
  mkdirSync(join(root, 'src-tauri/icons'), { recursive: true })
  mkdirSync(join(root, 'packaging/kde'), { recursive: true })

  // Fake executables
  const stub = '#!/usr/bin/env bash\necho "stub-ok $*"\n'
  const writeExec = (p, body = stub) => {
    writeFileSync(p, body)
    chmodSync(p, 0o755)
  }

  writeExec(join(root, 'src-tauri/target/release/Atomic-Chat'))
  writeExec(join(root, 'src-tauri/resources/bin/uv-x86_64-unknown-linux-gnu'))
  writeExec(
    join(root, 'src-tauri/resources/bin/cloudflared-x86_64-unknown-linux-gnu')
  )
  writeExec(join(root, 'src-tauri/resources/bin/bun'))
  writeExec(join(root, 'src-tauri/resources/bin/atomic-chat-core'))
  writeExec(join(root, 'src-tauri/resources/bin/atomic-chat-app-core'))
  writeExec(join(root, 'src-tauri/resources/atomic-agent/atomic-agent'))
  writeExec(join(root, 'src-tauri/resources/atomic-agent/vendor/rg'))
  writeFileSync(
    join(root, 'src-tauri/resources/atomic-agent/.version'),
    'v0.12.0-linux-x64\n'
  )
  writeFileSync(join(root, 'src-tauri/resources/bin/sqlite-vec.so'), 'so')
  writeFileSync(join(root, 'src-tauri/resources/LICENSE'), 'Apache-2.0')
  writeFileSync(
    join(
      root,
      'src-tauri/resources/pre-install/janhq-conversational-extension-1.0.0.tgz'
    ),
    'tgz-bytes'
  )
  writeFileSync(
    join(
      root,
      'src-tauri/resources/pre-install/janhq-llamacpp-upstream-extension-1.0.0.tgz'
    ),
    'engine-bytes'
  )
  writeFileSync(join(root, 'src-tauri/licenses/cloudflared-LICENSE.txt'), 'MIT')
  writeFileSync(join(root, 'src-tauri/licenses/pi-LICENSE.txt'), 'MIT')
  writeFileSync(
    join(root, 'src-tauri/icons/128x128@2x.png'),
    makeTinyPng(256, 256)
  )

  for (const name of [
    'atomic-chat-kde',
    'desktop-integration.sh',
    'kde.env.template',
  ]) {
    writeFileSync(
      join(root, 'packaging/kde', name),
      readFileSync(join(realRoot, 'packaging/kde', name))
    )
  }

  return root
}

test('assembles a single-folder portable bundle and preserves profile & kde.env on upgrade', () => {
  const fakeRepo = makeFakeRepo()
  const outDir = mkdtempSync(join(tmpdir(), 'atomic-kde-install-'))
  try {
    const res = assemblePortableBundle({
      repoRoot: fakeRepo,
      outDir,
      targetTriple: 'x86_64-unknown-linux-gnu',
      verifyBinaries: true,
    })

    assert.equal(existsSync(join(outDir, PORTABLE_MARKER)), true)
    assert.equal(existsSync(join(outDir, 'bin/Atomic-Chat')), true)
    assert.equal(existsSync(join(outDir, 'bin/uv')), true)
    assert.equal(existsSync(join(outDir, 'bin/cloudflared')), true)
    assert.equal(existsSync(join(outDir, 'bin/bun')), true)
    assert.equal(
      existsSync(join(outDir, 'bin/atomic-chat-package-managed')),
      true
    )
    assert.equal(
      lstatSync(join(outDir, 'bin/atomic-chat-cli')).isSymbolicLink(),
      true
    )
    assert.equal(
      readlinkSync(join(outDir, 'bin/atomic-chat-cli')),
      '../lib/Atomic Chat/resources/bin/atomic-chat-core'
    )
    assert.equal(
      existsSync(
        join(outDir, 'lib/Atomic Chat/resources/bin/atomic-chat-app-core')
      ),
      true
    )
    assert.equal(
      existsSync(
        join(
          outDir,
          'lib/Atomic Chat/resources/pre-install/janhq-conversational-extension-1.0.0.tgz'
        )
      ),
      true
    )
    assert.equal(
      existsSync(
        join(
          outDir,
          'lib/Atomic Chat/resources/pre-install/janhq-llamacpp-upstream-extension-1.0.0.tgz'
        )
      ),
      false
    )
    assert.equal(
      existsSync(
        join(outDir, 'lib/Atomic Chat/resources/llamacpp-backend-upstream')
      ),
      false
    )
    assert.equal(
      existsSync(
        join(outDir, 'share/icons/hicolor/256x256/apps/chat.atomic.app.png')
      ),
      true
    )
    assert.equal(existsSync(res.kdeEnv), true)
    assert.equal(existsSync(join(outDir, 'atomic-agent/atomic-agent')), true)
    assert.equal(existsSync(join(outDir, 'atomic-agent/vendor/rg')), true)

    // Simulate user profile data and custom kde.env edits before an in-place upgrade.
    mkdirSync(join(outDir, 'profile/data/models'), { recursive: true })
    writeFileSync(join(outDir, 'profile/data/models/test.gguf'), 'weights')
    mkdirSync(join(outDir, 'profile/atomic-agent'), { recursive: true })
    writeFileSync(
      join(outDir, 'profile/atomic-agent/config.json'),
      '{"preserved":true}\n'
    )
    writeFileSync(res.kdeEnv, 'ATOMIC_KDE_GRAPHICS_MODE=safe\n')

    assemblePortableBundle({
      repoRoot: fakeRepo,
      outDir,
      targetTriple: 'x86_64-unknown-linux-gnu',
      verifyBinaries: true,
    })

    assert.equal(
      readFileSync(join(outDir, 'profile/data/models/test.gguf'), 'utf8'),
      'weights'
    )
    assert.equal(
      readFileSync(join(outDir, 'profile/atomic-agent/config.json'), 'utf8'),
      '{"preserved":true}\n'
    )
    assert.equal(
      readFileSync(res.kdeEnv, 'utf8'),
      'ATOMIC_KDE_GRAPHICS_MODE=safe\n'
    )
  } finally {
    rmSync(fakeRepo, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
  }
})

test('desktop-integration.sh installs and cleanly uninstalls a Wayland-matched KDE desktop entry', () => {
  const fakeRepo = makeFakeRepo()
  const outDir = mkdtempSync(join(tmpdir(), 'atomic-kde-install-'))
  const fakeXdgData = mkdtempSync(join(tmpdir(), 'atomic-kde-xdg-'))
  try {
    assemblePortableBundle({
      repoRoot: fakeRepo,
      outDir,
      targetTriple: 'x86_64-unknown-linux-gnu',
      verifyBinaries: true,
    })

    const env = { ...process.env, XDG_DATA_HOME: fakeXdgData }
    const desktopFile = join(
      fakeXdgData,
      'applications/chat.atomic.app.desktop'
    )

    const install = spawnSync(
      join(outDir, 'desktop-integration.sh'),
      ['install'],
      { env, encoding: 'utf8' }
    )
    assert.equal(install.status, 0, install.stderr)
    assert.equal(existsSync(desktopFile), true)

    const content = readFileSync(desktopFile, 'utf8')
    assert.match(content, /^StartupWMClass=chat\.atomic\.app$/m)
    assert.match(content, /^MimeType=x-scheme-handler\/atomic-chat;$/m)
    assert.match(
      content,
      new RegExp(
        `^Icon=${outDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/share/icons/`,
        'm'
      )
    )
    assert.match(content, /\[Desktop Action SafeGraphics\]/)

    const diag = spawnSync(join(outDir, 'atomic-chat-kde'), ['--diagnose'], {
      env,
      encoding: 'utf8',
    })
    assert.equal(diag.status, 0, diag.stderr)
    assert.match(diag.stdout, /Atomic Chat KDE Diagnostics/)

    const uninstall = spawnSync(
      join(outDir, 'desktop-integration.sh'),
      ['uninstall'],
      { env, encoding: 'utf8' }
    )
    assert.equal(uninstall.status, 0, uninstall.stderr)
    assert.equal(existsSync(desktopFile), false)
    assert.equal(existsSync(join(outDir, 'atomic-chat-kde')), true)
  } finally {
    rmSync(fakeRepo, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
    rmSync(fakeXdgData, { recursive: true, force: true })
  }
})

test('install-kde-portable.sh configures x86-64-v4 and RAM-aware Cargo/Node limits', () => {
  const installer = new URL('../scripts/install-kde-portable.sh', import.meta.url)
    .pathname

  const lowRam = spawnSync(
    installer,
    ['--print-build-env', '--march=x86-64-v4', '--low-ram'],
    { encoding: 'utf8' }
  )
  assert.equal(lowRam.status, 0, lowRam.stderr)
  assert.match(lowRam.stdout, /^ATOMIC_KDE_RESOLVED_MARCH=x86-64-v4$/m)
  assert.match(lowRam.stdout, /^ATOMIC_KDE_EFFECTIVE_RAM_PROFILE=low$/m)
  assert.match(lowRam.stdout, /^CARGO_PROFILE_RELEASE_OPT_LEVEL=3$/m)
  assert.match(lowRam.stdout, /^CARGO_PROFILE_RELEASE_LTO=off$/m)
  assert.match(lowRam.stdout, /^CARGO_PROFILE_RELEASE_INCREMENTAL=true$/m)
  assert.match(lowRam.stdout, /^CARGO_PROFILE_RELEASE_CODEGEN_UNITS=8$/m)
  assert.match(lowRam.stdout, /^CARGO_PROFILE_RELEASE_DEBUG=0$/m)
  assert.match(lowRam.stdout, /^CARGO_BUILD_JOBS=4$/m)
  assert.match(lowRam.stdout, /^NODE_OPTIONS=--max-old-space-size=4096$/m)
  assert.match(lowRam.stdout, /^RUSTFLAGS=.*-C target-cpu=x86-64-v4/m)
  assert.match(lowRam.stdout, /^CFLAGS=-O3 -march=x86-64-v4/m)

  const highRam = spawnSync(
    installer,
    ['--print-build-env', '--march=x86-64-v4', '--high-ram'],
    { encoding: 'utf8' }
  )
  assert.equal(highRam.status, 0, highRam.stderr)
  assert.match(highRam.stdout, /^ATOMIC_KDE_EFFECTIVE_RAM_PROFILE=high$/m)
  assert.match(highRam.stdout, /^CARGO_PROFILE_RELEASE_LTO=off$/m)
  assert.match(highRam.stdout, /^CARGO_PROFILE_RELEASE_INCREMENTAL=true$/m)
  assert.match(highRam.stdout, /^CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16$/m)
  assert.match(highRam.stdout, /^NODE_OPTIONS=--max-old-space-size=8192$/m)

  const fatLto = spawnSync(
    installer,
    ['--print-build-env', '--march=x86-64-v4', '--high-ram', '--lto=fat'],
    { encoding: 'utf8' }
  )
  assert.equal(fatLto.status, 0, fatLto.stderr)
  assert.match(fatLto.stdout, /^CARGO_PROFILE_RELEASE_LTO=fat$/m)
  assert.match(fatLto.stdout, /^CARGO_PROFILE_RELEASE_INCREMENTAL=false$/m)
  assert.match(fatLto.stdout, /^CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1$/m)
})

