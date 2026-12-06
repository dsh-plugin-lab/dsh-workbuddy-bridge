import { createHash } from 'node:crypto'
import { accessSync, constants } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  WorkBuddyAtRestKeyProvider,
  cnAppDiscovery,
  cnAppDiscoveryFor,
  defaultWorkBuddyElectronPath,
  deriveProtectorKey,
  reasonCodeOf,
} from '../src/credential/at-rest.ts'

/**
 * Issue #51: the credential-file half of the chain has had a full Linux (XDG)
 * branch all along, but `cnAppDiscovery()` answered `'none'` off darwin/win32,
 * so the plugin knew where the `.info` file lives and still refused to run the
 * one binary that can decrypt it. The official deb installs the runtime at one
 * fixed path — `/opt/WorkBuddy/workbuddy` — so the Linux strategy is a constant
 * with no search, exactly like macOS.
 *
 * The trap the implementation must keep: never resolve the name through PATH.
 * On Crostini a user wrapper (`/usr/local/bin/workbuddy`, needed for
 * `--ozone-platform=x11 --disable-gpu`) shadows the real binary and injects
 * app flags into the helper's `-e` invocation — hence one fixed absolute
 * constant, the same shape as `MACOS_ELECTRON_PATH`.
 *
 * The platform→strategy mapping is asserted through the pure
 * `cnAppDiscoveryFor(platform)`: a test does not need to *be* on Linux to
 * decide what Linux answers.
 */

const DEB_PATH = '/opt/WorkBuddy/workbuddy'
const SECRET = Buffer.alloc(32, 9).toString('base64')
const PAYLOAD_TEXT = JSON.stringify({ version: 1, atRestSecretKey: SECRET })
const KEY = deriveProtectorKey(SECRET)
const KEY_ID = createHash('sha256').update(KEY).digest('hex').slice(0, 16)

/** Whether the real deb binary exists here — decides which branch is decidable. */
const debPresent = (): boolean => {
  try {
    accessSync(DEB_PATH, constants.X_OK)
    return true
  } catch {
    return false
  }
}

let root: string
const cleanups: (() => Promise<void>)[] = []

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wb-linux-discovery-'))
  cleanups.push(async () => {
    await rm(root, { recursive: true, force: true })
  })
})

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((clean) => clean()))
})

describe('strategy selection: the platform→strategy mapping stays total', () => {
  it('answers linux-workbuddy on linux', () => {
    expect(cnAppDiscoveryFor('linux')).toBe('linux-workbuddy')
  })

  it('keeps the verified darwin and win32 answers', () => {
    expect(cnAppDiscoveryFor('darwin')).toBe('macos-workbuddy')
    expect(cnAppDiscoveryFor('win32')).toBe('windows-workbuddy')
  })

  it('keeps none on a platform with no verified layout', () => {
    expect(cnAppDiscoveryFor('openbsd')).toBe('none')
  })

  it('agrees with the environment-reading wrapper', () => {
    expect(cnAppDiscovery()).toBe(cnAppDiscoveryFor(process.platform))
  })
})

describe('default path: one fixed absolute path, like macOS', () => {
  it.skipIf(process.platform !== 'linux')('points at the deb path on linux', () => {
    expect(defaultWorkBuddyElectronPath('linux-workbuddy', 'cn')).toBe(DEB_PATH)
  })

  it('reports no default for the linux strategy off linux', () => {
    // A strategy never answers another platform's layout — the same guard the
    // macOS and Windows strategies already had. On linux the block above pins
    // the literal; here every other platform pins the refusal.
    if (process.platform === 'linux') return
    expect(defaultWorkBuddyElectronPath('linux-workbuddy', 'cn')).toBeUndefined()
  })
})

describe('resolution on the linux strategy', () => {
  it.skipIf(process.platform !== 'linux' || !debPresent())(
    'spawns the fixed deb path through the ordinary default-path case',
    async () => {
      const spawned: string[] = []
      const provider = new WorkBuddyAtRestKeyProvider({
        discovery: 'linux-workbuddy',
        spawnHelper: async (path) => {
          spawned.push(path)
          return PAYLOAD_TEXT
        },
      })
      await provider.protectorKeyFor([KEY_ID])
      expect(spawned).toEqual([DEB_PATH])
    },
  )

  it.skipIf(process.platform !== 'linux' || debPresent())(
    'reports electron-binary-not-found when the deb binary is gone',
    async () => {
      // The strategy is chosen because Linux has a verified layout, so a
      // missing file at the fixed path is a decidable exclusion, not a premise.
      const provider = new WorkBuddyAtRestKeyProvider({
        discovery: 'linux-workbuddy',
        defaultElectronPath: '/nonexistent/workbuddy',
        spawnHelper: async () => PAYLOAD_TEXT,
      })
      const error = await provider.protectorKeyFor([KEY_ID]).catch((caught: unknown) => caught)
      expect(reasonCodeOf(error)).toBe('electron-binary-not-found')
    },
  )

  it('spawns an explicit path as-is and never falls back', async () => {
    const explicit = await (() =>
      (async () => {
        const path = join(root, 'explicit', 'workbuddy')
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, '#!/bin/sh\n', { mode: 0o755 })
        return path
      })())()
    const spawned: string[] = []
    const provider = new WorkBuddyAtRestKeyProvider({
      electronPath: explicit,
      discovery: 'linux-workbuddy',
      spawnHelper: async (path) => {
        spawned.push(path)
        return PAYLOAD_TEXT
      },
    })
    await provider.protectorKeyFor([KEY_ID])
    expect(spawned).toEqual([explicit])
  })

  it('an explicit wrong path is electron-path-invalid, not a silent fallback', async () => {
    const provider = new WorkBuddyAtRestKeyProvider({
      electronPath: '/nonexistent/workbuddy',
      discovery: 'linux-workbuddy',
      spawnHelper: async () => PAYLOAD_TEXT,
    })
    const error = await provider.protectorKeyFor([KEY_ID]).catch((caught: unknown) => caught)
    expect(reasonCodeOf(error)).toBe('electron-path-invalid')
  })
})
