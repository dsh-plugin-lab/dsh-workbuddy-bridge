import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import * as WorkBuddy from '../src/index.ts'
import { WorkBuddyCredentialStore } from '../src/credential/store.ts'
import { fingerprintModel } from '../src/probe/store.ts'
import { parseModelCatalog } from '../src/protocol/client.ts'

/**
 * Catalog lifecycle: what happens across a credential change and a failed fetch.
 *
 * These use the real plugin `apply()` with a stubbed global fetch, because the
 * behaviour under test lives in the wiring rather than in any one module — the
 * credential sweep, the catalog gate, and the retry backoff all have to agree.
 */

const CLEANUP: (() => Promise<void>)[] = []
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  for (const dispose of CLEANUP.splice(0)) await dispose()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

async function tempDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'wb-lifecycle-'))
  CLEANUP.push(() => rm(root, { recursive: true, force: true }))
  return root
}

function credentialDocument(domain: string, uid: string): string {
  return JSON.stringify({
    auth: {
      accessToken: `at-${uid}`,
      refreshToken: 'rt',
      expiresAt: Date.now() + 3_600_000,
      domain,
    },
    account: { uid, nickname: uid, enterpriseId: 'ent-1' },
  })
}

/** A CN catalog envelope with one recognizable model id. */
function catalogEnvelope(modelId: string, name: string, reasoning = false): string {
  return JSON.stringify({
    code: 0,
    msg: 'ok',
    data: {
      models: [
        {
          id: modelId,
          name,
          maxInputTokens: 100_000,
          maxOutputTokens: 1_000,
          supportsImages: true,
          ...(reasoning ? { supportsReasoning: true } : {}),
        },
      ],
      agents: [{ name: 'cli', models: [modelId] }],
    },
  })
}

function fakeResponse(body: string, ok = true, status = 200): Response {
  return { ok, status, text: () => Promise.resolve(body) } as unknown as Response
}

/**
 * Stands in for the Host's webServer service so the plugin's REAL routes (as
 * wired by `apply()`, not re-mounted by hand) become callable from a test.
 *
 * The manual-refresh path the reviewer flagged lives inside `apply()`'s route
 * closures, so exercising it needs the actual handlers `apply()` registers —
 * which means the `webServer` inject has to fire. This service collects them.
 */
class FakeWebServer extends Service {
  /** Latest instance; the class is plugged per test. */
  static current: FakeWebServer | undefined
  readonly routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => Promise<void>>()

  constructor(ctx: Context) {
    super(ctx, 'webServer')
    FakeWebServer.current = this
  }

  register(route: {
    kind: string
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  }): () => void {
    this.routes.set(route.path, route.handler)
    return () => {
      this.routes.delete(route.path)
    }
  }
}

/** Serve the captured routes over real HTTP, so the handlers see real req/res. */
async function serve(
  routes: Map<string, (req: IncomingMessage, res: ServerResponse) => Promise<void>>,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const handler = routes.get(new URL(req.url ?? '/', 'http://127.0.0.1').pathname)
    if (handler === undefined) {
      res.writeHead(404).end('{}')
      return
    }
    void handler(req, res)
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = (server.address() as { port: number }).port
  CLEANUP.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  )
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  }
}

async function boot(): Promise<Context> {
  // Shorten the credential sweep so the lifecycle transitions are observable
  // without waiting the production interval. The retry backoff is expressed in
  // sweeps, so it scales down with it.
  vi.stubEnv('DSH_WORKBUDDY_POLL_MS', '100')
  const ctx = new Context()
  context = ctx
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(FakeWebServer)
  await ctx.plugin(WorkBuddy, {})
  await vi.waitFor(() => {
    expect(ctx.llm.listProviders().map((provider) => provider.id)).toContain('workbuddy')
  })
  return ctx
}

describe('catalog lifecycle', () => {
  it('never exposes the provider without its models (issue #2 startup window)', async () => {
    /*
     * The regression, stated as one invariant: **from the moment the provider is
     * listed, it must already serve models.**
     *
     * Registration and revelation used to be ordered the other way round — the
     * adapter registered against a hidden catalog (so it built zero models) and
     * the first credential sweep revealed the group afterwards, in a
     * fire-and-forget `syncAll()`. A session that already had a WorkBuddy model
     * selected therefore resolved `UNKNOWN_MODEL` on its first message.
     *
     * The sampling loop has to start **before** the plugin is applied and run
     * *concurrently* with startup. A loop that begins after `await boot()` has
     * already missed the window: by then the sweep has landed, so it passes under
     * both orderings and guards nothing (which is how the first version of this
     * test was written, and why it was rewritten).
     */
    const root = await tempDir()
    const cnFile = join(root, 'cn.info')
    await writeFile(cnFile, credentialDocument('copilot.tencent.com', 'uid-a'))
    vi.stubEnv('DSH_HOME', root)
    vi.stubEnv('WORKBUDDY_AUTH_FILE', cnFile)
    vi.stubEnv('WORKBUDDY_AI_AUTH_FILE', join(root, 'absent.info'))
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => fakeResponse(catalogEnvelope('live-model', 'Live Model'))),
    )

    // Shorten the sweep so the reveal is prompt either way; the window is about
    // ordering, not about how long the poll takes.
    vi.stubEnv('DSH_WORKBUDDY_POLL_MS', '100')
    const ctx = new Context()
    context = ctx
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(FakeWebServer)

    const violations: string[] = []
    let settled = false
    const sampler = (async (): Promise<void> => {
      while (!settled) {
        const providers = ctx.llm.listProviders().map((provider) => provider.id)
        if (providers.includes('workbuddy')) {
          // Awaiting inside the loop is the point: each sample must observe the
          // pair as it is at that instant, not a batch read after the fact.
          const models = await ctx.llm.listModels('workbuddy')
          if (models.length === 0) violations.push('provider listed while serving 0 models')
        }
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
    })()

    await ctx.plugin(WorkBuddy, {})
    // The invariant under test is the ordering (sampled concurrently above),
    // not how fast the first catalog lands on a slow runner: give the wait
    // room for the Windows identity discovery + fetch before declaring failure.
    await vi.waitFor(async () => {
      expect((await ctx.llm.listModels('workbuddy')).map((model) => model.id)).toEqual([
        'live-model',
      ])
    }, 8_000)
    settled = true
    await sampler

    expect(
      violations,
      'the provider was visible while serving no models — that is the UNKNOWN_MODEL window',
    ).toEqual([])
  })

  it('serves a live catalog once the first fetch succeeds', async () => {
    const root = await tempDir()
    const cnFile = join(root, 'cn.info')
    await writeFile(cnFile, credentialDocument('copilot.tencent.com', 'uid-a'))
    vi.stubEnv('DSH_HOME', root)
    vi.stubEnv('WORKBUDDY_AUTH_FILE', cnFile)
    vi.stubEnv('WORKBUDDY_AI_AUTH_FILE', join(root, 'absent.info'))
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => fakeResponse(catalogEnvelope('live-model', 'Live Model'))),
    )

    const ctx = await boot()
    await vi.waitFor(async () => {
      expect((await ctx.llm.listModels('workbuddy')).map((model) => model.id)).toEqual([
        'live-model',
      ])
    })
    // The upstream roster replaced the built-in fallback entirely.
    expect((await ctx.llm.listModels('workbuddy')).map((model) => model.id)).not.toContain(
      'minimax-m3',
    )
  })

  it('keeps the fallback roster and retries after a failed fetch', async () => {
    const root = await tempDir()
    const cnFile = join(root, 'cn.info')
    await writeFile(cnFile, credentialDocument('copilot.tencent.com', 'uid-a'))
    vi.stubEnv('DSH_HOME', root)
    vi.stubEnv('WORKBUDDY_AUTH_FILE', cnFile)
    vi.stubEnv('WORKBUDDY_AI_AUTH_FILE', join(root, 'absent.info'))

    let attempts = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        attempts += 1
        // Fail the first attempt only: the retry must recover on its own.
        return attempts === 1
          ? fakeResponse('upstream down', false, 503)
          : fakeResponse(catalogEnvelope('recovered-model', 'Recovered'))
      }),
    )

    const ctx = await boot()
    // The failed fetch leaves the per-variant fallback serving: the group is
    // visible and usable rather than empty.
    await vi.waitFor(async () => {
      expect((await ctx.llm.listModels('workbuddy')).length).toBeGreaterThan(0)
    })
    expect((await ctx.llm.listModels('workbuddy')).map((model) => model.id)).toContain('minimax-m3')
    // The fallback roster is served immediately, so the wait above can be satisfied
    // before the first fetch even starts: wait for the attempt itself before counting
    // it (2026-10-01: a slower runner reached this line with attempts === 0).
    await vi.waitFor(() => {
      expect(attempts).toBeGreaterThanOrEqual(1)
    })

    // Without the retry this stayed on the fallback list until a manual
    // refresh — a startup network blip should not require user action.
    await vi.waitFor(
      async () => {
        expect((await ctx.llm.listModels('workbuddy')).map((model) => model.id)).toEqual([
          'recovered-model',
        ])
      },
      { timeout: 10_000 },
    )
  })

  it('does not re-fetch the catalog on every credential sweep', async () => {
    const root = await tempDir()
    const cnFile = join(root, 'cn.info')
    await writeFile(cnFile, credentialDocument('copilot.tencent.com', 'uid-a'))
    vi.stubEnv('DSH_HOME', root)
    vi.stubEnv('WORKBUDDY_AUTH_FILE', cnFile)
    vi.stubEnv('WORKBUDDY_AI_AUTH_FILE', join(root, 'absent.info'))
    const request = vi.fn(async () => fakeResponse(catalogEnvelope('live-model', 'Live')))
    vi.stubGlobal('fetch', request)

    const ctx = await boot()
    await vi.waitFor(async () => {
      expect((await ctx.llm.listModels('workbuddy')).map((model) => model.id)).toEqual([
        'live-model',
      ])
    })
    const afterFirst = request.mock.calls.length
    // Several sweeps' worth of time at the module's 30s interval would be too
    // slow to wait for here; instead assert the invariant that matters — a
    // successful fetch is not repeated for the same identity — by reading the
    // catalog repeatedly, which is what a sweep's early-return guards.
    for (let index = 0; index < 5; index += 1) await ctx.llm.listModels('workbuddy')
    expect(request.mock.calls.length).toBe(afterFirst)
  })

  it('hides the group when the credential disappears and restores it when it returns', async () => {
    const root = await tempDir()
    const cnFile = join(root, 'cn.info')
    await writeFile(cnFile, credentialDocument('copilot.tencent.com', 'uid-a'))
    vi.stubEnv('DSH_HOME', root)
    vi.stubEnv('WORKBUDDY_AUTH_FILE', cnFile)
    vi.stubEnv('WORKBUDDY_AI_AUTH_FILE', join(root, 'absent.info'))
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => fakeResponse(catalogEnvelope('live-model', 'Live'))),
    )

    const ctx = await boot()
    await vi.waitFor(async () => {
      expect((await ctx.llm.listModels('workbuddy')).map((model) => model.id)).toEqual([
        'live-model',
      ])
    })

    // Signing out (file removed) must remove the group, not leave it pickable.
    await rm(cnFile)
    await vi.waitFor(
      async () => {
        expect(await ctx.llm.listModels('workbuddy')).toEqual([])
      },
      { timeout: 20_000 },
    )

    // Signing back in restores it: the provider stayed registered throughout.
    await writeFile(cnFile, credentialDocument('copilot.tencent.com', 'uid-a'))
    await vi.waitFor(
      async () => {
        expect((await ctx.llm.listModels('workbuddy')).map((model) => model.id)).toEqual([
          'live-model',
        ])
      },
      { timeout: 20_000 },
    )
  }, 45_000)

  it('does not show a previous account catalog after the account switches', async () => {
    const root = await tempDir()
    const cnFile = join(root, 'cn.info')
    await writeFile(cnFile, credentialDocument('copilot.tencent.com', 'uid-a'))
    vi.stubEnv('DSH_HOME', root)
    vi.stubEnv('WORKBUDDY_AUTH_FILE', cnFile)
    vi.stubEnv('WORKBUDDY_AI_AUTH_FILE', join(root, 'absent.info'))
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        // Answer per credential: the request carries the account's token, so the
        // second account gets a different roster.
        const auth = String(
          (init?.headers as Record<string, string> | undefined)?.['Authorization'] ?? '',
        )
        return fakeResponse(
          auth.includes('uid-b')
            ? catalogEnvelope('account-b-model', 'B')
            : catalogEnvelope('account-a-model', 'A'),
        )
      }),
    )

    const ctx = await boot()
    await vi.waitFor(async () => {
      expect((await ctx.llm.listModels('workbuddy')).map((model) => model.id)).toEqual([
        'account-a-model',
      ])
    })

    // Switch the desktop app's account in place.
    await writeFile(cnFile, credentialDocument('copilot.tencent.com', 'uid-b'))
    await vi.waitFor(
      async () => {
        expect((await ctx.llm.listModels('workbuddy')).map((model) => model.id)).toEqual([
          'account-b-model',
        ])
      },
      { timeout: 20_000 },
    )
  }, 45_000)

  /**
   * The reviewer's second finding: after switching to account B, a MANUAL
   * refresh that fails left account A's catalog serving — under a "live" label,
   * too, since a failed fetch never marks the source fallback, so even the
   * sweep's retry would not have recovered it.
   *
   * This drives the real refresh route (mounted by apply() into the fake
   * webServer) end to end: A's roster live, A's probe observation recorded,
   * switch to B, refresh fails → A's models and A's observation must both be
   * gone, fallback serving, source honestly 'fallback' with the error. Then the
   * next refresh succeeds and B's roster lands.
   */
  it('stops serving the old account after a switch even when the refresh fails, and restores it on return', async () => {
    const root = await tempDir()
    const cnFile = join(root, 'cn.info')
    await writeFile(cnFile, credentialDocument('copilot.tencent.com', 'uid-a'))
    vi.stubEnv('DSH_HOME', root)
    vi.stubEnv('WORKBUDDY_AUTH_FILE', cnFile)
    vi.stubEnv('WORKBUDDY_AI_AUTH_FILE', join(root, 'absent.info'))

    // Seed a probe observation belonging to account A. The fingerprint must
    // match the row the LIVE catalog serves (the fetch succeeds first here), so
    // it is computed over exactly the fields fingerprintModel hashes — the
    // reasoning shape parseModelCatalog emits for an envelope with
    // `supportsReasoning: true` and no `reasoning` block, which is what this
    // test's roster serves so the row appears in the effort list at all.
    const reasoningShape = parseModelCatalog(
      (JSON.parse(catalogEnvelope('x', 'x', true)) as { data: Record<string, unknown> }).data,
    )[0]!.reasoning
    if (reasoningShape === undefined) throw new Error('the reasoning envelope lost its block')
    const liveRowA = {
      id: 'acct-a-model',
      name: 'acct-a-model',
      contextWindow: 100_000,
      maxTokens: 1_000,
      supportsImages: true,
      reasoning: reasoningShape,
    }
    await writeFile(
      join(root, '.workbuddy-probe.json'),
      JSON.stringify({
        version: 2,
        records: {
          'uid-a:ent-1': {
            'acct-a-model': {
              fingerprint: fingerprintModel(liveRowA),
              validation: 'validating',
              efforts: ['low'],
              probedAtMs: Date.now(),
              pluginVersion: 'test',
              // Observations are bound to the account that produced them; a record
              // without this is refused by design, so this names account A.
              account: 'uid-a:ent-1',
            },
          },
        },
      }),
    )

    let failCatalog = false
    let rosterModel = 'acct-a-model'
    // The stub must leave this test's own calls to the mounted routes alone:
    // delegate loopback requests to the real fetch, answer only upstream ones.
    const realFetch = globalThis.fetch
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, init)
        if (failCatalog) return fakeResponse('upstream down', false, 503)
        return fakeResponse(catalogEnvelope(rosterModel, rosterModel, true))
      }),
    )

    const ctx = await boot()
    await vi.waitFor(async () => {
      expect((await ctx.llm.listModels('workbuddy')).map((model) => model.id)).toEqual([
        'acct-a-model',
      ])
    })

    const routes = FakeWebServer.current!.routes
    expect(routes.has('/plugins/dsh-workbuddy-bridge/status')).toBe(true)
    const server = await serve(routes)
    const get = async (path: string) =>
      JSON.parse(
        await (
          await fetch(`http://127.0.0.1:${server.port}${path}`, {
            headers: { host: `127.0.0.1:${server.port}` },
          })
        ).text(),
      )
    const post = async (path: string, key: string, body: unknown) =>
      await fetch(`http://127.0.0.1:${server.port}${path}`, {
        method: 'POST',
        headers: {
          host: `127.0.0.1:${server.port}`,
          'content-type': 'application/json',
          'x-workbuddy-probe-key': key,
        },
        body: JSON.stringify(body),
      })

    // A's observation is live on the card before the switch.
    const before = await get('/plugins/dsh-workbuddy-bridge/status')
    const key = before.probeKey as string
    expect(
      before.probe.models
        .filter((m: { probedAt?: number }) => m.probedAt !== undefined)
        .map((m: { id: string }) => m.id),
    ).toContain('acct-a-model')
    expect(before.catalog.source).toBe('live')

    // Switch the account in place, and make the catalog fetch fail.
    await writeFile(cnFile, credentialDocument('copilot.tencent.com', 'uid-b'))
    failCatalog = true

    const failed = await post('/plugins/dsh-workbuddy-bridge/probe', key, { action: 'refresh' })
    expect(failed.status).toBe(200)
    expect(await failed.json()).toMatchObject({ state: 'failed' })

    // The invariant: nothing of account A's is *served* under account B. Its
    // observation survives on disk (keyed to A) but no read under B sees it.
    //
    // Asserted on the observation fields rather than on the list being empty:
    // the list describes every reasoning model the *serving* catalog holds, so
    // under B it is populated by B's roster — what must not appear is A's
    // recorded verdict, or any level attributed to it.
    const after = await get('/plugins/dsh-workbuddy-bridge/status')
    const servedAfter = after.probe.models as {
      id: string
      source: string
      probedAt?: number
      validation?: string
    }[]
    expect(servedAfter.some((m) => m.probedAt !== undefined)).toBe(false)
    expect(servedAfter.some((m) => m.source === 'observed')).toBe(false)
    expect(servedAfter.map((m) => m.id)).not.toContain('acct-a-model')
    expect(after.catalog.source).toBe('fallback')
    expect(String(after.catalog.error)).toMatch(/503|upstream/i)
    const serving = (await ctx.llm.listModels('workbuddy')).map((model) => model.id)
    expect(serving).not.toContain('acct-a-model')
    expect(serving).toContain('minimax-m3')

    // Recovery: the same manual action once the upstream answers again.
    failCatalog = false
    rosterModel = 'acct-b-model'
    const ok = await post('/plugins/dsh-workbuddy-bridge/probe', key, { action: 'refresh' })
    expect(await ok.json()).toMatchObject({ state: 'refreshed' })
    await vi.waitFor(async () => {
      expect((await ctx.llm.listModels('workbuddy')).map((model) => model.id)).toEqual([
        'acct-b-model',
      ])
    })

    // And back to A: its roster and its recorded levels return without a fresh
    // detection — the observation survived the round trip through account B.
    await writeFile(cnFile, credentialDocument('copilot.tencent.com', 'uid-a'))
    rosterModel = 'acct-a-model'
    const back = await post('/plugins/dsh-workbuddy-bridge/probe', key, { action: 'refresh' })
    expect(await back.json()).toMatchObject({ state: 'refreshed' })
    await vi.waitFor(async () => {
      const status = await get('/plugins/dsh-workbuddy-bridge/status')
      expect(
        status.probe.models
          .filter((m: { probedAt?: number }) => m.probedAt !== undefined)
          .map((m: { id: string }) => m.id),
      ).toContain('acct-a-model')
      expect((await ctx.llm.listModels('workbuddy')).map((model) => model.id)).toEqual([
        'acct-a-model',
      ])
    })
  }, 45_000)
})

/**
 * The saved catalog sits between a live fetch and the built-in roster in the
 * plan's degradation order (§4). Without it a restart always dropped the user
 * to the compiled-in snapshot, even when a good catalog had been fetched
 * moments earlier — which the plan and the README both promise not to happen.
 */
describe('saved catalog', () => {
  it('restores the last successful catalog for the account on a restart with no network', async () => {
    const root = await tempDir()
    const cnFile = join(root, 'cn.info')
    await writeFile(cnFile, credentialDocument('copilot.tencent.com', 'uid-1'))
    vi.stubEnv('DSH_HOME', root)
    vi.stubEnv('WORKBUDDY_AUTH_FILE', cnFile)
    vi.stubEnv('WORKBUDDY_AI_AUTH_FILE', join(root, 'absent.info'))
    vi.stubEnv('DSH_WORKBUDDY_POLL_MS', '100')

    // First run: online, so a live catalog lands and is remembered.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => fakeResponse(catalogEnvelope('saved-model', 'Saved'))),
    )
    const first = await boot()
    await vi.waitFor(
      async () => {
        expect((await first.llm.listModels('workbuddy')).map((model) => model.id)).toEqual([
          'saved-model',
        ])
      },
      { timeout: 10_000 },
    )
    // Let the write land before the process is torn down.
    await new Promise((resolve) => setTimeout(resolve, 300))
    await first.fiber.dispose()
    context = undefined

    // Second run: offline. The saved catalog must serve, not the built-in roster.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline')
      }),
    )
    const second = await boot()
    await vi.waitFor(
      async () => {
        expect((await second.llm.listModels('workbuddy')).map((model) => model.id)).toEqual([
          'saved-model',
        ])
      },
      { timeout: 10_000 },
    )
  }, 45_000)
})

describe('identity changes during catalog loading', () => {
  it('does not resurface a signed-out account roster when another account fetch fails', async () => {
    const root = await tempDir()
    const cnFile = join(root, 'cn.info')
    await writeFile(cnFile, credentialDocument('copilot.tencent.com', 'uid-a'))
    vi.stubEnv('DSH_HOME', root)
    vi.stubEnv('WORKBUDDY_AUTH_FILE', cnFile)
    vi.stubEnv('WORKBUDDY_AI_AUTH_FILE', join(root, 'absent.info'))

    let fail = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        if (fail) return fakeResponse('offline', false, 503)
        const auth = String(
          (init?.headers as Record<string, string> | undefined)?.['Authorization'] ?? '',
        )
        return fakeResponse(
          auth.includes('uid-b')
            ? catalogEnvelope('account-b-model', 'B')
            : catalogEnvelope('account-a-model', 'A'),
        )
      }),
    )

    const ctx = await boot()
    await vi.waitFor(async () => {
      expect((await ctx.llm.listModels('workbuddy')).map((model) => model.id)).toEqual([
        'account-a-model',
      ])
    })

    await rm(cnFile)
    await vi.waitFor(async () => {
      expect(await ctx.llm.listModels('workbuddy')).toEqual([])
    })

    fail = true
    await writeFile(cnFile, credentialDocument('copilot.tencent.com', 'uid-b'))
    await vi.waitFor(async () => {
      const ids = (await ctx.llm.listModels('workbuddy')).map((model) => model.id)
      expect(ids).not.toContain('account-a-model')
      expect(ids).toContain('minimax-m3')
    })
  }, 45_000)

  it('cancels an old-account request and starts one for the newly selected account', async () => {
    const root = await tempDir()
    const cnFile = join(root, 'cn.info')
    await writeFile(cnFile, credentialDocument('copilot.tencent.com', 'uid-a'))
    vi.stubEnv('DSH_HOME', root)
    vi.stubEnv('WORKBUDDY_AUTH_FILE', cnFile)
    vi.stubEnv('WORKBUDDY_AI_AUTH_FILE', join(root, 'absent.info'))

    let calls = 0
    let aborted = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        calls += 1
        if (calls === 1) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => {
                aborted = true
                reject(new Error('old account request aborted'))
              },
              { once: true },
            )
          })
        }
        return fakeResponse(catalogEnvelope('account-b-model', 'B'))
      }),
    )

    const ctx = await boot()
    await vi.waitFor(() => {
      expect(calls).toBe(1)
    })
    await writeFile(cnFile, credentialDocument('copilot.tencent.com', 'uid-b'))

    await vi.waitFor(async () => {
      // One refresh is now two documents since the CN read joined
      // /v3/config — the config call plus the best-effort console badge
      // read — so account B's refresh lands on calls 2 and 3 after account
      // A's aborted call 1. The exact total is an implementation detail of
      // how many documents a refresh needs; only the abort invariant is pinned.
      expect(calls).toBeGreaterThanOrEqual(3)
      expect((await ctx.llm.listModels('workbuddy')).map((model) => model.id)).toEqual([
        'account-b-model',
      ])
    })
    expect(aborted).toBe(true)
  }, 45_000)

  it('does not save a resolved credential under an identity read before it changed', async () => {
    const root = await tempDir()
    const cnFile = join(root, 'cn.info')
    await writeFile(cnFile, credentialDocument('copilot.tencent.com', 'uid-a'))
    vi.stubEnv('DSH_HOME', root)
    vi.stubEnv('WORKBUDDY_AUTH_FILE', cnFile)
    vi.stubEnv('WORKBUDDY_AI_AUTH_FILE', join(root, 'absent.info'))
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        const auth = String(
          (init?.headers as Record<string, string> | undefined)?.['Authorization'] ?? '',
        )
        return fakeResponse(
          auth.includes('uid-b')
            ? catalogEnvelope('account-b-model', 'B')
            : catalogEnvelope('account-a-model', 'A'),
        )
      }),
    )

    const resolve = WorkBuddyCredentialStore.prototype.resolve
    let switched = false
    vi.spyOn(WorkBuddyCredentialStore.prototype, 'resolve').mockImplementation(async function (
      this: WorkBuddyCredentialStore,
    ) {
      if (!switched) {
        switched = true
        await writeFile(cnFile, credentialDocument('copilot.tencent.com', 'uid-b'))
      }
      return resolve.call(this)
    })

    const ctx = await boot()
    await vi.waitFor(async () => {
      expect((await ctx.llm.listModels('workbuddy')).map((model) => model.id)).toEqual([
        'account-b-model',
      ])
    })
    const saved = JSON.parse(await readFile(join(root, '.workbuddy-catalog.json'), 'utf8')) as {
      entries: Record<string, unknown>
    }
    expect(saved.entries['uid-a:ent-1']).toBeUndefined()
    expect(saved.entries['uid-b:ent-1']).toBeDefined()
  }, 45_000)

  it('re-points the live credential store when the volatile authFile changes', async () => {
    const root = await tempDir()
    const first = join(root, 'first.info')
    const second = join(root, 'second.info')
    await writeFile(first, credentialDocument('copilot.tencent.com', 'uid-a'))
    await writeFile(second, credentialDocument('copilot.tencent.com', 'uid-b'))
    vi.stubEnv('DSH_HOME', root)
    vi.stubEnv('WORKBUDDY_AUTH_FILE', '')
    vi.stubEnv('WORKBUDDY_AI_AUTH_FILE', join(root, 'absent-ai.info'))
    vi.stubEnv('DSH_WORKBUDDY_POLL_MS', '100')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        const auth = String(
          (init?.headers as Record<string, string> | undefined)?.['Authorization'] ?? '',
        )
        return fakeResponse(
          auth.includes('uid-b')
            ? catalogEnvelope('configured-b-model', 'Configured B')
            : catalogEnvelope('configured-a-model', 'Configured A'),
        )
      }),
    )

    const ctx = new Context()
    context = ctx
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(FakeWebServer)
    const fiber = ctx.plugin(WorkBuddy, {
      authFile: first,
      authFileAI: '',
      probeConsent: false,
      useMaximumContextWindow: true,
    })
    await fiber
    await vi.waitFor(async () => {
      expect((await ctx.llm.listModels('workbuddy')).map((model) => model.id)).toEqual([
        'configured-a-model',
      ])
    })

    // The loader commits a volatile-only edit into the running config's
    // reference; the store must observe it on its next read without a remount.
    const writable = Symbol.for('cosmokit.volatile.write')
    const refs = fiber.effectiveConfig as {
      authFile: { get(): string; [key: symbol]: unknown }
    }
    const write = refs.authFile[writable]
    expect(typeof write).toBe('function')
    ;(write as (value: unknown) => void)(second)

    await vi.waitFor(async () => {
      expect((await ctx.llm.listModels('workbuddy')).map((model) => model.id)).toEqual([
        'configured-b-model',
      ])
    })
  })
})
