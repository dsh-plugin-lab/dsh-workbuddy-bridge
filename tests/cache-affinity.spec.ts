import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyCatalog } from '../src/catalog/index.ts'
import type { WorkBuddyCredential, WorkBuddyCredentialStore } from '../src/credential/store.ts'
import { createWorkBuddyAdapter } from '../src/llm/adapter.ts'
import { createWorkBuddyShim } from '../src/llm/shim.ts'
import {
  cacheAffinityEnabled,
  cacheConversationId,
  WorkBuddyUpstreamClient,
} from '../src/protocol/client.ts'
import { setCnDeviceTokenSourceForTests } from '../src/protocol/cn-device-identity.ts'

const cn: WorkBuddyCredential = {
  uid: 'account-a',
  domain: 'www.codebuddy.cn',
  source: 'desktop',
  accessToken: 'at',
  refreshToken: 'rt',
  expiresAtMs: 0,
}
const globalAccount = { ...cn, domain: 'www.workbuddy.ai' }
const cnDesktop = {
  clientVersion: '5.13.2',
  cliVersion: '2.185.0',
  product: 'WorkBuddy',
  platform: 'windows' as const,
}

afterEach(() => {
  setCnDeviceTokenSourceForTests(undefined)
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('session conversation cache affinity', () => {
  it('evaluates new and legacy kill switches fail-closed with exact "0" semantics', () => {
    expect(cacheAffinityEnabled({})).toBe(true)
    expect(cacheAffinityEnabled({ WORKBUDDY_CACHE_AFFINITY: '1' })).toBe(true)
    expect(cacheAffinityEnabled({ WORKBUDDY_CACHE_AFFINITY: 'false' })).toBe(true)
    expect(cacheAffinityEnabled({ WORKBUDDY_CACHE_AFFINITY: ' 0' })).toBe(true)
    expect(cacheAffinityEnabled({ WORKBUDDY_CACHE_AFFINITY: '0' })).toBe(false)
    expect(cacheAffinityEnabled({ WORKBUDDY_HY4_CACHE_AFFINITY: '0' })).toBe(false)
    expect(
      cacheAffinityEnabled({ WORKBUDDY_CACHE_AFFINITY: '1', WORKBUDDY_HY4_CACHE_AFFINITY: '0' }),
    ).toBe(false)
    expect(
      cacheAffinityEnabled({ WORKBUDDY_CACHE_AFFINITY: '0', WORKBUDDY_HY4_CACHE_AFFINITY: '1' }),
    ).toBe(false)
  })

  it('isolates any catalog model by region, account, enterprise and DSH session', () => {
    const id = cacheConversationId(cn, 'hy4.1-flash', 'one')
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    const scopes = [
      id,
      cacheConversationId(cn, 'hy4.1-flash', 'two'),
      cacheConversationId({ ...cn, uid: 'account-b' }, 'hy4.1-flash', 'one'),
      cacheConversationId({ ...cn, enterpriseId: 'org' }, 'hy4.1-flash', 'one'),
      cacheConversationId(cn, 'hy4std', 'one'),
      cacheConversationId(cn, 'hy4flash', 'one'),
      cacheConversationId(cn, 'hy4flash-free', 'one'),
      cacheConversationId(cn, 'deepseek-v4.1-flash', 'one'),
      cacheConversationId(cn, 'future-model-next', 'one'),
      cacheConversationId(cn, ' hy4.1-flash ', 'one'),
      cacheConversationId(globalAccount, 'hy4.1-flash', 'one'),
      cacheConversationId(globalAccount, 'hy4flash-free', 'one'),
      cacheConversationId(globalAccount, 'deepseek-v4.1-flash', 'one'),
      cacheConversationId(globalAccount, 'deepseek-v4.1-flash-sg', 'one'),
      cacheConversationId(globalAccount, 'glm-5.4', 'one'),
      cacheConversationId(globalAccount, 'future-model-next', 'one'),
    ]
    expect(scopes).not.toContain(undefined)
    expect(new Set(scopes).size).toBe(scopes.length)
    expect(cacheConversationId(cn, '', 'one')).toBeUndefined()
    expect(cacheConversationId(cn, '   ', 'one')).toBeUndefined()
    expect(cacheConversationId(cn, undefined, 'one')).toBeUndefined()
    expect(cacheConversationId(cn, 'hy4std', undefined)).toBeUndefined()
    expect(cacheConversationId(cn, 'hy4std', '   ')).toBeUndefined()
    expect(cacheConversationId({ ...cn, uid: '' }, 'hy4std', 'one')).toBeUndefined()
    vi.stubEnv('WORKBUDDY_CACHE_AFFINITY', '0')
    expect(cacheConversationId(cn, 'hy4.1-flash', 'one')).toBeUndefined()
    expect(cacheConversationId(globalAccount, 'deepseek-v4.1-flash', 'one')).toBeUndefined()
    vi.stubEnv('WORKBUDDY_CACHE_AFFINITY', '1')
    vi.stubEnv('WORKBUDDY_HY4_CACHE_AFFINITY', '0')
    expect(cacheConversationId(cn, 'hy4std', 'one')).toBeUndefined()
    expect(cacheConversationId(globalAccount, 'hy4.1-flash', 'one')).toBeUndefined()
  })

  it.each([
    { provider: 'workbuddy', model: 'hy4.1-flash', account: cn },
    { provider: 'workbuddy', model: 'deepseek-v4.1-flash', account: cn },
    { provider: 'workbuddy', model: 'hy4flash-free', account: cn },
    { provider: 'workbuddy', model: 'future-model-next', account: cn },
    { provider: 'workbuddy-ai', model: 'hy4.1-flash', account: globalAccount },
    { provider: 'workbuddy-ai', model: 'deepseek-v4.1-flash', account: globalAccount },
    { provider: 'workbuddy-ai', model: 'deepseek-v4.1-flash-sg', account: globalAccount },
    { provider: 'workbuddy-ai', model: 'future-model-next', account: globalAccount },
  ])(
    'carries a session through the adapter and shim by default for $provider/$model',
    async ({ provider, model, account }) => {
      vi.stubEnv('PI_CACHE_RETENTION', 'short')
      const store = { resolve: async () => account } as WorkBuddyCredentialStore
      const catalog = new WorkBuddyCatalog([
        { id: model, name: model, contextWindow: 8192, maxTokens: 256, supportsImages: false },
      ])
      const wire: { headers: Headers; body: string }[] = []
      const localFetch = globalThis.fetch
      vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input.toString())
        if (url.hostname === '127.0.0.1') return localFetch(input, init)
        wire.push({ headers: new Headers(init?.headers), body: String(init?.body) })
        return new Response(
          'data: {"id":"test","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { 'Content-Type': 'text/event-stream' } },
        )
      })
      const client = new WorkBuddyUpstreamClient({
        resolveChatIdentity: async () => ({ clientVersion: '1', cliVersion: '1' }),
      })
      const shim = createWorkBuddyShim({ store, catalog, client })
      try {
        await shim.ready
        const { adapter } = createWorkBuddyAdapter({ store, catalog, shim, providerId: provider })
        const call = await adapter.prepareCall(provider, model)
        const sessionId = SessionId('local-session-示例')
        for (const [text, session] of [
          ['first', sessionId],
          ['second', sessionId],
          ['first', SessionId('another-session')],
        ] as const) {
          for await (const _chunk of call.stream({
            provider,
            model,
            sessionId: session,
            messages: [{ role: 'user', content: [{ type: 'text', text }] }],
          })) {
            /* drain the stream */
          }
        }
        expect(wire).toHaveLength(3)
        const first = wire[0]!.headers
        const second = wire[1]!.headers
        const id = first.get('x-conversation-id')
        expect(id).toBeTruthy()
        expect(second.get('x-conversation-id')).toBe(id)
        expect(wire[2]!.headers.get('x-conversation-id')).not.toBe(id)
        for (const { headers, body } of wire) {
          expect(headers.has('x-workbuddy-cache-session')).toBe(false)
          expect([...headers.values()]).not.toContain(sessionId)
          expect(JSON.parse(body)).not.toHaveProperty('conversation_id')
          expect(body).not.toContain(sessionId)
        }
        if (account === globalAccount) {
          for (const name of [
            'x-trace-id',
            'x-request-id',
            'x-conversation-request-id',
            'x-conversation-message-id',
          ]) {
            expect(first.get(name)).toBeTruthy()
            expect(second.get(name)).not.toBe(first.get(name))
          }
        }
      } finally {
        await shim.close()
      }
    },
  )

  it('reuses X-Conversation-ID and X-Root-Request-ID on Windows CN 5.13.x desktop headers while rotating per-request ids', async () => {
    vi.stubEnv('PI_CACHE_RETENTION', 'short')
    setCnDeviceTokenSourceForTests(async () => 'v3:test-device-token')
    const store = { resolve: async () => cn } as WorkBuddyCredentialStore
    const model = 'deepseek-v4.1-flash'
    const catalog = new WorkBuddyCatalog([
      { id: model, name: model, contextWindow: 8192, maxTokens: 256, supportsImages: false },
    ])
    const wire: { headers: Headers; body: string }[] = []
    const localFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString())
      if (url.hostname === '127.0.0.1') return localFetch(input, init)
      wire.push({ headers: new Headers(init?.headers), body: String(init?.body) })
      return new Response(
        'data: {"id":"test","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      )
    })
    const client = new WorkBuddyUpstreamClient({
      resolveChatIdentity: async () => ({
        clientVersion: cnDesktop.clientVersion,
        cliVersion: cnDesktop.cliVersion,
        desktop: cnDesktop,
      }),
    })
    const shim = createWorkBuddyShim({ store, catalog, client })
    try {
      await shim.ready
      const { adapter } = createWorkBuddyAdapter({ store, catalog, shim, providerId: 'workbuddy' })
      const call = await adapter.prepareCall('workbuddy', model)
      const sessionId = SessionId('cn-desktop-session-1')
      for (const session of [sessionId, sessionId, SessionId('cn-desktop-session-2')]) {
        for await (const _chunk of call.stream({
          provider: 'workbuddy',
          model,
          sessionId: session,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        })) {
          /* drain */
        }
      }
      expect(wire).toHaveLength(3)
      const [h1, h2, h3] = wire.map((item) => item.headers) as [Headers, Headers, Headers]
      const id = h1.get('x-conversation-id')
      expect(id).toBeTruthy()
      expect(h1.get('x-root-request-id')).toBe(id)
      expect(h2.get('x-conversation-id')).toBe(id)
      expect(h2.get('x-root-request-id')).toBe(id)
      expect(h3.get('x-conversation-id')).not.toBe(id)
      expect(h3.get('x-root-request-id')).toBe(h3.get('x-conversation-id'))
      expect(h1.get('x-device-token')).toBe('v3:test-device-token')
      for (const name of [
        'x-trace-id',
        'x-request-id',
        'x-conversation-request-id',
        'x-conversation-message-id',
      ]) {
        expect(h1.get(name)).toBeTruthy()
        expect(h2.get(name)).not.toBe(h1.get(name))
      }
    } finally {
      await shim.close()
    }
  })

  it.each([
    { envKey: 'WORKBUDDY_CACHE_AFFINITY', provider: 'workbuddy', account: cn, desktop: undefined },
    {
      envKey: 'WORKBUDDY_CACHE_AFFINITY',
      provider: 'workbuddy',
      account: cn,
      desktop: cnDesktop,
    },
    {
      envKey: 'WORKBUDDY_HY4_CACHE_AFFINITY',
      provider: 'workbuddy-ai',
      account: globalAccount,
      desktop: undefined,
    },
  ])(
    'disables session reuse end-to-end when $envKey=0 ($provider, desktop=$desktop)',
    async ({ envKey, provider, account, desktop }) => {
      vi.stubEnv('PI_CACHE_RETENTION', 'short')
      vi.stubEnv(envKey, '0')
      if (desktop !== undefined) setCnDeviceTokenSourceForTests(async () => 'v3:test-device-token')
      const store = { resolve: async () => account } as WorkBuddyCredentialStore
      const model = 'hy4.1-flash'
      const catalog = new WorkBuddyCatalog([
        { id: model, name: model, contextWindow: 8192, maxTokens: 256, supportsImages: false },
      ])
      const wire: Headers[] = []
      const localFetch = globalThis.fetch
      vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input.toString())
        if (url.hostname === '127.0.0.1') return localFetch(input, init)
        wire.push(new Headers(init?.headers))
        return new Response(
          'data: {"id":"test","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { 'Content-Type': 'text/event-stream' } },
        )
      })
      const client = new WorkBuddyUpstreamClient({
        resolveChatIdentity: async () => ({
          clientVersion: desktop?.clientVersion ?? '1',
          cliVersion: desktop?.cliVersion ?? '1',
          ...(desktop === undefined ? {} : { desktop }),
        }),
      })
      const shim = createWorkBuddyShim({ store, catalog, client })
      try {
        await shim.ready
        const { adapter } = createWorkBuddyAdapter({ store, catalog, shim, providerId: provider })
        const call = await adapter.prepareCall(provider, model)
        const sessionId = SessionId('disabled-session')
        for (const text of ['first', 'second']) {
          for await (const _chunk of call.stream({
            provider,
            model,
            sessionId,
            messages: [{ role: 'user', content: [{ type: 'text', text }] }],
          })) {
            /* drain */
          }
        }
        expect(wire).toHaveLength(2)
        const [h1, h2] = wire as [Headers, Headers]
        if (account === cn && desktop === undefined) {
          expect(h1.get('x-conversation-id')).toBeNull()
          expect(h2.get('x-conversation-id')).toBeNull()
        } else {
          expect(h1.get('x-conversation-id')).toBeTruthy()
          expect(h2.get('x-conversation-id')).toBeTruthy()
          expect(h1.get('x-conversation-id')).not.toBe(h2.get('x-conversation-id'))
        }
      } finally {
        await shim.close()
      }
    },
  )
})
