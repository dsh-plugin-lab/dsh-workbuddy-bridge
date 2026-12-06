import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  WorkBuddyAtRestKeyProvider,
  deriveProtectorKey,
  reasonCodeOf,
} from '../src/credential/at-rest.ts'

/**
 * WorkBuddy 5.12 changed the Windows install layout (issue #52, PR #49): the
 * documented path now holds a small activation launcher that ignores `-e`, and
 * each version's real runtime lives under `<root>\versions\<version>\<app>-app.exe`.
 * Spawning the launcher produces activation lines, not an at-rest payload, so
 * the key helper must find the staged runtime first.
 *
 * Every case here builds a real temporary install tree and drives the whole
 * provider flow with an injected `spawnHelper` — the spawned path is captured,
 * so a test asserts exactly which binary `resolveElectronPath()` picked.
 */

const SECRET = Buffer.alloc(32, 9).toString('base64')
const PAYLOAD_TEXT = JSON.stringify({ version: 1, atRestSecretKey: SECRET })
const KEY = deriveProtectorKey(SECRET)
const KEY_ID = createHash('sha256').update(KEY).digest('hex').slice(0, 16)

let root: string
const cleanups: (() => Promise<void>)[] = []

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wb-staged-runtime-'))
  cleanups.push(async () => {
    await rm(root, { recursive: true, force: true })
  })
})

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((clean) => clean()))
  vi.unstubAllEnvs()
})

/** Create a real, executable file so `accessSync(X_OK)` succeeds. */
async function executableAt(...segments: string[]): Promise<string> {
  const path = join(root, ...segments)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, '#!/bin/sh\n', { mode: 0o755 })
  return path
}

/** An installed tree at the documented path, with the given staged runtimes. */
async function stagedInstall(
  versionDirectories: string[],
  product: 'cn' | 'ai' = 'cn',
): Promise<{ launcherPath: string; runtimeFor: (version: string) => string }> {
  const filename = product === 'ai' ? 'WorkBuddyAI-app.exe' : 'WorkBuddy-app.exe'
  const launcherPath = await executableAt(product === 'ai' ? 'WorkBuddyAI.exe' : 'WorkBuddy.exe')
  for (const version of versionDirectories) {
    await executableAt('versions', version, filename)
  }
  return {
    launcherPath,
    runtimeFor: (version: string) => join(root, 'versions', version, filename),
  }
}

/** A provider over the default-path branch that records the spawned binary. */
function providerOver(
  defaultPath: string,
  product: 'cn' | 'ai',
  spawned: string[],
): WorkBuddyAtRestKeyProvider {
  return new WorkBuddyAtRestKeyProvider({
    discovery: 'windows-workbuddy',
    product,
    defaultElectronPath: defaultPath,
    spawnHelper: async (path) => {
      spawned.push(path)
      return PAYLOAD_TEXT
    },
  })
}

describe('staged runtime: the helper never spawns the 5.12 launcher', () => {
  it('prefers versions/<version>/<app>-app.exe over the launcher at the documented path', async () => {
    const install = await stagedInstall(['5.12.3'])
    const spawned: string[] = []
    await providerOver(install.launcherPath, 'cn', spawned).protectorKeyFor([KEY_ID])
    expect(spawned).toEqual([install.runtimeFor('5.12.3')])
  })

  it('resolves through registry discovery the same way', async () => {
    // Isolate the constructor's LOCALAPPDATA-derived default path: the machine
    // running this test may have a real WorkBuddy install there.
    vi.stubEnv('LOCALAPPDATA', join(root, 'missing-local'))
    const install = await stagedInstall(['5.12.1'])
    const spawned: string[] = []
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'windows-workbuddy',
      product: 'cn',
      defaultElectronPath: undefined,
      windowsTools: { findInstallRoots: async () => [root] },
      spawnHelper: async (path) => {
        spawned.push(path)
        return PAYLOAD_TEXT
      },
    })
    await provider.protectorKeyFor([KEY_ID])
    expect(spawned).toEqual([install.runtimeFor('5.12.1')])
  })

  it('keeps the pre-5.12 behaviour when there is no versions directory', async () => {
    const launcherPath = await executableAt('WorkBuddy.exe')
    const spawned: string[] = []
    await providerOver(launcherPath, 'cn', spawned).protectorKeyFor([KEY_ID])
    expect(spawned).toEqual([launcherPath])
  })

  it('compares version directories numerically, so 5.12.10 outranks 5.12.9', async () => {
    const install = await stagedInstall(['5.12.9', '5.12.10'])
    const spawned: string[] = []
    await providerOver(install.launcherPath, 'cn', spawned).protectorKeyFor([KEY_ID])
    expect(spawned).toEqual([install.runtimeFor('5.12.10')])
  })

  it('skips an unparsable version directory instead of guessing at it', async () => {
    const install = await stagedInstall(['5.12.3', 'beta'])
    const spawned: string[] = []
    await providerOver(install.launcherPath, 'cn', spawned).protectorKeyFor([KEY_ID])
    expect(spawned).toEqual([install.runtimeFor('5.12.3')])
  })

  it.skipIf(process.platform === 'win32')(
    // X_OK honours permission bits only on POSIX; on Windows this cannot be
    // exercised, so the case is gated like the POSIX-only guards elsewhere.
    'falls back to the next-newer staged version when the newest has no executable',
    async () => {
      const install = await stagedInstall(['5.12.9'])
      await mkdir(dirname(install.runtimeFor('5.12.10')), { recursive: true })
      await writeFile(install.runtimeFor('5.12.10'), '#!/bin/sh\n', { mode: 0o644 })
      const spawned: string[] = []
      await providerOver(install.launcherPath, 'cn', spawned).protectorKeyFor([KEY_ID])
      expect(spawned).toEqual([install.runtimeFor('5.12.9')])
    },
  )

  it('uses the Global runtime filename for the ai product', async () => {
    const install = await stagedInstall(['5.12.1'], 'ai')
    const spawned: string[] = []
    await providerOver(install.launcherPath, 'ai', spawned).protectorKeyFor([KEY_ID])
    expect(spawned).toEqual([install.runtimeFor('5.12.1')])
  })

  it('reports electron-binary-not-found when only an unparsable staged tree exists', async () => {
    // Isolate the constructor's LOCALAPPDATA-derived default path: the machine
    // running this test may have a real WorkBuddy install there.
    vi.stubEnv('LOCALAPPDATA', join(root, 'missing-local'))
    // No documented-name file at the root and no parsable version directory:
    // neither discovery half has a candidate, staged or otherwise.
    await mkdir(join(root, 'versions', 'beta', 'anything'), { recursive: true })
    const spawned: string[] = []
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'windows-workbuddy',
      product: 'cn',
      windowsTools: { findInstallRoots: async () => [root] },
      spawnHelper: async (path) => {
        spawned.push(path)
        return PAYLOAD_TEXT
      },
    })
    const error = await provider.protectorKeyFor([KEY_ID]).catch((caught: unknown) => caught)
    expect(reasonCodeOf(error)).toBe('electron-binary-not-found')
    expect(spawned).toEqual([])
  })
})
