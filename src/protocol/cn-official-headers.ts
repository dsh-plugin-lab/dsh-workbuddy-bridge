/**
 * Official CN desktop request headers (WorkBuddy 5.13.x on Windows).
 *
 * These are not a compatibility guess: they were read from the installed
 * 5.13.2 app's own request pipeline and are what the CN gateway now sees on
 * every first-party call. The pieces:
 *
 * - `X-Client-Version` / `X-Client-Platform` / `X-Client-Product`: injected by
 *   the desktop's `app/main/client-identity.js` into first-party requests
 *   (desktop version, `windows` for win32, `WorkBuddy` as `applicationName`).
 * - The OpenAI Node SDK's `X-Stainless-*` octet (7.39.0, Node 22.21.1 on
 *   Electron 37) on chat/probe, plus the `X-Agent-*` / `X-IDE-*` /
 *   `X-Conversation-*` conversation identity and the OTel trace family.
 * - The refresh call's own identity headers (no `X-Stainless-*`, adds
 *   `X-IDE-*`, `X-CodeBuddy-Request`, `Accept-Language: zh-CN`, trace family
 *   and a 32-hex `X-Request-ID`).
 * - Billing as an AuthService axios call: `axios/1.16.1`, `X-Client-*`,
 *   `X-Request-ID`, and deliberately no trace headers.
 *
 * The device token (`X-Device-Token`) is not minted here: see
 * `cn-device-identity.ts`. These helpers only shape the per-request headers
 * once the caller has a token (or deliberately does not need one).
 *
 * @module dsh-workbuddy-bridge/cn-official-headers
 */

import { randomBytes } from 'node:crypto'
import type { CnDesktopIdentity } from './cn-device-identity.ts'

/** The three `X-Client-*` headers the desktop injects on first-party requests. */
export function cnClientIdentityHeaders(identity: CnDesktopIdentity): Record<string, string> {
  return {
    'X-Client-Version': identity.clientVersion,
    // The official mapping of `process.platform`: win32 → `windows`.
    'X-Client-Platform': identity.platform,
    'X-Client-Product': identity.product,
  }
}

/** `X-Stainless-*` octet the bundled OpenAI Node SDK 7.39.0 emits on chat. */
export function cnStainlessHeaders(): Record<string, string> {
  return {
    'X-Stainless-Retry-Count': '0',
    'X-Stainless-Timeout': '1200',
    'X-Stainless-Lang': 'js',
    'X-Stainless-Package-Version': '7.39.0',
    'X-Stainless-OS': 'Windows',
    'X-Stainless-Arch': 'x64',
    'X-Stainless-Runtime': 'node',
    'X-Stainless-Runtime-Version': 'v22.21.1',
  }
}

/** OTel / b3 trace family the desktop gateway client attaches to every call. */
export function cnTraceHeaders(): Record<string, string> {
  const traceId = randomBytes(16).toString('hex')
  const spanId = randomBytes(8).toString('hex')
  const parentSpanId = randomBytes(8).toString('hex')
  return {
    traceparent: `00-${traceId}-${spanId}-01`,
    b3: `${traceId}-${spanId}-1-${parentSpanId}`,
    'X-B3-TraceId': traceId,
    'X-B3-ParentSpanId': parentSpanId,
    'X-B3-SpanId': spanId,
    'X-B3-Sampled': '1',
    'X-Trace-ID': traceId,
  }
}

/** UUID v4 string for the conversation/request identifiers. */
export function uuidV4(): string {
  const bytes = randomBytes(16)
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** 32-hex dashless id in the shape of `uuidv7().replace(/-/g, '')`. */
export function hexId32(): string {
  const bytes = randomBytes(16)
  const now = BigInt(Date.now())
  bytes[0] = Number((now >> 40n) & 0xffn)
  bytes[1] = Number((now >> 32n) & 0xffn)
  bytes[2] = Number((now >> 24n) & 0xffn)
  bytes[3] = Number((now >> 16n) & 0xffn)
  bytes[4] = Number((now >> 8n) & 0xffn)
  bytes[5] = Number(now & 0xffn)
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  return bytes.toString('hex')
}

/**
 * Headers the official desktop adds on top of its identity to chat and probe.
 *
 * `conversationId` is the stable, session-derived id when cache affinity has
 * one; otherwise a fresh v4 UUID is minted. `X-Conversation-Message-ID` and
 * `X-Request-ID` carry the same value, as in the desktop.
 */
export function cnChatIdentityHeaders(
  identity: CnDesktopIdentity,
  conversationId?: string,
): Record<string, string> {
  const messageId = hexId32()
  const conversation =
    conversationId === undefined || conversationId === '' ? uuidV4() : conversationId
  return {
    'X-Client-Version': identity.clientVersion,
    'X-Client-Platform': identity.platform,
    'X-Client-Product': identity.product,
    'X-Agent-Intent': 'craft',
    'X-Agent-Purpose': 'conversation',
    'X-Agent-Type': 'main',
    'X-Agent-Runtime': 'local-agent',
    'X-Agent-Core': 'agent-cli',
    'x-codebuddy-request': '1',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': identity.clientVersion,
    'X-Private-Data': 'true',
    'X-Conversation-ID': conversation,
    'X-Conversation-Request-ID': hexId32(),
    'X-Root-Request-ID': conversation,
    'X-Conversation-Message-ID': messageId,
    'X-Request-ID': messageId,
    ...cnStainlessHeaders(),
    ...cnTraceHeaders(),
  }
}

/** Headers the official desktop adds on top of its identity to refresh. */
export function cnRefreshIdentityHeaders(identity: CnDesktopIdentity): Record<string, string> {
  return {
    'X-Client-Version': identity.clientVersion,
    'X-Client-Platform': identity.platform,
    'X-Client-Product': identity.product,
    'X-CodeBuddy-Request': '1',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': identity.clientVersion,
    'X-Request-ID': hexId32(),
    'Accept-Language': 'zh-CN',
    Accept: 'application/json',
    ...cnTraceHeaders(),
  }
}

/** Headers the official desktop adds on top of its identity to billing/catalog. */
export function cnServiceHeaders(identity: CnDesktopIdentity): Record<string, string> {
  return {
    ...cnClientIdentityHeaders(identity),
    'User-Agent': 'axios/1.16.1',
    'X-Request-ID': hexId32(),
  }
}
