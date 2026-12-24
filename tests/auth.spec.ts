import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  defaultDesktopAuthCandidates,
  desktopAuthCandidatesFor,
  parseWorkBuddyAuth,
  WorkBuddyCredentialStore,
  WORKBUDDY_AUTH_FILE_ENV,
} from '../src/credential/store.ts'
import { AI_VARIANT, CN_VARIANT } from '../src/variants.ts'

// node:os's ESM namespace rejects vi.spyOn (non-configurable), so homedir is
// mocked at the module level; unset state falls through to the real one.
const fakeOs = vi.hoisted(() => ({
  home: undefined as string | undefined,
  release: undefined as string | undefined,
}))
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return {
    ...actual,
    homedir: () => fakeOs.home ?? actual.homedir(),
    release: () => fakeOs.release ?? actual.release(),
  }
})

const CLEANUP: (() => Promise<void>)[] = []

afterEach(async () => {
  await Promise.all(CLEANUP.splice(0).map((clean) => clean()))
  vi.unstubAllEnvs()
})

function nestedDoc(expiresAt: number): string {
  return JSON.stringify({
    auth: { accessToken: 'at', refreshToken: 'rt', expiresAt, domain: 'www.codebuddy.cn' },
    account: { uid: 'uid-1', enterpriseId: 'ent-1', nickname: '昵称' },
  })
}

describe('parseWorkBuddyAuth', () => {
  it('reads the desktop nested form with millisecond expiry', () => {
    const credential = parseWorkBuddyAuth(nestedDoc(1_792_128_236_868))
    expect(credential?.accessToken).toBe('at')
    expect(credential?.refreshToken).toBe('rt')
    expect(credential?.expiresAtMs).toBe(1_792_128_236_868)
    expect(credential?.uid).toBe('uid-1')
    expect(credential?.enterpriseId).toBe('ent-1')
    expect(credential?.nickname).toBe('昵称')
  })

  it('normalizes second-precision expiry to milliseconds', () => {
    const credential = parseWorkBuddyAuth(nestedDoc(1_792_128_236))
    expect(credential?.expiresAtMs).toBe(1_792_128_236_000)
  })

  it('reads the flat panel form', () => {
    const credential = parseWorkBuddyAuth(
      JSON.stringify({
        accessToken: 'at',
        refreshToken: 'rt',
        expiresAt: 0,
        domain: '',
        uid: 'uid-2',
      }),
    )
    expect(credential?.accessToken).toBe('at')
    expect(credential?.uid).toBe('uid-2')
    expect(credential?.expiresAtMs).toBe(0)
  })

  it('rejects documents without an access token', () => {
    expect(parseWorkBuddyAuth('{}')).toBeUndefined()
    expect(parseWorkBuddyAuth('not json')).toBeUndefined()
    expect(parseWorkBuddyAuth(JSON.stringify({ auth: { refreshToken: 'rt' } }))).toBeUndefined()
  })
})

describe('WorkBuddyCredentialStore', () => {
  it('serves a fresh desktop credential without refreshing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-store-'))
    CLEANUP.push(() => rm(dir, { recursive: true, force: true }))
    const desktop = join(dir, 'workbuddy-desktop.info')
    await writeFile(desktop, nestedDoc(Date.now() + 3600_000))
    let refreshes = 0
    const store = new WorkBuddyCredentialStore({
      desktopPath: desktop,
      ownPath: join(dir, 'own.json'),
      refresh: async () => {
        refreshes += 1
        return { accessToken: 'new' }
      },
    })
    await expect(store.resolve()).resolves.toMatchObject({ accessToken: 'at', source: 'desktop' })
    expect(refreshes).toBe(0)
  })

  it('does not redeem a desktop credential; expired desktop asks to sign in again', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-store-'))
    CLEANUP.push(() => rm(dir, { recursive: true, force: true }))
    const desktop = join(dir, 'workbuddy-desktop.info')
    const own = join(dir, 'own.json')
    await writeFile(desktop, nestedDoc(Date.now() - 1000))
    let refreshes = 0
    const store = new WorkBuddyCredentialStore({
      desktopPath: desktop,
      ownPath: own,
      refresh: async () => {
        refreshes += 1
        return { accessToken: 'fresh', refreshToken: 'rt2', expiresInSec: 3600 }
      },
    })
    // A desktop sign-in belongs to the desktop app: redeeming its single-use
    // refresh token here would rotate the desktop's copy and sign it out
    // (issue #59). The plugin never calls refresh for it.
    await expect(store.resolve()).rejects.toThrow(
      /desktop sign-in has expired and belongs to the desktop app/,
    )
    expect(refreshes).toBe(0)
    await expect(readFile(own, 'utf8')).rejects.toThrow()
  })

  it('still returns a not-yet-expired plugin-issued token when refresh fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-store-'))
    CLEANUP.push(() => rm(dir, { recursive: true, force: true }))
    const own = join(dir, 'own.json')
    // A plugin-issued session near expiry: the only kind the plugin may renew.
    await writeFile(
      own,
      JSON.stringify({
        version: 1,
        credential: {
          accessToken: 'own-near',
          refreshToken: 'rt-own',
          expiresAtMs: Date.now() + 60_000,
          domain: 'www.codebuddy.cn',
          uid: 'uid-7',
          source: 'dsh',
        },
      }),
    )
    const store = new WorkBuddyCredentialStore({
      desktopPath: join(dir, 'workbuddy-desktop.info'),
      ownPath: own,
      refreshMarginMs: 5 * 60_000,
      refresh: async () => {
        throw new Error('refresh endpoint down')
      },
    })
    await expect(store.resolve()).resolves.toMatchObject({ accessToken: 'own-near' })
  })

  it('serves the persisted plugin-owned copy with its expiry and identity when the desktop file is absent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-store-'))
    CLEANUP.push(() => rm(dir, { recursive: true, force: true }))
    const desktop = join(dir, 'workbuddy-desktop.info')
    const own = join(dir, 'own.json')
    // The plugin-owned copy is the only renewable kind now: write one directly
    // (a plugin-issued session) and let the desktop file be absent.
    await writeFile(
      own,
      JSON.stringify({
        version: 1,
        credential: {
          accessToken: 'fresh',
          refreshToken: 'rt2',
          expiresAtMs: Date.now() + 3600_000,
          domain: 'www.codebuddy.cn',
          uid: 'uid-1',
          enterpriseId: 'ent-1',
          nickname: '昵称',
          source: 'dsh',
        },
      }),
    )
    let refreshes = 0
    const store = new WorkBuddyCredentialStore({
      desktopPath: desktop,
      ownPath: own,
      refresh: async () => {
        refreshes += 1
        return { accessToken: 'fresh', refreshToken: 'rt2', expiresInSec: 3600 }
      },
    })
    const survived = await store.resolve()
    expect(refreshes).toBe(0)
    expect(survived).toMatchObject({
      accessToken: 'fresh',
      uid: 'uid-1',
      enterpriseId: 'ent-1',
      nickname: '昵称',
      source: 'dsh',
    })
    expect(survived.expiresAtMs).toBeGreaterThan(Date.now() + 3000_000)
  })

  it('rejects an owned copy from another format version', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-store-'))
    CLEANUP.push(() => rm(dir, { recursive: true, force: true }))
    const own = join(dir, 'own.json')
    await writeFile(own, JSON.stringify({ version: 99, credential: { accessToken: 'at' } }))
    const store = new WorkBuddyCredentialStore({
      desktopPath: join(dir, 'missing.info'),
      ownPath: own,
      refresh: async (credential) => ({ accessToken: credential.accessToken }),
    })
    await expect(store.resolve()).rejects.toThrow(/no signed-in WorkBuddy account/)
  })

  it('fails loudly when nothing is signed in', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-store-'))
    CLEANUP.push(() => rm(dir, { recursive: true, force: true }))
    const store = new WorkBuddyCredentialStore({
      desktopPath: join(dir, 'missing.info'),
      ownPath: join(dir, 'own.json'),
      refresh: async (credential) => ({ accessToken: credential.accessToken }),
    })
    await expect(store.resolve()).rejects.toThrow(/no signed-in WorkBuddy account/)
  })

  it('applies a desktop-path repoint on the next read', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-store-'))
    CLEANUP.push(() => rm(dir, { recursive: true, force: true }))
    const first = join(dir, 'workbuddy-a.info')
    const second = join(dir, 'workbuddy-b.info')
    await writeFile(first, nestedDoc(Date.now() + 3600_000))
    await writeFile(
      second,
      JSON.stringify({
        auth: {
          accessToken: 'at-b',
          refreshToken: 'rt',
          expiresAt: Date.now() + 7200_000,
          domain: '',
        },
        account: { uid: 'uid-b', nickname: 'B' },
      }),
    )
    const store = new WorkBuddyCredentialStore({
      desktopPath: first,
      ownPath: join(dir, 'own.json'),
      refresh: async (credential) => ({ accessToken: credential.accessToken }),
    })
    await expect(store.resolve()).resolves.toMatchObject({ accessToken: 'at' })
    store.setDesktopPath(second)
    expect(store.desktopAuthPath()).toBe(second)
    await expect(store.resolve()).resolves.toMatchObject({ accessToken: 'at-b', nickname: 'B' })
  })

  it('re-reads a live desktop-path provider on every resolve', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-store-'))
    CLEANUP.push(() => rm(dir, { recursive: true, force: true }))
    const first = join(dir, 'workbuddy-a.info')
    const second = join(dir, 'workbuddy-b.info')
    await writeFile(first, nestedDoc(Date.now() + 3600_000))
    await writeFile(
      second,
      JSON.stringify({
        auth: {
          accessToken: 'at-live-b',
          refreshToken: 'rt',
          expiresAt: Date.now() + 7200_000,
          domain: '',
        },
        account: { uid: 'uid-b', nickname: 'B' },
      }),
    )
    let active = first
    const store = new WorkBuddyCredentialStore({
      desktopPathProvider: () => active,
      ownPath: join(dir, 'own.json'),
      refresh: async (credential) => ({ accessToken: credential.accessToken }),
    })
    await expect(store.resolve()).resolves.toMatchObject({ accessToken: 'at' })
    expect(store.desktopAuthPath()).toBe(first)
    active = second
    expect(store.desktopAuthPath()).toBe(second)
    await expect(store.resolve()).resolves.toMatchObject({
      accessToken: 'at-live-b',
      nickname: 'B',
    })
  })
})

describe('Windows default desktop path probing', () => {
  function windowsDoc(token: string): string {
    return JSON.stringify({
      auth: {
        accessToken: token,
        refreshToken: 'rt',
        expiresAt: Date.now() + 3600_000,
        domain: 'www.codebuddy.cn',
      },
      account: { uid: 'uid-w', nickname: 'Win 用户' },
    })
  }

  /** Fake a win32 home; probes are mocked in, dirs under a temp root. */
  async function fakeWindowsHome(): Promise<{
    home: string
    current: string
    local: string
    roaming: string
  }> {
    const home = await mkdtemp(join(tmpdir(), 'wb-win-'))
    CLEANUP.push(() => rm(home, { recursive: true, force: true }))
    const current = join(home, '.workbuddy', 'auth', 'workbuddy-desktop.info')
    const local = join(
      home,
      'AppData',
      'Local',
      'CodeBuddyExtension',
      'Data',
      'Public',
      'auth',
      'workbuddy-desktop.info',
    )
    const roaming = join(
      home,
      'AppData',
      'Roaming',
      'CodeBuddyExtension',
      'Data',
      'Public',
      'auth',
      'workbuddy-desktop.info',
    )
    return { home, current, local, roaming }
  }

  /** Run the case body as win32 with the given home; restore on exit. */
  async function asWindows<T>(home: string, run: () => Promise<T>): Promise<T> {
    const savedPlatform = process.platform
    const savedEnv = process.env[WORKBUDDY_AUTH_FILE_ENV]
    delete process.env[WORKBUDDY_AUTH_FILE_ENV]
    fakeOs.home = home
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try {
      return await run()
    } finally {
      Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true })
      fakeOs.home = undefined
      if (savedEnv === undefined) delete process.env[WORKBUDDY_AUTH_FILE_ENV]
      else process.env[WORKBUDDY_AUTH_FILE_ENV] = savedEnv
    }
  }

  it('lists the 5.13 home path before Local and Roaming on win32', async () => {
    const { home, current, local, roaming } = await fakeWindowsHome()
    await asWindows(home, async () => {
      const candidates = defaultDesktopAuthCandidates()
      expect(candidates).toEqual([current, local, roaming])
    })
  })

  it('reads the 5.13 home file when only it exists', async () => {
    const { home, current } = await fakeWindowsHome()
    await mkdir(join(current, '..'), { recursive: true })
    await writeFile(current, windowsDoc('at-current'))
    await asWindows(home, async () => {
      const store = new WorkBuddyCredentialStore({
        ownPath: join(home, 'own.json'),
        refresh: async (credential) => ({ accessToken: credential.accessToken }),
      })
      await expect(store.resolve()).resolves.toMatchObject({
        accessToken: 'at-current',
        source: 'desktop',
      })
      expect(store.desktopAuthPath()).toBe(current)
    })
  })

  it('prefers the 5.13 home file when it coexists with the legacy files', async () => {
    const { home, current, local, roaming } = await fakeWindowsHome()
    for (const [path, token] of [
      [current, 'at-current'],
      [local, 'at-local'],
      [roaming, 'at-roaming'],
    ] as const) {
      await mkdir(join(path, '..'), { recursive: true })
      await writeFile(path, windowsDoc(token))
    }
    await asWindows(home, async () => {
      const store = new WorkBuddyCredentialStore({
        ownPath: join(home, 'own.json'),
        refresh: async (credential) => ({ accessToken: credential.accessToken }),
      })
      await expect(store.resolve()).resolves.toMatchObject({ accessToken: 'at-current' })
    })
  })

  it('does not resurrect a frozen legacy file after the 5.13 auth directory exists', async () => {
    const { home, current, local } = await fakeWindowsHome()
    await mkdir(join(current, '..'), { recursive: true })
    await mkdir(join(local, '..'), { recursive: true })
    await writeFile(local, windowsDoc('stale-legacy'))
    await asWindows(home, async () => {
      expect(defaultDesktopAuthCandidates()).toEqual([current])
      const store = new WorkBuddyCredentialStore({
        ownPath: join(home, 'own.json'),
        refresh: async (credential) => ({ accessToken: credential.accessToken }),
      })
      await expect(store.current()).resolves.toBeUndefined()
      await expect(store.status()).resolves.toMatchObject({ state: 'signed-out' })
    })
  })

  it('reads the Local AppData file when only it exists', async () => {
    const { home, local } = await fakeWindowsHome()
    await mkdir(join(local, '..'), { recursive: true })
    await writeFile(local, windowsDoc('at-local'))
    await asWindows(home, async () => {
      const store = new WorkBuddyCredentialStore({
        ownPath: join(home, 'own.json'),
        refresh: async (credential) => ({ accessToken: credential.accessToken }),
      })
      await expect(store.resolve()).resolves.toMatchObject({
        accessToken: 'at-local',
        source: 'desktop',
      })
      await expect(store.desktopFilePresent()).resolves.toBe(true)
    })
  })

  it('falls back to Roaming when only it exists (older desktop builds)', async () => {
    const { home, roaming } = await fakeWindowsHome()
    await mkdir(join(roaming, '..'), { recursive: true })
    await writeFile(roaming, windowsDoc('at-roaming'))
    await asWindows(home, async () => {
      const store = new WorkBuddyCredentialStore({
        ownPath: join(home, 'own.json'),
        refresh: async (credential) => ({ accessToken: credential.accessToken }),
      })
      await expect(store.resolve()).resolves.toMatchObject({
        accessToken: 'at-roaming',
        source: 'desktop',
      })
      await expect(store.desktopFilePresent()).resolves.toBe(true)
    })
  })

  it('prefers Local when both exist', async () => {
    const { home, local, roaming } = await fakeWindowsHome()
    await mkdir(join(local, '..'), { recursive: true })
    await mkdir(join(roaming, '..'), { recursive: true })
    await writeFile(local, windowsDoc('at-local'))
    await writeFile(roaming, windowsDoc('at-roaming'))
    await asWindows(home, async () => {
      const store = new WorkBuddyCredentialStore({
        ownPath: join(home, 'own.json'),
        refresh: async (credential) => ({ accessToken: credential.accessToken }),
      })
      await expect(store.resolve()).resolves.toMatchObject({ accessToken: 'at-local' })
    })
  })

  it('reports signed-out and lists every candidate when none exists', async () => {
    const { home, current, local } = await fakeWindowsHome()
    await asWindows(home, async () => {
      const store = new WorkBuddyCredentialStore({
        ownPath: join(home, 'own.json'),
        refresh: async (credential) => ({ accessToken: credential.accessToken }),
      })
      await expect(store.status()).resolves.toMatchObject({ state: 'signed-out' })
      await expect(store.desktopFilePresent()).resolves.toBe(false)
      await expect(store.resolve()).rejects.toThrow(
        new RegExp(local.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)),
      )
      await expect(store.resolve()).rejects.toThrow(/AppData.*Local[\s\S]*AppData.*Roaming/)
      expect(store.desktopAuthPath()).toBe(current)
    })
  })

  it('uses an explicit desktopPath verbatim without probing on win32', async () => {
    const { home, local, roaming } = await fakeWindowsHome()
    const explicit = join(home, 'explicit.info')
    await mkdir(join(local, '..'), { recursive: true })
    await writeFile(local, windowsDoc('at-local'))
    await writeFile(explicit, windowsDoc('at-explicit'))
    await asWindows(home, async () => {
      const store = new WorkBuddyCredentialStore({
        desktopPath: explicit,
        ownPath: join(home, 'own.json'),
        refresh: async (credential) => ({ accessToken: credential.accessToken }),
      })
      await expect(store.resolve()).resolves.toMatchObject({ accessToken: 'at-explicit' })
      expect(store.desktopAuthPath()).toBe(explicit)
      void roaming
    })
  })
})

describe('macOS default desktop path probing', () => {
  it('probes the 5.13 home path before Application Support', async () => {
    const home = await mkdtemp(join(tmpdir(), 'wb-mac-'))
    CLEANUP.push(() => rm(home, { recursive: true, force: true }))
    const legacyDir = join(
      home,
      'Library',
      'Application Support',
      'CodeBuddyExtension',
      'Data',
      'Public',
      'auth',
    )
    const savedPlatform = process.platform
    fakeOs.home = home
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    try {
      expect(defaultDesktopAuthCandidates()).toEqual([
        join(home, '.workbuddy', 'auth', 'workbuddy-desktop.info'),
        join(legacyDir, 'workbuddy-desktop.info'),
      ])
      expect(desktopAuthCandidatesFor(AI_VARIANT)).toEqual([
        join(home, '.workbuddy-ai', 'auth', 'workbuddy-desktop-ai.info'),
        join(legacyDir, 'workbuddy-desktop-ai.info'),
      ])
    } finally {
      Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true })
      fakeOs.home = undefined
    }
  })
})

describe('WSL default desktop path probing', () => {
  const AUTH_TAIL = join('CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info')

  /**
   * The env this suite manages. XDG bases belong here even though a WSL host
   * does not normally set them: the *test runner* may (CI exports
   * `XDG_CONFIG_HOME=/home/runner/.config`), and leaving that in place makes
   * the Linux half of the candidate list depend on the machine running the
   * tests — which is exactly what happened on CI.
   */
  const WSL_MANAGED_ENV = [
    'APPDATA',
    'LOCALAPPDATA',
    'USERPROFILE',
    'WSL_DISTRO_NAME',
    'WSL_INTEROP',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
  ] as const

  async function asWsl<T>(
    options: {
      home: string
      env?: Partial<Record<(typeof WSL_MANAGED_ENV)[number], string>>
    },
    run: () => Promise<T>,
  ): Promise<T> {
    const savedPlatform = process.platform
    const savedEnv = Object.fromEntries(WSL_MANAGED_ENV.map((name) => [name, process.env[name]]))
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    fakeOs.home = options.home
    fakeOs.release = '6.6.87.2-microsoft-standard-WSL2'
    for (const name of WSL_MANAGED_ENV) delete process.env[name]
    Object.assign(process.env, options.env)
    try {
      return await run()
    } finally {
      Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true })
      fakeOs.home = undefined
      fakeOs.release = undefined
      for (const [name, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  }

  /** Run with the platform stubbed to a plain (non-WSL) Linux and a fixed home. */
  async function asLinux<T>(
    options: {
      home: string
      env?: Record<string, string>
    },
    run: () => Promise<T>,
  ): Promise<T> {
    const savedPlatform = process.platform
    const managed = ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'WSL_DISTRO_NAME', 'WSL_INTEROP']
    const savedEnv = Object.fromEntries(managed.map((name) => [name, process.env[name]]))
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    fakeOs.home = options.home
    fakeOs.release = '6.12.0-generic'
    for (const name of managed) delete process.env[name]
    Object.assign(process.env, options.env)
    try {
      return await run()
    } finally {
      Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true })
      fakeOs.home = undefined
      fakeOs.release = undefined
      for (const [name, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  }

  it('probes the matching mounted Windows profile before the Linux paths', async () => {
    await asWsl({ home: '/home/alice' }, async () => {
      expect(defaultDesktopAuthCandidates()).toEqual([
        join('/mnt/c/Users/alice/.workbuddy/auth/workbuddy-desktop.info'),
        join('/mnt/c/Users/alice/AppData/Local', AUTH_TAIL),
        join('/mnt/c/Users/alice/AppData/Roaming', AUTH_TAIL),
        join('/home/alice/.workbuddy/auth/workbuddy-desktop.info'),
        join('/home/alice/.config', AUTH_TAIL),
        join('/home/alice/.local/share', AUTH_TAIL),
      ])
    })
  })

  it('probes both XDG bases on native Linux, config home before data home', async () => {
    await asLinux({ home: '/home/alice' }, async () => {
      expect(defaultDesktopAuthCandidates()).toEqual([
        join('/home/alice/.workbuddy/auth/workbuddy-desktop.info'),
        join('/home/alice/.config', AUTH_TAIL),
        join('/home/alice/.local/share', AUTH_TAIL),
      ])
    })
  })

  it('honors non-empty absolute XDG overrides and falls back on invalid values', async () => {
    await asLinux(
      {
        home: '/home/alice',
        env: { XDG_CONFIG_HOME: '/custom/config', XDG_DATA_HOME: '/custom/data' },
      },
      async () => {
        expect(defaultDesktopAuthCandidates()).toEqual([
          join('/home/alice/.workbuddy/auth/workbuddy-desktop.info'),
          join('/custom/config', AUTH_TAIL),
          join('/custom/data', AUTH_TAIL),
        ])
      },
    )
    // A relative override is not a path the XDG spec allows, so it must not
    // be joined onto: both bases fall back to their defaults.
    await asLinux(
      {
        home: '/home/alice',
        env: { XDG_CONFIG_HOME: 'relative/config', XDG_DATA_HOME: '  ' },
      },
      async () => {
        expect(defaultDesktopAuthCandidates()).toEqual([
          join('/home/alice/.workbuddy/auth/workbuddy-desktop.info'),
          join('/home/alice/.config', AUTH_TAIL),
          join('/home/alice/.local/share', AUTH_TAIL),
        ])
      },
    )
  })

  it('uses the home-scoped path and legacy basename for the AI variant, and honors the env override', async () => {
    await asLinux({ home: '/home/alice' }, async () => {
      const aiTail = join(
        'CodeBuddyExtension',
        'Data',
        'Public',
        'auth',
        'workbuddy-desktop-ai.info',
      )
      expect(desktopAuthCandidatesFor(AI_VARIANT)).toEqual([
        join('/home/alice/.workbuddy-ai/auth/workbuddy-desktop-ai.info'),
        join('/home/alice/.config', aiTail),
        join('/home/alice/.local/share', aiTail),
      ])
      // The explicit env override outranks every default candidate.
      vi.stubEnv(AI_VARIANT.env, '/explicit/ai-credential.info')
      const store = new WorkBuddyCredentialStore({
        variant: AI_VARIANT,
        ownPath: '/tmp/own.json',
        refresh: async (credential) => ({ accessToken: credential.accessToken }),
      })
      expect(store.desktopAuthPath()).toBe('/explicit/ai-credential.info')
    })
  })

  it.skipIf(process.platform === 'win32')(
    'skips an empty config-home file and resolves to the data-home credential',
    async () => {
      // The probe treats an empty file as absent and moves on; the resolved-path
      // diagnostic must agree, or doctor would name the empty config-home file
      // while authentication actually uses the data-home candidate.
      const root = await mkdtemp(join(tmpdir(), 'wb-xdg-empty-'))
      CLEANUP.push(() => rm(root, { recursive: true, force: true }))
      const configHome = join(root, 'config')
      const dataHome = join(root, 'data')
      const configAuth = join(configHome, 'CodeBuddyExtension', 'Data', 'Public', 'auth')
      const dataAuth = join(dataHome, 'CodeBuddyExtension', 'Data', 'Public', 'auth')
      await mkdir(configAuth, { recursive: true })
      await mkdir(dataAuth, { recursive: true })
      await writeFile(join(configAuth, 'workbuddy-desktop.info'), '   \n')
      await writeFile(join(dataAuth, 'workbuddy-desktop.info'), nestedDoc(Date.now() + 3600_000))
      await asLinux(
        { home: '/home/alice', env: { XDG_CONFIG_HOME: configHome, XDG_DATA_HOME: dataHome } },
        async () => {
          const store = new WorkBuddyCredentialStore({
            variant: CN_VARIANT,
            ownPath: join(root, 'own.json'),
            refresh: async (credential) => ({ accessToken: credential.accessToken }),
          })
          await expect(store.resolvedDesktopAuthPath()).resolves.toBe(
            join(dataAuth, 'workbuddy-desktop.info'),
          )
          // And the probe really does authenticate from the data-home file.
          await expect(store.current()).resolves.toMatchObject({
            accessToken: 'at',
            source: 'desktop',
          })
        },
      )
    },
  )

  it.skipIf(process.platform === 'win32')(
    'resolves the actually-hit path when only the data home carries the file',
    async () => {
      // Issue #43 diagnostics: the first *candidate* is the config home, but
      // when only the data-home copy exists, resolvedDesktopAuthPath() must
      // name it — for both variants.
      const root = await mkdtemp(join(tmpdir(), 'wb-xdg-resolved-'))
      CLEANUP.push(() => rm(root, { recursive: true, force: true }))
      const configHome = join(root, 'config')
      const dataHome = join(root, 'data')
      const dataAuth = join(dataHome, 'CodeBuddyExtension', 'Data', 'Public', 'auth')
      await mkdir(dataAuth, { recursive: true })
      await writeFile(join(dataAuth, 'workbuddy-desktop.info'), nestedDoc(Date.now() + 3600_000))
      await writeFile(join(dataAuth, 'workbuddy-desktop-ai.info'), nestedDoc(Date.now() + 3600_000))
      await asLinux(
        { home: '/home/alice', env: { XDG_CONFIG_HOME: configHome, XDG_DATA_HOME: dataHome } },
        async () => {
          for (const variant of [CN_VARIANT, AI_VARIANT]) {
            const store = new WorkBuddyCredentialStore({
              variant,
              ownPath: join(root, `${variant.id}-own.json`),
              refresh: async (credential) => ({ accessToken: credential.accessToken }),
            })
            await expect(store.resolvedDesktopAuthPath()).resolves.toBe(
              join(dataAuth, variant.desktopFilename),
            )
          }
        },
      )
    },
  )

  it.skipIf(process.platform === 'win32')(
    'uses translated WSL environment paths when the Windows user differs',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'wb-wsl-'))
      CLEANUP.push(() => rm(root, { recursive: true, force: true }))
      const windowsProfile = join(root, 'Users', 'windows-alice')
      const local = join(windowsProfile, 'AppData', 'Local', AUTH_TAIL)
      await mkdir(join(local, '..'), { recursive: true })
      await writeFile(local, nestedDoc(Date.now() + 3600_000))

      await asWsl({ home: '/home/linux-alice', env: { USERPROFILE: windowsProfile } }, async () => {
        const store = new WorkBuddyCredentialStore({
          ownPath: join(root, 'own.json'),
          refresh: async (credential) => ({ accessToken: credential.accessToken }),
        })
        // 5.13 probes the home-scoped directory first on every platform — in WSL that
        // is the Windows profile's `~/.workbuddy/auth` — so the first candidate is
        // that path; the legacy file that actually holds the credential stays a later
        // candidate and is what the resolved-path diagnostic must name.
        expect(store.desktopAuthPath()).toBe(
          join(windowsProfile, '.workbuddy', 'auth', 'workbuddy-desktop.info'),
        )
        await expect(store.resolvedDesktopAuthPath()).resolves.toBe(local)
        await expect(store.resolve()).resolves.toMatchObject({
          accessToken: 'at',
          source: 'desktop',
        })
      })
    },
  )

  it('converts Windows-form AppData environment paths to WSL mount paths', async () => {
    await asWsl(
      {
        home: '/home/alice',
        env: {
          LOCALAPPDATA: String.raw`D:\Users\alice\AppData\Local`,
          APPDATA: String.raw`D:\Users\alice\AppData\Roaming`,
        },
      },
      async () => {
        expect(defaultDesktopAuthCandidates().slice(0, 3)).toEqual([
          join('/mnt/c/Users/alice/.workbuddy/auth/workbuddy-desktop.info'),
          join('/mnt/d/Users/alice/AppData/Local', AUTH_TAIL),
          join('/mnt/d/Users/alice/AppData/Roaming', AUTH_TAIL),
        ])
      },
    )
  })
})

describe('desktop sign-in is read-only (issue #59)', () => {
  it('does not share one refresh between two different credentials', async () => {
    // One store, two different plugin-issued sessions (an account switch while
    // a refresh is in flight): the second credential must start its own
    // refresh rather than join the first one's promise.
    const dir = await mkdtemp(join(tmpdir(), 'wb-store-'))
    CLEANUP.push(() => rm(dir, { recursive: true, force: true }))
    const own = join(dir, 'own.json')
    const seed = (uid: string, token: string): Promise<void> =>
      writeFile(
        own,
        JSON.stringify({
          version: 1,
          credential: {
            accessToken: token,
            refreshToken: `rt-${uid}`,
            expiresAtMs: Date.now() - 1000,
            domain: 'www.codebuddy.cn',
            uid,
            source: 'dsh',
          },
        }),
      )
    await seed('uid-a', 'old-a')
    let refreshes = 0
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let firstRefreshStarted!: () => void
    const started = new Promise<void>((resolve) => {
      firstRefreshStarted = resolve
    })
    const store = new WorkBuddyCredentialStore({
      desktopPath: join(dir, 'missing.info'),
      ownPath: own,
      refresh: async (c) => {
        refreshes += 1
        if (c.uid === 'uid-a') {
          // Signal only after A's credential has been read and its refresh is
          // actually in flight — the switch below must not race the first read.
          firstRefreshStarted()
          await firstGate
          return { accessToken: 'fresh-a', refreshToken: 'rt-new-a', expiresInSec: 3600 }
        }
        return { accessToken: 'fresh-b', refreshToken: 'rt-new-b', expiresInSec: 3600 }
      },
    })
    const a = store.resolve()
    // Wait until A's refresh call has started, then switch accounts.
    await started
    await seed('uid-b', 'old-b')
    const b = store.resolve()
    releaseFirst()
    await expect(a).resolves.toMatchObject({ accessToken: 'fresh-a', uid: 'uid-a' })
    await expect(b).resolves.toMatchObject({ accessToken: 'fresh-b', uid: 'uid-b' })
    expect(refreshes).toBe(2)
  })

  it('returns the refreshed credential even when saving the own copy fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-store-'))
    CLEANUP.push(() => rm(dir, { recursive: true, force: true }))
    const own = join(dir, 'own.json')
    const desktop = join(dir, 'workbuddy-desktop.info')
    // A plugin-issued session that is already due for refresh.
    await writeFile(
      own,
      JSON.stringify({
        version: 1,
        credential: {
          accessToken: 'old',
          refreshToken: 'rt-old',
          expiresAtMs: Date.now() - 1000,
          domain: 'www.codebuddy.cn',
          uid: 'uid-9',
          source: 'dsh',
        },
      }),
    )
    let refreshes = 0
    const store = new WorkBuddyCredentialStore({
      desktopPath: desktop,
      ownPath: own,
      refresh: async () => {
        refreshes += 1
        // Deterministic: replace the own file with a directory while the
        // refresh is in flight, so the subsequent save cannot land.
        await rm(own, { force: true })
        await mkdir(own, { recursive: true })
        return { accessToken: 'fresh', refreshToken: 'rt-new', expiresInSec: 3600 }
      },
    })
    await expect(store.resolve()).resolves.toMatchObject({ accessToken: 'fresh' })
    expect(refreshes).toBe(1)
  })

  it('keeps a still-valid desktop token when the re-read throws mid-rewrite', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-store-'))
    CLEANUP.push(() => rm(dir, { recursive: true, force: true }))
    const desktop = join(dir, 'workbuddy-desktop.info')
    const torn = join(dir, 'torn.info')
    await writeFile(desktop, nestedDoc(Date.now() + 60_000))
    await writeFile(torn, '{ torn mid-rewrite')
    // current() reads the good file; the refreshNow re-read (the second
    // provider call) lands on the torn file and must not fail a valid token.
    let calls = 0
    const store = new WorkBuddyCredentialStore({
      desktopPathProvider: () => {
        calls += 1
        return calls <= 1 ? desktop : torn
      },
      ownPath: join(dir, 'own.json'),
      refreshMarginMs: 5 * 60_000,
      refresh: async () => {
        throw new Error('should not refresh a desktop credential')
      },
    })
    await expect(store.resolve()).resolves.toMatchObject({ accessToken: 'at', source: 'desktop' })
  })

  it('does not resurrect the own copy when the user logs out while a refresh is in flight', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-store-'))
    CLEANUP.push(() => rm(dir, { recursive: true, force: true }))
    const own = join(dir, 'own.json')
    const desktop = join(dir, 'workbuddy-desktop.info')
    await writeFile(
      own,
      JSON.stringify({
        version: 1,
        credential: {
          accessToken: 'old',
          refreshToken: 'rt-old',
          expiresAtMs: Date.now() - 1000,
          domain: 'www.codebuddy.cn',
          uid: 'uid-9',
          source: 'dsh',
        },
      }),
    )
    const store = new WorkBuddyCredentialStore({
      desktopPath: desktop,
      ownPath: own,
      refresh: async () => {
        // The user logs out while the refresh is in flight.
        await store.logout()
        return { accessToken: 'fresh', refreshToken: 'rt-new', expiresInSec: 3600 }
      },
    })
    await expect(store.resolve()).resolves.toMatchObject({ accessToken: 'fresh' })
    // The resolved credential is returned in memory, but the logged-out file
    // must not come back.
    await expect(readFile(own, 'utf8')).rejects.toThrow()
  })

  it('never redeems a desktop refresh token when the desktop sign-in is due', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-store-'))
    CLEANUP.push(() => rm(dir, { recursive: true, force: true }))
    const desktop = join(dir, 'workbuddy-desktop.info')
    await writeFile(desktop, nestedDoc(Date.now() + 60_000))
    let refreshes = 0
    const store = new WorkBuddyCredentialStore({
      desktopPath: desktop,
      ownPath: join(dir, 'own.json'),
      refreshMarginMs: 5 * 60_000,
      refresh: async () => {
        refreshes += 1
        return { accessToken: 'should-not-be-used' }
      },
    })
    // Inside the margin but not yet expired: keep using the desktop token, no
    // refresh call — the desktop app owns that refresh token.
    await expect(store.resolve()).resolves.toMatchObject({ accessToken: 'at', source: 'desktop' })
    expect(refreshes).toBe(0)
  })

  it('reads the newer token the desktop app wrote instead of refreshing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-store-'))
    CLEANUP.push(() => rm(dir, { recursive: true, force: true }))
    const desktop = join(dir, 'workbuddy-desktop.info')
    await writeFile(desktop, nestedDoc(Date.now() + 60_000))
    let refreshes = 0
    const store = new WorkBuddyCredentialStore({
      desktopPath: desktop,
      ownPath: join(dir, 'own.json'),
      refreshMarginMs: 5 * 60_000,
      refresh: async () => {
        refreshes += 1
        return { accessToken: 'should-not-be-used' }
      },
    })
    // First resolve is inside the margin: no refresh call, old token returned.
    await expect(store.resolve()).resolves.toMatchObject({ accessToken: 'at' })
    // The desktop app refreshes and writes a newer token while we wait.
    await writeFile(
      desktop,
      JSON.stringify({
        auth: { accessToken: 'newer', refreshToken: 'rt-new', expiresAt: Date.now() + 3600_000 },
        account: { uid: 'uid-1', enterpriseId: 'ent-1' },
      }),
    )
    await expect(store.resolve()).resolves.toMatchObject({
      accessToken: 'newer',
      source: 'desktop',
    })
    expect(refreshes).toBe(0)
  })

  it('still refreshes a plugin-issued session (source dsh) and saves its own copy', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-store-'))
    CLEANUP.push(() => rm(dir, { recursive: true, force: true }))
    const own = join(dir, 'own.json')
    await writeFile(
      own,
      JSON.stringify({
        version: 1,
        credential: {
          accessToken: 'old',
          refreshToken: 'rt-old',
          expiresAtMs: Date.now() - 1000,
          domain: 'www.codebuddy.cn',
          uid: 'uid-9',
          source: 'dsh',
        },
      }),
    )
    let refreshes = 0
    const store = new WorkBuddyCredentialStore({
      desktopPath: join(dir, 'missing.info'),
      ownPath: own,
      refresh: async () => {
        refreshes += 1
        return { accessToken: 'fresh', refreshToken: 'rt-new', expiresInSec: 3600 }
      },
    })
    await expect(store.resolve()).resolves.toMatchObject({ accessToken: 'fresh', source: 'dsh' })
    expect(refreshes).toBe(1)
    const saved = JSON.parse(await readFile(own, 'utf8')) as {
      version: number
      credential: { accessToken: string; refreshToken: string }
    }
    expect(saved.version).toBe(1)
    expect(saved.credential.accessToken).toBe('fresh')
    expect(saved.credential.refreshToken).toBe('rt-new')
  })

  it('recovers once the desktop app writes a fresh sign-in after expiry', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-store-'))
    CLEANUP.push(() => rm(dir, { recursive: true, force: true }))
    const desktop = join(dir, 'workbuddy-desktop.info')
    await writeFile(desktop, nestedDoc(Date.now() - 1000))
    let refreshes = 0
    const store = new WorkBuddyCredentialStore({
      desktopPath: desktop,
      ownPath: join(dir, 'own.json'),
      refresh: async () => {
        refreshes += 1
        return { accessToken: 'should-not-be-used' }
      },
    })
    await expect(store.resolve()).rejects.toThrow(/desktop sign-in has expired/)
    // The user re-signs in in the desktop app while DSH is still running.
    await writeFile(desktop, nestedDoc(Date.now() + 3600_000))
    await expect(store.resolve()).resolves.toMatchObject({ accessToken: 'at', source: 'desktop' })
    expect(refreshes).toBe(0)
  })
})
