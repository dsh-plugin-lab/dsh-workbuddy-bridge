import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkBuddyCredentialStore } from '../src/credential/store.ts'
import { WorkBuddyCatalog } from '../src/catalog/index.ts'
import { createWorkBuddyShim, type WorkBuddyShim } from '../src/llm/shim.ts'
import { WORKBUDDY_BRIDGE_VERSION } from '../src/version.ts'
import type { WorkBuddyChatResult } from '../src/protocol/client.ts'

const CLEANUP: (() => Promise<void>)[] = []

afterEach(async () => {
  await Promise.all(CLEANUP.splice(0).map((clean) => clean()))
})

interface Harness {
  shim: WorkBuddyShim
  store: WorkBuddyCredentialStore
  upstreamBodies: string[]
  upstreamResponse: () => WorkBuddyChatResult
}

/** Raw HTTP request with full header control (fetch forbids overriding Host). */
function rawRequest(options: {
  port: number
  method: string
  path: string
  headers: Record<string, string>
  body?: string
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        )
      },
    )
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

async function startShim(upstreamResponse: () => WorkBuddyChatResult): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'wb-shim-'))
  CLEANUP.push(() => rm(dir, { recursive: true, force: true }))
  const desktop = join(dir, 'workbuddy-desktop.info')
  await writeFile(
    desktop,
    JSON.stringify({
      auth: {
        accessToken: 'at',
        refreshToken: 'rt',
        expiresAt: Date.now() + 3600_000,
        domain: 'www.codebuddy.cn',
      },
      account: { uid: 'uid-1' },
    }),
  )
  const store = new WorkBuddyCredentialStore({
    desktopPath: desktop,
    ownPath: join(dir, 'own.json'),
    refresh: async () => ({ accessToken: 'unused' }),
  })
  const harness: Harness = {
    shim: undefined as unknown as WorkBuddyShim,
    store,
    upstreamBodies: [],
    upstreamResponse,
  }
  harness.shim = createWorkBuddyShim({
    store,
    catalog: new WorkBuddyCatalog(),
    client: {
      async chatStream(_credential, bodyJson): Promise<WorkBuddyChatResult> {
        harness.upstreamBodies.push(bodyJson)
        return harness.upstreamResponse()
      },
    },
  })
  await harness.shim.ready
  CLEANUP.push(() => harness.shim.close())
  return harness
}

describe('WorkBuddy shim', () => {
  it('lists the catalog on /v1/models', async () => {
    const harness = await startShim(() => ({
      ok: false,
      status: 500,
      kind: 'server',
      message: 'unused',
    }))
    const response = await fetch(`${harness.shim.baseUrl()}/v1/models`, {
      headers: { authorization: `Bearer ${harness.shim.token()}` },
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { data: { id: string }[] }
    const ids = body.data.map((model) => model.id)
    expect(ids).toContain('hy3')
    expect(ids).toContain('deepseek-v4-pro')
    // The fallback roster tracks the live `cli` agent's 16 models.
    expect(ids.length).toBe(16)
    expect(ids).toContain('hy4-preview')
    expect(ids).toContain('glm-5.3')
  })

  it('streams a successful chat completion and normalizes the body', async () => {
    const harness = await startShim(() => ({
      ok: true,
      response: new Response(
        'data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n',
        {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        },
      ),
    }))
    const response = await fetch(`${harness.shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${harness.shim.token()}`,
      },
      body: JSON.stringify({
        model: 'hy3',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
        tool_choice: { type: 'auto' },
      }),
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const text = await response.text()
    expect(text).toContain('你好')
    expect(text).toContain('[DONE]')
    expect(harness.upstreamBodies.length).toBe(1)
    const forwarded = JSON.parse(harness.upstreamBodies[0] ?? '') as Record<string, unknown>
    expect(forwarded['stream']).toBe(true)
    expect(forwarded['tool_choice']).toBe('auto')
  })

  it('forwards the reasoning_effort a model picker selection sends', async () => {
    const harness = await startShim(() => ({
      ok: true,
      response: new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    }))
    const response = await fetch(`${harness.shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${harness.shim.token()}`,
      },
      body: JSON.stringify({
        model: 'glm-5.3',
        messages: [{ role: 'user', content: 'hi' }],
        reasoning_effort: 'xhigh',
      }),
    })
    expect(response.status).toBe(200)
    const forwarded = JSON.parse(harness.upstreamBodies[0] ?? '') as Record<string, unknown>
    expect(forwarded['reasoning_effort']).toBe('xhigh')
    expect(forwarded['stream']).toBe(true)
  })

  it('maps an upstream credit failure onto HTTP 402', async () => {
    const harness = await startShim(() => ({
      ok: false,
      status: 402,
      kind: 'hard_credit',
      message: '积分不足',
    }))
    const response = await fetch(`${harness.shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${harness.shim.token()}`,
      },
      body: JSON.stringify({ model: 'hy3', messages: [] }),
    })
    expect(response.status).toBe(402)
    const body = (await response.json()) as { error: { type: string; message: string } }
    expect(body.error.type).toBe('hard_credit')
    expect(body.error.message).toContain('积分不足')
  })

  it('reports the upstream display message instead of the raw JSON body', async () => {
    // Measured 2026-10-21: a restricted account answers 403 / 11140 with a
    // human-readable `displayMsg`. The host would otherwise show the whole
    // document, which says nothing the user can act on.
    const harness = await startShim(() => ({
      ok: false,
      status: 403,
      kind: 'client',
      message: JSON.stringify({
        code: 11140,
        msg: 'request illegal',
        requestId: 'f30f9a08',
        displayMsg: {
          en: 'Your account has been restricted',
          zh: '账号存在异常行为，已被限制使用',
        },
        displayTips: { zh: '如需申诉请提交反馈' },
      }),
    }))
    const response = await fetch(`${harness.shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${harness.shim.token()}`,
      },
      body: JSON.stringify({ model: 'hy3', messages: [] }),
    })
    const body = (await response.json()) as { error: { type: string; message: string } }
    expect(response.status).toBe(400)
    expect(body.error.message).toContain('账号存在异常行为，已被限制使用')
    expect(body.error.message).not.toContain('requestId')
  })

  it('keeps 401/403 out of the message unless the failure really is an auth one', async () => {
    // `dsh-llm-pi-ai` classifies by matching the message text — any mention of
    // 401/403 becomes AUTH, and the chat UI then replaces the real reason with
    // "API key is invalid". A rejected prompt or a restricted account must not
    // be reported that way, so the status stays out of the text.
    for (const failure of [
      { status: 403, kind: 'client' as const, message: 'request illegal' },
      { status: 429, kind: 'soft_rate' as const, message: 'usage exceeds frequency limit' },
      { status: 402, kind: 'hard_credit' as const, message: '积分不足' },
    ]) {
      const harness = await startShim(() => ({ ok: false, ...failure }))
      const response = await fetch(`${harness.shim.baseUrl()}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${harness.shim.token()}`,
        },
        body: JSON.stringify({ model: 'hy3', messages: [] }),
      })
      const body = (await response.json()) as { error: { message: string } }
      expect(body.error.message).not.toMatch(/\b(?:401|403)\b/)
    }
  })

  it('adds the actionable hint to a channel-gate refusal (issue #25)', async () => {
    // The raw body of a content-filter refusal reads like a transient hiccup
    // ("请重新发送"), which invites the retry that just reproduces it. The two
    // actions that help — a new conversation, an updated plugin — are added,
    // and the code stays hyphenated so an echo of this text cannot re-arm it.
    const harness = await startShim(() => ({
      ok: false,
      status: 400,
      kind: 'client',
      message: JSON.stringify({
        message: '请求被拦截，请重新发送',
        type: 'client',
        code: 'client',
      }),
    }))
    const response = await fetch(`${harness.shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${harness.shim.token()}`,
      },
      body: JSON.stringify({ model: 'hy3', messages: [] }),
    })
    const body = (await response.json()) as { error: { message: string } }
    expect(body.error.message).toContain('请求被拦截')
    expect(body.error.message).toContain('新开会话')
    expect(body.error.message).toMatch(/\b11-128\b/)
    expect(body.error.message).not.toMatch(/\b(?:401|403)\b/)
    // The running version rides along (issue #30): the same symptom has two
    // very different causes — an install older than the fix, and a residual
    // trigger after it — and without the version the user cannot tell which one
    // they are looking at, so the first thing they check is their account.
    expect(body.error.message).toContain(WORKBUDDY_BRIDGE_VERSION)
  })

  it('says "pick another model" when the plan excludes the model (issue #24)', async () => {
    // `11158` is not retryable and not fixable by topping up credit: only
    // choosing another model helps, and the upstream copy
    // ("Your account type does not support this model.") does not say so.
    const harness = await startShim(() => ({
      ok: false,
      status: 400,
      kind: 'client',
      message: JSON.stringify({
        code: 11158,
        msg: 'model [gpt-6-luna] is not allowed for user type [personal_free_user]',
        displayMsg: { en: 'Your account type does not support this model.' },
      }),
    }))
    const response = await fetch(`${harness.shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${harness.shim.token()}`,
      },
      body: JSON.stringify({ model: 'gpt-6-luna', messages: [] }),
    })
    const body = (await response.json()) as { error: { message: string } }
    expect(body.error.message).toContain('Your account type does not support this model.')
    expect(body.error.message).toContain('换用其他模型')
    expect(body.error.message).toMatch(/\b11158\b/)
    // No status digits, for the same reason as every other non-auth class.
    expect(body.error.message).not.toMatch(/\b(?:401|403)\b/)
    // Nor the channel-gate advice, which answers a different failure.
    expect(body.error.message).not.toContain('新开会话')
  })

  it('recognises the gate by its copy when the body carries no code at all', async () => {
    // Reproduced on a live CN run (2026-10-29): the refusal that reaches a user
    // is `{"message":"请求被拦截，请重新发送","type":"client","code":"client"}` —
    // the documented `11-128` is nowhere in it. A code-only detector silently
    // skips the hint for exactly the symptom issue #25 reports.
    const harness = await startShim(() => ({
      ok: false,
      status: 400,
      kind: 'client',
      message: '{"type":"client","code":"client","message":"请求被拦截，请重新发送"}',
    }))
    const response = await fetch(`${harness.shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${harness.shim.token()}`,
      },
      body: JSON.stringify({ model: 'hy3', messages: [] }),
    })
    const body = (await response.json()) as { error: { message: string } }
    expect(body.error.message).toContain('新开会话')
    expect(body.error.message).toMatch(/\b11-128\b/)
  })

  it('keeps the status on a session_dead failure, where it is the actionable fact', async () => {
    const harness = await startShim(() => ({
      ok: false,
      status: 401,
      kind: 'session_dead',
      message: 'Offline user session not found',
    }))
    const response = await fetch(`${harness.shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${harness.shim.token()}`,
      },
      body: JSON.stringify({ model: 'hy3', messages: [] }),
    })
    expect(response.status).toBe(401)
    const body = (await response.json()) as { error: { message: string } }
    expect(body.error.message).toContain('http 401')
  })

  it('answers 503 device_token when no CN device token could be produced, without auth digits', async () => {
    // The client fails closed on a 5.13.x CN desktop when no X-Device-Token can
    // be minted (sending bare would get the desktop session revoked). The shim
    // must surface it as a retryable/degraded class that is neither AUTH nor a
    // channel-gate refusal.
    const harness = await startShim(() => ({
      ok: false,
      status: 0,
      kind: 'device_token',
      message:
        'WorkBuddy CN device identity unavailable: no X-Device-Token could be produced from the installed WorkBuddy desktop Turing SDK (Turing SDK unavailable (timeout)). The request was not sent, to protect the desktop session; install or update WorkBuddy 5.13.x on Windows and retry.',
    }))
    const response = await fetch(`${harness.shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${harness.shim.token()}`,
      },
      body: JSON.stringify({ model: 'hy3', messages: [] }),
    })
    expect(response.status).toBe(503)
    const body = (await response.json()) as { error: { type: string; message: string } }
    expect(body.error.type).toBe('device_token')
    expect(body.error.message).toContain('X-Device-Token')
    expect(body.error.message).toContain('WorkBuddy 5.13')
    expect(body.error.message).toContain('WORKBUDDY_CN_DEVICE_TOKEN=off')
    expect(body.error.message).not.toMatch(/\b(?:401|403)\b/)
    expect(body.error.message).not.toContain('新开会话')
  })

  it('answers unknown routes with 404', async () => {
    const harness = await startShim(() => ({
      ok: false,
      status: 500,
      kind: 'server',
      message: 'unused',
    }))
    const response = await fetch(`${harness.shim.baseUrl()}/v1/nothing`, {
      headers: { authorization: `Bearer ${harness.shim.token()}` },
    })
    expect(response.status).toBe(404)
  })

  it('binds loopback only', async () => {
    const harness = await startShim(() => ({
      ok: false,
      status: 500,
      kind: 'server',
      message: 'unused',
    }))
    expect(harness.shim.baseUrl()).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  })

  it('rejects a non-loopback Host header (DNS rebinding)', async () => {
    const harness = await startShim(() => ({
      ok: false,
      status: 500,
      kind: 'server',
      message: 'unused',
    }))
    const port = Number(new URL(harness.shim.baseUrl()).port)
    // A rebinding page resolves evil.com to 127.0.0.1; the browser then sends
    // Host: evil.com:<port>. fetch() forbids overriding Host, so use raw http.
    const res = await rawRequest({
      port,
      method: 'GET',
      path: '/healthz',
      headers: { host: 'evil.com' },
    })
    expect(res.status).toBe(403)
    expect(res.body).toContain('host_not_allowed')
  })

  it('accepts Host with a loopback name plus port', async () => {
    const harness = await startShim(() => ({
      ok: false,
      status: 500,
      kind: 'server',
      message: 'unused',
    }))
    const port = Number(new URL(harness.shim.baseUrl()).port)
    const res = await rawRequest({
      port,
      method: 'GET',
      path: '/healthz',
      headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${harness.shim.token()}` },
    })
    expect(res.status).toBe(200)
  })

  it('rejects a browser Origin from a non-loopback site', async () => {
    const harness = await startShim(() => ({
      ok: false,
      status: 500,
      kind: 'server',
      message: 'unused',
    }))
    const port = Number(new URL(harness.shim.baseUrl()).port)
    const res = await rawRequest({
      port,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        host: `127.0.0.1:${port}`,
        origin: 'https://evil.com',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'hy3', messages: [] }),
    })
    expect(res.status).toBe(403)
    expect(res.body).toContain('origin_not_allowed')
    // Nothing reached the upstream.
    expect(harness.upstreamBodies).toHaveLength(0)
  })

  it('accepts a loopback browser Origin', async () => {
    const harness = await startShim(() => ({
      ok: true,
      response: new Response('data: [DONE]\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    }))
    const port = Number(new URL(harness.shim.baseUrl()).port)
    const res = await rawRequest({
      port,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        host: `127.0.0.1:${port}`,
        origin: 'http://127.0.0.1:3080',
        'content-type': 'application/json',
        authorization: `Bearer ${harness.shim.token()}`,
      },
      body: JSON.stringify({ model: 'hy3', messages: [] }),
    })
    expect(res.status).toBe(200)
  })

  it('rejects a chat POST with a non-JSON Content-Type (simple-request CSRF)', async () => {
    const harness = await startShim(() => ({
      ok: false,
      status: 500,
      kind: 'server',
      message: 'unused',
    }))
    const port = Number(new URL(harness.shim.baseUrl()).port)
    const res = await rawRequest({
      port,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        host: `127.0.0.1:${port}`,
        'content-type': 'text/plain',
        authorization: `Bearer ${harness.shim.token()}`,
      },
      body: JSON.stringify({ model: 'hy3', messages: [] }),
    })
    expect(res.status).toBe(415)
    expect(res.body).toContain('unsupported_media_type')
    // Nothing reached the upstream.
    expect(harness.upstreamBodies).toHaveLength(0)
  })

  it('rejects a loopback request without a bearer (local process without the secret)', async () => {
    const harness = await startShim(() => ({
      ok: false,
      status: 500,
      kind: 'server',
      message: 'unused',
    }))
    const port = Number(new URL(harness.shim.baseUrl()).port)
    // Everything else about this request is legitimate: loopback Host, no
    // Origin (a local process, not a browser), JSON body. Only the bearer is
    // missing — this is the shape a hostile local process would send.
    const res = await rawRequest({
      port,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        host: `127.0.0.1:${port}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'hy3', messages: [] }),
    })
    expect(res.status).toBe(401)
    expect(res.body).toContain('unauthorized')
    expect(harness.upstreamBodies).toHaveLength(0)
  })

  it('rejects a loopback request with a wrong bearer', async () => {
    const harness = await startShim(() => ({
      ok: false,
      status: 500,
      kind: 'server',
      message: 'unused',
    }))
    const port = Number(new URL(harness.shim.baseUrl()).port)
    const res = await rawRequest({
      port,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        host: `127.0.0.1:${port}`,
        'content-type': 'application/json',
        authorization: 'Bearer not-the-real-secret',
      },
      body: JSON.stringify({ model: 'hy3', messages: [] }),
    })
    expect(res.status).toBe(401)
    expect(harness.upstreamBodies).toHaveLength(0)
  })
})
