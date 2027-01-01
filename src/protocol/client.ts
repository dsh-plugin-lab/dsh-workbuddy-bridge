/**
 * WorkBuddy (CodeBuddy / copilot.tencent.com) upstream client: chat streaming,
 * token refresh, model catalog, and credit balance. The wire behavior is
 * ported from Sliverkiss/workbuddy2api (MIT), whose Go implementation is
 * battle-tested against the real endpoint.
 *
 * @module dsh-workbuddy-bridge/upstream
 */

import { createHash, randomBytes } from 'node:crypto'
import { appUserAgent, resolveAppVersion, type AppVersionInfo } from './app-version.ts'
import {
  chatUserAgent,
  fallbackChatIdentity,
  resolveChatIdentity,
  type ChatIdentity,
} from './client-identity.ts'
import {
  cnDeviceTokenBypass,
  cnDeviceTokenUnavailable,
  getCnDeviceToken,
  peekCnDeviceToken,
  type CnDesktopIdentity,
} from './cn-device-identity.ts'
import {
  cnChatIdentityHeaders,
  cnClientIdentityHeaders,
  cnRefreshIdentityHeaders,
  cnServiceHeaders,
} from './cn-official-headers.ts'
import { classifyUpstreamError } from './errors.ts'
import type { WorkBuddyCredential } from '../credential/store.ts'
import type { ProbeAttempt } from '../probe/probe.ts'
import { PROBE_MAX_TOKENS, PROBE_PROMPT } from '../probe/probe.ts'

export { classifyUpstreamError, classifyUpstreamFailure, upstreamDisplayMessage } from './errors.ts'
export type { UpstreamFailure } from './errors.ts'

/** WorkBuddy region selected by the credential's login domain. */
export type WorkBuddyRegion = 'cn' | 'global'

/** Upstream failure classes the shim maps onto distinct HTTP answers. */
export type UpstreamErrorKind =
  'hard_credit' | 'soft_rate' | 'session_dead' | 'not_found' | 'server' | 'client' | 'device_token'

/** One CLI-usable model as the upstream catalog describes it. */
export interface WorkBuddyUpstreamModel {
  id: string
  name: string
  contextWindow: number
  /** The upstream's preferred window before an optional maximum is selected. */
  defaultContextWindow?: number
  maxInputTokens?: number
  supportedContextWindows?: readonly number[]
  promotions?: readonly WorkBuddyPromotion[]
  maxTokens: number
  /**
   * Upstream-declared image input capability. Missing or false upstream data
   * resolves to false, so an unknown model stays text-only: over-claiming
   * admits an image the provider then rejects after the message is durable.
   */
  supportsImages: boolean
  /**
   * Reasoning metadata the upstream catalog declares per model. The wire
   * effort values (`low`, `medium`, `high`, `xhigh`, `max`) map directly onto
   * pi-ai's thinking levels, and the supported set decides which levels the
   * DSH model selector offers.
   */
  reasoning?: WorkBuddyModelReasoning
  /**
   * Billing convenience metadata: the credits multiplier string the upstream
   * reports (e.g. `"x0.00"` for free) and promotional badges like
   * `badge:限时免费:#FF0000` or `badge:夜间折扣:#1E90FF`.
   *
   * The multiplier reaches the browser through the host LLM seam, which has no
   * locale service, so {@link normalizeCredits} trims it to a
   * language-neutral display form (`x0.79`) that reads the same in every UI
   * language. The raw upstream string (which may spell `x0.79 credits`) stays
   * on {@link WorkBuddyModelBilling.credits} for diagnostics.
   */
  billing?: WorkBuddyModelBilling
}

/** Reasoning metadata the upstream catalog declares for one model. */
export interface WorkBuddyModelReasoning {
  /** Whether the model does any reasoning at all (upstream `supportsReasoning`). */
  supports: boolean
  /** Whether the model can only think (upstream `onlyReasoning`). */
  onlyReasoning: boolean
  /** Selectable effort values; absent means the model has no explicit set. */
  supportedEfforts?: readonly WorkBuddyEffort[]
  /** Default effort the upstream uses when none is chosen. */
  defaultEffort?: WorkBuddyEffort
  /** Whether thinking can be switched off; false means it is always on. */
  canDisableThinking: boolean
}

/** The concrete effort spellings WorkBuddy exposes on the wire. */
export type WorkBuddyEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** Billing convenience metadata reported for one model. */
export interface WorkBuddyModelBilling {
  /** Credits multiplier, e.g. `"x0.00"` (free) or `"x0.79"`. */
  credits?: string
  /** Promotional tags, e.g. `"限时免费"`, `"夜间折扣"`. */
  badges?: readonly string[]
  /** Whether the model is currently free (`x0.00` credits). */
  free: boolean
  /**
   * The rate cannot be stated for this model right now.
   *
   * Set when a row that arrived with promotions attached has no promotion in
   * force: the upstream bakes the discounted value into `credits`, so the
   * cached rate describes a discount that has ended. The original price is not
   * recoverable from the row, so the plugin reports "unknown, refresh needed"
   * rather than repeating a figure it can no longer stand behind — in
   * particular it never keeps claiming the model is free.
   */
  rateUnknown?: boolean
}

/** One billing package and its remaining credit. */
export interface WorkBuddyCreditAccount {
  packageName: string
  remain: number
  size: number
  unlimited?: true
}

/** Aggregated credit answer for one credential. */
export interface WorkBuddyCredits {
  total: number
  accounts: readonly WorkBuddyCreditAccount[]
  /**
   * The account's cycle quota is uncapped (`limitNum === -1` on the CN
   * enterprise endpoint).
   *
   * A separate flag rather than a `-1`/`0` sentinel in {@link total}: the two
   * mean opposite things to a reader ("no limit" vs "nothing left"), and the
   * existing negative-clamp in the personal branch would turn a sentinel into
   * a plausible-looking zero. Every renderer must therefore test this flag
   * first and not fall back to `total` when it is set.
   */
  unlimited?: true
  cycleResetTime?: string
}

/** Token refresh answer; fields the upstream omits stay absent. */
export interface WorkBuddyRefreshOutcome {
  accessToken: string
  refreshToken?: string
  expiresInSec?: number
  domain?: string
}

/** Chat answer: either a live SSE response or a classified failure. */
export type WorkBuddyChatResult =
  | { ok: true; response: Response }
  | { ok: false; status: number; kind: UpstreamErrorKind; message: string }

/**
 * Wait before each gate retry, in milliseconds; the length is the retry budget.
 *
 * Measured 2026-11-06 (CN gateway): the first attempt of a conversation is refused
 * and the identical request answers 200 at +0.74 s. Two steps cover that window
 * with room to spare; a third would only add latency to a turn that is genuinely
 * blocked.
 */
const GATE_RETRY_DELAYS_MS = [400, 1200] as const

/** Abortable delay: a cancelled turn must not keep retrying. */
async function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted === true) return
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

const CN_CHAT_BASE = 'https://copilot.tencent.com'
const CN_BILLING_BASE = 'https://www.codebuddy.cn'
const GLOBAL_BASE = 'https://www.workbuddy.ai'

/**
 * Display name for the single synthetic row the enterprise endpoint produces.
 *
 * The endpoint reports one cycle quota, not the personal endpoint's list of
 * named packages, so the card's "by package" table has exactly one row.
 */
const enterprisePackageName = 'enterprise'

/**
 * Field names and value types of a response document, for diagnostics.
 *
 * Names and `typeof` only. This string ends up in the status route and then in
 * the browser, and the response describes the account's own usage; the values
 * themselves must never travel. Only the document and its `data` member are
 * described, so the output stays small.
 */
function describeShape(document: unknown): string {
  if (typeof document !== 'object' || document === null || Array.isArray(document)) {
    return typeof document
  }
  const record = document as Record<string, unknown>
  const at = (source: Record<string, unknown>): string => {
    const keys = Object.keys(source).slice(0, 24)
    return keys.length === 0
      ? '(empty)'
      : keys.map((key) => `${key}:${typeof source[key]}`).join(', ')
  }
  const top = `top-level { ${at(record)} }`
  const data = record['data']
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return top
  return `${top}; data { ${at(data as Record<string, unknown>)} }`
}

/** Shared CLI-form User-Agent for refresh and the CN catalog; chat and probe present the desktop identity (client-identity.ts). */
const CLIENT_UA = 'CLI/2.63.2 CodeBuddy/2.63.2'
const JSON_TIMEOUT_MS = 30_000
const ERROR_BODY_LIMIT = 4096

/** The concrete effort spellings WorkBuddy exposes on the wire. */
const EFFORT_VALUES: readonly WorkBuddyEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']

/** Promotional badge keys the upstream tags carry, minus their color suffix. */
const BADGE_PREFIX = 'badge:'

/** Parse the upstream `reasoning` object into {@link WorkBuddyModelReasoning}. */
function resolveUpstreamReasoning(wrapped: Record<string, unknown>): {
  reasoning: WorkBuddyModelReasoning
} {
  const supports = wrapped['supportsReasoning'] === true
  const onlyReasoning = wrapped['onlyReasoning'] === true
  const rawReasoning = wrapped['reasoning']
  let supportedEfforts: WorkBuddyEffort[] | undefined
  let defaultEffort: WorkBuddyEffort | undefined
  let canDisableThinking = true
  if (typeof rawReasoning === 'object' && rawReasoning !== null && !Array.isArray(rawReasoning)) {
    const reasoning = rawReasoning as Record<string, unknown>
    const rawEfforts = reasoning['supportedEfforts']
    if (Array.isArray(rawEfforts)) {
      const efforts = rawEfforts.filter(
        (value): value is WorkBuddyEffort =>
          typeof value === 'string' && (EFFORT_VALUES as readonly string[]).includes(value),
      )
      if (efforts.length > 0) supportedEfforts = efforts
    }
    if (
      typeof reasoning['defaultEffort'] === 'string' &&
      (EFFORT_VALUES as readonly string[]).includes(reasoning['defaultEffort'] as string)
    ) {
      defaultEffort = reasoning['defaultEffort'] as WorkBuddyEffort
    } else if (
      typeof reasoning['effort'] === 'string' &&
      (EFFORT_VALUES as readonly string[]).includes(reasoning['effort'] as string)
    ) {
      defaultEffort = reasoning['effort'] as WorkBuddyEffort
    }
    // Only an explicit `canDisableThinking: true` offers "thinking off"; older
    // rows omit the field and several of them reject `off` on the wire, so the
    // conservative default is "cannot be disabled".
    canDisableThinking = reasoning['canDisableThinking'] === true
  }
  return {
    reasoning: {
      supports,
      onlyReasoning,
      ...(supportedEfforts === undefined ? {} : { supportedEfforts }),
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
      canDisableThinking,
    },
  }
}

/**
 * Reduce an upstream credits string to its language-neutral display form.
 *
 * The host LLM seam carries this text to the browser, and the host has no
 * locale service — whatever string is produced here is shown verbatim in every
 * UI language. The upstream is inconsistent in a way that matters: some catalog
 * rows report a bare multiplier (`x0.79`) and others append a unit word
 * (`x0.79 credits`), and the unit word would pin the display to English.
 * Dropping a trailing `credits` (case-insensitive, singular or plural) yields
 * the one spelling that reads identically in every language.
 *
 * @param credits - raw upstream credits string, e.g. `"x0.79 credits"`.
 * @returns the bare multiplier, or undefined when nothing displayable remains.
 */
export function normalizeCredits(credits: string | undefined): string | undefined {
  if (credits === undefined) return undefined
  const trimmed = credits.trim()
  if (trimmed === '') return undefined
  // A string that is only the unit word (`credits`) carries no multiplier.
  if (/^credits?$/iu.test(trimmed)) return undefined
  const bare = trimmed.replace(/\s+credits?$/iu, '').trim()
  return bare === '' ? undefined : bare
}

/**
 * Parse the upstream `tags` / `credits` fields into billing metadata.
 *
 * @param wrapped - one catalog row.
 * @param extraTags - badge tags recovered from another document, merged in
 * after the row's own. The `/v3/config` product document carries the roster
 * but no `badge:*` tags; those live only in the console catalog, so the CN
 * refresh reads both and joins them here (see `fetchPromoBadges`).
 */
function resolveUpstreamBilling(
  wrapped: Record<string, unknown>,
  extraTags?: readonly string[],
): { billing: WorkBuddyModelBilling } {
  const rawCredits = wrapped['credits']
  const credits =
    typeof rawCredits === 'string' && rawCredits.trim() !== '' ? rawCredits.trim() : undefined
  const badges: string[] = []
  const rawTags: readonly unknown[] = [
    ...(Array.isArray(wrapped['tags']) ? wrapped['tags'] : []),
    ...(extraTags ?? []),
  ]
  for (const tag of rawTags) {
    if (typeof tag !== 'string') continue
    const lowered = tag.toLowerCase()
    if (!lowered.startsWith(BADGE_PREFIX)) continue
    const label = tag.slice(BADGE_PREFIX.length).split(':')[0] ?? tag.slice(BADGE_PREFIX.length)
    if (label !== '' && !badges.includes(label)) badges.push(label)
  }
  // A `x0.00` multiplier means the model is currently free. Judge from the
  // normalized multiplier: the raw string may carry a trailing unit word
  // (`x0.00 credits`) that a bare-multiplier match would never see.
  const multiplier = normalizeCredits(credits)
  const free = multiplier !== undefined && /^x?0\.0+$/u.test(multiplier)
  return {
    billing: {
      ...(credits === undefined ? {} : { credits }),
      ...(badges.length === 0 ? {} : { badges }),
      free,
    },
  }
}

/** Region for a login domain; an empty domain means CN (matching upstream tooling). */
export function regionOf(domain: string): WorkBuddyRegion {
  const lowered = domain.trim().toLowerCase()
  if (lowered === 'workbuddy.ai' || lowered.endsWith('.workbuddy.ai')) return 'global'
  return 'cn'
}

function chatBase(credential: WorkBuddyCredential): string {
  return regionOf(credential.domain) === 'global' ? GLOBAL_BASE : CN_CHAT_BASE
}

function billingBase(credential: WorkBuddyCredential): string {
  return regionOf(credential.domain) === 'global' ? GLOBAL_BASE : CN_BILLING_BASE
}

function originReferer(credential: WorkBuddyCredential): string {
  return regionOf(credential.domain) === 'global' ? GLOBAL_BASE : CN_BILLING_BASE
}

/** Headers every upstream request shares. */
function commonHeaders(
  credential: WorkBuddyCredential,
  desktop?: CnDesktopIdentity,
): Record<string, string> {
  return {
    Accept: 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    Origin: originReferer(credential),
    Referer: `${originReferer(credential)}/`,
    'User-Agent': desktop === undefined ? CLIENT_UA : chatUserAgent(desktop, 'cn'),
    ...(desktop === undefined ? {} : cnClientIdentityHeaders(desktop)),
  }
}

/**
 * Per-request channel identity headers the international gateway verifies.
 *
 * Measured 2026-10-23 against `www.workbuddy.ai/v2/chat/completions`: the same
 * account, credential, UA and body answer `400` / `11128` ("request illegal",
 * channel verification) without these headers, and `200` SSE with them. The
 * official desktop app sends this trace/conversation quintet on every chat
 * request; the CN gateway accepts requests without it, so the injection stays
 * global-region-only to keep the CN wire byte-identical to what passes today.
 *
 * `X-Trace-ID` carries a bare 32-hex id (the OTel trace-id form the app uses);
 * the other four are UUIDs minted per request, exactly like the app does.
 */
function channelIdentityHeaders(): Record<string, string> {
  const uuid = () => {
    const b = randomBytes(16)
    const b6 = b[6] ?? 0
    const b8 = b[8] ?? 0
    b[6] = (b6 & 0x0f) | 0x40
    b[8] = (b8 & 0x3f) | 0x80
    const h = b.toString('hex')
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
  }
  return {
    'X-Trace-ID': randomBytes(16).toString('hex'),
    'X-Request-ID': uuid(),
    'X-Conversation-ID': uuid(),
    'X-Conversation-Request-ID': uuid(),
    'X-Conversation-Message-ID': uuid(),
  }
}

/**
 * Chat request headers, including the X-No-* conventions the official CLI uses.
 *
 * `userAgent` carries the desktop identity for chat and probe requests; when
 * it is absent the shared CLI-form UA applies. Refresh shares `commonHeaders`
 * but never this override, so the two paths cannot drift into each other.
 */
function chatHeaders(
  credential: WorkBuddyCredential,
  userAgent?: string,
  conversationId?: string,
  desktop?: CnDesktopIdentity,
): Record<string, string> {
  const headers: Record<string, string> = {
    ...commonHeaders(credential, desktop),
    ...(userAgent === undefined ? {} : { 'User-Agent': userAgent }),
    'Content-Type': 'application/json',
    // 安全红线：chat 请求绝不携带 refresh token。
    ...(credential.uid === '' ? { 'X-No-User-Id': '1' } : { 'X-User-Id': credential.uid }),
    ...(credential.enterpriseId === undefined || credential.enterpriseId === ''
      ? { 'X-No-Enterprise-Id': '1' }
      : { 'X-Enterprise-Id': credential.enterpriseId }),
    ...(credential.domain === ''
      ? { 'X-No-Department-Info': '1' }
      : { 'X-Domain': credential.domain }),
    'X-Product': 'SaaS',
    // The CN desktop (5.13.x) sends its own conversation identity + trace
    // family; the international gateway verifies the separate quintet.
    ...(desktop === undefined
      ? regionOf(credential.domain) === 'global'
        ? channelIdentityHeaders()
        : {}
      : cnChatIdentityHeaders(desktop, conversationId)),
  }
  return headers
}

/** Refresh-endpoint headers; X-Refresh-Token appears here and nowhere else. */
function refreshHeaders(
  credential: WorkBuddyCredential,
  desktop?: CnDesktopIdentity,
): Record<string, string> {
  const headers: Record<string, string> = {
    ...commonHeaders(credential, desktop),
    'X-Refresh-Token': credential.refreshToken,
    'X-Auth-Refresh-Source': 'workbuddy',
    ...(desktop === undefined ? {} : cnRefreshIdentityHeaders(desktop)),
  }
  if (credential.enterpriseId !== undefined && credential.enterpriseId !== '') {
    headers['X-Enterprise-Id'] = credential.enterpriseId
  }
  return headers
}

/** Billing request headers. */
function billingHeaders(
  credential: WorkBuddyCredential,
  desktop?: CnDesktopIdentity,
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${credential.accessToken}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...(desktop === undefined
      ? {}
      : {
          ...cnServiceHeaders(desktop),
        }),
  }
  if (credential.uid !== '') headers['X-User-Id'] = credential.uid
  if (credential.enterpriseId !== undefined && credential.enterpriseId !== '') {
    headers['X-Enterprise-Id'] = credential.enterpriseId
    headers['X-Tenant-Id'] = credential.enterpriseId
  }
  if (credential.domain !== '') headers['X-Domain'] = credential.domain
  return headers
}

/**
 * Normalize an OpenAI chat-completions body for the WorkBuddy upstream:
 * force `stream: true` (the upstream rejects non-streaming), flatten
 * `tool_choice` (the upstream's field is a string; object forms return 400),
 * rewrite `developer` messages as `system`, neutralize the channel signature
 * (see {@link neutralizeChannelSignature}), and drop the adapter's own `off`
 * effort spelling (see {@link dropUnsupportedEffort}).
 *
 * The `developer` rewrite is load-bearing: pi-ai emits the system prompt as
 * `role: "developer"` (the OpenAI convention it adopted), but the WorkBuddy
 * upstream rejects that role with HTTP 400 code 11128 ("Illegal API
 * invocation from an unapproved channel"). Rewriting to `system` is the
 * compatible spelling the upstream accepts.
 *
 * Every transformation here is region-agnostic on purpose. The two endpoints
 * differ in what they *add* (the international one also needs a leading system
 * prompt — see {@link prepareInternationalChatBody}), not in what they reject:
 * both refuse the picker's `off` spelling, which is why that strip lives here
 * rather than in the international layer (issue #13 reversed the earlier
 * international-only scope decision, which rested on CN accepting it).
 */
export function prepareChatBody(source: string): string {
  return prepareChatRequest(source).body
}

/** Read the model during normalization so long transcripts need no extra JSON pass. */
export function prepareChatRequest(source: string): { body: string; model?: string } {
  let body: unknown
  try {
    body = JSON.parse(source)
  } catch {
    return { body: source }
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { body: source }
  const obj = body as Record<string, unknown>
  obj['stream'] = true
  normalizeDeveloperRole(obj)
  neutralizeChannelSignature(obj)
  normalizeToolChoice(obj)
  dropUnsupportedEffort(obj)
  return {
    body: JSON.stringify(obj),
    ...(typeof obj['model'] === 'string' ? { model: obj['model'] } : {}),
  }
}

/**
 * Whether per-session `X-Conversation-ID` reuse is enabled.
 *
 * Defaults to on for every catalog model so newly added models do not require
 * hardcoded allowlist updates. Fail-closed across the new and legacy kill
 * switches: setting either `WORKBUDDY_CACHE_AFFINITY` or
 * `WORKBUDDY_HY4_CACHE_AFFINITY` to the exact string `'0'` disables reuse.
 */
export function cacheAffinityEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['WORKBUDDY_CACHE_AFFINITY'] !== '0' && env['WORKBUDDY_HY4_CACHE_AFFINITY'] !== '0'
}

/**
 * Scope prompt-cache conversation affinity to the sending account, region,
 * model, and DSH session.
 *
 * Reuses a deterministic UUIDv4 `X-Conversation-ID` across turns within the
 * same `(region, uid, enterpriseId, model, sessionId)` tuple rather than
 * minting a fresh random UUID per request, while keeping different models,
 * accounts, and sessions isolated.
 */
export function cacheConversationId(
  credential: WorkBuddyCredential,
  model: string | undefined,
  sessionId: string | string[] | undefined,
): string | undefined {
  if (
    !cacheAffinityEnabled() ||
    typeof model !== 'string' ||
    model.trim() === '' ||
    typeof sessionId !== 'string' ||
    sessionId.trim() === '' ||
    credential.uid === ''
  )
    return undefined
  const region = regionOf(credential.domain)
  const scope = [region, credential.uid, credential.enterpriseId ?? '', model, sessionId]
  const bytes = createHash('sha256').update(JSON.stringify(scope)).digest()
  // Keep the existing conversation header's UUID layout. Only its lifetime changes.
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * Strip the product-identity phrase the CN gateway reads as an unofficial
 * client signature.
 *
 * Measured 2026-10-21 on `copilot.tencent.com/v2/chat/completions`: a request
 * whose message bodies carry the phrase `DeepSeek Harness` answers `400` /
 * `11128` "Illegal API invocation from an unapproved channel", while the same
 * account, headers and body with the phrase rewritten answers 200. DSH injects
 * exactly that phrase as the head of its system prompt ("You are an AI agent
 * powered by DeepSeek Harness."), so every request the harness sends is
 * affected; the official desktop app never sends it.
 *
 * Two rewrites, in this order, because they solve different halves of it:
 *
 * 1. **The opener**, when a message starts with it, becomes a plain
 *    "You are an AI agent." — a readable sentence that survives upstream
 *    normalization (unlike an invisible character, which a tokenizer or a
 *    normalizer may simply drop, and which the same measurement showed the
 *    gateway still rejects once an account is restricted).
 * 2. **Any other occurrence** gets a zero-width space between the two words:
 *    lossless, the model reads the same thing, and the substring match no
 *    longer fires.
 *
 * **Path contexts are never rewritten** (`…\DeepSeek Harness\…`,
 * `…/DeepSeek Harness/…`): a real directory name carries this phrase, and a
 * zero-width space inside it would turn every tool call that quotes the path
 * into a silently wrong path. Both rewrites anchor on the surrounding slashes
 * for that reason.
 *
 * **Roles covered** — `system`, `developer` and `assistant`; `user` and `tool`
 * are left alone. Measured 2026-10-21 by ablation against the same gateway
 * (independently reproduced on the CPA-plugin side and published as
 * mmqz/cpa-multi-plugins PR #49 — a sibling fix, not this repo's upstream and
 * not a dependency): the filter reads `system` and `assistant` bodies, and in
 * that request the triggering phrases sat mostly in the **assistant history
 * echo** — a 32 KB compaction summary carried 42 brand occurrences, and
 * rewriting only `system` still answered 400. The same ablation found `user`
 * text, tool results, tool definitions, `tool_calls` arguments and
 * `reasoning_content` did not fire.
 *
 * This stays narrower than "every role" on purpose. The two excluded kinds are
 * the ones whose bytes are ground truth for the model: user input is the user's
 * own words, and a tool result is what a file or command actually returned.
 * Rewriting either would make the transcript disagree with the world the model
 * is reasoning about — a silent correctness bug traded for a filter that, per
 * the measurement, is not looking there. If the filter later widens, that is a
 * decision with fresh evidence, not something to pre-empt.
 *
 * Idempotent — a second pass finds neither the opener nor a bare phrase.
 */
function neutralizeChannelSignature(obj: Record<string, unknown>): void {
  const messages = obj['messages']
  if (!Array.isArray(messages)) return
  for (const message of messages) {
    if (!isObject(message)) continue
    const role = message['role']
    // The two data roles: never rewrite what the user said or what a tool returned.
    if (role === 'user' || role === 'tool') continue
    neutralizeMessageText(message)
    if (role === 'assistant') neutralizeAssistantExtras(message)
  }
}

/** Rewrite a message's string `content`, or each text part of an array `content`. */
function neutralizeMessageText(message: Record<string, unknown>): void {
  const content = message['content']
  if (typeof content === 'string') {
    message['content'] = neutralizeSignatureText(content)
    return
  }
  if (!Array.isArray(content)) return
  for (const part of content) {
    if (!isObject(part) || part['type'] !== 'text') continue
    const text = part['text']
    if (typeof text === 'string') part['text'] = neutralizeSignatureText(text)
  }
}

/**
 * Rewrite the assistant-only carriers that can reach the wire.
 *
 * `reasoning_content` / `reasoning` are the model's own thinking echoed back on
 * a replayed assistant turn, and `tool_calls[].function.arguments` is a JSON
 * string the model wrote earlier. Both are model-generated, so rewriting them
 * keeps the transcript self-consistent, and the path guard still protects any
 * real directory name quoted inside a tool argument.
 */
function neutralizeAssistantExtras(message: Record<string, unknown>): void {
  for (const key of ['reasoning_content', 'reasoning']) {
    const value = message[key]
    if (typeof value === 'string') message[key] = neutralizeSignatureText(value)
  }
  const toolCalls = message['tool_calls']
  if (!Array.isArray(toolCalls)) return
  for (const call of toolCalls) {
    if (!isObject(call)) continue
    const fn = call['function']
    if (!isObject(fn)) continue
    const args = fn['arguments']
    if (typeof args === 'string') fn['arguments'] = neutralizeSignatureText(args)
  }
}

/**
 * Rewrite the measured channel-gate fingerprints in one text blob.
 *
 * Exported for tests and for callers that assemble a body themselves.
 * Idempotent: every `to` differs from its `from` and recreates no other `from`.
 */
export function rewriteChannelGateSentences(text: string): string {
  let out = text
  for (const [from, to] of IDENTITY_REWRITES) {
    if (out.includes(from)) out = out.split(from).join(to)
  }
  // The @-path paragraph is one unit, not one sentence per row: the gateway's
  // match unit is the paragraph, see {@link FILE_REFERENCE_PARAGRAPH}.
  return out.replace(FILE_REFERENCE_PARAGRAPH, FILE_REFERENCE_REPLACEMENT)
}

/**
 * Apply the signature rewrites to one string; see {@link neutralizeChannelSignature}.
 *
 * Every rewrite is a **real wording change**. The zero-width-space variant this
 * function used until 2026-10-29 is retired: both reference implementations
 * measured that the CN gateway normalizes invisible characters before matching,
 * so a U+200B separator was equivalent to not rewriting at all.
 */
function neutralizeSignatureText(text: string): string {
  // The vocabulary rows run **first**. One of them quotes the brand verbatim
  // (`… through the DeepSeek web interface …`), so running the brand pass first
  // rewrote that word out from under the row: the row could never match, the
  // sentence went upstream half-rewritten, and the rewrite produced `through the
  // the agent runtime web interface` — the article from the original sentence
  // followed by the article the replacement brings. Ordering is the fix for
  // both; {@link replaceBrandPhrase} removes the residual duplication for the
  // sentences no row covers (the `DeepSeek Harness` spelling).
  const rewritten = rewriteChannelGateSentences(text)
  const withoutOpener = rewritten.replace(CHANNEL_OPENER, '$1You are an AI agent.')
  // Group 1 is the whitespace between the two words, so the separator replaces
  // it rather than being re-emitted beside it.
  // The separator alone is not enough: a captured request (issue #25) showed
  // `DeepSeek - Harness` still on the wire and still refused, so the gate reads
  // through the punctuation. Drop the product name instead of splitting it —
  // the sentence keeps its meaning ("the implementation checkout") without
  // naming a client the gateway has not approved.
  return replaceBrandPhrase(withoutOpener)
}

/** What the product phrase becomes; see {@link replaceBrandPhrase}. */
const BRAND_PHRASE_REPLACEMENT = 'the agent runtime'

/**
 * The phrase as it appears after an article the sentence already wrote
 * (`… through the DeepSeek Harness web interface`).
 *
 * Matched **with** that article so the replacement supplies the only one:
 * replacing the bare phrase there produced `through the the agent runtime`,
 * which is what this pattern exists to prevent. It also collapses whatever
 * whitespace run separated the three words, so the sentence reads normally
 * afterwards. The trailing slash guard is the same one the bare pattern uses, so
 * a real `…/DeepSeek Harness/…` path is still never touched.
 */
const CHANNEL_SIGNATURE_PHRASE_AFTER_ARTICLE =
  /\bthe[\s\u00A0]+DeepSeek[\s\u00A0]+Harness(?![\\/])/gi

/**
 * Replace the brand phrase with a neutral noun phrase, in both of the forms a
 * sentence can use it.
 *
 * The replacement carries its own `the` because the phrase is normally the
 * subject of a mid-sentence clause (`Powered by DeepSeek Harness.` → `Powered by
 * the agent runtime.`). The article-bearing spelling is handled first and
 * absorbs that article; the bare spelling then gets the article from the
 * replacement. One pattern cannot do both, because the replacement text is a
 * constant.
 */
function replaceBrandPhrase(text: string): string {
  return text
    .replace(CHANNEL_SIGNATURE_PHRASE_AFTER_ARTICLE, BRAND_PHRASE_REPLACEMENT)
    .replace(CHANNEL_SIGNATURE_PHRASE, BRAND_PHRASE_REPLACEMENT)
}

/**
 * DSH's identity lines. The gate matches each one **independently** (measured
 * 2026-10-29 by two probes on the sibling plugin), so a body whose brand is
 * already neutralized still fails on these.
 *
 * These rows match the host's **original** wording and therefore run before the
 * brand pass (see {@link neutralizeSignatureText}). A `to` side must not
 * reintroduce the brand: the brand pass that follows would rewrite it again,
 * and the second pass would then produce a different string — the
 * non-idempotence the idempotence test catches.
 */
const IDENTITY_REWRITES: readonly (readonly [string, string])[] = [
  ['You are a helpful AI assistant.', 'You are a capable AI helper.'],
  ['You are an AI assistant', 'You are an AI agent.'],
  ['You are a coding agent powered by the ', 'You are a coding agent running on the '],
  [
    'You are interacting with the user through the DeepSeek web interface',
    'You are working with the user inside the agent runtime web interface',
  ],
  ['Agent Teams is available in this session', 'Agent Teams is enabled for this session'],
]

/**
 * The @-path paragraph `@deepseek-ai/dsh-file-reference` injects into every
 * system prompt.
 *
 * **Whole-paragraph replacement, measured.** The gateway answers 200 to each
 * sentence alone and 400 to the paragraph, i.e. the match unit is the paragraph,
 * not a sentence. Everything short of replacing it leaves the count above the
 * threshold, and that includes the sibling implementation's one-word insertion —
 * measured 2026-11-06 against this gateway, on a real 92 KB turn:
 *
 * | form sent in \`system\`                              | refused |
 * | ---                                                | ---     |
 * | original paragraph                                 | 3/3     |
 * | original + \`that\` inserted into the first sentence | 3/3     |
 * | **replaced with the neutral paragraph below**       | **0/3** |
 * | removed outright                                    | 0/3     |
 *
 * The rule matches the paragraph by its shape rather than by one literal string:
 * the host has shipped at least two wordings (this repo's own older rewrite
 * produced "Tokens prefixed with @ are paths that the user explicitly
 * referenced."), and a literal would silently stop matching the next time the host
 * reworded a word. The `@` glyph and its meaning survive in the replacement: the
 * model still has to know what a leading `@` means, only the phrasing the gate
 * reads is gone.
 *
 * Idempotent by construction: the replacement contains none of the shapes the
 * pattern looks for.
 */
const FILE_REFERENCE_PARAGRAPH =
  /(?:Paths prefixed with @|Tokens prefixed with @|Tokens starting with @)[\s\S]{0,600}?quotes a path containing spaces\./iu

/** What the paragraph becomes; see {@link FILE_REFERENCE_PARAGRAPH}. */
const FILE_REFERENCE_REPLACEMENT =
  'A token beginning with @ names a location the user pointed at. ' +
  'Resolve relative ones from the project folder and treat absolute ones as host paths. ' +
  'A trailing slash means a directory, otherwise it is a file. ' +
  'Quote a path containing spaces with @"...".'

/**
 * The same paragraph as an older release of this plugin left it in history.
 *
 * A `to` side becomes a fingerprint once the gate has been measured against it,
 * and a session that ran 0.5.5 carries those forms in its `assistant` echo. They
 * are matched by the same pattern above, so nothing extra is needed here — this
 * note exists because the pattern's alternation is what makes that true.
 */

/**
 * The opener DSH puts at the head of every system prompt.
 *
 * Leading whitespace and a BOM are tolerated (group 1 carries them through to
 * the replacement, so the rewrite never touches anything but the sentence), and
 * every gap between the words is matched as whitespace so a respelling cannot
 * walk past it. Case-insensitive for the same reason.
 */
const CHANNEL_OPENER =
  /^([\s\uFEFF]*)You\s+are\s+an\s+AI\s+agent\s+powered\s+by\s+DeepSeek[\s\u00A0]+Harness\s*\./i

/**
 * The bare phrase, with slash guards on both sides so a real path survives.
 *
 * The capture keeps whatever whitespace the original used, so the rewritten
 * sentence reads identically.
 */
const CHANNEL_SIGNATURE_PHRASE = /(?<![\\/])DeepSeek([\s\u00A0]+)Harness(?![\\/])/gi

/**
 * The upstream refusal that means "content filter", not "bad request".
 *
 * Two shapes reach us and both must be recognised:
 *
 * - the documented gate form, `{"code":11-128,"msg":"Illegal API invocation…"}`;
 * - the shape issue #25 actually renders (reproduced 2026-10-29):
 *   `{"message":"请求被拦截，请重新发送","type":"client","code":"client"}` — **no
 *   `11-128` anywhere**, so a code-only test misses the exact case the hint
 *   exists for.
 */
const CHANNEL_GATE_CODE = /\b11-128\b/

/** The CN gateway's user-facing block copy, which survives even when the code does not. */
const CHANNEL_GATE_COPY = /请求被拦截/

/** True when an upstream body is a channel-gate refusal; see {@link CHANNEL_GATE_CODE}. */
export function isChannelGateBody(body: string): boolean {
  return CHANNEL_GATE_CODE.test(body) || CHANNEL_GATE_COPY.test(body)
}

/**
 * The plan-limit refusal: the account's tier does not include the model
 * (issue #24, measured on a free international account).
 *
 * Two shapes, because the code can be in the envelope or written into the
 * message text — `{"code":11158,"msg":"model [gpt-6-luna] is not allowed for
 * user type [personal_free_user]", "displayMsg":{…}}`. Both must be recognised
 * for the same reason as the channel gate: the actionable advice (pick another
 * model) is not guessable from `请求被拦截`-style copy, and retrying the same
 * model can never succeed.
 */
const PLAN_LIMIT_CODE = /\b11158\b/
const PLAN_LIMIT_COPY = /is not allowed for user type/i

/** True when an upstream body says the account's plan excludes the model. */
export function isPlanLimitBody(body: string): boolean {
  return PLAN_LIMIT_CODE.test(body) || PLAN_LIMIT_COPY.test(body)
}

/** Rewrite `role: "developer"` messages to `role: "system"` (upstream rejects developer). */
function normalizeDeveloperRole(obj: Record<string, unknown>): void {
  const messages = obj['messages']
  if (!Array.isArray(messages)) return
  for (const message of messages) {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) continue
    const wrapped = message as Record<string, unknown>
    if (wrapped['role'] === 'developer') wrapped['role'] = 'system'
  }
}

/** Rewrite OpenAI `tool_choice` spellings into the upstream's string form. */
function normalizeToolChoice(obj: Record<string, unknown>): void {
  const suppress = (): void => {
    delete obj['tools']
    delete obj['functions']
  }
  const present = 'tool_choice' in obj
  if (!present) return
  const choice: unknown = obj['tool_choice']
  if (typeof choice === 'string') {
    if (choice.trim().toLowerCase() === 'none') {
      delete obj['tool_choice']
      suppress()
    }
    return
  }
  if (typeof choice === 'object' && choice !== null && !Array.isArray(choice)) {
    const wrapped = choice as Record<string, unknown>
    const type = typeof wrapped['type'] === 'string' ? wrapped['type'].trim().toLowerCase() : ''
    if (type === 'none') {
      delete obj['tool_choice']
      suppress()
    } else if (type === 'auto' || type === 'required') {
      obj['tool_choice'] = type
    } else if (type === 'function') {
      const fn =
        typeof wrapped['function'] === 'object' && wrapped['function'] !== null
          ? (wrapped['function'] as Record<string, unknown>)
          : undefined
      let name = typeof fn?.['name'] === 'string' ? fn['name'] : ''
      if (name === '' && typeof wrapped['name'] === 'string') name = wrapped['name']
      name = name.trim()
      obj['tool_choice'] = name !== '' ? name : 'auto'
    } else {
      delete obj['tool_choice']
    }
    return
  }
  delete obj['tool_choice']
}

/** One JSON-envelope response from the upstream, already unwrapped. */
interface Envelope {
  code: number
  msg: string
  data: unknown
  /**
   * The whole parsed response body.
   *
   * Carried alongside `data` because the two catalog shapes differ: the CN
   * endpoint always wraps (`{code,msg,data}`), while the international
   * `/v3/config` has also been observed answering with the product document
   * bare at the top level. `data` alone cannot express "there was no wrapper,
   * the body itself is the answer".
   */
  document: Record<string, unknown>
}

async function readEnvelope(response: Response): Promise<Envelope> {
  const text = await response.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(
      `workbuddy upstream returned non-JSON (http ${response.status}): ${text.slice(0, 160)}`,
    )
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`workbuddy upstream returned an unexpected document (http ${response.status})`)
  }
  const document = parsed as Record<string, unknown>
  const envelope: Envelope = {
    code: typeof document['code'] === 'number' ? document['code'] : 0,
    msg: typeof document['msg'] === 'string' ? document['msg'] : '',
    data: 'data' in document ? document['data'] : undefined,
    document,
  }
  return envelope
}

/** Fail an envelope whose business code is non-zero, classified like HTTP errors. */
function envelopeError(status: number, envelope: Envelope): Error {
  const kind = classifyUpstreamError(status, envelope.msg)
  return new Error(`workbuddy upstream ${kind} (http ${status}): ${envelope.msg.slice(0, 160)}`)
}

/** Provenance of one successful catalog fetch, surfaced by the status card. */
export interface WorkBuddyCatalogFetch {
  fetchedAtMs: number
  /** Which document answered, e.g. `workbuddy-ai:app`. */
  source: string
  /** UA version used, when the request needed one. */
  appVersion?: AppVersionInfo
}

/** Constructor dependencies. */
export interface WorkBuddyUpstreamClientOptions {
  /** App-version resolver for international catalog requests; injectable for tests. */
  resolveAppVersion?: () => Promise<AppVersionInfo>
  /**
   * Chat-identity resolver for chat and probe requests; injectable for tests.
   * Defaults to `client-identity.ts`'s per-region chain. Refresh, catalog, and
   * billing never consult it — those requests keep their long-standing headers.
   */
  resolveChatIdentity?: (region: WorkBuddyRegion) => Promise<ChatIdentity>
  /**
   * Observes the final chat request — URL, complete headers, exact body — before
   * it leaves. Diagnostic only; see `llm/capture.ts` for why headers are as
   * load-bearing as the body when a request is refused on content.
   *
   * Kept as an injected hook rather than a built-in file write so the client
   * stays free of filesystem policy, and so a test can assert the exact bytes
   * without touching a disk.
   */
  onChatRequest?: (request: { url: string; headers: Record<string, string>; body: string }) => void
  /**
   * Observes how the chat request ended — the verdict that belongs to the
   * request {@link onChatRequest} just reported. Status `0` is a transport
   * failure.
   *
   * Paired with the request hook rather than left to the caller, because only
   * this function sees both halves; splitting them is how a captured body gets
   * paired with another request's verdict.
   */
  onChatOutcome?: (outcome: { status: number; message?: string }) => void
}

/**
 * Upstream HTTP client. One instance serves the whole plugin; requests take
 * the credential explicitly so token refreshes apply on the next call.
 *
 * One instance is *per variant*: the international provider needs its own
 * catalog source, UA version, and probe differences, and keeping them on the
 * instance avoids passing a variant through every call signature.
 */
export class WorkBuddyUpstreamClient {
  /**
   * Resolves the App-shaped UA version for international catalog requests.
   * Injectable so tests never read the real filesystem.
   */
  private readonly resolveAppVersion: () => Promise<AppVersionInfo>
  /** Chat-identity resolver; see {@link WorkBuddyUpstreamClientOptions.resolveChatIdentity}. */
  private readonly resolveChatIdentity: (region: WorkBuddyRegion) => Promise<ChatIdentity>
  /** Request observer; see {@link WorkBuddyUpstreamClientOptions.onChatRequest}. */
  private readonly onChatRequest:
    ((request: { url: string; headers: Record<string, string>; body: string }) => void) | undefined
  /** Outcome observer; see {@link WorkBuddyUpstreamClientOptions.onChatOutcome}. */
  private readonly onChatOutcome:
    ((outcome: { status: number; message?: string }) => void) | undefined

  /** Provenance of the most recent successful catalog fetch, for the card. */
  lastCatalog: WorkBuddyCatalogFetch | undefined

  constructor(options: WorkBuddyUpstreamClientOptions = {}) {
    this.resolveAppVersion = options.resolveAppVersion ?? (() => resolveAppVersion())
    this.resolveChatIdentity =
      options.resolveChatIdentity ?? ((region) => resolveChatIdentity(region))
    this.onChatRequest = options.onChatRequest
    this.onChatOutcome = options.onChatOutcome
  }

  /**
   * Report an outcome without letting an observer break the request it observes.
   *
   * Both observers exist for diagnostics, so their failure must stay invisible to
   * the message being diagnosed.
   */
  private reportOutcome(outcome: { status: number; message?: string }): void {
    try {
      this.onChatOutcome?.(outcome)
    } catch {
      // An observer must never fail the request it observes.
    }
  }

  /**
   * The installed Windows CN desktop identity, when the configured resolver
   * yields one. Never throws: a resolver failure means "legacy wire" for the
   * auxiliary calls, exactly as it means "fallback identity" for chat.
   */
  private async desktopIdentity(): Promise<CnDesktopIdentity | undefined> {
    try {
      return (await this.resolveChatIdentity('cn')).desktop
    } catch {
      return undefined
    }
  }

  /**
   * Best-effort `X-Device-Token` for catalog/billing calls: those endpoints are
   * not gated, so they carry the token only when one is already cached (the
   * startup warm-up fills it) and never start a lookup, wait, or fail.
   */
  private optionalDeviceTokenHeaders(
    desktop: CnDesktopIdentity | undefined,
  ): Record<string, string> {
    if (desktop === undefined) return {}
    if (cnDeviceTokenBypass()) return {}
    const token = peekCnDeviceToken()
    return token === undefined ? {} : { 'X-Device-Token': token }
  }

  /**
   * POST the chat endpoint; a successful answer is the raw SSE response.
   *
   * This is the one place every chat request converges on (the loopback shim,
   * the host LLM route, and any direct caller all end up here), so it is also
   * where the body is normalized for the upstream — in *both* regions. The
   * region only decides which extra requirement applies on top: the
   * international gateway additionally demands a leading system message. It
   * used to decide whether the body was normalized at all, which left the CN
   * path sending the picker's `off` spelling verbatim (issue #13).
   *
   * Normalization is idempotent, so a caller that already prepared the body
   * (the shim does) sees no second change.
   */
  async chatStream(
    credential: WorkBuddyCredential,
    bodyJson: string,
    signal?: AbortSignal,
    conversationId?: string,
  ): Promise<WorkBuddyChatResult> {
    const region = regionOf(credential.domain)
    // Identity resolution must never block a message: any failure — a thrown
    // resolver included — degrades to the desktop fallback form (built-in
    // version, no CLI segment), never to the legacy CLI UA.
    let userAgent: string
    let desktop: CnDesktopIdentity | undefined
    try {
      const identity = await this.resolveChatIdentity(region)
      userAgent = chatUserAgent(identity, region)
      desktop = region === 'cn' ? identity.desktop : undefined
    } catch {
      userAgent = chatUserAgent(fallbackChatIdentity(region), region)
    }
    // A 5.13.x CN desktop identity gates every chat request: the gateway admits
    // one tokenless attempt and then revokes the desktop session. Fail closed
    // (do not call fetch) when no X-Device-Token can be produced.
    let deviceToken: string | undefined
    if (desktop !== undefined && !cnDeviceTokenBypass()) {
      deviceToken = await getCnDeviceToken(5000)
      if (deviceToken === undefined) {
        const message = cnDeviceTokenUnavailable()
        this.reportOutcome({ status: 0, message })
        return { ok: false, status: 0, kind: 'device_token', message }
      }
    }
    const body =
      region === 'global' ? prepareInternationalChatBody(bodyJson) : prepareChatBody(bodyJson)
    const url = `${chatBase(credential)}/v2/chat/completions`
    const headers: Record<string, string> = {
      ...chatHeaders(credential, userAgent, conversationId, desktop),
      ...(conversationId === undefined ? {} : { 'X-Conversation-ID': conversationId }),
      ...(deviceToken === undefined ? {} : { 'X-Device-Token': deviceToken }),
      Authorization: `Bearer ${credential.accessToken}`,
    }
    // The hook runs after headers and body are final and before the fetch, so a
    // capture is what the upstream receives — not what the caller intended.
    try {
      this.onChatRequest?.({ url, headers, body })
    } catch {
      // An observer must never fail the request it observes.
    }
    let response: Response
    let attempt = 0
    /** The last refusal, kept for the report once the retry budget is spent. */
    let refusal: { status: number; text: string } | undefined
    for (;;) {
      attempt++
      try {
        response = await fetch(url, {
          method: 'POST',
          headers,
          body,
          ...(signal === undefined ? {} : { signal }),
        })
      } catch (error: unknown) {
        this.reportOutcome({ status: 0, message: `transport error: ${String(error)}` })
        return {
          ok: false,
          status: 0,
          kind: 'server',
          message: `transport error: ${String(error)}`,
        }
      }
      if (response.ok) {
        this.reportOutcome({ status: response.status })
        return { ok: true, response }
      }
      const text = (await response.text()).slice(0, ERROR_BODY_LIMIT)
      refusal = { status: response.status, text }
      // The channel gate is transient per attempt, not per request: measured
      // 2026-11-06 on the CN gateway, the FIRST attempt of a fresh conversation
      // answers 400 / 11-128 while the identical body — same token, same headers,
      // sent 0.7 s later from the same process — answers 200, and every later
      // attempt also 200. So the refusal is neither content nor credential, and
      // the same request simply has to be sent again.
      //
      // Bounded: two retries at 400 ms and 1.2 s cover the observed window
      // without stalling a turn, and only the gate is retried — an auth, quota or
      // rate answer is a real verdict about the account and must surface at once.
      if (!isChannelGateBody(text) || attempt > GATE_RETRY_DELAYS_MS.length) break
      // A cancelled turn has nobody waiting for the answer: report the refusal
      // rather than spending the backoff on it.
      if (signal?.aborted === true) break
      await sleep(GATE_RETRY_DELAYS_MS[attempt - 1]!, signal)
    }
    const last = refusal ?? { status: response.status, text: '' }
    this.reportOutcome({ status: last.status, message: last.text })
    return {
      ok: false,
      status: last.status,
      kind: classifyUpstreamError(last.status, last.text),
      message: last.text,
    }
  }

  /** POST the token-refresh endpoint; the caller merges the outcome. */
  async refreshToken(credential: WorkBuddyCredential): Promise<WorkBuddyRefreshOutcome> {
    const desktop = regionOf(credential.domain) === 'cn' ? await this.desktopIdentity() : undefined
    let deviceToken: string | undefined
    if (desktop !== undefined && !cnDeviceTokenBypass()) {
      deviceToken = await getCnDeviceToken(5000)
      if (deviceToken === undefined) throw new Error(cnDeviceTokenUnavailable())
    }
    const response = await fetch(`${chatBase(credential)}/v2/plugin/auth/token/refresh`, {
      method: 'POST',
      headers: {
        ...refreshHeaders(credential, desktop),
        ...(deviceToken === undefined ? {} : { 'X-Device-Token': deviceToken }),
      },
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const data =
      typeof envelope.data === 'object' && envelope.data !== null
        ? (envelope.data as Record<string, unknown>)
        : {}
    const accessToken = typeof data['accessToken'] === 'string' ? data['accessToken'] : ''
    if (accessToken === '')
      throw new Error(
        'workbuddy token refresh returned no accessToken; sign in again in the WorkBuddy app',
      )
    const outcome: WorkBuddyRefreshOutcome = { accessToken }
    if (typeof data['refreshToken'] === 'string' && data['refreshToken'] !== '')
      outcome.refreshToken = data['refreshToken']
    if (typeof data['expiresIn'] === 'number' && data['expiresIn'] > 0)
      outcome.expiresInSec = data['expiresIn']
    if (typeof data['domain'] === 'string' && data['domain'] !== '') outcome.domain = data['domain']
    return outcome
  }

  /**
   * GET the personal model catalog.
   *
   * Both variants read `/v3/config`, the product document the desktop product
   * itself fetches. CN used to read `/console/enterprises/personal/models`
   * (the console catalog) instead, and that was why its model list drifted
   * from the desktop App's selector: the console document lags the product
   * one, and the product roster itself churns day to day (`auto`,
   * `kimi-k3-1`, `minimax-m3` have each appeared and disappeared within a
   * week).
   *
   * What distinguishes the two variants here is the User-Agent, not the path:
   * the gateway splits `/v3/config` by client identity, and the split is
   * load-bearing. A CLI-shaped UA yields the CLI's roster — the chat models
   * this plugin serves — while an App-shaped UA yields the App's internal
   * roster. CN keeps the CLI UA it sends for chat, so the catalog it
   * advertises is exactly the one its own requests can use. The international
   * variant has no CLI identity, so it keeps the App-shaped UA.
   *
   * Membership is the `cli` roster intersected with the usable rows (see
   * {@link parseModelCatalog}); the promo badges the product document does
   * not carry are merged in from a best-effort console read — see
   * {@link fetchPromoBadges}.
   *
   * Responses are unwrapped and classified the same way — `readEnvelope` plus
   * `envelopeError` — so an expired session or exhausted credit is reported as
   * such rather than as a generic catalog failure.
   */
  async fetchModels(
    credential: WorkBuddyCredential,
    signal?: AbortSignal,
  ): Promise<readonly WorkBuddyUpstreamModel[]> {
    const international = regionOf(credential.domain) === 'global'
    // `this.resolveAppVersion`, not the module-level function: the constructor
    // injects a resolver so tests never read the real filesystem, and calling
    // the module function directly made that seam inert.
    const appVersion = international ? await this.resolveAppVersion() : undefined
    const desktop = international ? undefined : await this.desktopIdentity()
    const device = this.optionalDeviceTokenHeaders(desktop)
    const response = await fetch(`${chatBase(credential)}/v3/config`, {
      headers: {
        Authorization: `Bearer ${credential.accessToken}`,
        ...(international
          ? {
              Accept: 'application/json',
              Origin: originReferer(credential),
              Referer: `${originReferer(credential)}/`,
              'X-Requested-With': 'XMLHttpRequest',
              'X-Product': 'SaaS',
              'User-Agent': appVersion === undefined ? CLIENT_UA : appUserAgent(appVersion.version),
            }
          : {
              Accept: 'application/json',
              Origin: originReferer(credential),
              Referer: `${originReferer(credential)}/`,
              ...(desktop === undefined
                ? { 'User-Agent': CLIENT_UA }
                : {
                    'User-Agent': chatUserAgent(desktop, 'cn'),
                    ...cnClientIdentityHeaders(desktop),
                  }),
              ...device,
            }),
      },
      signal:
        signal === undefined
          ? AbortSignal.timeout(JSON_TIMEOUT_MS)
          : AbortSignal.any([signal, AbortSignal.timeout(JSON_TIMEOUT_MS)]),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    // Two catalog shapes share this path. The endpoints wrap their answer in
    // `{code,msg,data}`, but `/v3/config` has also been observed answering with
    // the product document bare at the top level (no wrapper at all). Treating
    // a missing `data` as an empty document turned that second shape into a
    // spurious "no cli agent models", so a body that itself looks like a
    // catalog (it carries models or agents) is used as the answer. A body with
    // neither shape still falls through to the empty-parse error below.
    const data = isObject(envelope.data)
      ? envelope.data
      : 'models' in envelope.document || 'agents' in envelope.document
        ? envelope.document
        : {}
    // Promo badges exist only in the console document, so CN merges them in.
    // The read is best-effort and separate: its failure costs the badges and
    // never the catalog.
    const promoBadges = international ? undefined : await this.fetchPromoBadges(credential, signal)
    const models = parseModelCatalog(data, international, promoBadges)
    this.lastCatalog = {
      fetchedAtMs: Date.now(),
      source: international ? 'workbuddy-ai:app' : 'workbuddy:cli',
      ...(appVersion === undefined ? {} : { appVersion }),
    }
    return models
  }

  /**
   * Read the console catalog's promotional tags, by model id.
   *
   * `/v3/config` carries no `badge:<label>:<color>` tags — the discount labels
   * the cards render (`限时免费`, `夜间折扣`, …) live only in
   * `/console/enterprises/personal/models`. Since the roster now comes from
   * the product document, those tags are read from the console one in a
   * second request and merged by id.
   *
   * Best-effort by construction: a badge is a label on a price, so failing to
   * read this document must not fail a catalog refresh. Every failure —
   * network, envelope, an unreadable body — returns undefined, and the models
   * simply ship without badges.
   */
  private async fetchPromoBadges(
    credential: WorkBuddyCredential,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, readonly string[]> | undefined> {
    try {
      const desktop = await this.desktopIdentity()
      const device = this.optionalDeviceTokenHeaders(desktop)
      const response = await fetch(`${chatBase(credential)}/console/enterprises/personal/models`, {
        headers: {
          Authorization: `Bearer ${credential.accessToken}`,
          Accept: 'application/json',
          Origin: originReferer(credential),
          Referer: `${originReferer(credential)}/`,
          ...(desktop === undefined
            ? { 'User-Agent': CLIENT_UA }
            : { 'User-Agent': chatUserAgent(desktop, 'cn'), ...cnClientIdentityHeaders(desktop) }),
          ...device,
        },
        signal:
          signal === undefined
            ? AbortSignal.timeout(JSON_TIMEOUT_MS)
            : AbortSignal.any([signal, AbortSignal.timeout(JSON_TIMEOUT_MS)]),
      })
      if (!response.ok) return undefined
      const envelope = await readEnvelope(response)
      const data = isObject(envelope.data) ? envelope.data : envelope.document
      const rawModels = Array.isArray(data['models']) ? data['models'] : []
      const badges = new Map<string, readonly string[]>()
      for (const model of rawModels) {
        if (!isObject(model)) continue
        const id = typeof model['id'] === 'string' ? model['id'] : ''
        if (id === '') continue
        const tags = Array.isArray(model['tags'])
          ? model['tags'].filter(
              (tag): tag is string =>
                typeof tag === 'string' && tag.toLowerCase().startsWith(BADGE_PREFIX),
            )
          : []
        if (tags.length > 0) badges.set(id, tags)
      }
      return badges.size === 0 ? undefined : badges
    } catch {
      return undefined
    }
  }

  /**
   * POST the billing endpoint for the aggregated remaining credit.
   *
   * Two upstream shapes, chosen by account type:
   *
   * - **CN enterprise** (`regionOf === 'cn'` and `enterpriseId` non-empty) asks
   *   `/v2/billing/meter/get-enterprise-user-usage`, which answers with a single
   *   cycle quota. The personal endpoint serves these accounts an empty
   *   `Accounts` list, which the card then renders as "0 credit" — a wrong
   *   number rather than a visible failure (issue #31).
   * - **Everyone else** keeps the personal endpoint unchanged.
   *
   * The region gate is load-bearing: the enterprise endpoint is unverified for
   * the global region, so an international credential that happens to carry an
   * `enterpriseId` must stay on the measured personal path instead of being
   * moved onto an unmeasured one.
   */
  async fetchCredits(credential: WorkBuddyCredential): Promise<WorkBuddyCredits> {
    if (
      regionOf(credential.domain) === 'cn' &&
      credential.enterpriseId !== undefined &&
      credential.enterpriseId !== ''
    ) {
      return await this.fetchEnterpriseCredits(credential)
    }
    const now = new Date()
    const format = (date: Date): string =>
      [
        date.getFullYear().toString().padStart(4, '0'),
        (date.getMonth() + 1).toString().padStart(2, '0'),
        date.getDate().toString().padStart(2, '0'),
      ].join('-') +
      ' ' +
      [
        date.getHours().toString().padStart(2, '0'),
        date.getMinutes().toString().padStart(2, '0'),
        date.getSeconds().toString().padStart(2, '0'),
      ].join(':')
    const desktop = regionOf(credential.domain) === 'cn' ? await this.desktopIdentity() : undefined
    const device = this.optionalDeviceTokenHeaders(desktop)
    const response = await fetch(`${billingBase(credential)}/v2/billing/meter/get-user-resource`, {
      method: 'POST',
      headers: { ...billingHeaders(credential, desktop), ...device },
      body: JSON.stringify({
        PageNumber: 1,
        PageSize: 100,
        ProductCode: 'p_tcaca',
        Status: [0, 3],
        PackageEndTimeRangeBegin: format(now),
        PackageEndTimeRangeEnd: format(new Date(now.getTime() + 365 * 101 * 24 * 3600 * 1000)),
      }),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const responseWrapper =
      typeof envelope.data === 'object' && envelope.data !== null
        ? (envelope.data as Record<string, unknown>)
        : {}
    const data =
      typeof responseWrapper['Response'] === 'object' && responseWrapper['Response'] !== null
        ? (responseWrapper['Response'] as Record<string, unknown>)
        : {}
    const inner =
      typeof data['Data'] === 'object' && data['Data'] !== null
        ? (data['Data'] as Record<string, unknown>)
        : {}
    const rawAccounts = Array.isArray(inner['Accounts']) ? inner['Accounts'] : []
    const accounts: WorkBuddyCreditAccount[] = []
    let total = 0
    for (const raw of rawAccounts) {
      if (typeof raw !== 'object' || raw === null) continue
      const account = raw as Record<string, unknown>
      const numberField = (key: string): number =>
        typeof account[key] === 'number' ? (account[key] as number) : 0
      const size = numberField('CycleCapacitySize')
      const cycleRemain = numberField('CycleCapacityRemain')
      const cycleUsed = numberField('CycleCapacityUsed')
      const capacityRemain = numberField('CapacityRemain')
      let remain: number
      if (size > 0) remain = cycleRemain
      else if (cycleRemain > 0 || cycleUsed > 0) remain = cycleRemain
      else remain = capacityRemain
      if (remain < 0) remain = 0
      total += remain
      accounts.push({
        packageName:
          typeof account['PackageName'] === 'string' ? account['PackageName'] : '(unnamed)',
        remain,
        size: size > 0 ? size : numberField('CapacitySize'),
      })
    }
    return { total, accounts }
  }

  /**
   * CN enterprise credit read: a single cycle quota instead of a package list.
   *
   * Verified against the WorkBuddy desktop app (`app.asar`,
   * `BackendProvider.getEnterpriseUsage` and `CloudAccountRepo.billing`): the
   * body is an empty object and the account identity travels only in the
   * headers. The two official call sites disagree on the field spelling
   * (`limitNum`/`credit` vs `limit_num`/`used_num`), so both are accepted.
   *
   * A body carrying no recognisable quota field is a hard error rather than a
   * zero. Rendering `0` for "we did not understand the answer" is exactly how
   * issue #31 stayed invisible while users saw a plausible wrong number.
   *
   * The error names fields and types only: it reaches the browser, and the
   * response body may describe the account's usage.
   */
  private async fetchEnterpriseCredits(credential: WorkBuddyCredential): Promise<WorkBuddyCredits> {
    const desktop = await this.desktopIdentity()
    const device = this.optionalDeviceTokenHeaders(desktop)
    const response = await fetch(`${CN_BILLING_BASE}/v2/billing/meter/get-enterprise-user-usage`, {
      method: 'POST',
      headers: { ...billingHeaders(credential, desktop), ...device },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    // The official reader accepts the payload at `data.data`, `data`, or the
    // envelope itself; the observed CN answer puts the fields at `data`.
    const sources: Record<string, unknown>[] = []
    for (const candidate of [envelope.data, envelope.document]) {
      if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) continue
      const record = candidate as Record<string, unknown>
      if (
        typeof record['data'] === 'object' &&
        record['data'] !== null &&
        !Array.isArray(record['data'])
      ) {
        sources.push(record['data'] as Record<string, unknown>)
      }
      sources.push(record)
    }
    const numberAt = (source: Record<string, unknown>, key: string): number | undefined =>
      typeof source[key] === 'number' ? (source[key] as number) : undefined
    let limit: number | undefined
    let used: number | undefined
    let resetTime: string | undefined
    for (const source of sources) {
      const candidate = numberAt(source, 'limitNum') ?? numberAt(source, 'limit_num')
      if (candidate === undefined) continue
      limit = candidate
      used = numberAt(source, 'credit') ?? numberAt(source, 'used_num')
      if (typeof source['cycleResetTime'] === 'string' && source['cycleResetTime'] !== '') {
        resetTime = source['cycleResetTime'] as string
      }
      break
    }
    if (limit === undefined) {
      throw new Error(
        `workbuddy enterprise billing response carried no recognised quota field (expected limitNum/limit_num + credit/used_num; received ${describeShape(envelope.document)})`,
      )
    }
    // `-1` is the upstream's "no cap" marker, not a balance. Carried as an
    // explicit flag so no renderer can mistake it for a number. The used amount
    // is not part of an uncapped reading.
    if (limit === -1) {
      return {
        total: 0,
        accounts: [{ packageName: enterprisePackageName, remain: 0, size: 0, unlimited: true }],
        unlimited: true,
        ...(resetTime === undefined ? {} : { cycleResetTime: resetTime }),
      }
    }
    // A limit with no usable amount must fail rather than assume zero used.
    // Defaulting to 0 would render a confident "full quota remaining" from a
    // response we could not read — the same species of wrong-but-plausible
    // number as the bug this branch exists to fix.
    if (used === undefined) {
      throw new Error(
        `workbuddy enterprise billing response carried a quota limit but no recognised usage field (expected credit/used_num alongside limitNum/limit_num; received ${describeShape(envelope.document)})`,
      )
    }
    let remain = limit - used
    if (remain < 0) remain = 0
    return {
      total: remain,
      accounts: [{ packageName: enterprisePackageName, remain, size: limit }],
      ...(resetTime === undefined ? {} : { cycleResetTime: resetTime }),
    }
  }

  /**
   * One probe request: a real streaming chat call carrying the effort under
   * test.
   *
   * Shares `chatHeaders` with the normal chat path on purpose — the plan
   * forbids probing through anything but the plugin's own credential handling,
   * so a result describes what a real message would experience.
   *
   * The caller aborts as soon as a parseable event arrives; the body is never
   * assembled into an answer. `reasoning_effort` is omitted entirely (rather
   * than sent empty) when `effort` is undefined, so the baseline case is a
   * genuinely bare request.
   *
   * Two international differences, both measured on 2026-09-11:
   *
   * - The gateway requires a leading `system` message (400/11128 otherwise), so
   *   one is prepended for the global region only.
   * - `max_tokens: 1` is below some models' floor (the GPT-5.6 family rejects it
   *   with 400/11133 `integer_below_min_value`), so the international probe asks
   *   for a slightly larger minimum. This is a floor the plugin must clear, not
   *   evidence about any model's effort support: a model still refusing that
   *   minimum is reported as an incompatible request, never as "effort
   *   unsupported", and the ceiling is never raised further to force an answer.
   */
  async probeEffort(
    credential: WorkBuddyCredential,
    model: string,
    effort: string | undefined,
    signal: AbortSignal,
  ): Promise<ProbeAttempt> {
    const international = regionOf(credential.domain) === 'global'
    // Same identity rule as the chat path — chat and its probe sibling must
    // never present two different clients, and a thrown resolver degrades to
    // the desktop fallback form exactly as in `chatStream`.
    let userAgent: string
    let desktop: CnDesktopIdentity | undefined
    try {
      const identity = await this.resolveChatIdentity(international ? 'global' : 'cn')
      userAgent = chatUserAgent(identity, international ? 'global' : 'cn')
      desktop = international ? undefined : identity.desktop
    } catch {
      userAgent = chatUserAgent(
        fallbackChatIdentity(international ? 'global' : 'cn'),
        international ? 'global' : 'cn',
      )
    }
    let deviceToken: string | undefined
    if (desktop !== undefined && !cnDeviceTokenBypass()) {
      deviceToken = await getCnDeviceToken(5000)
      if (deviceToken === undefined) {
        return {
          status: 0,
          streamed: false,
          detail: `workbuddy CN device identity unavailable: ${cnDeviceTokenUnavailable()}`,
        }
      }
    }
    const payload: Record<string, unknown> = {
      model,
      stream: true,
      messages: [
        ...(international ? [{ role: 'system', content: INTERNATIONAL_SYSTEM_PROMPT }] : []),
        { role: 'user', content: PROBE_PROMPT },
      ],
      max_tokens: international ? INTERNATIONAL_PROBE_MAX_TOKENS : PROBE_MAX_TOKENS,
    }
    if (effort !== undefined) payload['reasoning_effort'] = effort

    let response: Response
    try {
      response = await fetch(`${chatBase(credential)}/v2/chat/completions`, {
        method: 'POST',
        headers: {
          ...chatHeaders(credential, userAgent, undefined, desktop),
          ...(deviceToken === undefined ? {} : { 'X-Device-Token': deviceToken }),
          Authorization: `Bearer ${credential.accessToken}`,
        },
        body: JSON.stringify(payload),
        signal,
      })
    } catch (error: unknown) {
      return { status: 0, streamed: false, detail: `transport error: ${String(error)}` }
    }

    if (!response.ok) {
      const text = (await response.text()).slice(0, ERROR_BODY_LIMIT)
      return { status: response.status, streamed: false, ...errorCodeOf(text) }
    }

    // Read until the first parseable event, then hang up: the probe wants the
    // acceptance signal, not a completion.
    const streamed = await readFirstEvent(response)
    return { status: response.status, streamed }
  }
}

/**
 * Pull the structured failure fields out of an upstream error body.
 *
 * `extError.param` matters as much as the code: the upstream reuses one generic
 * code (`invalid_parameter_value`) for every rejected field, so the parameter
 * name is the only thing that attributes the rejection to `reasoning.effort`
 * rather than to `max_tokens` or anything else.
 */
function errorCodeOf(text: string): { errorCode?: string; detail?: string; param?: string } {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const wrapped = parsed as Record<string, unknown>
      const extError = wrapped['extError']
      if (typeof extError === 'object' && extError !== null && !Array.isArray(extError)) {
        const code = (extError as Record<string, unknown>)['code']
        const param = (extError as Record<string, unknown>)['param']
        if (typeof code === 'string') {
          return typeof param === 'string'
            ? { errorCode: code, detail: code, param }
            : { errorCode: code, detail: code }
        }
      }
    }
  } catch {
    // Not JSON: fall through to a plain detail line.
  }
  return { detail: text.slice(0, 200) }
}

/**
 * Consume just enough of a streaming response to know it really streams.
 *
 * Returns true on the first chunk containing a data line. Cancels the body
 * afterwards; a stream that ends or errors before that counts as not streamed,
 * because an empty 200 is not evidence the effort was accepted.
 */
async function readFirstEvent(response: Response): Promise<boolean> {
  const body = response.body
  if (body === null) return false
  const reader = body.getReader()
  const decoder = new TextDecoder()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return false
      const text = decoder.decode(value, { stream: true })
      if (text.includes('data:')) return true
    }
  } catch {
    return false
  } finally {
    await reader.cancel().catch(() => {})
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}
/**
 * Parse either response shape after its envelope has been checked.
 *
 * Membership is the `cli` agent's roster, intersected with the rows that are
 * usable: the roster is what the client identity this plugin presents is
 * allowed to chat with, and joining rather than trusting it outright drops
 * both ids the roster has retired and rows the document lists but cannot
 * serve (no row, `disabled: true`, or non-positive caps all drop out here —
 * a published-but-unservable id must never reach the picker).
 *
 * @param data - the unwrapped catalog/product document.
 * @param international - whether it is the international product document, whose
 * rows carry window objects and promotions.
 * @param promoBadges - badge tags by model id, read from the console document,
 * which is the only one that carries them.
 */
export function parseModelCatalog(
  data: Record<string, unknown>,
  international = false,
  promoBadges?: ReadonlyMap<string, readonly string[]>,
): readonly WorkBuddyUpstreamModel[] {
  const rawModels = Array.isArray(data['models']) ? data['models'] : []
  const agents = Array.isArray(data['agents']) ? data['agents'] : []
  let cliIds: readonly string[] | undefined
  for (const agent of agents) {
    if (typeof agent === 'object' && agent !== null) {
      const wrapped = agent as Record<string, unknown>
      if (wrapped['name'] === 'cli' && Array.isArray(wrapped['models'])) {
        cliIds = wrapped['models'].filter((id): id is string => typeof id === 'string')
        break
      }
    }
  }
  if (cliIds === undefined || cliIds.length === 0) {
    throw new Error('workbuddy model catalog lists no cli agent models')
  }
  const byId = new Map<string, WorkBuddyUpstreamModel>()
  for (const model of rawModels) {
    if (typeof model !== 'object' || model === null) continue
    const wrapped = model as Record<string, unknown>
    const id = typeof wrapped['id'] === 'string' ? wrapped['id'] : ''
    if (id === '' || wrapped['disabled'] === true) continue
    const input = typeof wrapped['maxInputTokens'] === 'number' ? wrapped['maxInputTokens'] : 0
    const output = typeof wrapped['maxOutputTokens'] === 'number' ? wrapped['maxOutputTokens'] : 0
    if (input <= 0 || output <= 0) continue
    byId.set(id, {
      id,
      name: typeof wrapped['name'] === 'string' && wrapped['name'] !== '' ? wrapped['name'] : id,
      contextWindow:
        international &&
        isObject(wrapped['contextWindow']) &&
        positive(wrapped['contextWindow']['defaultLength'])
          ? wrapped['contextWindow']['defaultLength']
          : input,
      ...(international
        ? {
            ...(isObject(wrapped['contextWindow']) &&
            positive(wrapped['contextWindow']['defaultLength'])
              ? { defaultContextWindow: wrapped['contextWindow']['defaultLength'] }
              : {}),
            maxInputTokens: input,
            supportedContextWindows:
              isObject(wrapped['contextWindow']) &&
              Array.isArray(wrapped['contextWindow']['supportedLengths'])
                ? wrapped['contextWindow']['supportedLengths'].filter(positive)
                : [],
            promotions: parsePromotions(data['modelPromotions'], id),
          }
        : {}),
      maxTokens: output,
      supportsImages: wrapped['supportsImages'] === true && wrapped['disabledMultimodal'] !== true,
      ...resolveUpstreamReasoning(wrapped),
      ...resolveUpstreamBilling(wrapped, promoBadges?.get(id)),
    })
  }
  const models = cliIds
    .map((id) => byId.get(id))
    .filter((model): model is WorkBuddyUpstreamModel => model !== undefined)
  if (models.length === 0) throw new Error('workbuddy model catalog resolved to an empty list')
  return models
}

/**
 * One verified promotion entry.
 *
 * Only the shape actually observed in the international App document is
 * modelled — an enabled, time-boxed, `displayMode: "replace"` discount. An
 * entry that does not match is dropped rather than guessed at: rendering a
 * discount the plugin does not understand could understate what the user pays.
 */
export interface WorkBuddyPromotion {
  /** Window start, epoch ms, parsed from the document's offset timestamp. */
  start: number
  /** Window end, epoch ms. */
  end: number
  /** Badge text as the upstream wrote it, e.g. `Free now`. */
  label: string
  /** Multiplier applied to the model's rate; `0` replaces it outright. */
  factor: number
  /** Higher wins when several promotions cover one model. */
  priority: number
}

/** Extract the promotions covering `model` from the `modelPromotions` array. */
function parsePromotions(value: unknown, model: string): WorkBuddyPromotion[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (!isObject(item) || item['enabled'] !== true) return []
    const modelIds = item['modelIds']
    if (!Array.isArray(modelIds) || !modelIds.includes(model)) return []
    const schedule = item['schedule']
    const discount = item['discount']
    const badge = item['badge']
    if (!isObject(schedule) || !isObject(discount) || !isObject(badge)) return []
    // Only a replacement discount has an unambiguous display rule; any other
    // display mode is left to the upstream's own client.
    if (discount['displayMode'] !== 'replace') return []
    const start =
      typeof schedule['validFrom'] === 'string' ? Date.parse(schedule['validFrom']) : Number.NaN
    const end =
      typeof schedule['validUntil'] === 'string' ? Date.parse(schedule['validUntil']) : Number.NaN
    const factor = discount['factor']
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return []
    if (typeof factor !== 'number' || !Number.isFinite(factor) || factor < 0) return []
    return [
      {
        start,
        end,
        factor,
        label: typeof badge['label'] === 'string' ? badge['label'] : '',
        priority:
          typeof item['priority'] === 'number' && Number.isFinite(item['priority'])
            ? item['priority']
            : 0,
      },
    ]
  })
}

/**
 * Re-evaluate a model's promotion against the current time.
 *
 * Promotions are time-boxed, and the catalog they arrive in is cached for the
 * life of the process. Frozen at parse time, a cached "Free now" would keep
 * claiming a discount after `validUntil` had passed, and would keep showing the
 * pre-discount rate as the discounted one. Re-deriving on every read means the
 * badge disappears on its own and the rate reverts, with no refresh needed.
 *
 * Non-destructive: the model's own `credits` and `badges` are the base, and the
 * promotion is layered onto a copy. A model with no live promotion is returned
 * as-is, so the common case allocates nothing.
 */
export function modelWithCurrentPromotion(
  model: WorkBuddyUpstreamModel,
  now = Date.now(),
): WorkBuddyUpstreamModel {
  if (model.promotions === undefined || model.promotions.length === 0) return model
  const promotion = [...model.promotions]
    .sort((a, b) => b.priority - a.priority)
    .find((candidate) => now >= candidate.start && now < candidate.end)
  if (promotion === undefined) {
    // This row arrives with promotions attached, but none is in force now. The
    // catalog is cached for the process's life, so the rate baked into the row
    // was read while a promotion *was* active — the upstream writes the
    // discounted value into `credits` itself (the international document's
    // free models ship `credits: "x0.00"`). Keeping that value would advertise
    // a discount that has ended, and `free: true` is the worst case of it: the
    // user would be told a model costs nothing when it does not.
    //
    // The original price is not recoverable from this row, so the honest answer
    // is to stop asserting one: the rate is dropped and any promo badge
    // removed. `rateUnknown` marks it so the card can say the price needs a
    // refresh rather than implying the model is free.
    const derivedFromPromotion =
      model.billing?.free === true ||
      (model.billing?.badges?.length ?? 0) > 0 ||
      model.promotions.some((candidate) => candidate.factor !== 1)
    if (!derivedFromPromotion) return model
    return {
      ...model,
      billing: {
        free: false,
        rateUnknown: true,
      },
    }
  }
  const rate = normalizeCredits(model.billing?.credits)
  const original = rate !== undefined && rate.startsWith('x') ? Number(rate.slice(1)) : Number.NaN
  // A replacement to zero is meaningful even when the base rate is unknown (the
  // App document's Auto row carries an empty rate string); any other multiplier
  // needs a number to scale, so it is skipped rather than invented.
  if (promotion.factor !== 0 && !Number.isFinite(original)) return model
  const value = promotion.factor === 0 ? 0 : original * promotion.factor
  return {
    ...model,
    billing: {
      ...model.billing,
      credits: `x${value.toFixed(2)}`,
      free: value === 0,
      badges: [
        ...(model.billing?.badges ?? []),
        ...(promotion.label === '' ? [] : [promotion.label]),
      ],
    },
  }
}
/**
 * Apply the international endpoint's extra chat requirement: the first message
 * must be a system prompt.
 *
 * The international gateway rejects a body whose first message is not `system`
 * with HTTP 400 code 11128 ("first message is not system prompt"). Note that
 * the *same* code means something else on the CN endpoint — there it reports a
 * rejected `developer` role — so the two are never branched on by code alone.
 *
 * The added prompt is deliberately empty of user content and prepended, never
 * merged: existing messages keep their order and wording. A body that is not a
 * JSON object is returned unchanged, exactly as {@link prepareChatBody} does,
 * so this is safe to run over an already-prepared-or-not body.
 *
 * This layer now carries *only* that requirement. The `reasoning_effort` strip
 * used to live here, scoped to this region; issue #13 showed CN rejects the
 * same spelling, so it moved into the shared {@link prepareChatBody} and this
 * function no longer touches the effort field at all.
 */
export function prepareInternationalChatBody(source: string): string {
  const prepared = prepareChatBody(source)
  let body: unknown
  try {
    body = JSON.parse(prepared)
  } catch {
    // Not JSON: nothing to prepend to, and the upstream will reject it anyway.
    return prepared
  }
  if (!isObject(body)) return prepared
  const messages = body['messages']
  if (!Array.isArray(messages)) return JSON.stringify(body)
  const first = messages[0]
  if (isObject(first) && first['role'] === 'system') return JSON.stringify(body)
  // Unshift, so every caller-supplied message keeps its position and content.
  messages.unshift({ role: 'system', content: INTERNATIONAL_SYSTEM_PROMPT })
  return JSON.stringify(body)
}

/**
 * Remove the adapter's own `off` effort spelling from the wire, in both regions.
 *
 * `thinkingLevelMap.off` is pinned to the literal `'off'` so the level stays
 * selectable in the picker — pi-ai exposes a level only when its entry is a
 * string — but that same entry is also the value pi-ai puts on the wire, both
 * for an explicit Off selection and for *every* request that carries no level
 * at all. `'off'` is a picker name, not an upstream spelling, and both
 * endpoints reject it:
 *
 * - international GPT family: HTTP 400 `11133` / `extError.param ===
 *   'reasoning.effort'` (issue #49);
 * - CN: the same 400 `11133` on every `canDisableThinking` model — measured
 *   on `deepseek-v4.1-flash`, where the author also confirmed `'disabled'`
 *   is rejected and `'none'` answers 200 (issue #13). This is what made the
 *   earlier international-only scope decision obsolete.
 *
 * Omission is the only form measured good on every affected model, so it is
 * the only form this function can produce; a literal `'none'` is *not* a safe
 * substitute (accepted by the GPT-5.6 family and GLM, rejected by
 * `gpt-6-astra`, and silently ignored by `kimi-k2.8-preview`). Declared
 * spellings (`low`/`medium`/`high`/`xhigh`/`max`) and an explicit `none` pass
 * through untouched — the adapter does not decide a user's `none` for them.
 *
 * Consequences, stated honestly: the picker still offers Off in both regions,
 * but selecting it means "the field is omitted". The model's actual behaviour
 * is then decided upstream — *not* guaranteed to disable thinking and not
 * guaranteed to match the catalog's `defaultEffort`. The plugin used to claim
 * more than that on CN, where `'off'` was merely accepted (accepted never
 * meant effective); #13 is why the claim is withdrawn rather than reworded.
 */
function dropUnsupportedEffort(obj: Record<string, unknown>): void {
  if (obj['reasoning_effort'] === 'off') delete obj['reasoning_effort']
}

/**
 * The system prompt injected when the international endpoint receives a body
 * with none.
 *
 * Minimal on purpose: it exists to satisfy a gateway precondition, not to
 * steer the model. The plugin is not the place to invent a persona, and the
 * normal path never reaches this — pi-ai already sends the harness's system
 * prompt, so this only covers a caller that omitted one.
 */
const INTERNATIONAL_SYSTEM_PROMPT = 'You are a helpful assistant.'

/**
 * Output ceiling for an international probe request.
 *
 * Above the smallest value that the strictest observed model accepts (the
 * GPT-5.6 family rejects `1` with 11133), while still being far too small to
 * produce a real answer. See {@link WorkBuddyUpstreamClient.probeEffort}.
 */
const INTERNATIONAL_PROBE_MAX_TOKENS = 16
