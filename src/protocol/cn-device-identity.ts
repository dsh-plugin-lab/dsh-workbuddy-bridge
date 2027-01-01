/**
 * WorkBuddy CN desktop device identity (WorkBuddy 5.13.x on Windows).
 *
 * The CN gateway has verified a device identity for model traffic since the
 * 5.13.x desktop: an `X-Device-Token` minted by the installed app's Turing
 * Shield SDK, plus the desktop identity headers (`X-Client-*`, `X-IDE-*`,
 * `X-Agent-*`, the OpenAI SDK's `X-Stainless-*` and the OTel trace family).
 * A CN chat without `X-Device-Token` is admitted once and then the session is
 * revoked — the message "you are logged out" that motivated this module.
 *
 * The token is produced by the native SDK (`native/turing-sdk`) of the
 * installed WorkBuddy desktop. It is loaded in a short-lived child process
 * (`workbuddy-turing-worker.cjs`, emitted next to the bundles by tsdown) run
 * by the installed app's own Electron binary (`WorkBuddy-app.exe` with
 * `ELECTRON_RUN_AS_NODE=1`) so a native crash or a hung promise cannot take
 * the DSH host down and `TuringShieldSDK.dll` attests the official
 * Tencent-signed executable rather than Node.js. The token is an opaque
 * ~1 KB–30 KB string: it stays in memory, is never logged, never written to
 * disk, and never appears in an error message.
 *
 * @module dsh-workbuddy-bridge/cn-device-identity
 */

import { execFile } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { workBuddyWindowsDiscoveryTools } from '../credential/at-rest.ts'

/** Official refresh cadence (the desktop refetches every five minutes). */
export const TOKEN_REFRESH_MS = 5 * 60 * 1000
/** Refetch slightly before the official cadence. */
export const TOKEN_SOFT_TTL_MS = 4 * 60 * 1000
/** Retry delay after a failed lookup (doubles up to {@link RETRY_MAX_MS}). */
export const RETRY_BASE_MS = 30 * 1000
export const RETRY_MAX_MS = 5 * 60 * 1000
const WORKER_TIMEOUT_MS = 20 * 1000
const WORKER_SDK_TIMEOUT_MS = 15 * 1000
const INSTALL_CACHE_MS = 60 * 1000

/** Env override: point the discovery at a non-standard install root (tests, moved installs). */
export const WORKBUDDY_APP_ROOT_ENV = 'WORKBUDDY_APP_ROOT'
/** Diagnostics escape hatch: `off` skips the X-Device-Token stage (see docs/COMPATIBILITY.md). */
export const CN_DEVICE_TOKEN_ENV = 'WORKBUDDY_CN_DEVICE_TOKEN'

/**
 * The installed CN WorkBuddy identity as official 5.13.x requests present it.
 *
 * `clientVersion`/`cliVersion` are the same pair `client-identity.ts` resolves
 * for the User-Agent; `product` is `applicationName` from the bundled
 * `product.json` (`WorkBuddy`), and `platform` is the official spelling of
 * win32 (`windows`, not `win32`).
 */
export interface CnDesktopIdentity {
  clientVersion: string
  cliVersion?: string
  product: string
  platform: 'windows'
}

/** Internal install facts; `sdkDir`/`runtimeExe`/`channelId` never leave this module. */
interface CnInstallIdentity extends CnDesktopIdentity {
  sdkDir: string
  runtimeExe?: string
  channelId: number
}

/** Discovery inputs, injectable so tests never read the real machine or registry. */
export interface CnDiscoveryInput {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  /** Extra roots (registry results); defaults to `reg.exe` on Windows. */
  registryRoots?: () => Promise<readonly string[]>
}

/** The worker file emitted by tsdown next to `lib/index.js`. */
const WORKER_FILENAME = 'workbuddy-turing-worker.cjs'
function workerPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), WORKER_FILENAME)
}

function versionSegments(name: string): number[] | undefined {
  if (!/^\d+(?:\.\d+){1,3}$/u.test(name)) return undefined
  return name.split('.').map((part) => Number.parseInt(part, 10))
}

function compareSegments(left: readonly number[], right: readonly number[]): number {
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

function readJsonFile(path: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Candidate install roots.
 *
 * `WORKBUDDY_APP_ROOT` is exclusive when set: it replaces the platform search
 * entirely (tests point it at a fixture, and a moved install names its root).
 * Otherwise the standard installer targets apply; the registry is consulted
 * separately by {@link resolveCnDesktopIdentity}.
 */
export function cnInstallRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const override = env[WORKBUDDY_APP_ROOT_ENV]?.trim()
  if (override !== undefined && override !== '') return [override]
  const roots: string[] = []
  const add = (value: string | undefined): void => {
    if (value === undefined) return
    const trimmed = value.trim()
    if (trimmed !== '' && !roots.includes(trimmed)) roots.push(trimmed)
  }
  if (env['ProgramFiles'] !== undefined) add(join(env['ProgramFiles'], 'WorkBuddy'))
  if (env['ProgramFiles(x86)'] !== undefined) add(join(env['ProgramFiles(x86)'], 'WorkBuddy'))
  if (env['LOCALAPPDATA'] !== undefined) add(join(env['LOCALAPPDATA'], 'Programs', 'WorkBuddy'))
  return roots
}

interface CnStagedInstall {
  root: string
  dir: string
  version: string
  sdkDir: string
  runtimeExe?: string
}

/**
 * Staged Electron runtime executable inside a Windows version directory.
 *
 * `TuringShieldSDK.dll` inspects the host executable via `WinVerifyTrust`,
 * `CryptQueryObject`, `GetModuleFileNameW`, and `GetFileVersionInfoW`, and
 * embeds that attestation in `X-Device-Token`. Spawning the worker with
 * `node.exe` (OpenJS-signed) or an unsigned host yields a shorter token that
 * triggers asynchronous session revocation (401 / 12153) seconds after chat.
 *
 * Matches the staged layout documented in `docs/COMPATIBILITY.md`: only the
 * versioned `WorkBuddy-app.exe` regular file is accepted (never a directory,
 * never the root launcher `WorkBuddy.exe`).
 */
function resolveTuringHostExe(installDir: string): string | undefined {
  const candidate = join(installDir, 'WorkBuddy-app.exe')
  try {
    return statSync(candidate).isFile() ? candidate : undefined
  } catch {
    return undefined
  }
}

/**
 * Pick the newest staged install that carries the Turing SDK, preferring a
 * complete install that also has a regular-file `WorkBuddy-app.exe` and valid
 * `cli/product.json` (`channelId`).
 *
 * If an install with the Turing SDK exists on Windows but lacks
 * `WorkBuddy-app.exe` (for example during an incomplete update) and no other
 * complete install is available, it is still returned with
 * `runtimeExe: undefined` so callers enter the `device_token` fail-closed path
 * instead of silently falling back to the tokenless legacy wire.
 */
export function discoverCnStagedInstall(roots: readonly string[]): CnStagedInstall | undefined {
  interface Candidate extends CnStagedInstall {
    segments: number[]
    hasChannelId: boolean
  }
  const better = (next: Candidate, current: Candidate | undefined): boolean => {
    if (current === undefined) return true
    const nextComplete = next.hasChannelId && next.runtimeExe !== undefined
    const currentComplete = current.hasChannelId && current.runtimeExe !== undefined
    if (nextComplete !== currentComplete) return nextComplete
    if (next.hasChannelId !== current.hasChannelId) return next.hasChannelId
    return compareSegments(next.segments, current.segments) > 0
  }
  let best: Candidate | undefined
  for (const root of roots) {
    let names: string[]
    try {
      names = readdirSync(join(root, 'versions'))
    } catch {
      continue
    }
    for (const name of names) {
      const segments = versionSegments(name)
      if (segments === undefined) continue
      const dir = join(root, 'versions', name)
      const sdkDir = join(dir, 'resources', 'app.asar.unpacked', 'native', 'turing-sdk')
      if (!existsSync(join(sdkDir, 'index.cjs'))) continue
      const runtimeExe = resolveTuringHostExe(dir)
      const hasChannelId = readInstallChannelId(dir) !== undefined
      const candidate: Candidate = {
        root,
        dir,
        version: name,
        segments,
        sdkDir,
        ...(runtimeExe === undefined ? {} : { runtimeExe }),
        hasChannelId,
      }
      if (better(candidate, best)) best = candidate
    }
  }
  return best === undefined
    ? undefined
    : {
        root: best.root,
        dir: best.dir,
        version: best.version,
        sdkDir: best.sdkDir,
        ...(best.runtimeExe === undefined ? {} : { runtimeExe: best.runtimeExe }),
      }
}

function readInstallChannelId(installDir: string): number | undefined {
  const product = readJsonFile(
    join(installDir, 'resources', 'app.asar.unpacked', 'cli', 'product.json'),
  )
  const config = product?.['config']
  const turing =
    typeof config === 'object' && config !== null && !Array.isArray(config)
      ? (config as Record<string, unknown>)['turingSdk']
      : undefined
  const rawChannelId =
    typeof turing === 'object' && turing !== null && !Array.isArray(turing)
      ? (turing as Record<string, unknown>)['channelId']
      : undefined
  return typeof rawChannelId === 'number' && Number.isInteger(rawChannelId) && rawChannelId > 0
    ? rawChannelId
    : undefined
}

/** Read the bundled CLI/product metadata from one staged install. */
function readInstallIdentity(install: CnStagedInstall): CnInstallIdentity | undefined {
  const unpacked = join(install.dir, 'resources', 'app.asar.unpacked', 'cli')
  const pkg = readJsonFile(join(unpacked, 'package.json'))
  const product = readJsonFile(join(unpacked, 'product.json'))
  const cliVersion =
    typeof pkg?.['version'] === 'string' && pkg['version'] !== '0.0.0' ? pkg['version'] : undefined
  const productName =
    typeof product?.['productName'] === 'string' ? product['productName'] : 'WorkBuddy'
  const applicationName =
    typeof product?.['applicationName'] === 'string' && product['applicationName'] !== ''
      ? product['applicationName']
      : productName
  const channelId = readInstallChannelId(install.dir)
  if (channelId === undefined) return undefined
  return {
    clientVersion: install.version,
    ...(cliVersion === undefined ? {} : { cliVersion }),
    product: applicationName,
    platform: 'windows',
    sdkDir: install.sdkDir,
    ...(install.runtimeExe === undefined ? {} : { runtimeExe: install.runtimeExe }),
    channelId,
  }
}

let installCache: CnInstallIdentity | undefined
let installCachedAt = 0
let installCacheKey = ''
let discoveryInflight: Promise<CnDesktopIdentity | undefined> | undefined

/** Reset cached discovery; tests only. */
export function resetCnDeviceDiscoveryForTests(): void {
  installCache = undefined
  installCachedAt = 0
  installCacheKey = ''
  discoveryInflight = undefined
}

/**
 * Resolve the installed CN WorkBuddy desktop identity on Windows.
 *
 * Roots come from an explicit override, the standard installer targets, and
 * the uninstall-registry entries (`reg.exe` — the real installer can land on
 * another drive, which is why the registry is part of the search).
 * Returns `undefined` on other platforms and when no usable install exists.
 * A negative result is not cached; an absent install is re-checked on the next
 * call so a newly installed app needs no restart.
 */
export async function resolveCnDesktopIdentity(
  input: CnDiscoveryInput = {},
): Promise<CnDesktopIdentity | undefined> {
  // In production (no injected input) the startup warm-up and the first
  // catalog/chat call can arrive together; both would otherwise run the same
  // registry scan, doubling the wait. Share one in-flight discovery.
  if (Object.keys(input).length > 0) return await discoverCnDesktopIdentity(input)
  if (discoveryInflight === undefined) {
    discoveryInflight = discoverCnDesktopIdentity(input).finally(() => {
      discoveryInflight = undefined
    })
  }
  return await discoveryInflight
}

async function discoverCnDesktopIdentity(
  input: CnDiscoveryInput,
): Promise<CnDesktopIdentity | undefined> {
  const platform = input.platform ?? process.platform
  if (platform !== 'win32') return undefined
  const env = input.env ?? process.env
  const override = env[WORKBUDDY_APP_ROOT_ENV]?.trim()
  const cacheKey = [
    override ?? '',
    env['ProgramFiles'] ?? '',
    env['ProgramFiles(x86)'] ?? '',
    env['LOCALAPPDATA'] ?? '',
  ].join('|')
  if (
    installCache !== undefined &&
    installCache.runtimeExe !== undefined &&
    installCacheKey === cacheKey &&
    input.registryRoots === undefined &&
    Date.now() - installCachedAt < INSTALL_CACHE_MS
  ) {
    return {
      clientVersion: installCache.clientVersion,
      ...(installCache.cliVersion === undefined ? {} : { cliVersion: installCache.cliVersion }),
      product: installCache.product,
      platform: installCache.platform,
    }
  }
  const roots = cnInstallRoots(env)
  if (override === undefined || override === '') {
    // Registry roots are only consulted when there is no explicit override.
    try {
      const registry =
        input.registryRoots ??
        (() => workBuddyWindowsDiscoveryTools('cn').findInstallRoots(AbortSignal.timeout(3000)))
      const found = await registry()
      for (const root of found) if (!roots.includes(root)) roots.push(root)
    } catch {
      // Registry unavailable: the standard roots above still apply.
    }
  }
  const install = discoverCnStagedInstall(roots)
  if (install === undefined) {
    installCache = undefined
    installCachedAt = 0
    installCacheKey = ''
    return undefined
  }
  const identity = readInstallIdentity(install)
  if (identity === undefined) {
    installCache = undefined
    installCachedAt = 0
    installCacheKey = ''
    return undefined
  }
  installCache = identity
  // Do not TTL-pin an incomplete install whose WorkBuddy-app.exe is missing,
  // so repairing or finishing a desktop update recovers without a host restart.
  installCachedAt = identity.runtimeExe === undefined ? 0 : Date.now()
  installCacheKey = cacheKey
  return {
    clientVersion: identity.clientVersion,
    ...(identity.cliVersion === undefined ? {} : { cliVersion: identity.cliVersion }),
    product: identity.product,
    platform: identity.platform,
  }
}

interface TokenState {
  token: string | undefined
  fetchedAt: number
  inflight: Promise<string | undefined> | undefined
  lastError: string | undefined
  failures: number
  nextAttemptAt: number
}

const tokenState: TokenState = {
  token: undefined,
  fetchedAt: 0,
  inflight: undefined,
  lastError: undefined,
  failures: 0,
  nextAttemptAt: 0,
}

/** Diagnostics without the token itself. */
export function cnDeviceTokenSnapshot(): {
  available: boolean
  ageMs?: number
  refreshing: boolean
  lastError: string | null
} {
  return {
    available: typeof tokenState.token === 'string' && tokenState.token !== '',
    ...(tokenState.fetchedAt > 0 ? { ageMs: Date.now() - tokenState.fetchedAt } : {}),
    refreshing: tokenState.inflight !== undefined,
    lastError: tokenState.lastError ?? null,
  }
}

function errorText(error: unknown): string {
  if (error === undefined || error === null) return 'unknown error'
  const message =
    typeof error === 'string' ? error : error instanceof Error ? error.message : String(error)
  return message.slice(0, 200)
}

/** Test seam: replace the SDK lookup with an in-process function. */
let tokenSourceOverride: (() => Promise<string | undefined>) | undefined

/** Test seam: intercept the worker child-process launch without spawning Electron. */
export type CnWorkerExec = (
  file: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv
    timeout: number
    maxBuffer: number
    windowsHide: boolean
  },
) => Promise<string>

let workerExecOverride: CnWorkerExec | undefined

function resetTokenState(): void {
  tokenState.token = undefined
  tokenState.fetchedAt = 0
  tokenState.inflight = undefined
  tokenState.lastError = undefined
  tokenState.failures = 0
  tokenState.nextAttemptAt = 0
}

export function setCnDeviceTokenSourceForTests(
  source: (() => Promise<string | undefined>) | undefined,
): void {
  tokenSourceOverride = typeof source === 'function' ? source : undefined
  resetTokenState()
}

export function setCnWorkerExecForTests(runner: CnWorkerExec | undefined): void {
  workerExecOverride = typeof runner === 'function' ? runner : undefined
  resetTokenState()
}

function defaultWorkerExec(
  file: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv
    timeout: number
    maxBuffer: number
    windowsHide: boolean
  },
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], options, (error, stdout) => {
      if (error !== null && error !== undefined) {
        const code =
          error.killed === true
            ? 'timeout'
            : String((error as NodeJS.ErrnoException).code ?? 'worker-error')
        reject(new Error(`Turing SDK worker failed (${code})`))
        return
      }
      resolve(String(stdout))
    })
  })
}

async function fetchTokenViaWorker(): Promise<string> {
  const info = installCache
  if (info === undefined) {
    throw new Error('WorkBuddy CN install with turing-sdk not found')
  }
  if (info.runtimeExe === undefined || info.runtimeExe === '') {
    throw new Error('WorkBuddy CN runtime executable (WorkBuddy-app.exe) not found')
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    WORKBUDDY_TURING_SDK_DIR: info.sdkDir,
    WORKBUDDY_TURING_CHANNEL_ID: String(info.channelId),
    WORKBUDDY_TURING_PRODUCT_NAME: info.product,
    WORKBUDDY_TURING_PRODUCT_VERSION: info.clientVersion,
    WORKBUDDY_TURING_TIMEOUT_MS: String(WORKER_SDK_TIMEOUT_MS),
  }
  const runner = workerExecOverride ?? defaultWorkerExec
  const stdout = await runner(info.runtimeExe, [workerPath()], {
    env,
    timeout: WORKER_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  })
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim())
  } catch {
    throw new Error('Turing SDK worker returned invalid JSON')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Turing SDK worker returned an unexpected payload')
  }
  const record = parsed as Record<string, unknown>
  if (
    record['ok'] !== true ||
    typeof record['token'] !== 'string' ||
    record['token'].trim() === ''
  ) {
    const reason = typeof record['reason'] === 'string' ? record['reason'] : 'unknown'
    throw new Error(`Turing SDK unavailable (${reason})`)
  }
  return record['token'].trim()
}

async function refreshToken(): Promise<string> {
  try {
    if (
      tokenSourceOverride === undefined &&
      (installCache === undefined || installCache.runtimeExe === undefined)
    ) {
      await resolveCnDesktopIdentity()
    }
    const token =
      tokenSourceOverride === undefined ? await fetchTokenViaWorker() : await tokenSourceOverride()
    if (typeof token !== 'string' || token === '')
      throw new Error('Turing SDK returned an empty token')
    tokenState.token = token
    tokenState.fetchedAt = Date.now()
    tokenState.lastError = undefined
    tokenState.failures = 0
    tokenState.nextAttemptAt = 0
    return token
  } catch (error: unknown) {
    tokenState.failures += 1
    tokenState.lastError = errorText(error)
    const delay = Math.min(RETRY_BASE_MS * 2 ** Math.min(tokenState.failures - 1, 10), RETRY_MAX_MS)
    tokenState.nextAttemptAt = Date.now() + delay
    if (tokenState.token === undefined) throw error
    // Keep using the last token while it is still accepted upstream.
    return tokenState.token
  }
}

/**
 * Current device token, refreshing when older than {@link TOKEN_SOFT_TTL_MS}.
 *
 * Waits at most `budgetMs` for a refresh; on timeout/failure returns the last
 * cached token (or `undefined`). Never throws.
 */
export async function getCnDeviceToken(budgetMs = 5000): Promise<string | undefined> {
  const fresh =
    tokenState.token !== undefined && Date.now() - tokenState.fetchedAt < TOKEN_SOFT_TTL_MS
  if (fresh) return tokenState.token
  if (Date.now() < tokenState.nextAttemptAt) return tokenState.token
  if (tokenState.inflight === undefined) {
    tokenState.inflight = refreshToken().finally(() => {
      tokenState.inflight = undefined
    })
    // A failed background refresh must not become an unhandled rejection.
    tokenState.inflight.catch(() => undefined)
  }
  if (!(budgetMs > 0)) return tokenState.token
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'__timeout__'>((resolve) => {
    timer = setTimeout(() => resolve('__timeout__'), budgetMs)
    timer.unref?.()
  })
  try {
    const value = await Promise.race([tokenState.inflight.catch(() => undefined), timeout])
    if (value === '__timeout__') {
      tokenState.lastError ??= 'Turing SDK lookup timed out'
      return tokenState.token
    }
    return typeof value === 'string' ? value : tokenState.token
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * A token that is already cached, without starting a lookup.
 *
 * Catalog and billing calls are not gated upstream, so they carry the device
 * token only when one is warm. Chat/probe/refresh must use
 * {@link getCnDeviceToken} and fail closed without a token.
 */
export function peekCnDeviceToken(): string | undefined {
  return tokenState.token
}

/** Start a background refresh so the first chat request does not pay for it. */
export function warmUpCnDeviceToken(): void {
  if (process.platform !== 'win32') return
  if (cnDeviceTokenBypass(process.env)) return
  if (cnDeviceTokenSnapshot().available) return
  // Discovery is async (registry + install tree); only warm when the machine
  // actually has an installed 5.13.x desktop, so the non-installed legacy wire
  // never spawns the SDK worker.
  void resolveCnDesktopIdentity().then(
    (desktop) => {
      if (desktop !== undefined) void getCnDeviceToken(0)
    },
    () => undefined,
  )
}

/** Whether the diagnostics bypass `WORKBUDDY_CN_DEVICE_TOKEN=off` is on. */
export function cnDeviceTokenBypass(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    String(env[CN_DEVICE_TOKEN_ENV] ?? '')
      .trim()
      .toLowerCase() === 'off'
  )
}

/**
 * User-facing text for a CN request blocked because no device token could be
 * produced. Kept free of the token itself and of any HTTP status digits (the
 * host classifies errors by text).
 */
export function cnDeviceTokenUnavailable(): string {
  const detail = cnDeviceTokenSnapshot().lastError
  return (
    'WorkBuddy CN device identity unavailable: no X-Device-Token could be produced from the installed WorkBuddy desktop Turing SDK' +
    (typeof detail === 'string' && detail !== '' ? ` (${detail})` : '') +
    '. The request was not sent, to protect the desktop session; install or update WorkBuddy 5.13.x on Windows and retry.'
  )
}
