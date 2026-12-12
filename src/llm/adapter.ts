/**
 * The `workbuddy` pi-ai provider: one loopback-backed adapter registered
 * into the Harness LLM seam, assembled from public `dsh-llm-pi-ai`
 * extension points the way `dsh-codex-connect` assembles its Codex route.
 *
 * @module dsh-workbuddy-bridge/adapter
 */

import { createHash } from 'node:crypto'
import { createProvider } from '@earendil-works/pi-ai'
import type {
  Api,
  AuthContext,
  CredentialStore,
  Model,
  ModelThinkingLevel,
  Provider,
  ThinkingLevelMap,
} from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { ReasoningEffortId, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { LlmModelInfo, LlmResolvedModelInfo, PreparedAdapterCall } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { WorkBuddyCredentialStore } from '../credential/store.ts'
import type { WorkBuddyCatalog, WorkBuddyModelInfo } from '../catalog/index.ts'
import type { WorkBuddyProbeRecord } from '../probe/store.ts'
import { resolveDefaultEffort, resolveEfforts } from '../probe/efforts.ts'
import { CACHE_SESSION_HEADER, type WorkBuddyShim } from '../llm/shim.ts'
import { normalizeCredits } from '../protocol/client.ts'

/** Provider route this bundle owns. */
export const WORKBUDDY_PROVIDER = 'workbuddy'

/** Provider idle ceiling while one stream read is outstanding. */
export const WORKBUDDY_STREAM_IDLE_TIMEOUT_MS = 300_000

/**
 * Image-request budgets at the dsh-llm-pi-ai defaults; the profile type made
 * them required in 0.1.1-rc.2. They bound requests to models whose catalog
 * entry declares `supportsImages`; text-only models never receive images.
 *
 * The **retained-count** pair joined them in the 0.2.2 rc line, with the same
 * defaults the host's own config schema applies: at most 50 image occurrences
 * per request, overflowing 10 at a time. Both are whole-request bounds on a
 * deterministic inline request version, so the route simply adopts the host's
 * defaults rather than inventing tighter ones — crossing them would rewrite
 * the request prefix, which this route never has a reason to do.
 *
 * **0.2.2-rc.5 moved the per-image cap out of the resolved profile.** What was
 * `requestImageMaxBytes` (a request-level total) is now two things, and they are
 * not interchangeable:
 *   - `requestImageBudgetCount` — a *required* member of
 *     `ResolvedPiAiProviderProfile`: the divisor that shares the request budget.
 *     Hand-assembling the profile (see `createWorkBuddyAdapter`) means adopting
 *     it explicitly, exactly like `modelErrors` before it.
 *   - `requestImageMaxBytes` — still a *config* member of `PiAiProviderProfile`,
 *     but the host `Omit`s it out of the resolved type and refuses the internal
 *     `maxImageBytes` spelling on input, so a hand-built `Resolved…` literal must
 *     not carry either one.
 * The effective per-image cap is `min(cap, 3 × floor(maxRequestImageBytes ÷
 * (4 × requestImageBudgetCount)))`; at the host defaults below that share is
 * 0.75 MiB, and this route deliberately keeps the host's numbers rather than
 * re-deriving a tighter one.
 */
const REQUEST_IMAGE_BUDGETS = {
  maxRequestImageBytes: 20_971_520,
  maxRequestImages: 50,
  imageOffloadCountQuantum: 10,
  requestImageBudgetCount: 20,
  requestImagePixelBudget: 4_194_304,
} as const

/**
 * Inert pi-ai auth plane. The workbuddy route authenticates only through the
 * shim shared secret resolved per request by `resolveApiKey`, so pi-ai's own
 * credential lifecycle and ambient discovery must never manufacture a
 * credential for it. `PiAiAdapterOptions.auth` is required since 0.1.1-rc.2;
 * every ambient question here answers "nothing stored, nothing set".
 */
const INERT_AUTH: { credentials: CredentialStore; authContext: AuthContext } = {
  credentials: {
    async read() {
      return undefined
    },
    async list() {
      return []
    },
    async modify() {
      throw new Error('dsh-workbuddy-bridge: the workbuddy route has no pi-ai credential lifecycle')
    },
    async delete() {},
  },
  authContext: {
    async env() {
      return undefined
    },
    async fileExists() {
      return false
    },
  },
}

/** No per-token pricing is knowable for a subscription quota; report zero. */
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const

/**
 * The suffix appended to a model's display name so its billing rate is visible
 * wherever the name is shown.
 *
 * The separator is a middle dot rather than a hyphen or colon: model names
 * already contain hyphens (`GLM-5.3-Flash`, `Deepseek-V4-Flash`), so a hyphen
 * separator would be ambiguous about where the name ends and the rate begins.
 */
const RATE_SEPARATOR = ' · '

/**
 * Append the billing rate to one model's display name.
 *
 * The rate AND the declared promo badges ride the *name* alone: since DSH
 * 0.1.2 the composer's model seat (`ModelSelect`) renders `model.name` only —
 * `description` is no longer read there at all (the 0.1.1-era client rendered
 * it, which is why the badges used to be visible in the seat). The `/model`
 * popup renders the name too, so a separate `description` copy would either
 * duplicate (rate) or vanish (badges) depending on client generation.
 *
 * This is display-only and cannot affect routing: the wire request is built
 * from `model.id` (pi-ai's completions API sets `model: model.id`), the
 * selection a picker submits is `{provider, model: id, reasoningEffort}`, and
 * `dsh-llm` validates `name` as a non-empty string without comparing its
 * contents. Nothing in the host resolves a model *by* name.
 */

/**
 * The catalog display suffix: the billing rate followed by the declared promo
 * badges (`限时免费`, `夜间折扣`), or undefined when the row carries neither.
 * The badge labels are the upstream's own spellings and the host seam has no
 * locale service, so non-Chinese UIs see them verbatim — accepted until the
 * picker grows a localized badge slot.
 */
function displaySuffix(info: WorkBuddyModelInfo): string | undefined {
  const parts = [normalizeCredits(info.billing?.credits), ...(info.billing?.badges ?? [])].filter(
    (part): part is string => part !== undefined && part !== '',
  )
  return parts.length === 0 ? undefined : parts.join(' · ')
}

/** Append the catalog display suffix to one model's display name. */
function withCatalogDisplay(name: string, info: WorkBuddyModelInfo): string {
  const suffix = displaySuffix(info)
  return suffix === undefined ? name : `${name}${RATE_SEPARATOR}${suffix}`
}

/** Constructor dependencies. */
export interface WorkBuddyAdapterOptions {
  providerId?: string
  displayName?: string
  shim: WorkBuddyShim
  store: WorkBuddyCredentialStore
  catalog: WorkBuddyCatalog
  /** Resolve the durable attachment service at request time, when present. */
  resolveAttachments?: () => AttachmentStore | undefined
  /**
   * Look up a local probe observation for a model. Consulted only for rows the
   * upstream left undeclared; absent means declared-set-only behavior.
   */
  observe?: (modelId: string) => WorkBuddyProbeRecord | undefined
  /**
   * Model ids the current account has hidden from the picker, resolved per
   * read so an account switch is honored without rebuilding the adapter.
   *
   * Hiding is a *listing* concern only: `buildModels()` keeps serving the full
   * catalog because pi-ai's `resolveModel`/`prepareCall` resolve from the same
   * snapshot `listModels` reads — filtering the descriptors there would make a
   * hidden model unresolvable and break sessions already using it. The filter
   * therefore lives in this adapter's `listModels` override alone.
   */
  hidden?: () => readonly string[]
}

/** What {@link createWorkBuddyAdapter} hands back. */
export interface WorkBuddyAdapter {
  adapter: PiAiAdapter
  /** Rebuild the adapter's provider snapshot; call after a catalog update. */
  invalidate: () => void
}

/**
 * Translate a model's resolved thinking-level switch into pi-ai's
 * `thinkingLevelMap` (every level pinned to its wire spelling or `null` for
 * unsupported), mirroring `dsh-llm-pi-ai`'s own `resolveModelReasoning`.
 *
 * The *decision* of which levels a model offers is not made here — it lives in
 * {@link resolveEfforts}, which the status document reads too. That sharing is
 * the point: the composer's bulb is lit from the same answer the picker is
 * built from, so a model cannot show a control in one place and none in the
 * other. This function only reshapes that answer for pi-ai.
 *
 * The offered set is described internally as "verified accepted", never as
 * "verified effective": acceptance proves the upstream did not reject the
 * spelling, not that it changes what the model does.
 *
 * `off` is a picker name, not a wire spelling. It stays pinned to the literal
 * `'off'` (a `null` here would remove the level from the picker entirely), and
 * the shared preparation in `src/protocol/client.ts` strips that exact value
 * before the request leaves the plugin — in both regions, because both
 * endpoints reject it (issues #49 and #13). Selecting Off therefore means "send
 * no `reasoning_effort`", and what the model then does is upstream's call.
 */
export function reasoningFields(
  info: WorkBuddyModelInfo,
  observed?: WorkBuddyProbeRecord,
): { reasoning: boolean; thinkingLevelMap?: ThinkingLevelMap } {
  const resolved = resolveEfforts(info, observed)
  if (resolved.efforts.length === 0) {
    // No switch: pi-ai reads a falsy `reasoning` as "off only", and no
    // `reasoning_effort` is put on the wire.
    return { reasoning: false }
  }
  const efforts = resolved.efforts
  const map: Record<ModelThinkingLevel, string | null> = {
    // Probing never grants `off`; only an explicit declaration does.
    off: resolved.canDisable ? 'off' : null,
    // `minimal` is not in the upstream effort vocabulary (low / medium / high /
    // xhigh / max), so no declared set — and no probe candidate — can contain it.
    minimal: null,
    low: efforts.includes('low') ? 'low' : null,
    medium: efforts.includes('medium') ? 'medium' : null,
    high: efforts.includes('high') ? 'high' : null,
    xhigh: efforts.includes('xhigh') ? 'xhigh' : null,
    max: efforts.includes('max') ? 'max' : null,
  }
  return { reasoning: true, thinkingLevelMap: map as ThinkingLevelMap }
}

/** Build one pi-ai model descriptor pointing at the loopback shim. */
function toPiModel(
  info: WorkBuddyModelInfo,
  baseUrl: string,
  observed?: WorkBuddyProbeRecord,
  providerId = WORKBUDDY_PROVIDER,
): Model<Api> {
  return {
    id: info.id,
    name: info.name,
    api: 'openai-completions',
    provider: providerId,
    baseUrl,
    input: info.supportsImages === true ? ['text', 'image'] : ['text'],
    ...reasoningFields(info, observed),
    cost: NO_COST,
    contextWindow: info.contextWindow,
    maxTokens: info.maxTokens,
    // pi-ai cannot infer WorkBuddy's field spelling from the shim's random
    // loopback URL, so name the upstream-required field explicitly.
    compat: { maxTokensField: 'max_tokens' },
  } as unknown as Model<Api>
}

/**
 * Assemble the adapter. The provider's `getModels` reads the live catalog,
 * and every model's `baseUrl` is re-resolved per read so the shim's
 * ephemeral port applies from the first snapshot after startup.
 *
 * The profile is constructed by hand rather than through dsh-llm-pi-ai's
 * internal `resolveProfiles()`: that helper is not part of the package's
 * public export surface (root entry, `lib/` deep imports blocked by the
 * exports map, `src/` not shipped), so hand-assembly is the only supported
 * path and every newly required field must be adopted here explicitly —
 * `modelErrors` was the first such field, `requestImageBudgetCount` the second
 * (0.2.2-rc.5, see `REQUEST_IMAGE_BUDGETS`). 0.3.0 still exposes no public
 * resolver, so this debt is structural rather than temporary.
 */
export function createWorkBuddyAdapter(options: WorkBuddyAdapterOptions): WorkBuddyAdapter {
  const { shim, catalog, resolveAttachments, observe, hidden } = options
  const providerId = options.providerId ?? WORKBUDDY_PROVIDER
  const displayName = options.displayName ?? 'WorkBuddy'

  const buildModels = (): Model<Api>[] => {
    // The OpenAI SDK pi-ai drives appends `/chat/completions` to baseURL,
    // so the shim's routes line up with the `/v1` prefix in place.
    const baseUrl = `${shim.baseUrl()}/v1`
    return catalog.current().map((info) => toPiModel(info, baseUrl, observe?.(info.id), providerId))
  }

  const base = createProvider({
    id: providerId,
    name: displayName,
    auth: {
      apiKey: {
        name: 'WorkBuddy OAuth bearer token',
        async resolve({ credential }) {
          const apiKey = credential?.key
          return apiKey === undefined || apiKey.length === 0
            ? undefined
            : { auth: { apiKey }, source: 'WorkBuddy' }
        },
      },
    },
    models: buildModels(),
    api: openAICompletionsApi(),
  })

  // `getModels` is delegated to a live read (the reuse-catalog pattern from
  // dsh-llm-pi-ai): stream dispatch still runs through the constructed
  // provider, while the catalog answer tracks the upstream refresh.
  const provider: Provider = { ...base, getModels: () => buildModels() }

  const profile: ResolvedPiAiProviderProfile = {
    provider: providerId,
    displayName,
    streamIdleTimeoutMs: WORKBUDDY_STREAM_IDLE_TIMEOUT_MS,
    retryPolicy: resolveRetryPolicy(undefined, 'dsh-workbuddy-bridge retryPolicy'),
    configuredMaxTokens: new Map(),
    // The live catalog only exposes models that probed successfully, so there
    // is never a per-model failure to report.
    modelErrors: new Map(),
    ...REQUEST_IMAGE_BUDGETS,
    piProvider: provider,
  }

  let profiles = new Map<string, ResolvedPiAiProviderProfile>([[providerId, profile]])

  const adapter = new WorkBuddyPiAiAdapter(
    catalog,
    hidden ?? (() => []),
    observe ?? (() => undefined),
    {
      profiles: () => profiles,
      auth: INERT_AUTH,
      prepareHeaders({ sessionId }, headers) {
        if (sessionId && process.env['WORKBUDDY_HY4_CACHE_AFFINITY'] !== '0') {
          headers.set(CACHE_SESSION_HEADER, createHash('sha256').update(sessionId).digest('hex'))
        }
        return headers
      },
      // Resolve the shim's per-process shared secret as the OpenAI apiKey so
      // pi-ai sends it as `Authorization: Bearer <shared-secret>`. The shim
      // validates this before forwarding and resolves the real WorkBuddy token
      // itself via the store, so the secret never reaches upstream.
      resolveApiKey: async () => shim.token(),
      ...(resolveAttachments === undefined ? {} : { resolveAttachments }),
    },
  )

  return {
    adapter,
    invalidate: () => {
      profiles = new Map<string, ResolvedPiAiProviderProfile>([[providerId, profile]])
    },
  }
}

/**
 * The WorkBuddy route's adapter: `PiAiAdapter` with the billing rate folded
 * into the catalog answers it returns to the DSH model pickers.
 *
 * `PiAiAdapter.listModels()` and `.resolveModel()` build their answers straight
 * from the pi-ai descriptors, which carry no billing fact, so the rate is
 * layered on here by looking the model up in the live catalog. Both overrides
 * delegate to `super` and then rewrite only the display fields, so streaming,
 * capability resolution, and effort mapping stay exactly as `dsh-llm-pi-ai`
 * implements them.
 *
 * `resolveModel()` and `prepareCall()` additionally answer the *default*
 * thinking level. `dsh-llm-pi-ai` can only report a default from a whole-route
 * profile field (`profile.reasoning`), which cannot express one level per
 * model, so the per-model answer has to be attached here. Two call sites are
 * required rather than one: the picker reads `resolveModel()`, while the
 * request path reads `prepareCall()`, and a default present on only one of them
 * would show the user a level the wire does not actually send.
 *
 * A model missing from the catalog (an id the shim would serve but the last
 * upstream refresh did not list) falls through with its name untouched rather
 * than being dropped: catalog membership is advisory, and the seam tolerates
 * serving an unlisted id.
 */
class WorkBuddyPiAiAdapter extends PiAiAdapter {
  constructor(
    private readonly catalog: WorkBuddyCatalog,
    private readonly hidden: () => readonly string[],
    private readonly observe: (modelId: string) => WorkBuddyProbeRecord | undefined,
    options: ConstructorParameters<typeof PiAiAdapter>[0],
  ) {
    super(options)
  }

  /** Catalog entry for one model id, or undefined when the catalog omits it. */
  private infoFor(model: string): WorkBuddyModelInfo | undefined {
    return this.catalog.current().find((entry) => entry.id === model)
  }

  /**
   * The default level for one model, or undefined when it has no switch.
   *
   * Derived from the *same* switch the picker is built from — `resolveEfforts`
   * with the same observation the adapter passes to `reasoningFields` — so the
   * default can never name a level this model does not offer.
   */
  private defaultEffortFor(model: string): ReasoningEffortId | undefined {
    const info = this.infoFor(model)
    if (info === undefined) return undefined
    const resolved = resolveEfforts(info, this.observe(model))
    const effort = resolveDefaultEffort(info, resolved.efforts)
    return effort === undefined ? undefined : ReasoningEffortId(effort)
  }

  /**
   * Attach the per-model default to an already-resolved model answer.
   *
   * Written as a rewrite of `reasoning` rather than a spread of the whole
   * answer: `reasoning.defaultEffort` must stay absent — not `undefined` — on a
   * model with no switch, because the host reads absence as "offer Default".
   */
  private withDefaultEffort(resolved: LlmResolvedModelInfo): LlmResolvedModelInfo {
    const effort = this.defaultEffortFor(resolved.id)
    if (effort === undefined || resolved.reasoning === undefined) return resolved
    return { ...resolved, reasoning: { ...resolved.reasoning, defaultEffort: effort } }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const models = await super.listModels(provider)
    // Resolved fresh per call: the picker reads this after every
    // `llm/adapters-updated`, so an account switch or a toggle takes effect on
    // the next read without rebuilding anything.
    const hidden = new Set(this.hidden())
    return models.flatMap((model) => {
      // Selectability only — `resolveModel` below deliberately does not apply
      // this filter, so a session already using a hidden model keeps working.
      if (hidden.has(model.id)) return []
      const info = this.infoFor(model.id)
      if (info === undefined) return [model]
      return [{ ...model, name: withCatalogDisplay(model.name, info) }]
    })
  }

  override async resolveModel(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    const resolved = await super.resolveModel(provider, model, signal)
    const info = this.infoFor(model)
    const named =
      info === undefined ? resolved : { ...resolved, name: withCatalogDisplay(resolved.name, info) }
    return this.withDefaultEffort(named)
  }

  override async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<PreparedAdapterCall> {
    const prepared = await super.prepareCall(provider, model, signal)
    return { ...prepared, model: this.withDefaultEffort(prepared.model) }
  }
}
