/**
 * CN desktop device identity (WorkBuddy 5.13.x on Windows): installed-app
 * discovery, the Turing SDK device-token gate, and the official request
 * headers on every CN request path.
 *
 * All machine access is behind injectable seams (`resolveDesktop` on the
 * client's identity resolver, `resolveDesktop`/`registryRoots` on discovery,
 * `setCnDeviceTokenSourceForTests` for the token source) so these cases never
 * spawn the SDK, read the real registry, or depend on an installed WorkBuddy.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkBuddyCredential } from '../src/credential/store.ts'
import { WorkBuddyUpstreamClient } from '../src/protocol/client.ts'
import {
  cnClientIdentityHeaders,
  cnChatIdentityHeaders,
  cnRefreshIdentityHeaders,
  cnServiceHeaders,
  cnStainlessHeaders,
  cnTraceHeaders,
  hexId32,
  uuidV4,
} from '../src/protocol/cn-official-headers.ts'
import {
  cnDeviceTokenBypass,
  cnDeviceTokenSnapshot,
  cnInstallRoots,
  discoverCnStagedInstall,
  getCnDeviceToken,
  peekCnDeviceToken,
  resetCnDeviceDiscoveryForTests,
  resolveCnDesktopIdentity,
  setCnDeviceTokenSourceForTests,
  setCnWorkerExecForTests,
  warmUpCnDeviceToken,
  type CnDesktopIdentity,
} from '../src/protocol/cn-device-identity.ts'
import { fallbackChatIdentity, resolveChatIdentity } from '../src/protocol/client-identity.ts'

const CN: WorkBuddyCredential = {
  accessToken: 'at',
  refreshToken: 'rt',
  expiresAtMs: 0,
  domain: 'www.codebuddy.cn',
  uid: 'uid-1',
  source: 'desktop',
}
const GLOBAL: WorkBuddyCredential = { ...CN, domain: 'www.workbuddy.ai' }

const DESKTOP: CnDesktopIdentity = {
  clientVersion: '5.13.2',
  cliVersion: '2.185.0',
  product: 'WorkBuddy',
  platform: 'windows',
}

/** A CN client whose identity resolver reports an installed 5.13.x desktop. */
function desktopClient(): WorkBuddyUpstreamClient {
  return new WorkBuddyUpstreamClient({
    resolveChatIdentity: async (region) =>
      region === 'cn'
        ? {
            clientVersion: DESKTOP.clientVersion,
            ...(DESKTOP.cliVersion === undefined ? {} : { cliVersion: DESKTOP.cliVersion }),
            desktop: DESKTOP,
          }
        : { clientVersion: '5.5.2', cliVersion: '2.137.1' },
  })
}

function legacyClient(): WorkBuddyUpstreamClient {
  return new WorkBuddyUpstreamClient({
    resolveChatIdentity: async () => ({ clientVersion: '5.5.6', cliVersion: '2.137.1' }),
  })
}

function fakeResponse(body: string, ok = true, status = 200): Response {
  return { ok, status, text: () => Promise.resolve(body) } as unknown as Response
}

function captureFetch(body = '{}', ok = true, status = 200) {
  const fetchMock = vi.fn(async () => fakeResponse(body, ok, status))
  vi.stubGlobal('fetch', fetchMock)
  return {
    fetchMock,
    last: () => {
      expect(fetchMock).toHaveBeenCalled()
      const calls = fetchMock.mock.calls
      return calls[calls.length - 1] as unknown as [string, RequestInit]
    },
  }
}

async function tempDir(prefix: string): Promise<string> {
  return await mkdtemp(join(tmpdir(), prefix))
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  setCnDeviceTokenSourceForTests(undefined)
  setCnWorkerExecForTests(undefined)
  resetCnDeviceDiscoveryForTests()
})

describe('cnInstallRoots', () => {
  it('uses the explicit root override exclusively when set', () => {
    expect(
      cnInstallRoots({
        WORKBUDDY_APP_ROOT: ' D:\\Custom\\WorkBuddy ',
        ProgramFiles: 'C:\\Program Files',
        LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local',
      }),
    ).toEqual(['D:\\Custom\\WorkBuddy'])
  })

  it('falls back to the standard installer targets when no override is set', () => {
    const roots = cnInstallRoots({
      ProgramFiles: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local',
    })
    expect(roots).toEqual([
      join('C:\\Program Files', 'WorkBuddy'),
      join('C:\\Program Files (x86)', 'WorkBuddy'),
      join('C:\\Users\\x\\AppData\\Local', 'Programs', 'WorkBuddy'),
    ])
    expect(cnInstallRoots({})).toEqual([])
  })
})

describe('discoverCnStagedInstall', () => {
  /** Build `<root>\versions\<v>\{WorkBuddy-app.exe,resources\app.asar.unpacked\{native\turing-sdk\index.cjs,cli\*.json}}`. */
  async function fixture(
    root: string,
    version: string,
    options: {
      sdk?: boolean
      exe?: boolean | 'dir' | string
      product?: unknown
      pkg?: unknown
    } = {},
  ): Promise<string> {
    const dir = join(root, 'versions', version)
    const unpacked = join(dir, 'resources', 'app.asar.unpacked')
    await mkdir(join(unpacked, 'cli'), { recursive: true })
    await mkdir(join(unpacked, 'native', 'turing-sdk'), { recursive: true })
    if (options.exe === 'dir') {
      await mkdir(join(dir, 'WorkBuddy-app.exe'), { recursive: true })
    } else if (options.exe !== false) {
      const exeName = typeof options.exe === 'string' ? options.exe : 'WorkBuddy-app.exe'
      await writeFile(join(dir, exeName), '', 'utf8')
    }
    if (options.sdk !== false) {
      await writeFile(
        join(unpacked, 'native', 'turing-sdk', 'index.cjs'),
        'module.exports = {}',
        'utf8',
      )
    }
    await writeFile(
      join(unpacked, 'cli', 'product.json'),
      JSON.stringify(
        options.product ?? {
          productName: 'WorkBuddy',
          applicationName: 'WorkBuddy',
          config: { turingSdk: { channelId: 109144 } },
        },
      ),
      'utf8',
    )
    await writeFile(
      join(unpacked, 'cli', 'package.json'),
      JSON.stringify(options.pkg ?? { version: '2.185.0' }),
      'utf8',
    )
    return dir
  }

  it('picks the newest complete staged install over incomplete higher versions', async () => {
    const root = await tempDir('wb-cn-install-')
    try {
      await fixture(root, '5.13.1')
      await fixture(root, '5.13.2')
      // Higher versions missing the SDK, missing WorkBuddy-app.exe, having a
      // directory named WorkBuddy-app.exe, carrying only WorkBuddy.exe, or
      // missing turingSdk.channelId must not shadow a complete 5.13.2 install.
      await fixture(root, '5.14.0', { sdk: false })
      await fixture(root, '5.14.1', { exe: false })
      await fixture(root, '5.14.2', { exe: 'dir' })
      await fixture(root, '5.14.3', { exe: 'WorkBuddy.exe' })
      await fixture(root, '5.14.4', { product: { productName: 'WorkBuddy' } })
      await mkdir(join(root, 'versions', '.5.15.0.stub'), { recursive: true })
      const found = discoverCnStagedInstall([root])
      expect(found?.version).toBe('5.13.2')
      expect(found?.dir).toBe(join(root, 'versions', '5.13.2'))
      expect(found?.runtimeExe).toBe(join(root, 'versions', '5.13.2', 'WorkBuddy-app.exe'))
      expect(found?.sdkDir).toBe(
        join(root, 'versions', '5.13.2', 'resources', 'app.asar.unpacked', 'native', 'turing-sdk'),
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('still reports a staged install without WorkBuddy-app.exe so callers fail closed instead of falling back to legacy', async () => {
    const root = await tempDir('wb-cn-install-missing-exe-')
    try {
      await fixture(root, '5.13.2', { exe: false })
      const found = discoverCnStagedInstall([root])
      expect(found?.version).toBe('5.13.2')
      expect(found?.runtimeExe).toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('returns undefined when no root has a usable SDK', async () => {
    const root = await tempDir('wb-cn-install-empty-')
    try {
      await fixture(root, '5.13.2', { sdk: false })
      expect(discoverCnStagedInstall([root, join(root, 'missing')])).toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('resolves the desktop identity through an injected fixture root', async () => {
    const root = await tempDir('wb-cn-identity-')
    try {
      await fixture(root, '5.13.2')
      resetCnDeviceDiscoveryForTests()
      const identity = await resolveCnDesktopIdentity({
        platform: 'win32',
        env: { WORKBUDDY_APP_ROOT: root },
      })
      expect(identity).toEqual({
        clientVersion: '5.13.2',
        cliVersion: '2.185.0',
        product: 'WorkBuddy',
        platform: 'windows',
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('falls back to registry-discovered roots when no override is set', async () => {
    const registryRoot = await tempDir('wb-cn-registry-')
    try {
      await fixture(registryRoot, '5.13.2')
      resetCnDeviceDiscoveryForTests()
      const identity = await resolveCnDesktopIdentity({
        platform: 'win32',
        env: { ProgramFiles: join(registryRoot, 'nope') },
        registryRoots: async () => [registryRoot],
      })
      expect(identity?.clientVersion).toBe('5.13.2')
      expect(identity?.cliVersion).toBe('2.185.0')
    } finally {
      await rm(registryRoot, { recursive: true, force: true })
    }
  })

  it('never reads the machine on non-Windows platforms', async () => {
    let called = false
    const identity = await resolveCnDesktopIdentity({
      platform: 'darwin',
      env: { WORKBUDDY_APP_ROOT: 'whatever' },
      registryRoots: async () => {
        called = true
        return []
      },
    })
    expect(identity).toBeUndefined()
    expect(called).toBe(false)
  })
})

describe('resolveChatIdentity with a Windows desktop', () => {
  it('reports the desktop identity and its CLI version, and caches the version only', async () => {
    const dir = await tempDir('wb-cn-desk-')
    try {
      const saved = join(dir, 'cn.json')
      const identity = await resolveChatIdentity('cn', {
        resolveDesktop: async () => DESKTOP,
        cnSavedPath: saved,
      })
      expect(identity).toEqual({
        clientVersion: '5.13.2',
        cliVersion: '2.185.0',
        desktop: DESKTOP,
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps the legacy identity shape when no desktop is installed', async () => {
    const dir = await tempDir('wb-cn-legacy-')
    try {
      const identity = await resolveChatIdentity('cn', {
        resolveDesktop: async () => undefined,
        installedCn: async () => ({ version: '5.5.6', bundle: join(dir, 'WorkBuddy.app') }),
        cliVersion: async () => '2.137.1',
        cnSavedPath: join(dir, 'cn.json'),
      })
      expect(identity).toEqual({ clientVersion: '5.5.6', cliVersion: '2.137.1' })
      expect('desktop' in identity).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('official header helpers', () => {
  it('carries the X-Client triplet with the documented platform spelling', () => {
    expect(cnClientIdentityHeaders(DESKTOP)).toEqual({
      'X-Client-Version': '5.13.2',
      'X-Client-Platform': 'windows',
      'X-Client-Product': 'WorkBuddy',
    })
  })

  it('carries the eight X-Stainless-* headers', () => {
    const headers = cnStainlessHeaders()
    expect(Object.keys(headers)).toHaveLength(8)
    expect(headers['X-Stainless-Package-Version']).toBe('7.39.0')
    expect(headers['X-Stainless-Runtime-Version']).toBe('v22.21.1')
  })

  it('mints the OTel/b3 trace family with matching ids', () => {
    const h = cnTraceHeaders()
    expect(h['X-Trace-ID']).toMatch(/^[0-9a-f]{32}$/)
    expect(h['traceparent']).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
    expect(h['b3']).toMatch(/^[0-9a-f]{32}-[0-9a-f]{16}-1-[0-9a-f]{16}$/)
    expect(h['X-B3-TraceId']).toBe(h['X-Trace-ID'])
    expect(h['X-B3-SpanId']).toBe(String(h['traceparent']).split('-')[2])
    expect(h['X-B3-ParentSpanId']).toBe(String(h['b3']).split('-')[3])
    expect(h['X-B3-Sampled']).toBe('1')
  })

  it('mints v4 UUIDs and 32-hex dashless ids of the v7-shaped sort', () => {
    expect(uuidV4()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    const id = hexId32()
    expect(id).toMatch(/^[0-9a-f]{32}$/)
    expect(id[12]).toBe('7')
    expect(id[16]).toMatch(/[89ab]/)
  })

  it('uses one conversation id for the chat identity group and loses nothing', () => {
    const h = cnChatIdentityHeaders(DESKTOP, '11111111-2222-4333-8444-555555555555')
    expect(h['X-Conversation-ID']).toBe('11111111-2222-4333-8444-555555555555')
    expect(h['X-Root-Request-ID']).toBe('11111111-2222-4333-8444-555555555555')
    expect(h['X-Conversation-Message-ID']).toBe(h['X-Request-ID'])
    expect(h['X-Conversation-Request-ID']).toMatch(/^[0-9a-f]{32}$/)
    expect(h['X-Conversation-Request-ID']).not.toBe(h['X-Request-ID'])
    expect(h['X-Agent-Intent']).toBe('craft')
    expect(h['X-Agent-Core']).toBe('agent-cli')
    expect(h['x-codebuddy-request']).toBe('1')
    expect(h['X-IDE-Version']).toBe('5.13.2')
    expect(h['X-Private-Data']).toBe('true')
    expect(h['X-Trace-ID']).toMatch(/^[0-9a-f]{32}$/)
  })

  it('mints a fresh conversation id when none is supplied', () => {
    const a = cnChatIdentityHeaders(DESKTOP)
    const b = cnChatIdentityHeaders(DESKTOP)
    expect(a['X-Conversation-ID']).toMatch(/^[0-9a-f-]{36}$/)
    expect(a['X-Conversation-ID']).not.toBe(b['X-Conversation-ID'])
  })

  it('refresh identity carries the refresh-only group without X-Stainless-*', () => {
    const h = cnRefreshIdentityHeaders(DESKTOP)
    expect(h['X-CodeBuddy-Request']).toBe('1')
    expect(h['X-IDE-Type']).toBe('WorkBuddy')
    expect(h['Accept-Language']).toBe('zh-CN')
    expect(h['Accept']).toBe('application/json')
    expect(h['X-Request-ID']).toMatch(/^[0-9a-f]{32}$/)
    expect(h['X-Trace-ID']).toMatch(/^[0-9a-f]{32}$/)
    expect('X-Stainless-Retry-Count' in h).toBe(false)
    expect('X-Device-Token' in h).toBe(false)
  })

  it('service headers use the AuthService axios UA with no trace headers', () => {
    const h = cnServiceHeaders(DESKTOP)
    expect(h['User-Agent']).toBe('axios/1.16.1')
    expect(h['X-Client-Product']).toBe('WorkBuddy')
    expect(h['X-Request-ID']).toMatch(/^[0-9a-f]{32}$/)
    expect('X-Trace-ID' in h).toBe(false)
    expect('traceparent' in h).toBe(false)
    expect('X-B3-TraceId' in h).toBe(false)
  })
})

describe('CN chat/probe with a 5.13.x desktop', () => {
  it('fails closed with device_token and does not call fetch when no token can be produced', async () => {
    setCnDeviceTokenSourceForTests(async () => undefined)
    const wire = captureFetch()
    const outcomes: { status: number; message?: string }[] = []
    const client = new WorkBuddyUpstreamClient({
      resolveChatIdentity: async () => ({
        clientVersion: DESKTOP.clientVersion,
        ...(DESKTOP.cliVersion === undefined ? {} : { cliVersion: DESKTOP.cliVersion }),
        desktop: DESKTOP,
      }),
      onChatOutcome: (outcome) => outcomes.push(outcome),
    })
    const result = await client.chatStream(CN, JSON.stringify({ model: 'm', messages: [] }))
    expect(wire.fetchMock).not.toHaveBeenCalled()
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('device_token')
    expect(result.status).toBe(0)
    expect(result.message).toContain('not sent')
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]?.status).toBe(0)
  })

  it('reports device_token and does not call fetch when the token source throws', async () => {
    setCnDeviceTokenSourceForTests(async () => {
      throw new Error('load-failed')
    })
    const wire = captureFetch()
    const result = await desktopClient().chatStream(
      CN,
      JSON.stringify({ model: 'm', messages: [] }),
    )
    expect(wire.fetchMock).not.toHaveBeenCalled()
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('device_token')
    expect(result.message).toContain('load-failed')
  })

  it('sends the official CN header set plus X-Device-Token when the token resolves', async () => {
    const TOKEN = 'v3:' + 'A'.repeat(1170)
    setCnDeviceTokenSourceForTests(async () => TOKEN)
    const wire = captureFetch()
    const conversationId = '11111111-2222-4333-8444-555555555555'
    const result = await desktopClient().chatStream(
      CN,
      JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
      undefined,
      conversationId,
    )
    expect(result.ok).toBe(true)
    const [url, init] = wire.last()
    expect(url).toBe('https://copilot.tencent.com/v2/chat/completions')
    const headers = init.headers as Record<string, string>
    expect(headers['User-Agent']).toBe('WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0')
    expect(headers['X-Device-Token']).toBe(TOKEN)
    expect(headers['X-Client-Version']).toBe('5.13.2')
    expect(headers['X-Client-Platform']).toBe('windows')
    expect(headers['X-Client-Product']).toBe('WorkBuddy')
    expect(headers['X-Agent-Intent']).toBe('craft')
    expect(headers['X-Agent-Purpose']).toBe('conversation')
    expect(headers['X-Agent-Type']).toBe('main')
    expect(headers['X-Agent-Runtime']).toBe('local-agent')
    expect(headers['X-Agent-Core']).toBe('agent-cli')
    expect(headers['x-codebuddy-request']).toBe('1')
    expect(headers['X-IDE-Type']).toBe('WorkBuddy')
    expect(headers['X-IDE-Name']).toBe('WorkBuddy')
    expect(headers['X-IDE-Version']).toBe('5.13.2')
    expect(headers['X-Private-Data']).toBe('true')
    expect(headers['X-Conversation-ID']).toBe(conversationId)
    expect(headers['X-Root-Request-ID']).toBe(conversationId)
    expect(headers['X-Conversation-Request-ID']).toMatch(/^[0-9a-f]{32}$/)
    expect(headers['X-Conversation-Message-ID']).toBe(headers['X-Request-ID'])
    expect(headers['X-Request-ID']).toMatch(/^[0-9a-f]{32}$/)
    for (const name of [
      'X-Stainless-Retry-Count',
      'X-Stainless-Timeout',
      'X-Stainless-Lang',
      'X-Stainless-Package-Version',
      'X-Stainless-OS',
      'X-Stainless-Arch',
      'X-Stainless-Runtime',
      'X-Stainless-Runtime-Version',
    ]) {
      expect(headers[name]).toBeDefined()
    }
    expect(headers['traceparent']).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
    expect(headers['X-Trace-ID']).toMatch(/^[0-9a-f]{32}$/)
    expect(headers['Authorization']).toBe('Bearer at')
    expect(headers['X-Refresh-Token']).toBeUndefined()
    expect(headers['X-User-Id']).toBe('uid-1')
    expect(headers['X-Product']).toBe('SaaS')
  })

  it('uses a fresh random conversation id and keeps per-request ids fresh', async () => {
    setCnDeviceTokenSourceForTests(async () => 'tk')
    const first = captureFetch()
    await desktopClient().chatStream(CN, JSON.stringify({ model: 'm', messages: [] }))
    const h1 = (first.last()[1].headers ?? {}) as Record<string, string>
    const second = captureFetch()
    await desktopClient().chatStream(CN, JSON.stringify({ model: 'm', messages: [] }))
    const h2 = (second.last()[1].headers ?? {}) as Record<string, string>
    expect(h1['X-Conversation-ID']).toMatch(/^[0-9a-f-]{36}$/)
    expect(h1['X-Conversation-ID']).not.toBe(h2['X-Conversation-ID'])
    expect(h1['X-Request-ID']).not.toBe(h2['X-Request-ID'])
    expect(h1['X-Trace-ID']).not.toBe(h2['X-Trace-ID'])
  })

  it('leaves global requests without the CN desktop headers or device token', async () => {
    setCnDeviceTokenSourceForTests(async () => 'tk')
    const wire = captureFetch()
    await desktopClient().chatStream(GLOBAL, JSON.stringify({ model: 'm', messages: [] }))
    const headers = (wire.last()[1].headers ?? {}) as Record<string, string>
    expect(headers['User-Agent']).toBe('WorkBuddy/5.5.2 WorkBuddy AI/5.5.2 CLI/2.137.1')
    expect(headers['X-Device-Token']).toBeUndefined()
    expect(headers['X-Client-Version']).toBeUndefined()
    expect(headers['X-Stainless-Retry-Count']).toBeUndefined()
    expect(headers['X-Trace-ID']).toBeDefined()
    expect(headers['X-Conversation-ID']).toBeDefined()
  })

  it('probe shares the official headers and the device token', async () => {
    setCnDeviceTokenSourceForTests(async () => 'tk')
    const wire = captureFetch('{"code":11150,"msg":"no"}', false, 400)
    await desktopClient().probeEffort(CN, 'model-x', 'low', new AbortController().signal)
    const [, init] = wire.last()
    const headers = init.headers as Record<string, string>
    expect(headers['User-Agent']).toBe('WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0')
    expect(headers['X-Device-Token']).toBe('tk')
    expect(headers['X-Agent-Intent']).toBe('craft')
    expect(headers['X-Stainless-Package-Version']).toBe('7.39.0')
    expect(headers['traceparent']).toMatch(/^00-/)
    const body = JSON.parse(init.body as string) as {
      messages: { role: string }[]
      max_tokens: number
    }
    expect(body.messages[0]?.role).toBe('user')
    expect(body.max_tokens).toBe(1)
  })

  it('probe returns status 0 without calling fetch when the token is missing', async () => {
    setCnDeviceTokenSourceForTests(async () => undefined)
    const wire = captureFetch()
    const attempt = await desktopClient().probeEffort(
      CN,
      'model-x',
      'low',
      new AbortController().signal,
    )
    expect(wire.fetchMock).not.toHaveBeenCalled()
    expect(attempt.status).toBe(0)
    expect(attempt.streamed).toBe(false)
    expect(attempt.detail).toContain('X-Device-Token')
  })

  it('honours the diagnostics bypass WORKBUDDY_CN_DEVICE_TOKEN=off', async () => {
    vi.stubEnv('WORKBUDDY_CN_DEVICE_TOKEN', 'off')
    setCnDeviceTokenSourceForTests(async () => 'tk')
    expect(cnDeviceTokenBypass()).toBe(true)
    const wire = captureFetch()
    const result = await desktopClient().chatStream(
      CN,
      JSON.stringify({ model: 'm', messages: [] }),
    )
    expect(result.ok).toBe(true)
    const headers = (wire.last()[1].headers ?? {}) as Record<string, string>
    expect(headers['X-Device-Token']).toBeUndefined()
    // Identity headers still go out: only the token stage is bypassed.
    expect(headers['X-Client-Version']).toBe('5.13.2')
    expect(headers['X-Agent-Intent']).toBe('craft')
  })
})

describe('CN refresh with a 5.13.x desktop', () => {
  const REFRESH_OK = JSON.stringify({ code: 0, msg: 'ok', data: { accessToken: 'next' } })

  it('fails closed without calling fetch when the token is missing', async () => {
    setCnDeviceTokenSourceForTests(async () => undefined)
    const wire = captureFetch(REFRESH_OK)
    await expect(desktopClient().refreshToken(CN)).rejects.toThrow(/X-Device-Token/)
    expect(wire.fetchMock).not.toHaveBeenCalled()
  })

  it('sends the refresh identity group, trace family and device token', async () => {
    setCnDeviceTokenSourceForTests(async () => 'tk')
    const wire = captureFetch(REFRESH_OK)
    const outcome = await desktopClient().refreshToken(CN)
    expect(outcome.accessToken).toBe('next')
    const [url, init] = wire.last()
    expect(url).toBe('https://copilot.tencent.com/v2/plugin/auth/token/refresh')
    const headers = init.headers as Record<string, string>
    expect(headers['User-Agent']).toBe('WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0')
    expect(headers['X-Device-Token']).toBe('tk')
    expect(headers['X-Client-Version']).toBe('5.13.2')
    expect(headers['X-Client-Platform']).toBe('windows')
    expect(headers['X-Client-Product']).toBe('WorkBuddy')
    expect(headers['X-Refresh-Token']).toBe('rt')
    expect(headers['X-Auth-Refresh-Source']).toBe('workbuddy')
    expect(headers['X-CodeBuddy-Request']).toBe('1')
    expect(headers['X-IDE-Version']).toBe('5.13.2')
    expect(headers['Accept-Language']).toBe('zh-CN')
    expect(headers['Accept']).toBe('application/json')
    expect(headers['X-Request-ID']).toMatch(/^[0-9a-f]{32}$/)
    expect(headers['X-Trace-ID']).toMatch(/^[0-9a-f]{32}$/)
    expect('X-Stainless-Retry-Count' in headers).toBe(false)
  })
})

describe('CN catalog/billing with a 5.13.x desktop', () => {
  it('catalog sends the desktop UA + X-Client-* and includes the cached device token', async () => {
    setCnDeviceTokenSourceForTests(async () => 'tk')
    // Catalog carries the token only when it is already cached: warm it first.
    await getCnDeviceToken(100)
    const wire = captureFetch(
      JSON.stringify({
        code: 0,
        msg: 'ok',
        data: {
          models: [{ id: 'm', name: 'M', maxInputTokens: 100, maxOutputTokens: 10 }],
          agents: [{ name: 'cli', models: ['m'] }],
        },
      }),
    )
    await desktopClient().fetchModels(CN)
    const calls = wire.fetchMock.mock.calls as unknown as [string, RequestInit][]
    const config = calls.find(([url]) => url.endsWith('/v3/config'))
    expect(config).toBeDefined()
    const headers = (config?.[1].headers ?? {}) as Record<string, string>
    expect(headers['User-Agent']).toBe('WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0')
    expect(headers['X-Client-Version']).toBe('5.13.2')
    expect(headers['X-Client-Platform']).toBe('windows')
    expect(headers['X-Client-Product']).toBe('WorkBuddy')
    expect(headers['X-Device-Token']).toBe('tk')
  })

  it('catalog does not fail when the device token is unavailable', async () => {
    setCnDeviceTokenSourceForTests(async () => undefined)
    const wire = captureFetch(
      JSON.stringify({
        code: 0,
        msg: 'ok',
        data: {
          models: [{ id: 'm', name: 'M', maxInputTokens: 100, maxOutputTokens: 10 }],
          agents: [{ name: 'cli', models: ['m'] }],
        },
      }),
    )
    const models = await desktopClient().fetchModels(CN)
    expect(models).toHaveLength(1)
    const calls = wire.fetchMock.mock.calls as unknown as [string, RequestInit][]
    const headers = (calls[0]?.[1].headers ?? {}) as Record<string, string>
    expect('X-Device-Token' in headers).toBe(false)
    expect(headers['X-Client-Version']).toBe('5.13.2')
  })

  it('billing uses the axios UA with X-Client-* and no trace headers or X-Requested-With', async () => {
    setCnDeviceTokenSourceForTests(async () => 'tk')
    await getCnDeviceToken(100)
    const wire = captureFetch(
      JSON.stringify({ code: 0, msg: 'ok', data: { Response: { Data: { Accounts: [] } } } }),
    )
    await desktopClient().fetchCredits(CN)
    const [url, init] = wire.last()
    expect(url).toBe('https://www.codebuddy.cn/v2/billing/meter/get-user-resource')
    const headers = init.headers as Record<string, string>
    expect(headers['User-Agent']).toBe('axios/1.16.1')
    expect(headers['X-Client-Version']).toBe('5.13.2')
    expect(headers['X-Client-Platform']).toBe('windows')
    expect(headers['X-Client-Product']).toBe('WorkBuddy')
    expect(headers['X-Request-ID']).toMatch(/^[0-9a-f]{32}$/)
    expect(headers['X-Device-Token']).toBe('tk')
    expect(headers['Authorization']).toBe('Bearer at')
    expect(headers['X-User-Id']).toBe('uid-1')
    expect(headers['Origin']).toBeUndefined()
    expect(headers['X-Requested-With']).toBeUndefined()
    expect(headers['X-Trace-ID']).toBeUndefined()
    expect(headers['traceparent']).toBeUndefined()
    expect(headers['X-Stainless-Retry-Count']).toBeUndefined()
  })
})

describe('fetchTokenViaWorker', () => {
  async function buildStagedFixture(
    root: string,
    version: string,
    withRuntimeExe = true,
  ): Promise<{ versionDir: string; sdkDir: string; runtimeExe: string }> {
    const versionDir = join(root, 'versions', version)
    const unpacked = join(versionDir, 'resources', 'app.asar.unpacked')
    const sdkDir = join(unpacked, 'native', 'turing-sdk')
    const runtimeExe = join(versionDir, 'WorkBuddy-app.exe')
    await mkdir(join(unpacked, 'cli'), { recursive: true })
    await mkdir(sdkDir, { recursive: true })
    if (withRuntimeExe) await writeFile(runtimeExe, '', 'utf8')
    await writeFile(join(sdkDir, 'index.cjs'), 'module.exports = {}', 'utf8')
    await writeFile(
      join(unpacked, 'cli', 'product.json'),
      JSON.stringify({
        productName: 'WorkBuddy',
        applicationName: 'WorkBuddy',
        config: { turingSdk: { channelId: 109144 } },
      }),
      'utf8',
    )
    await writeFile(
      join(unpacked, 'cli', 'package.json'),
      JSON.stringify({ version: '2.185.0' }),
      'utf8',
    )
    return { versionDir, sdkDir, runtimeExe }
  }

  it('spawns the installed WorkBuddy-app.exe with ELECTRON_RUN_AS_NODE=1 instead of process.execPath', async () => {
    const root = await tempDir('wb-cn-worker-host-')
    try {
      const { sdkDir, runtimeExe } = await buildStagedFixture(root, '5.13.2', true)
      resetCnDeviceDiscoveryForTests()
      const identity = await resolveCnDesktopIdentity({
        platform: 'win32',
        env: { WORKBUDDY_APP_ROOT: root },
      })
      expect(identity).toEqual({
        clientVersion: '5.13.2',
        cliVersion: '2.185.0',
        product: 'WorkBuddy',
        platform: 'windows',
      })

      const execSpy = vi.fn(async () => JSON.stringify({ ok: true, token: 'v3:signed-host-token' }))
      setCnWorkerExecForTests(execSpy)

      const token = await getCnDeviceToken(500)
      expect(token).toBe('v3:signed-host-token')
      expect(execSpy).toHaveBeenCalledTimes(1)
      const [file, args, options] = execSpy.mock.calls[0] as unknown as [
        string,
        readonly string[],
        { env: NodeJS.ProcessEnv; windowsHide: boolean },
      ]
      expect(file).toBe(runtimeExe)
      expect(file).not.toBe(process.execPath)
      expect(args[0]).toMatch(/workbuddy-turing-worker\.cjs$/)
      expect(options.windowsHide).toBe(true)
      expect(options.env['ELECTRON_RUN_AS_NODE']).toBe('1')
      expect(options.env['WORKBUDDY_TURING_SDK_DIR']).toBe(sdkDir)
      expect(options.env['WORKBUDDY_TURING_CHANNEL_ID']).toBe('109144')
      expect(options.env['WORKBUDDY_TURING_PRODUCT_NAME']).toBe('WorkBuddy')
      expect(options.env['WORKBUDDY_TURING_PRODUCT_VERSION']).toBe('5.13.2')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('fails closed on chat, probe, and refresh (zero fetch calls) when WorkBuddy-app.exe is missing and recovers once restored', async () => {
    const root = await tempDir('wb-cn-missing-exe-gate-')
    try {
      const { runtimeExe } = await buildStagedFixture(root, '5.13.2', false)
      vi.stubEnv('WORKBUDDY_APP_ROOT', root)
      resetCnDeviceDiscoveryForTests()
      const execSpy = vi.fn(async () => JSON.stringify({ ok: true, token: 'v3:recovered-token' }))
      setCnWorkerExecForTests(execSpy)

      const wire = captureFetch()
      const client = new WorkBuddyUpstreamClient({
        resolveChatIdentity: (region) =>
          resolveChatIdentity(region, {
            resolveDesktop: () =>
              resolveCnDesktopIdentity({ platform: 'win32', env: { WORKBUDDY_APP_ROOT: root } }),
            cnSavedPath: join(root, 'cn.json'),
          }),
      })

      const chat = await client.chatStream(CN, JSON.stringify({ model: 'm', messages: [] }))
      expect(chat.ok).toBe(false)
      if (!chat.ok) {
        expect(chat.kind).toBe('device_token')
        expect(chat.status).toBe(0)
        expect(chat.message).toContain('WorkBuddy-app.exe')
      }

      const probe = await client.probeEffort(CN, 'm', 'low', new AbortController().signal)
      expect(probe.status).toBe(0)
      expect(probe.streamed).toBe(false)
      expect(probe.detail).toContain('WorkBuddy-app.exe')

      await expect(client.refreshToken(CN)).rejects.toThrow(/WorkBuddy-app\.exe/)
      expect(wire.fetchMock).not.toHaveBeenCalled()
      expect(execSpy).not.toHaveBeenCalled()

      // Restoring WorkBuddy-app.exe recovers automatically once the failure
      // backoff expires, without clearing the worker runner or restarting.
      await writeFile(runtimeExe, '', 'utf8')
      const restored = await resolveCnDesktopIdentity({
        platform: 'win32',
        env: { WORKBUDDY_APP_ROOT: root },
      })
      expect(restored?.clientVersion).toBe('5.13.2')
      // Still inside the 30 s backoff window: no worker call yet.
      expect(await getCnDeviceToken(500)).toBeUndefined()
      expect(execSpy).not.toHaveBeenCalled()
      const realNow = Date.now
      try {
        vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 31 * 1000)
        expect(await getCnDeviceToken(500)).toBe('v3:recovered-token')
        expect(execSpy).toHaveBeenCalledTimes(1)
      } finally {
        vi.restoreAllMocks()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reports worker failures cleanly across rejections, malformed payloads, empty tokens, and ok:false', async () => {
    const root = await tempDir('wb-cn-worker-fail-')
    try {
      await buildStagedFixture(root, '5.13.2', true)
      resetCnDeviceDiscoveryForTests()
      const identity = await resolveCnDesktopIdentity({
        platform: 'win32',
        env: { WORKBUDDY_APP_ROOT: root },
      })
      expect(identity).toBeDefined()

      setCnWorkerExecForTests(async () => {
        throw new Error('Turing SDK worker failed (2)')
      })
      expect(await getCnDeviceToken(200)).toBeUndefined()
      expect(cnDeviceTokenSnapshot().lastError).toContain('worker failed (2)')

      setCnWorkerExecForTests(async () => {
        throw new Error('Turing SDK worker failed (timeout)')
      })
      expect(await getCnDeviceToken(200)).toBeUndefined()
      expect(cnDeviceTokenSnapshot().lastError).toContain('timeout')

      setCnWorkerExecForTests(async () => 'not-json')
      expect(await getCnDeviceToken(200)).toBeUndefined()
      expect(cnDeviceTokenSnapshot().lastError).toContain('invalid JSON')

      for (const bad of ['null', '[]']) {
        setCnWorkerExecForTests(async () => bad)
        expect(await getCnDeviceToken(200)).toBeUndefined()
        expect(cnDeviceTokenSnapshot().lastError).toContain('unexpected payload')
      }

      setCnWorkerExecForTests(async () => JSON.stringify({ ok: true, token: '   ' }))
      expect(await getCnDeviceToken(200)).toBeUndefined()
      expect(cnDeviceTokenSnapshot().lastError).toContain('unavailable')

      setCnWorkerExecForTests(async () => JSON.stringify({ ok: false, reason: 'load-failed' }))
      expect(await getCnDeviceToken(200)).toBeUndefined()
      expect(cnDeviceTokenSnapshot().lastError).toContain('load-failed')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reports a failure without throwing when no installed desktop was discovered', async () => {
    // No installCache populated and no fixture root: the real discovery runs on
    // Windows, so point it at a temp root with no install to keep this hermetic.
    const root = await tempDir('wb-cn-noworker-')
    try {
      vi.stubEnv('WORKBUDDY_APP_ROOT', root)
      vi.stubEnv('ProgramFiles', root)
      vi.stubEnv('ProgramFiles(x86)', root)
      vi.stubEnv('LOCALAPPDATA', root)
      resetCnDeviceDiscoveryForTests()
      // Populate then clear so every platform reaches the worker lookup with no
      // installed desktop to load: the rejection is platform-independent.
      await resolveCnDesktopIdentity({ platform: 'win32' })
      resetCnDeviceDiscoveryForTests()
      await expect(getCnDeviceToken(200)).resolves.toBeUndefined()
      expect(cnDeviceTokenSnapshot().lastError).toBeTruthy()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('warm-up', () => {
  it('does not start the SDK when no Windows install exists', async () => {
    const root = await tempDir('wb-cn-warm-')
    try {
      vi.stubEnv('WORKBUDDY_APP_ROOT', root)
      resetCnDeviceDiscoveryForTests()
      // getCnDeviceToken would only be called after discovery succeeds; with an
      // empty root there is no installed desktop, so the bypass path stays idle.
      warmUpCnDeviceToken()
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(cnDeviceTokenSnapshot().available).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('legacy and global wire stay untouched without a desktop identity', () => {
  it('CN legacy chat keeps the CLI UA and adds no desktop headers or token', async () => {
    const wire = captureFetch()
    const result = await legacyClient().chatStream(CN, JSON.stringify({ model: 'm', messages: [] }))
    expect(result.ok).toBe(true)
    const headers = (wire.last()[1].headers ?? {}) as Record<string, string>
    expect(headers['User-Agent']).toBe('WorkBuddy/5.5.6 WorkBuddy/5.5.6 CLI/2.137.1')
    expect(headers['X-Client-Version']).toBeUndefined()
    expect(headers['X-Device-Token']).toBeUndefined()
    expect(headers['X-Agent-Intent']).toBeUndefined()
    expect(headers['traceparent']).toBeUndefined()
  })

  it('fallback CN identity carries no desktop marker', () => {
    expect(fallbackChatIdentity('cn')).toEqual({ clientVersion: '5.5.6' })
  })
})

describe('device token cache semantics', () => {
  it('resolves once and reuses the cached token', async () => {
    const source = vi.fn(async () => {
      return 'first-token'
    })
    setCnDeviceTokenSourceForTests(source)
    const a = await getCnDeviceToken(100)
    const b = await getCnDeviceToken(100)
    expect(a).toBe('first-token')
    expect(b).toBe('first-token')
    expect(source).toHaveBeenCalledTimes(1)
    expect(peekCnDeviceToken()).toBe('first-token')
    expect(cnDeviceTokenSnapshot()).toMatchObject({ available: true, refreshing: false })
  })

  it('single-flights concurrent lookups', async () => {
    let resolveSource: ((value: string) => void) | undefined
    const source = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveSource = resolve
        }),
    )
    setCnDeviceTokenSourceForTests(source)
    const pending = [getCnDeviceToken(1000), getCnDeviceToken(1000)]
    await vi.waitFor(() => {
      expect(resolveSource).toBeDefined()
    })
    resolveSource?.('once')
    await expect(Promise.all(pending)).resolves.toEqual(['once', 'once'])
    expect(source).toHaveBeenCalledTimes(1)
  })

  it('keeps the previous token when a refresh fails and never throws', async () => {
    let call = 0
    setCnDeviceTokenSourceForTests(async () => {
      call += 1
      if (call === 1) return 'old-token'
      throw new Error('refresh failed')
    })
    expect(await getCnDeviceToken(100)).toBe('old-token')
    // Fast-forward the clock past the soft TTL so the next call refreshes; the
    // cache must keep serving the previous token rather than dropping it.
    const realNow = Date.now
    try {
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 5 * 60 * 1000)
      expect(await getCnDeviceToken(100)).toBe('old-token')
      expect(cnDeviceTokenSnapshot()).toMatchObject({ available: true })
      expect(cnDeviceTokenSnapshot().lastError).toContain('refresh failed')
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('backs off after a failure instead of retrying the SDK on every call', async () => {
    let calls = 0
    setCnDeviceTokenSourceForTests(async () => {
      calls += 1
      throw new Error('sdk missing')
    })
    expect(await getCnDeviceToken(100)).toBeUndefined()
    expect(calls).toBe(1)
    // Inside the 30 s backoff window no new lookup is attempted.
    expect(await getCnDeviceToken(100)).toBeUndefined()
    expect(calls).toBe(1)
  })

  it('recovers when a later refresh succeeds after a failure', async () => {
    let call = 0
    setCnDeviceTokenSourceForTests(async () => {
      call += 1
      if (call === 1) throw new Error('first failed')
      return 'recovered-token'
    })
    expect(await getCnDeviceToken(100)).toBeUndefined()
    const realNow = Date.now
    try {
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 31 * 1000)
      expect(await getCnDeviceToken(100)).toBe('recovered-token')
      expect(cnDeviceTokenSnapshot()).toMatchObject({ available: true, lastError: null })
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('elects a new refresh after the soft TTL expires', async () => {
    let call = 0
    setCnDeviceTokenSourceForTests(async () => {
      call += 1
      return `token-${call}`
    })
    expect(await getCnDeviceToken(100)).toBe('token-1')
    const realNow = Date.now
    try {
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 5 * 60 * 1000)
      expect(await getCnDeviceToken(100)).toBe('token-2')
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('returns undefined without throwing when the source fails with no cached token', async () => {
    setCnDeviceTokenSourceForTests(async () => {
      throw new Error('sdk missing')
    })
    await expect(getCnDeviceToken(100)).resolves.toBeUndefined()
    const snapshot = cnDeviceTokenSnapshot()
    expect(snapshot.available).toBe(false)
    expect(snapshot.lastError).toContain('sdk missing')
  })

  it('reports a timeout as an error while returning the cached value', async () => {
    setCnDeviceTokenSourceForTests(async () => {
      await new Promise(() => {})
      return 'never'
    })
    await expect(getCnDeviceToken(20)).resolves.toBeUndefined()
    expect(cnDeviceTokenSnapshot().lastError).toContain('timed out')
  })

  it('bypass helper recognises only the off spelling (case-insensitive, trimmed)', () => {
    expect(cnDeviceTokenBypass({})).toBe(false)
    expect(cnDeviceTokenBypass({ WORKBUDDY_CN_DEVICE_TOKEN: 'on' })).toBe(false)
    expect(cnDeviceTokenBypass({ WORKBUDDY_CN_DEVICE_TOKEN: ' OFF ' })).toBe(true)
    expect(cnDeviceTokenBypass({ WORKBUDDY_CN_DEVICE_TOKEN: 'off' })).toBe(true)
  })

  it('warm-up is a harmless no-op when the bypass is set or the platform is not Windows', async () => {
    vi.stubEnv('WORKBUDDY_CN_DEVICE_TOKEN', 'off')
    const source = vi.fn(async () => 'tk')
    setCnDeviceTokenSourceForTests(source)
    warmUpCnDeviceToken()
    expect(source).not.toHaveBeenCalled()
  })
})
