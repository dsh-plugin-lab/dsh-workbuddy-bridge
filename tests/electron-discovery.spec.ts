import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  WorkBuddyAtRestKeyProvider,
  WORKBUDDY_CN_BUNDLE_ID,
  WORKBUDDY_ELECTRON_BIN_ENV,
  deriveProtectorKey,
  reasonCodeOf,
  windowsInstallsFromRegistry,
  workBuddyDiscoveryTools,
  workBuddyWindowsDiscoveryTools,
} from '../src/credential/at-rest.ts'
import type { WorkBuddyDiscoveryTools } from '../src/credential/at-rest.ts'
import { WorkBuddyCredentialStore } from '../src/credential/store.ts'
import { CN_VARIANT, AI_VARIANT } from '../src/variants.ts'

/**
 * Issue #48: the macOS Electron binary is no longer assumed to live at
 * `/Applications/WorkBuddy.app`.
 *
 * Every test here drives the discovery flow through injected tools, so no test
 * spawns `mdfind` or `plutil` — and so a test can force the fallback branch
 * without moving the real application. The contracts under test are the ones
 * §3.1–§3.7 of `docs/archive/issue-48-electron-path-plan.md` fix: explicit config is
 * authoritative, discovery runs only after the default path fails, identity is
 * proved before execution, and an unfinished check is never mistaken for an
 * absent app.
 */

const SECRET = Buffer.alloc(32, 9).toString('base64')
const PAYLOAD_TEXT = JSON.stringify({ version: 1, atRestSecretKey: SECRET })
const KEY = deriveProtectorKey(SECRET)
const KEY_ID = createHash('sha256').update(KEY).digest('hex').slice(0, 16)

/** A discovery-tool stand-in that records every call. */
function fakeTools(
  overrides: Partial<WorkBuddyDiscoveryTools> = {},
): WorkBuddyDiscoveryTools & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    findApps: async () => [],
    bundleIdentifier: async () => WORKBUDDY_CN_BUNDLE_ID,
    bundleVersion: async () => '5.6.2',
    ...overrides,
  }
}

/** Count how many times a tool was entered, without changing its behaviour. */
function counting<T extends (...args: never[]) => unknown>(
  fn: T,
  calls: string[],
  label: string,
): T {
  return ((...args: never[]) => {
    calls.push(label)
    return fn(...args)
  }) as T
}

let root: string
const cleanups: (() => Promise<void>)[] = []

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wb-electron-discovery-'))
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

/** A `.app` bundle whose Electron is executable. */
async function fakeApp(name: string): Promise<{ bundlePath: string; electronPath: string }> {
  const bundlePath = join(root, name)
  const electronPath = join(bundlePath, 'Contents', 'MacOS', 'Electron')
  await mkdir(join(bundlePath, 'Contents', 'MacOS'), { recursive: true })
  await writeFile(electronPath, '#!/bin/sh\n', { mode: 0o755 })
  return { bundlePath, electronPath }
}

describe('#48 explicit configuration is authoritative', () => {
  it('never falls back when an explicit option points at a missing binary', async () => {
    const tools = fakeTools()
    const provider = new WorkBuddyAtRestKeyProvider({
      // The default path exists and discovery would find an app: neither may
      // be consulted, because the caller named a binary and it is unusable.
      electronPath: '/nonexistent/workbuddy-electron',
      discovery: 'macos-workbuddy',
      defaultElectronPath: await executableAt('default-Electron'),
      tools,
    })
    await expect(provider.protectorKeyFor([KEY_ID])).rejects.toThrow(
      /not available at \/nonexistent/,
    )
    expect(tools.calls).toEqual([])
    expect(reasonCodeOf(new Error('x'))).toBeUndefined()
  })

  it('never falls back when WORKBUDDY_ELECTRON_BIN points at a missing binary', async () => {
    vi.stubEnv(WORKBUDDY_ELECTRON_BIN_ENV, '/nonexistent/from-env')
    const tools = fakeTools()
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'macos-workbuddy',
      defaultElectronPath: await executableAt('default-Electron'),
      tools,
    })
    await expect(provider.protectorKeyFor([KEY_ID])).rejects.toThrow(
      /not available at \/nonexistent\/from-env/,
    )
    expect(tools.calls).toEqual([])
  })

  it('classifies an unusable explicit path as electron-path-invalid', async () => {
    const provider = new WorkBuddyAtRestKeyProvider({
      electronPath: '/nonexistent/workbuddy-electron',
      discovery: 'macos-workbuddy',
      tools: fakeTools(),
    })
    const error = await provider.protectorKeyFor([KEY_ID]).catch((caught: unknown) => caught)
    expect(reasonCodeOf(error)).toBe('electron-path-invalid')
  })
})

describe('#48 discovery runs only after the default path fails', () => {
  it('does not call the discovery tools when the default path works', async () => {
    const tools = fakeTools()
    const defaultPath = await executableAt('default-Electron')
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'macos-workbuddy',
      defaultElectronPath: defaultPath,
      tools,
      spawnHelper: async () => PAYLOAD_TEXT,
    })
    await provider.protectorKeyFor([KEY_ID])
    // §3.0 low-intrusion: the ordinary installation pays no subprocess cost.
    expect(tools.calls).toEqual([])
  })

  it('falls back to discovery when the default path is missing', async () => {
    const app = await fakeApp('WorkBuddy.app')
    const calls: string[] = []
    const tools = fakeTools({
      findApps: counting(async () => [app.bundlePath], calls, 'mdfind'),
      bundleIdentifier: counting(async () => WORKBUDDY_CN_BUNDLE_ID, calls, 'plutil-id'),
    })
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'macos-workbuddy',
      defaultElectronPath: join(root, 'absent', 'Electron'),
      tools,
      spawnHelper: async () => PAYLOAD_TEXT,
    })
    await expect(provider.protectorKeyFor([KEY_ID])).resolves.toBeInstanceOf(Buffer)
    expect(calls).toContain('mdfind')
    expect(calls).toContain('plutil-id')
  })

  it('performs no discovery during construction (§3.0: the constructor is synchronous)', async () => {
    const tools = fakeTools()
    // Constructing must not spawn anything: discovery lives in the async
    // payload path, so a plugin load never pays for it.
    new WorkBuddyAtRestKeyProvider({ discovery: 'macos-workbuddy', tools })
    expect(tools.calls).toEqual([])
  })
})

describe('#48 identity is proved before execution', () => {
  it('rejects a candidate whose bundle id is another product', async () => {
    const app = await fakeApp('NotWorkBuddy.app')
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'macos-workbuddy',
      defaultElectronPath: join(root, 'absent', 'Electron'),
      tools: fakeTools({
        findApps: async () => [app.bundlePath],
        bundleIdentifier: async () => 'com.example.something-else',
      }),
      spawnHelper: async () => PAYLOAD_TEXT,
    })
    const error = await provider.protectorKeyFor([KEY_ID]).catch((caught: unknown) => caught)
    expect(reasonCodeOf(error)).toBe('electron-binary-not-found')
  })

  it.skipIf(process.platform === 'win32')(
    'rejects a matching bundle whose Electron is not executable',
    async () => {
      const bundlePath = join(root, 'WorkBuddy.app')
      // Present but not executable: identity alone is not enough to execute it.
      await mkdir(join(bundlePath, 'Contents', 'MacOS'), { recursive: true })
      await writeFile(join(bundlePath, 'Contents', 'MacOS', 'Electron'), '#!/bin/sh\n', {
        mode: 0o644,
      })
      const provider = new WorkBuddyAtRestKeyProvider({
        discovery: 'macos-workbuddy',
        defaultElectronPath: join(root, 'absent', 'Electron'),
        tools: fakeTools({ findApps: async () => [bundlePath] }),
        spawnHelper: async () => PAYLOAD_TEXT,
      })
      const error = await provider.protectorKeyFor([KEY_ID]).catch((caught: unknown) => caught)
      expect(reasonCodeOf(error)).toBe('electron-binary-not-found')
    },
  )
})

describe('#48 candidate counting', () => {
  it('uses the only candidate found', async () => {
    const app = await fakeApp('WorkBuddy.app')
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'macos-workbuddy',
      defaultElectronPath: join(root, 'absent', 'Electron'),
      tools: fakeTools({ findApps: async () => [app.bundlePath] }),
      spawnHelper: async () => PAYLOAD_TEXT,
    })
    await expect(provider.protectorKeyFor([KEY_ID])).resolves.toBeInstanceOf(Buffer)
  })

  it('reports not-found when the search completes with no candidate', async () => {
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'macos-workbuddy',
      defaultElectronPath: join(root, 'absent', 'Electron'),
      tools: fakeTools({ findApps: async () => [] }),
    })
    const error = await provider.protectorKeyFor([KEY_ID]).catch((caught: unknown) => caught)
    expect(reasonCodeOf(error)).toBe('electron-binary-not-found')
  })

  it('refuses to choose between two distinct apps, and lists them', async () => {
    const first = await fakeApp('WorkBuddy.app')
    const second = await fakeApp('WorkBuddy 2.app')
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'macos-workbuddy',
      defaultElectronPath: join(root, 'absent', 'Electron'),
      tools: fakeTools({ findApps: async () => [first.bundlePath, second.bundlePath] }),
    })
    const error = await provider.protectorKeyFor([KEY_ID]).catch((caught: unknown) => caught)
    expect(reasonCodeOf(error)).toBe('electron-binary-ambiguous')
    // The user has to know which two, or they cannot act on the message.
    expect((error as Error).message).toContain(first.bundlePath)
    expect((error as Error).message).toContain(second.bundlePath)
  })

  it('collapses path aliases of one app instead of calling it ambiguous', async () => {
    const app = await fakeApp('WorkBuddy.app')
    // Spotlight can list one bundle several times; the same real path twice
    // must not read as two installations.
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'macos-workbuddy',
      defaultElectronPath: join(root, 'absent', 'Electron'),
      tools: fakeTools({ findApps: async () => [app.bundlePath, app.bundlePath] }),
      spawnHelper: async () => PAYLOAD_TEXT,
    })
    await expect(provider.protectorKeyFor([KEY_ID])).resolves.toBeInstanceOf(Buffer)
  })
})

describe('#48 an unfinished check is not an absent app', () => {
  it('reports incomplete when the search tool cannot run', async () => {
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'macos-workbuddy',
      defaultElectronPath: join(root, 'absent', 'Electron'),
      tools: fakeTools({
        findApps: async () => {
          throw new Error('mdfind is unavailable')
        },
      }),
    })
    const error = await provider.protectorKeyFor([KEY_ID]).catch((caught: unknown) => caught)
    expect(reasonCodeOf(error)).toBe('electron-discovery-incomplete')
    // The wording must not claim the app is missing.
    expect((error as Error).message).toMatch(/did not finish|not proof/i)
  })

  it('reports incomplete when one candidate could not be identified', async () => {
    const good = await fakeApp('WorkBuddy.app')
    // The bundle exists — so it is *not* a deleted-app exclusion — but its
    // identity cannot be read. That is "we could not check this one", which
    // must not be silently dropped.
    const unreadable = await fakeApp('Broken.app')
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'macos-workbuddy',
      defaultElectronPath: join(root, 'absent', 'Electron'),
      tools: fakeTools({
        findApps: async () => [good.bundlePath, unreadable.bundlePath],
        // The plutil seam answers `undefined` for "could not read", which is
        // not the same as "this one is a different product".
        bundleIdentifier: async (path) =>
          path === unreadable.bundlePath ? undefined : WORKBUDDY_CN_BUNDLE_ID,
      }),
      spawnHelper: async () => PAYLOAD_TEXT,
    })
    // One good candidate exists, but pretending it is the only one would be a
    // guess: the unfinished candidate may be a second copy.
    const error = await provider.protectorKeyFor([KEY_ID]).catch((caught: unknown) => caught)
    expect(reasonCodeOf(error)).toBe('electron-discovery-incomplete')
  })

  it('still resolves the live app when a stale index row points at a deleted one', async () => {
    // Spotlight keeps rows for apps deleted since its last sweep. A row whose
    // bundle is gone is *decidable* — the app is not there — so it must be
    // excluded rather than left unresolved, or one dead row would sink the
    // live app standing next to it (issue #48 §3.7).
    const good = await fakeApp('WorkBuddy.app')
    const deleted = join(root, 'Deleted', 'WorkBuddy.app')
    const tools = fakeTools({
      findApps: async () => [deleted, good.bundlePath],
      // Reading plutil for the deleted row would mean we failed to notice it
      // was gone; throw so the regression is unambiguous.
      bundleIdentifier: async (path) => {
        if (path === deleted) throw new Error('plutil must not run for a deleted bundle')
        return WORKBUDDY_CN_BUNDLE_ID
      },
    })
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'macos-workbuddy',
      defaultElectronPath: join(root, 'absent', 'Electron'),
      tools,
      spawnHelper: async () => PAYLOAD_TEXT,
    })
    expect(await provider.protectorKeyFor([KEY_ID])).toBeInstanceOf(Buffer)
    expect(provider.helperPath()).toBe(good.electronPath)
  })

  it.skipIf(process.platform === 'win32')(
    'never treats an uninspectable candidate as absent, even beside a usable app',
    async () => {
      // A candidate the process may not stat is *not* a deleted one. Reading
      // only ENOENT as "gone" is what keeps a live app from being chosen over a
      // candidate we merely could not inspect: `existsSync` answers `false` for
      // EACCES/EPERM too and would silently drop it, which is the bug this pins
      // (issue #48 review).
      //
      // The EACCES is real rather than mocked: mode 000 on the parent directory
      // blocks traversal into it, so stat on the bundle below fails even for its
      // owner. That keeps the test honest about the syscall's actual behaviour.
      const good = await fakeApp('WorkBuddy.app')
      const deniedParent = join(root, 'NoAccess')
      const unreadable = join(deniedParent, 'WorkBuddy.app')
      await mkdir(unreadable, { recursive: true })
      await chmod(deniedParent, 0o000)
      try {
        const provider = new WorkBuddyAtRestKeyProvider({
          discovery: 'macos-workbuddy',
          defaultElectronPath: join(root, 'absent', 'Electron'),
          tools: fakeTools({
            findApps: async () => [good.bundlePath, unreadable],
            bundleIdentifier: async () => WORKBUDDY_CN_BUNDLE_ID,
          }),
          spawnHelper: async () => PAYLOAD_TEXT,
        })
        const error = await provider.protectorKeyFor([KEY_ID]).catch((caught: unknown) => caught)
        // The usable app must NOT be selected: the other candidate might be a
        // second copy, so this is an unfinished check.
        expect(reasonCodeOf(error)).toBe('electron-discovery-incomplete')
      } finally {
        // Restore the mode so cleanup can remove the tree.
        await chmod(deniedParent, 0o755)
      }
    },
  )

  it('gives up on the whole search once the discovery budget is spent', async () => {
    // A hang must not extend the wait forever: the shared budget covers the
    // search and every candidate check, and exhausting it is an unfinished
    // check rather than a missing app.
    const app = await fakeApp('WorkBuddy.app')
    const tools = fakeTools({
      findApps: async (signal) => {
        // Never resolves on its own; only the budget's abort ends it.
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
        return [app.bundlePath]
      },
    })
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'macos-workbuddy',
      defaultElectronPath: join(root, 'absent', 'Electron'),
      tools,
      discoveryBudgetMs: 30,
    })
    const error = await provider.protectorKeyFor([KEY_ID]).catch((caught: unknown) => caught)
    expect(reasonCodeOf(error)).toBe('electron-discovery-incomplete')
  })

  it('does not treat an unusable helper payload as a path failure', async () => {
    // The app was found and ran; "go look for the app" is not the fix, so the
    // code must not be one of the electron-binary-* ones.
    const app = await fakeApp('WorkBuddy.app')
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'macos-workbuddy',
      defaultElectronPath: join(root, 'absent', 'Electron'),
      tools: fakeTools({ findApps: async () => [app.bundlePath] }),
      spawnHelper: async () => 'not a payload',
    })
    const error = await provider.protectorKeyFor([KEY_ID]).catch((caught: unknown) => caught)
    expect(reasonCodeOf(error)).toBe('encrypted-credential-unreadable')
  })

  it('classifies a key-id mismatch as a decryption failure, not a path failure', async () => {
    const app = await fakeApp('WorkBuddy.app')
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'macos-workbuddy',
      defaultElectronPath: join(root, 'absent', 'Electron'),
      tools: fakeTools({ findApps: async () => [app.bundlePath] }),
      spawnHelper: async () => PAYLOAD_TEXT,
    })
    // An envelope sealed by a different install names a key we cannot derive.
    const error = await provider
      .protectorKeyFor(['ffffffffffffffff'])
      .catch((caught: unknown) => caught)
    expect(reasonCodeOf(error)).toBe('encrypted-credential-unreadable')
  })
})

describe('#48 discoverability is a per-variant setting', () => {
  it('never discovers, and never takes the CN default, for a none-discovery provider', async () => {
    const tools = fakeTools({
      findApps: async () => {
        throw new Error('must not be called')
      },
    })
    const defaultPath = await executableAt('default-Electron')
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'none',
      defaultElectronPath: defaultPath,
      tools,
    })
    const error = await provider.protectorKeyFor([KEY_ID]).catch((caught: unknown) => caught)
    // Global is isolated: no CN default, no Spotlight, and the failure says
    // "not configured" rather than "searched and not found".
    expect(reasonCodeOf(error)).toBe('electron-binary-unavailable')
    expect(tools.calls).toEqual([])
    expect(provider.helperPath()).toBeUndefined()
  })

  it('still honours an explicit env path for a none-discovery provider', async () => {
    const binary = await executableAt('user-supplied-Electron')
    vi.stubEnv(WORKBUDDY_ELECTRON_BIN_ENV, binary)
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'none',
      tools: fakeTools({
        findApps: async () => {
          throw new Error('must not be called')
        },
      }),
      spawnHelper: async () => PAYLOAD_TEXT,
    })
    // The env var is a deliberate user choice, so it stays available even
    // where the plugin will not search on its own.
    await expect(provider.protectorKeyFor([KEY_ID])).resolves.toBeInstanceOf(Buffer)
  })
})

describe('#48 a failed discovery is retried, a successful one is cached', () => {
  it('re-runs discovery on the next attempt after a failure', async () => {
    let found = false
    const app = await fakeApp('WorkBuddy.app')
    const calls: string[] = []
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'macos-workbuddy',
      defaultElectronPath: join(root, 'absent', 'Electron'),
      tools: fakeTools({
        findApps: async () => {
          calls.push('findApps')
          return found ? [app.bundlePath] : []
        },
      }),
      spawnHelper: async () => PAYLOAD_TEXT,
    })
    const first = await provider.protectorKeyFor([KEY_ID]).catch((caught: unknown) => caught)
    expect(reasonCodeOf(first)).toBe('electron-binary-not-found')
    // The app appears (installed, or moved into an indexed place) without a
    // DSH restart.
    found = true
    await expect(provider.protectorKeyFor([KEY_ID])).resolves.toBeInstanceOf(Buffer)
    expect(calls.filter((call) => call === 'findApps')).toHaveLength(2)
  })

  it('re-checks a cached discovery path and re-discovers when it went away', async () => {
    const app = await fakeApp('WorkBuddy.app')
    let searches = 0
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'macos-workbuddy',
      defaultElectronPath: join(root, 'absent', 'Electron'),
      tools: fakeTools({
        findApps: async () => {
          searches += 1
          return [app.bundlePath]
        },
      }),
      spawnHelper: async () => PAYLOAD_TEXT,
    })
    await provider.protectorKeyFor([KEY_ID])
    expect(searches).toBe(1)
    // The app is moved away, and an envelope naming a key this process has not
    // resolved forces the helper path again (a cached key would short-circuit
    // before resolution, which is its own, correct, behaviour).
    await rm(join(app.bundlePath, 'Contents', 'MacOS', 'Electron'), { force: true })
    const second = await provider
      .protectorKeyFor(['0123456789abcdef'])
      .catch((caught: unknown) => caught)
    expect(reasonCodeOf(second)).toBe('electron-binary-not-found')
    expect(searches).toBe(2)
  })
})

describe('#48 discovery failures reach the status document as reasonCode', () => {
  it('carries electron-binary-not-found through store.status()', async () => {
    const store = new WorkBuddyCredentialStore({
      variant: CN_VARIANT,
      desktopPath: join(root, 'workbuddy-desktop.info'),
      ownPath: join(root, 'own.json'),
      refresh: async (credential) => ({ accessToken: credential.accessToken }),
      keyProvider: new WorkBuddyAtRestKeyProvider({
        discovery: 'macos-workbuddy',
        defaultElectronPath: join(root, 'absent', 'Electron'),
        tools: fakeTools({ findApps: async () => [] }),
      }),
    })
    await writeFile(join(root, 'workbuddy-desktop.info'), encryptedEnvelopeFixture())
    const status = await store.status()
    expect(status.state).toBe('signed-out')
    expect(status.reasonCode).toBe('electron-binary-not-found')
  })

  it('carries electron-binary-unavailable for the international variant', async () => {
    const store = new WorkBuddyCredentialStore({
      variant: AI_VARIANT,
      desktopPath: join(root, 'workbuddy-desktop-ai.info'),
      ownPath: join(root, 'own-ai.json'),
      refresh: async (credential) => ({ accessToken: credential.accessToken }),
      keyProvider: new WorkBuddyAtRestKeyProvider({ discovery: 'none' }),
    })
    await writeFile(join(root, 'workbuddy-desktop-ai.info'), encryptedEnvelopeFixture())
    const status = await store.status()
    expect(status.state).toBe('signed-out')
    // Not `not-found`: nothing was searched, and claiming otherwise would send
    // the user looking for a problem that does not exist.
    expect(status.reasonCode).toBe('electron-binary-unavailable')
  })

  it('reports no-credential when there is simply no sign-in', async () => {
    const store = new WorkBuddyCredentialStore({
      variant: CN_VARIANT,
      desktopPath: join(root, 'missing.info'),
      ownPath: join(root, 'own.json'),
      refresh: async (credential) => ({ accessToken: credential.accessToken }),
    })
    expect(await store.status()).toEqual({ state: 'signed-out', reasonCode: 'no-credential' })
  })
})

/** A minimal 5.6-style encrypted document; the key is never reachable here. */
function encryptedEnvelopeFixture(): string {
  return JSON.stringify({
    auth: {
      accessToken: {
        $wbEncrypted: 1,
        envelope: Buffer.from(
          JSON.stringify({
            suite: 1,
            keyId: KEY_ID,
            nonce: Buffer.alloc(12, 1).toString('base64'),
            authTag: Buffer.alloc(16, 2).toString('base64'),
            ciphertext: Buffer.alloc(24, 3).toString('base64'),
          }),
          'utf8',
        ).toString('base64'),
      },
      refreshToken: 'refresh-token-value',
      uid: 'uid-1',
      domain: 'www.workbuddy.cn',
    },
  })
}

describe('Windows discovery: the Uninstall registry supplies the location', () => {
  /** Real \`reg query\` output, trimmed to the fields the parser reads. */
  const REGISTRY_DUMP = [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\BFD312E9',
    '    DisplayName    REG_SZ    WorkBuddy 5.6.2',
    '    UninstallString    REG_SZ    "E:\\WorkBuddy\\Uninstall WorkBuddy.exe" /currentuser',
    '    DisplayIcon    REG_SZ    E:\\WorkBuddy\\WorkBuddy.exe,0',
    '    Comments    REG_SZ    WorkBuddy Desktop - AI Agent Desktop Application',
    'End of search: 9 match(es) found.',
  ].join('\n')

  it('reads the install directory from DisplayIcon', () => {
    expect(windowsInstallsFromRegistry(REGISTRY_DUMP)).toEqual(['E:\\WorkBuddy'])
  })

  it('strips both the quotes and the icon index DisplayIcon is written with', () => {
    const dump = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{X}',
      '    DisplayName    REG_SZ    WorkBuddy 5.6.2',
      '    DisplayIcon    REG_SZ    "D:\\Apps\\WorkBuddy\\WorkBuddy.exe",0',
    ].join('\n')
    expect(windowsInstallsFromRegistry(dump)).toEqual(['D:\\Apps\\WorkBuddy'])
  })

  it('ignores a block that merely mentions WorkBuddy', () => {
    // The search matches the product name inside any value, so a foreign entry
    // that only references WorkBuddy must not be read as an installation.
    const dump = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{Y}',
      '    DisplayName    REG_SZ    CodeBuddy CN',
      '    DisplayIcon    REG_SZ    E:\\CodeBuddy CN\\CodeBuddy.exe,0',
      '    Comments    REG_SZ    WorkBuddy host application',
    ].join('\n')
    expect(windowsInstallsFromRegistry(dump)).toEqual([])
  })

  it('falls back to InstallLocation when DisplayIcon names no executable', () => {
    const dump = [
      'HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{Z}',
      '    DisplayName    REG_SZ    WorkBuddy 5.6.2',
      '    DisplayIcon    REG_SZ    C:\\Program Files\\WorkBuddy\\uninstall.ico,0',
      '    InstallLocation    REG_SZ    C:\\Program Files\\WorkBuddy',
    ].join('\n')
    expect(windowsInstallsFromRegistry(dump)).toEqual(['C:\\Program Files\\WorkBuddy'])
  })

  it('reports nothing for an empty dump', () => {
    expect(windowsInstallsFromRegistry('')).toEqual([])
  })
})

describe('Windows discovery: against the real registry', () => {
  /**
   * The end-to-end seam: a real `reg.exe`, on the hives the plugin really reads.
   *
   * It exists because the exit-code contract is not guessable from the outside.
   * `reg` answers "nothing matched" with exit code 1 in two shapes — a localised
   * "0 matches" on stdout when the key exists, and its message on stderr when the
   * key does not. Reading either as "we could not check" made every discovery
   * incomplete, which is exactly how this failed the first time it ran on a real
   * machine. A stand-in cannot catch that; only the real tool can.
   */
  it.skipIf(process.platform !== 'win32')(
    'reads the hives without faulting, whatever they hold',
    async () => {
      const roots = await workBuddyWindowsDiscoveryTools().findInstallRoots(
        new AbortController().signal,
      )
      expect(Array.isArray(roots)).toBe(true)
      for (const root of roots) expect(root.trim()).not.toBe('')
    },
  )

  it.skipIf(process.platform !== 'win32')(
    'treats an already-aborted budget as incomplete',
    async () => {
      const controller = new AbortController()
      controller.abort()
      await expect(
        workBuddyWindowsDiscoveryTools().findInstallRoots(controller.signal),
      ).rejects.toThrow()
    },
  )
})

describe('macOS discovery: against the real plutil', () => {
  /**
   * The end-to-end seam of the *front* half of the macOS chain, the counterpart
   * of the real-`reg.exe` guard above.
   *
   * Search, identity and executability (`plutil` reads `CFBundleIdentifier`,
   * then `X_OK`) need no credential and no installed app, so they run on a
   * hosted macOS runner for real: `plutil`, the filesystem and the permission
   * bits are genuine. Only `findApps` is a stand-in — Spotlight indexing is not
   * something a runner can be made to deliver.
   *
   * What it cannot prove: the Spotlight query itself, and the helper spawn that
   * turns a key out of the app, which needs the real app and a signed-in
   * account. Those two stay on the release checklist in
   * [docs/PUBLISHING.md](../../docs/PUBLISHING.md) (「发版前确认」).
   */
  const plistText = (identifier: string): string =>
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      '  <key>CFBundleIdentifier</key>',
      `  <string>${identifier}</string>`,
      '</dict>',
      '</plist>',
    ].join('\n')

  /** A bundle carrying a real `Info.plist`; `mode` is the Electron's permission bits. */
  async function bundle(
    name: string,
    identifier: string,
    mode = 0o755,
  ): Promise<{ bundlePath: string; electronPath: string }> {
    const app = await fakeApp(name)
    await writeFile(join(app.bundlePath, 'Contents', 'Info.plist'), plistText(identifier))
    if (mode !== 0o755) await chmod(app.electronPath, mode)
    return app
  }

  /** The real tools, with only the Spotlight answer replaced. */
  function toolsFinding(bundlePath: string): WorkBuddyDiscoveryTools {
    return { ...workBuddyDiscoveryTools(), findApps: async () => [bundlePath] }
  }

  function providerOn(
    tools: WorkBuddyDiscoveryTools,
    spawned: { path?: string },
  ): WorkBuddyAtRestKeyProvider {
    return new WorkBuddyAtRestKeyProvider({
      discovery: 'macos-workbuddy',
      // Force the discovery branch: the default path must not exist, and that
      // check (`accessSync`) is real as well.
      defaultElectronPath: join(root, 'absent', 'WorkBuddy.app', 'Contents', 'MacOS', 'Electron'),
      tools,
      spawnHelper: async (path) => {
        spawned.path = path
        return PAYLOAD_TEXT
      },
    })
  }

  it.skipIf(process.platform !== 'darwin')(
    'proves a discovered bundle with the real plutil before running it',
    async () => {
      // A premise, asserted rather than assumed: a vacuous green here would be
      // the same "never executed" hole this guard exists to close.
      expect(existsSync('/usr/bin/plutil'), '/usr/bin/plutil is required on darwin').toBe(true)
      const app = await bundle('WorkBuddy.app', WORKBUDDY_CN_BUNDLE_ID)
      const readBack = await workBuddyDiscoveryTools().bundleIdentifier(
        app.bundlePath,
        new AbortController().signal,
      )
      expect(readBack, 'the real plutil could not read the synthetic plist').toBe(
        WORKBUDDY_CN_BUNDLE_ID,
      )

      const spawned: { path?: string } = {}
      await providerOn(toolsFinding(app.bundlePath), spawned).protectorKeyFor([KEY_ID])
      expect(spawned.path).toBe(app.electronPath)
    },
  )

  it.skipIf(process.platform !== 'darwin')(
    'excludes a bundle whose real plist names another identifier',
    async () => {
      const app = await bundle('NotWorkBuddy.app', 'com.example.not-workbuddy')
      const error = await providerOn(toolsFinding(app.bundlePath), {})
        .protectorKeyFor([KEY_ID])
        .catch((caught: unknown) => caught)
      expect(reasonCodeOf(error)).toBe('electron-binary-not-found')
    },
  )

  it.skipIf(process.platform !== 'darwin')(
    'excludes a right-identifier bundle whose Electron is not executable',
    async () => {
      const app = await bundle('WorkBuddy.app', WORKBUDDY_CN_BUNDLE_ID, 0o644)
      const error = await providerOn(toolsFinding(app.bundlePath), {})
        .protectorKeyFor([KEY_ID])
        .catch((caught) => caught)
      expect(reasonCodeOf(error)).toBe('electron-binary-not-found')
    },
  )
})

describe('Windows discovery: resolution order and outcomes', () => {
  /** One registered installation whose \`WorkBuddy.exe\` really exists. */
  async function registeredInstall(name: string): Promise<{ root: string; electronPath: string }> {
    const root = await executableAt(name, 'WorkBuddy.exe')
    return { root: dirname(root), electronPath: root }
  }

  function providerFor(
    roots: string[],
    spawn: (path: string) => void = () => {},
  ): WorkBuddyAtRestKeyProvider {
    return new WorkBuddyAtRestKeyProvider({
      discovery: 'windows-workbuddy',
      defaultElectronPath: join(root, 'absent', 'WorkBuddy.exe'),
      windowsTools: { findInstallRoots: async () => roots },
      spawnHelper: async (path) => {
        spawn(path)
        return PAYLOAD_TEXT
      },
    })
  }

  it('uses the registered install when the platform default is absent', async () => {
    const install = await registeredInstall('registered')
    let spawned: string | undefined
    await providerFor([install.root], (path) => {
      spawned = path
    }).protectorKeyFor([KEY_ID])
    expect(spawned).toBe(install.electronPath)
  })

  it('prefers the platform default over the registry', async () => {
    const preferred = await executableAt('preferred-Electron')
    let spawned: string | undefined
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'windows-workbuddy',
      defaultElectronPath: preferred,
      windowsTools: { findInstallRoots: async () => [(await registeredInstall('ignored')).root] },
      spawnHelper: async (path) => {
        spawned = path
        return PAYLOAD_TEXT
      },
    })
    await provider.protectorKeyFor([KEY_ID])
    expect(spawned).toBe(preferred)
  })

  it('falls back to the registered install when the default binary fails to run the key helper', async () => {
    const stale = await executableAt('stale', 'WorkBuddy.exe')
    const install = await registeredInstall('registered')
    const calls: string[] = []
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'windows-workbuddy',
      defaultElectronPath: stale,
      windowsTools: { findInstallRoots: async () => [install.root] },
      spawnHelper: async (path) => {
        calls.push(path)
        if (path === stale) throw new Error('the WorkBuddy key helper exited with code 1')
        return PAYLOAD_TEXT
      },
    })
    await expect(provider.protectorKeyFor([KEY_ID])).resolves.toEqual(KEY)
    expect(calls).toEqual([stale, install.electronPath])
    expect(provider.helperPath()).toBe(install.electronPath)
  })

  it('falls back to the registered install when the default binary returns an unusable payload', async () => {
    const stale = await executableAt('stale-output', 'WorkBuddy.exe')
    const install = await registeredInstall('registered-output')
    const calls: string[] = []
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'windows-workbuddy',
      defaultElectronPath: stale,
      windowsTools: { findInstallRoots: async () => [install.root] },
      spawnHelper: async (path) => {
        calls.push(path)
        if (path === stale) return 'not a payload'
        return PAYLOAD_TEXT
      },
    })
    await expect(provider.protectorKeyFor([KEY_ID])).resolves.toEqual(KEY)
    expect(calls).toEqual([stale, install.electronPath])
    expect(provider.helperPath()).toBe(install.electronPath)
  })

  it('keeps the original default-path error when registry fallback finds no other usable binary', async () => {
    const stale = await executableAt('stale-only', 'WorkBuddy.exe')
    const calls: string[] = []
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'windows-workbuddy',
      defaultElectronPath: stale,
      windowsTools: { findInstallRoots: async () => [dirname(stale)] },
      spawnHelper: async (path) => {
        calls.push(path)
        throw new Error('the WorkBuddy key helper exited with code 1')
      },
    })
    await expect(provider.protectorKeyFor([KEY_ID])).rejects.toThrow(/exited with code 1/)
    expect(calls).toEqual([stale])
  })

  it('reuses the successful fallback binary on a later cache-miss lookup instead of retrying the stale default', async () => {
    const stale = await executableAt('stale-cached', 'WorkBuddy.exe')
    const install = await registeredInstall('registered-cached')
    const otherSecret = Buffer.alloc(32, 22).toString('base64')
    const otherPayload = JSON.stringify({ version: 1, atRestSecretKey: otherSecret })
    const otherId = createHash('sha256')
      .update(deriveProtectorKey(otherSecret))
      .digest('hex')
      .slice(0, 16)
    const calls: string[] = []
    let registeredCalls = 0
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'windows-workbuddy',
      defaultElectronPath: stale,
      windowsTools: { findInstallRoots: async () => [install.root] },
      spawnHelper: async (path) => {
        calls.push(path)
        if (path === stale) throw new Error('the WorkBuddy key helper exited with code 1')
        registeredCalls += 1
        return registeredCalls === 1 ? PAYLOAD_TEXT : otherPayload
      },
    })
    await expect(provider.protectorKeyFor([KEY_ID])).resolves.toEqual(KEY)
    // A rotated key id triggers a fresh resolve; the working fallback runs directly.
    await expect(provider.protectorKeyFor([otherId])).resolves.toEqual(
      deriveProtectorKey(otherSecret),
    )
    expect(calls[0]).toBe(stale)
    expect(calls[1]).toBe(install.electronPath)
    expect(calls[2]).toBe(install.electronPath)
  })

  it('classifies two registered installs as ambiguous rather than picking one', async () => {
    const first = await registeredInstall('one')
    const second = await registeredInstall('two')
    const error = await providerFor([first.root, second.root])
      .protectorKeyFor([KEY_ID])
      .catch((caught: unknown) => caught)
    expect(reasonCodeOf(error)).toBe('electron-binary-ambiguous')
  })

  it('classifies an empty registry as not-found', async () => {
    const error = await providerFor([])
      .protectorKeyFor([KEY_ID])
      .catch((caught: unknown) => caught)
    expect(reasonCodeOf(error)).toBe('electron-binary-not-found')
  })

  it('treats a registry that could not be read as incomplete, never as not-found', async () => {
    const provider = new WorkBuddyAtRestKeyProvider({
      discovery: 'windows-workbuddy',
      defaultElectronPath: join(root, 'absent', 'WorkBuddy.exe'),
      windowsTools: {
        findInstallRoots: async () => {
          throw new Error('reg.exe unavailable')
        },
      },
      spawnHelper: async () => PAYLOAD_TEXT,
    })
    const error = await provider.protectorKeyFor([KEY_ID]).catch((caught: unknown) => caught)
    // "We could not check" must not be recorded as "it is not installed".
    expect(reasonCodeOf(error)).not.toBe('electron-binary-not-found')
  })
})
