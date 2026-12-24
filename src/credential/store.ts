/**
 * WorkBuddy credential resolution. The primary source is the WorkBuddy
 * desktop app's own auth file, read-only; a plugin-owned copy under
 * `$DSH_HOME` holds the plugin's own refreshed sessions so the desktop file
 * is never written and its refresh token is never redeemed (issue #59).
 * When both exist with the same identity, the later-expiring one wins; a
 * differing identity means the desktop file's account is the current one.
 *
 * @module dsh-workbuddy-bridge/auth
 */

import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { homedir, release } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { regionOf } from '../protocol/client.ts'
import {
  WorkBuddyAtRestKeyProvider,
  WorkBuddyElectronPathError,
  aiAppDiscovery,
  classifyDesktopAuthDocument,
  cnAppDiscovery,
  keyIdsOf,
  openAuthField,
  reasonCodeOf,
  unwrapDesktopAuthDocument,
} from '../credential/at-rest.ts'
import type {
  DesktopAuthClassification,
  DesktopAuthFormat,
  WorkBuddyElectronDiscovery,
  WorkBuddyElectronProduct,
} from '../credential/at-rest.ts'
import type { WorkBuddySignedOutReasonCode } from '../shared/paths.ts'
import { AI_VARIANT, CN_VARIANT } from '../variants.ts'
import type { WorkBuddyVariant } from '../variants.ts'
import type { WorkBuddyRefreshOutcome } from '../protocol/client.ts'

/** Normalized WorkBuddy credential, timestamps in epoch milliseconds. */
export interface WorkBuddyCredential {
  accessToken: string
  refreshToken: string
  expiresAtMs: number
  refreshExpiresAtMs?: number
  domain: string
  uid: string
  enterpriseId?: string
  nickname?: string
  /** Which storage the credential was read from; refreshes are always `dsh`. */
  source: 'desktop' | 'dsh'
}

/** Read-only sign-in summary for status and doctor output. */
export interface WorkBuddyAuthStatus {
  state: 'signed-in' | 'signed-out'
  expiresAtMs?: number
  refreshExpiresAtMs?: number
  nickname?: string
  /**
   * The account's own id (`account.uid`), when the credential carries one.
   *
   * The fallback display name: the desktop document is the only source of a
   * nickname, and it does not always have one. Non-secret — the same identity
   * the per-account state is keyed by, sent upstream as `X-User-Id`.
   */
  uid?: string
  domain?: string
  source?: 'desktop' | 'dsh'
  /**
   * Why no credential is usable, when the reason is diagnosable rather than
   * "nobody is signed in" — a region mismatch being the case that matters.
   * Present only on `signed-out`, and never a substitute for fixing the file.
   */
  reason?: string
  /**
   * Machine-readable companion to {@link reason}, for callers that must branch
   * on the cause. Never derived by matching `reason` text.
   */
  reasonCode?: WorkBuddySignedOutReasonCode
}

/** Constructor options; only {@link refresh} is required. */
export interface WorkBuddyStoreOptions {
  variant?: WorkBuddyVariant
  /** Explicit desktop auth-file path, overriding env and platform defaults. */
  desktopPath?: string
  /**
   * Live resolver for the configured desktop auth-file path, called on every
   * read. The plugin hands its volatile `authFile` reference to this so a saved
   * settings change takes effect without remounting the plugin.
   */
  desktopPathProvider?: () => string | undefined
  /** Explicit plugin-owned copy path, defaulting under `$DSH_HOME`. */
  ownPath?: string
  /** Performs the upstream token refresh. */
  refresh: (credential: WorkBuddyCredential) => Promise<WorkBuddyRefreshOutcome>
  /** Refresh this long before actual expiry; default five minutes. */
  refreshMarginMs?: number
  /**
   * Resolver for WorkBuddy 5.6's at-rest protector key, needed when the
   * desktop file stores encrypted token fields. Defaults to the real provider
   * with the discovery this store's variant may run — see
   * {@link atRestDiscoveryFor}. Tests stand in a stub; the shape is structural
   * so a store never depends on how the key is reached.
   */
  keyProvider?: Pick<WorkBuddyAtRestKeyProvider, 'protectorKeyFor' | 'helperPath'>
}

/** Basename of the plugin-owned credential copy inside the Harness home. */
export const WORKBUDDY_AUTH_FILENAME = '.workbuddy-auth.json'

/** Env variable that overrides the desktop auth-file location. */
export const WORKBUDDY_AUTH_FILE_ENV = 'WORKBUDDY_AUTH_FILE'

/** Current on-disk format of the plugin-owned copy; readers reject others. */
const OWN_FORMAT_VERSION = 1

interface OwnDocument {
  version: typeof OWN_FORMAT_VERSION
  credential: WorkBuddyCredential
}

/** Plugin-owned copy path inside the Harness home. */
export function workbuddyOwnAuthPath(): string {
  return join(resolveDshHome(), WORKBUDDY_AUTH_FILENAME)
}

const DESKTOP_AUTH_RELATIVE_PATH = [
  'CodeBuddyExtension',
  'Data',
  'Public',
  'auth',
  'workbuddy-desktop.info',
] as const

/** WorkBuddy 5.13+ home-scoped credential paths, relative to the user's home. */
const HOME_DESKTOP_AUTH_RELATIVE_PATH: Record<WorkBuddyVariant['region'], readonly string[]> = {
  cn: ['.workbuddy', 'auth', 'workbuddy-desktop.info'],
  global: ['.workbuddy-ai', 'auth', 'workbuddy-desktop-ai.info'],
}

/**
 * The WorkBuddy 5.13+ credential path for one product, rooted at a user's home.
 *
 * 5.13 moved both apps out of the shared `CodeBuddyExtension` directory: CN
 * writes `~/.workbuddy/auth/workbuddy-desktop.info`, the international app
 * `~/.workbuddy-ai/auth/workbuddy-desktop-ai.info`. The legacy location stays in
 * the candidate list as a fallback for installs that have not migrated yet.
 */
function homeDesktopAuthCandidate(home: string, variant: WorkBuddyVariant): string {
  return join(home, ...HOME_DESKTOP_AUTH_RELATIVE_PATH[variant.region])
}

/** Whether this Linux process is running inside Windows Subsystem for Linux. */
function isWsl(): boolean {
  if (process.platform !== 'linux') return false
  if (process.env['WSL_DISTRO_NAME'] !== undefined || process.env['WSL_INTEROP'] !== undefined)
    return true
  return release().toLowerCase().includes('microsoft')
}

/** Convert a Windows drive path to WSL's conventional `/mnt/<drive>` form. */
function windowsPathForWsl(value: string | undefined): string | undefined {
  const path = value?.trim()
  if (!path) return undefined
  if (path.startsWith('/')) return path
  const drivePath = /^([a-z]):[\\/](.*)$/iu.exec(path)
  if (drivePath === null) return undefined
  return join('/mnt', drivePath[1]!.toLowerCase(), ...drivePath[2]!.split(/[\\/]+/u))
}

/** The Windows user's home directory as seen from a WSL process. */
function wslWindowsHome(home: string): string {
  return windowsPathForWsl(process.env['USERPROFILE']) ?? join('/mnt/c/Users', basename(home))
}

/** Legacy Windows desktop credential candidates visible from a WSL process. */
function wslLegacyDesktopAuthCandidates(home: string, filename: string): string[] {
  const profile = wslWindowsHome(home)
  const localAppData =
    windowsPathForWsl(process.env['LOCALAPPDATA']) ?? join(profile, 'AppData', 'Local')
  const roamingAppData =
    windowsPathForWsl(process.env['APPDATA']) ?? join(profile, 'AppData', 'Roaming')
  const tail = [...DESKTOP_AUTH_RELATIVE_PATH.slice(0, -1), filename]
  return [join(localAppData, ...tail), join(roamingAppData, ...tail)]
}

/** Legacy desktop-auth candidates under the platform's user-data roots. */
function legacyDesktopAuthCandidates(home: string, filename: string): string[] {
  const tail = [...DESKTOP_AUTH_RELATIVE_PATH.slice(0, -1), filename]
  if (process.platform === 'darwin') return [join(home, 'Library', 'Application Support', ...tail)]
  if (process.platform === 'win32') {
    return [join(home, 'AppData', 'Local', ...tail), join(home, 'AppData', 'Roaming', ...tail)]
  }
  if (process.platform === 'linux') {
    // An XDG override is adopted only as a non-empty absolute path; an invalid
    // value falls back to the platform default rather than joining a relative
    // path onto it.
    const configHome = xdgBase('XDG_CONFIG_HOME', join(home, '.config'))
    const dataHome = xdgBase('XDG_DATA_HOME', join(home, '.local', 'share'))
    return [join(configHome, ...tail), join(dataHome, ...tail)]
  }
  return []
}

/**
 * Platform-default candidates for the WorkBuddy desktop app's auth file, in
 * probe order. Both products write under their home-scoped directory first
 * (WorkBuddy 5.13+: `~/.workbuddy/auth` for CN, `~/.workbuddy-ai/auth` for the
 * international app). The legacy `CodeBuddyExtension` paths stay as fallbacks:
 * Windows probes Local then Roaming AppData, and Linux probes the XDG config
 * home then the data home (UOS/deepin, issue #43). WSL probes the mounted
 * Windows profile before the native Linux locations.
 *
 * The variant-aware entry point is {@link desktopAuthCandidatesFor}. This
 * zero-argument form stays the CN list for callers that only need the default
 * product.
 */
export function defaultDesktopAuthCandidates(): string[] {
  return desktopAuthCandidatesFor(CN_VARIANT)
}

/** The XDG base directory for one env variable, or its platform default. */
function xdgBase(envName: string, fallback: string): string {
  const value = process.env[envName]?.trim()
  if (value !== undefined && value !== '' && value.startsWith('/')) return value
  return fallback
}

/** Drop duplicate candidates while keeping probe order. */
function dedupeCandidates(candidates: readonly string[]): string[] {
  return [...new Set(candidates)]
}

/**
 * The platform-default candidates for one variant, in probe order.
 *
 * Each variant gets its own 5.13+ home path first, then the legacy shared
 * `CodeBuddyExtension` paths with that variant's filename. WSL puts the
 * Windows-side new path and legacy paths ahead of the native Linux entry.
 *
 * Once the 5.13 home directory exists, it is authoritative: a missing
 * `workbuddy-desktop.info` there means the user signed out or has not signed in
 * yet, so the frozen legacy copy must not be resurrected as a signed-in
 * session. Before migration that directory does not exist and the legacy
 * fallback still serves older installs.
 */
export function desktopAuthCandidatesFor(variant: WorkBuddyVariant): string[] {
  const home = homedir()
  const current = homeDesktopAuthCandidate(home, variant)
  const legacy = legacyDesktopAuthCandidates(home, variant.desktopFilename)
  if (process.platform === 'linux' && isWsl()) {
    const windowCurrent = homeDesktopAuthCandidate(wslWindowsHome(home), variant)
    const currentCandidates = [windowCurrent, current]
    if (currentCandidates.some((path) => existsSync(dirname(path)))) {
      return dedupeCandidates(currentCandidates)
    }
    return dedupeCandidates([
      windowCurrent,
      ...wslLegacyDesktopAuthCandidates(home, variant.desktopFilename),
      current,
      ...legacy,
    ])
  }
  return dedupeCandidates(existsSync(dirname(current)) ? [current] : [current, ...legacy])
}

/** First platform-default candidate; see {@link defaultDesktopAuthCandidates}. */
export function defaultDesktopAuthPath(variant?: WorkBuddyVariant): string | undefined {
  const candidates =
    variant === undefined ? defaultDesktopAuthCandidates() : desktopAuthCandidatesFor(variant)
  return candidates[0]
}

/** Normalize an expiry that may arrive in seconds or milliseconds. */
function expiryToMs(value: number): number {
  if (value <= 0) return 0
  return value > 1e12 ? value : value * 1000
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Parse a WorkBuddy auth document in either on-disk shape: the plugin OAuth
 * nested form `{"auth":{...},"account":{...}}` and the flat panel form.
 * Returns undefined when the document carries no access token.
 */
export function parseWorkBuddyAuth(text: string): WorkBuddyCredential | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const document = parsed as Record<string, unknown>
  let auth: Record<string, unknown>
  let identity: Record<string, unknown>
  if (typeof document['auth'] === 'object' && document['auth'] !== null) {
    auth = document['auth'] as Record<string, unknown>
    identity =
      typeof document['account'] === 'object' && document['account'] !== null
        ? (document['account'] as Record<string, unknown>)
        : {}
  } else {
    auth = document
    identity = document
  }
  const accessToken = typeof auth['accessToken'] === 'string' ? auth['accessToken'] : ''
  if (accessToken === '') return undefined
  const expiresAtMs = typeof auth['expiresAt'] === 'number' ? expiryToMs(auth['expiresAt']) : 0
  const refreshExpiresAtMs =
    typeof auth['refreshExpiresAt'] === 'number' ? expiryToMs(auth['refreshExpiresAt']) : undefined
  const enterpriseId = optionalString(identity['enterpriseId'])
  const nickname = optionalString(identity['nickname'])
  const credential: WorkBuddyCredential = {
    accessToken,
    refreshToken: typeof auth['refreshToken'] === 'string' ? auth['refreshToken'] : '',
    expiresAtMs,
    ...(refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs }),
    domain: optionalString(auth['domain']) ?? '',
    uid: optionalString(identity['uid']) ?? '',
    ...(enterpriseId === undefined ? {} : { enterpriseId }),
    ...(nickname === undefined ? {} : { nickname }),
    source: 'desktop',
  }
  return credential
}

/** Serialize the plugin-owned copy. */
function ownDocument(credential: WorkBuddyCredential): OwnDocument {
  return { version: OWN_FORMAT_VERSION, credential }
}

/** Parse the plugin-owned copy; other versions and shapes are rejected. */
function parseOwnDocument(text: string): WorkBuddyCredential | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const document = parsed as Record<string, unknown>
  if (document['version'] !== OWN_FORMAT_VERSION) return undefined
  if (typeof document['credential'] !== 'object' || document['credential'] === null)
    return undefined
  // The owned copy stores the normalized credential itself (camelCase
  // `expiresAtMs`, identity fields at the top level), not the desktop
  // document shape. Round-tripping through parseWorkBuddyAuth reads
  // `expiresAt` and an `account` object, finds neither, zeroes the expiry,
  // and drops uid/enterprise/nickname — so a surviving copy refreshed on
  // every request and lost its identity headers.
  const stored = document['credential'] as Record<string, unknown>
  const accessToken = typeof stored['accessToken'] === 'string' ? stored['accessToken'] : ''
  if (accessToken === '') return undefined
  const refreshExpiresAtMs =
    typeof stored['refreshExpiresAtMs'] === 'number' ? stored['refreshExpiresAtMs'] : undefined
  const enterpriseId = optionalString(stored['enterpriseId'])
  const nickname = optionalString(stored['nickname'])
  return {
    accessToken,
    refreshToken: typeof stored['refreshToken'] === 'string' ? stored['refreshToken'] : '',
    expiresAtMs: typeof stored['expiresAtMs'] === 'number' ? stored['expiresAtMs'] : 0,
    ...(refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs }),
    domain: optionalString(stored['domain']) ?? '',
    uid: optionalString(stored['uid']) ?? '',
    ...(enterpriseId === undefined ? {} : { enterpriseId }),
    ...(nickname === undefined ? {} : { nickname }),
    source: 'dsh',
  }
}

/** Whether a filesystem error reports an absent path. */
function isENOENT(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

/**
 * Which automatic at-rest key discovery this store may run, by variant.
 *
 * **One home for a rule that had three.** The choice used to be made at every
 * call site — `src/index.ts` and `src/cli/bin.ts` each spelled out
 * `discovery: variant.id === CN_VARIANT.id ? cnAppDiscovery() : 'none'` — and the
 * store's own default was a bare `new WorkBuddyAtRestKeyProvider()`, whose
 * discovery is `'none'`. So a caller that did neither got a provider that could
 * never open an encrypted credential: `scripts/live-e2e.mjs` was exactly that
 * caller, and it failed with `electron-binary-unavailable` on every platform
 * (2026-10-03, found by the release checklist). The store knows its variant, so
 * the choice belongs here.
 *
 * Why the two products are treated differently:
 *
 * - CN may use every verified strategy: its macOS bundle id and its Windows
 *   Uninstall registration are both known.
 * - Global (WorkBuddy AI) gets `aiAppDiscovery()`: Windows only, because the
 *   Uninstall registration names the product and can therefore prove it found
 *   the Global install. Its credential *is* the same encrypted-envelope format —
 *   verified against WorkBuddy AI 5.11.4, whose envelopes name the same key id
 *   the CN install resolves to — so it must be openable, but the search must
 *   still be answerable per product. The macOS Spotlight lookup is a CN bundle-id
 *   search with no verified Global counterpart, so it stays `'none'` there: a
 *   Global unlock must not silently execute the *CN* app's Electron.
 *
 * **No variant** means the CN product's own default file —
 * `defaultDesktopAuthCandidates()` is the `workbuddy-desktop.info` path, never the
 * AI one — so it gets the same discovery CN does.
 *
 * An explicit `WORKBUDDY_ELECTRON_BIN` still overrides every strategy.
 *
 * A keyId mismatch is still reported as a diagnosis rather than a wrong open, and
 * the helper only runs if an encrypted credential is actually read.
 */
export function atRestDiscoveryFor(
  variant: WorkBuddyVariant | undefined,
): WorkBuddyElectronDiscovery {
  if (variant === undefined || variant.id === CN_VARIANT.id) return cnAppDiscovery()
  return aiAppDiscovery()
}

/**
 * Which product a variant's key discovery must look for on Windows.
 *
 * Everything unknown is read as CN: that is the product whose default auth file
 * `defaultDesktopAuthCandidates()` already names, so the two answers agree.
 */
export function atRestProductFor(variant: WorkBuddyVariant | undefined): WorkBuddyElectronProduct {
  return variant !== undefined && variant.id === AI_VARIANT.id ? 'ai' : 'cn'
}

/**
 * Credential store: only plugin-issued sessions (`source: 'dsh'`) are renewed
 * into the plugin-owned copy. The desktop app's file is never written and its
 * refresh token is never redeemed; see {@link refreshNow} for the read-only
 * desktop policy (issue #59).
 */
export class WorkBuddyCredentialStore {
  private readonly variant: WorkBuddyVariant | undefined
  private readonly refresh: WorkBuddyStoreOptions['refresh']
  private readonly refreshMarginMs: number
  private readonly ownPath: string
  private readonly keyProvider: NonNullable<WorkBuddyStoreOptions['keyProvider']>
  private readonly desktopPathProvider: (() => string | undefined) | undefined
  private desktopPathOverride: string | undefined
  private inflight: Promise<WorkBuddyCredential> | undefined
  private inflightKey: string | undefined

  constructor(options: WorkBuddyStoreOptions) {
    this.variant = options.variant
    this.refresh = options.refresh
    this.refreshMarginMs = options.refreshMarginMs ?? 5 * 60 * 1000
    this.ownPath =
      options.ownPath ??
      (options.variant
        ? join(resolveDshHome(), options.variant.ownFilename)
        : workbuddyOwnAuthPath())
    this.keyProvider =
      options.keyProvider ??
      new WorkBuddyAtRestKeyProvider({
        discovery: atRestDiscoveryFor(options.variant),
        product: atRestProductFor(options.variant),
      })
    this.desktopPathProvider = options.desktopPathProvider
    this.desktopPathOverride = options.desktopPath
  }

  /**
   * Configuration precedence for the desktop file: the plugin's configured
   * path, then the environment variable, then the platform defaults. An
   * explicit path is used verbatim; the defaults are a probe order.
   */
  private resolveDesktopCandidates(): string[] {
    const fromEnv = process.env[this.variant?.env ?? WORKBUDDY_AUTH_FILE_ENV]
    const configured = this.desktopPathOverride ?? this.desktopPathProvider?.()
    const envPath = fromEnv !== undefined && fromEnv.trim() !== '' ? fromEnv : undefined
    const explicit = configured !== undefined && configured !== '' ? configured : envPath
    if (explicit !== undefined) return [explicit]
    return this.variant === undefined
      ? defaultDesktopAuthCandidates()
      : desktopAuthCandidatesFor(this.variant)
  }

  private resolveDesktopPath(): string | undefined {
    return this.resolveDesktopCandidates()[0]
  }

  /**
   * Repoint the desktop file; a settings change applies on the next read.
   */
  setDesktopPath(path: string | undefined): void {
    this.desktopPathOverride = path
  }

  /** The resolved desktop auth-file path, for diagnostics. */
  desktopAuthPath(): string | undefined {
    return this.resolveDesktopPath()
  }

  /** The plugin-owned copy path, for diagnostics. */
  ownAuthPath(): string {
    return this.ownPath
  }

  /** Read the freshest stored credential without refreshing anything. */
  async current(): Promise<WorkBuddyCredential | undefined> {
    const [desktop, own] = await Promise.all([this.readDesktop(), this.readOwn()])
    // A credential belonging to the other product is refused rather than used:
    // the two apps share one auth directory and differ only by filename, so a
    // misconfigured `authFile` / env var is a realistic mistake, and sending one
    // region's token to the other's endpoint would leak it across products.
    // Naming the file and the expected region is what makes it fixable.
    if (this.variant !== undefined) {
      for (const [label, credential] of [
        ['desktop file', desktop],
        ['plugin copy', own],
      ] as const) {
        if (credential === undefined) continue
        const region = regionOf(credential.domain)
        if (region !== this.variant.region) {
          throw new WorkBuddyElectronPathError(
            'credential-region-mismatch',
            `${this.variant.displayName} received a ${region === 'cn' ? 'WorkBuddy (CN)' : 'WorkBuddy AI'} credential` +
              ` in its ${label} (domain ${JSON.stringify(credential.domain)});` +
              ` point ${this.variant.env} at the ${this.variant.appName} sign-in, or remove the mismatched file`,
          )
        }
      }
    }
    if (desktop === undefined) return own
    if (own === undefined) return desktop
    // The desktop file is the authority on who is signed in: a differing
    // identity means the own copy still belongs to a previous account. When
    // the identities agree, the later-expiring credential wins — an own copy
    // refreshed from the live desktop sign-in still holds the rotated token
    // pair after an upgrade, and discarding it would force a re-login.
    if (desktop.uid !== own.uid || desktop.enterpriseId !== own.enterpriseId) return desktop
    return own.expiresAtMs > desktop.expiresAtMs ? own : desktop
  }

  /**
   * The credential to send upstream: {@link current}, refreshed on demand.
   * Single-flight, so parallel requests share one refresh.
   */
  async resolve(): Promise<WorkBuddyCredential> {
    const credential = await this.current()
    if (credential === undefined) {
      const candidates = this.resolveDesktopCandidates()
      const desktop =
        candidates.length > 0 ? candidates.join(' or ') : '(no desktop path on this platform)'
      const app = this.variant?.appName ?? 'WorkBuddy'
      throw new Error(
        `workbuddy: no signed-in ${app} account found; sign in once in the ${app} desktop app` +
          ` (expected ${desktop} or ${this.variant?.env ?? WORKBUDDY_AUTH_FILE_ENV}), or refresh an existing session`,
      )
    }
    if (!this.needsRefresh(credential)) return credential
    // Single-flight per credential: two requests for the same expiring session
    // share one refresh, but a concurrent resolve after an account switch must
    // not join a refresh started for the previous account. The key is a digest
    // so no raw token is kept in the field.
    const key = createHash('sha256')
      .update(
        `${credential.uid}\u0000${credential.enterpriseId ?? ''}\u0000${credential.accessToken}\u0000${credential.refreshToken}`,
      )
      .digest('hex')
    if (this.inflight === undefined || this.inflightKey !== key) {
      const run = this.refreshNow(credential).finally(() => {
        if (this.inflight === run) {
          this.inflight = undefined
          this.inflightKey = undefined
        }
      })
      this.inflight = run
      this.inflightKey = key
    }
    return this.inflight
  }

  /** Read-only sign-in summary; never refreshes and never throws. */
  async status(): Promise<WorkBuddyAuthStatus> {
    try {
      const credential = await this.current()
      if (credential === undefined) return { state: 'signed-out', reasonCode: 'no-credential' }
      return {
        state: 'signed-in',
        expiresAtMs: credential.expiresAtMs,
        ...(credential.refreshExpiresAtMs === undefined
          ? {}
          : { refreshExpiresAtMs: credential.refreshExpiresAtMs }),
        ...(credential.nickname === undefined ? {} : { nickname: credential.nickname }),
        // The account's own id, when the credential carries one. Reported so the
        // card can name the account even when the app never wrote a nickname —
        // the desktop document is the only place a display name could come from,
        // and on this maintainer's install it carries none (2026-10-02). It is
        // the same non-secret identity the per-account state is keyed by, not a
        // secret: it travels upstream in `X-User-Id` on every request.
        ...(credential.uid === '' ? {} : { uid: credential.uid }),
        ...(credential.domain === '' ? {} : { domain: credential.domain }),
        source: credential.source,
      }
    } catch (error: unknown) {
      // A region mismatch (or an unreadable file, or an unusable key helper) is
      // a *diagnosable* signed-out state, not a silent one: the user needs the
      // path to the file that is wrong, and which provider it actually belongs
      // to. Reported as a status rather than thrown, because `status()` is
      // documented never to throw and the card renders `reason` verbatim.
      //
      // The code travels beside the prose so the card can branch on the cause
      // without ever matching the message text.
      return {
        state: 'signed-out',
        reason: error instanceof Error ? error.message : String(error),
        ...(reasonCodeOf(error) === undefined
          ? {}
          : { reasonCode: reasonCodeOf(error) as WorkBuddySignedOutReasonCode }),
      }
    }
  }

  /** Remove the plugin-owned copy; the desktop file is untouched. */
  async logout(): Promise<void> {
    await rm(this.ownPath, { force: true })
    await rm(`${this.ownPath}.lock`, { force: true })
  }

  private needsRefresh(credential: WorkBuddyCredential): boolean {
    if (credential.expiresAtMs <= 0) return true
    return Date.now() + this.refreshMarginMs >= credential.expiresAtMs
  }

  private async refreshNow(credential: WorkBuddyCredential): Promise<WorkBuddyCredential> {
    const app = this.variant?.appName ?? 'WorkBuddy'
    // Desktop-sourced credentials are read-only: their refresh token is
    // single-use, and redeeming it here would rotate the desktop app's copy
    // and sign it out (issue #59). Only plugin-issued sessions (`dsh`) are
    // renewed. A desktop credential is re-read once for a newer token the app
    // may have written, then kept while still valid or reported as expired.
    if (credential.source === 'desktop') {
      // Best-effort: the app may be rewriting the file mid-read, so a failed
      // re-read must not take down a still-valid (inside the margin) session.
      let desktop: WorkBuddyCredential | undefined
      try {
        desktop = await this.readDesktop()
      } catch {
        // Fall through to the validity check below: a still-valid token stays.
      }
      if (
        desktop !== undefined &&
        desktop.accessToken !== credential.accessToken &&
        desktop.expiresAtMs > Date.now() + 30_000 &&
        (this.variant === undefined || regionOf(desktop.domain) === this.variant.region)
      ) {
        return desktop
      }
      if (credential.expiresAtMs > Date.now() + 30_000) return credential
      throw new Error(
        `workbuddy: the ${app} desktop sign-in has expired and belongs to the desktop app;` +
          ` sign in again in the ${app} desktop app, then retry`,
      )
    }
    if (credential.refreshToken === '') {
      if (credential.expiresAtMs > Date.now() + 30_000) return credential
      throw new Error(
        `workbuddy: access token expired and no refresh token is stored; sign in again in the ${app} desktop app`,
      )
    }
    try {
      const outcome = await this.refresh(credential)
      const refreshed: WorkBuddyCredential = {
        ...credential,
        accessToken: outcome.accessToken,
        ...(outcome.refreshToken === undefined ? {} : { refreshToken: outcome.refreshToken }),
        expiresAtMs:
          outcome.expiresInSec !== undefined
            ? Date.now() + outcome.expiresInSec * 1000
            : credential.expiresAtMs,
        ...(outcome.domain === undefined || outcome.domain === ''
          ? {}
          : { domain: outcome.domain }),
        source: 'dsh',
      }
      // A write failure must not discard a refresh that already succeeded: the
      // rotated pair is only in memory now (this path is for plugin-issued
      // copies only — the desktop app's file is never touched).
      await this.saveOwn(refreshed, credential).catch(() => undefined)
      return refreshed
    } catch (error: unknown) {
      if (credential.expiresAtMs > Date.now() + 30_000) return credential
      throw new Error(
        `workbuddy: token refresh failed and the access token is expired (${String(error)});` +
          ' open the WorkBuddy desktop app once to sign in again',
        { cause: error },
      )
    }
  }

  private async saveOwn(
    credential: WorkBuddyCredential,
    previous: WorkBuddyCredential,
  ): Promise<void> {
    await withFileLock(this.ownPath, async () => {
      // A slow refresh must not overwrite a newer sign-in or resurrect a copy
      // the user logged out of while it was in flight. The file must still be
      // the pair this refresh started from; absent means logout (or a failure
      // to read), never permission to write.
      const current = await this.readOwn()
      if (
        current === undefined ||
        current.uid !== previous.uid ||
        current.enterpriseId !== previous.enterpriseId ||
        current.accessToken !== previous.accessToken ||
        current.refreshToken !== previous.refreshToken
      ) {
        return
      }
      await writeFileAtomic(this.ownPath, `${JSON.stringify(ownDocument(credential), null, 2)}\n`, {
        mode: 0o600,
        dirMode: 0o700,
      })
    })
  }

  /**
   * Read the first desktop candidate that exists. Only an absent file
   * (ENOENT) falls through to the next candidate; a file that is present
   * but unparsable is authoritative for its slot, so a stale older-version
   * file never silently wins over a broken newer one.
   *
   * Since WorkBuddy 5.6 the token fields may arrive in at-rest envelopes, so
   * the text is classified before the regular parser sees it. An encrypted
   * document must be *opened*, never skipped; an unrecognized one must fail
   * loudly. The desktop file, as long as it exists, is the identity
   * authority — a document this plugin cannot read must surface as a
   * diagnosis rather than be papered over by the plugin-owned copy, which
   * belongs to whatever account was signed in when it was last refreshed.
   * Only an absent (or empty) file lets the probe continue.
   */
  private async readDesktop(): Promise<WorkBuddyCredential | undefined> {
    for (const desktopPath of this.resolveDesktopCandidates()) {
      let text: string
      try {
        text = await readFile(desktopPath, 'utf8')
      } catch (error: unknown) {
        if (!isENOENT(error)) throw error
        continue
      }
      const classification = classifyDesktopAuthDocument(text)
      if (classification.format === 'plaintext') return parseWorkBuddyAuth(text)
      if (classification.format === 'absent') continue
      if (classification.format === 'unrecognized') {
        throw new Error(
          `the desktop auth file at ${desktopPath} exists but is unreadable` +
            ' (neither a plaintext credential nor a decodable WorkBuddy 5.6 envelope);' +
            ' fix or remove the file — it outranks the plugin-owned credential copy',
        )
      }
      return await this.openEncryptedDesktop(classification)
    }
    return undefined
  }

  /** Open a 5.6 encrypted desktop document into the regular credential shape. */
  private async openEncryptedDesktop(
    classification: Extract<DesktopAuthClassification, { format: 'encrypted' }>,
  ): Promise<WorkBuddyCredential | undefined> {
    const wrapped = classification.wrapped
    const key = await this.keyProvider.protectorKeyFor(keyIdsOf(wrapped.fields))
    const text = unwrapDesktopAuthDocument(classification, (field) => {
      const plaintext = openAuthField(key, field.envelope)
      if (plaintext === undefined) {
        throw new WorkBuddyElectronPathError(
          'encrypted-credential-unreadable',
          `the encrypted desktop credential's ${field.field} could not be decrypted` +
            ` (envelope key id ${field.envelope.keyId});` +
            ' the WorkBuddy app may hold a different at-rest key — open it once to reseal the sign-in',
        )
      }
      return plaintext
    })
    return parseWorkBuddyAuth(text)
  }

  /**
   * Classify the first desktop candidate that exists and carries content;
   * `absent` when none does. An empty first file is skipped so it cannot mask
   * a real document on the next candidate. Diagnostics only — it never spawns
   * the key helper and never decrypts, so doctor can describe the file
   * without attempting the unlock.
   */
  async desktopAuthFormat(): Promise<DesktopAuthFormat> {
    for (const desktopPath of this.resolveDesktopCandidates()) {
      let text: string
      try {
        text = await readFile(desktopPath, 'utf8')
      } catch (error: unknown) {
        if (!isENOENT(error)) throw error
        continue
      }
      const format = classifyDesktopAuthDocument(text).format
      if (format !== 'absent') return format
    }
    return 'absent'
  }

  private async readOwn(): Promise<WorkBuddyCredential | undefined> {
    try {
      return parseOwnDocument(await readFile(this.ownPath, 'utf8'))
    } catch (error: unknown) {
      if (isENOENT(error)) return undefined
      return undefined
    }
  }

  /**
   * The first desktop candidate the probe would actually read from; `undefined`
   * when none qualifies. Semantics deliberately match the probe: empty files
   * are skipped (the probe classifies them as absent and moves on), so on an
   * XDG layout where the config-home file is empty but the data-home file
   * holds the credential, diagnostics name the *data-home* file — the one
   * authentication really uses. Like the probe it never parses or decrypts.
   */
  async resolvedDesktopAuthPath(): Promise<string | undefined> {
    for (const desktopPath of this.resolveDesktopCandidates()) {
      let text: string
      try {
        text = await readFile(desktopPath, 'utf8')
      } catch (error: unknown) {
        if (!isENOENT(error)) throw error
        continue
      }
      if (text.trim() === '') continue
      return desktopPath
    }
    return undefined
  }

  /** Whether any desktop-file candidate exists as a regular file; diagnostics only. */
  async desktopFilePresent(): Promise<boolean> {
    return (await this.resolvedDesktopAuthPath()) !== undefined
  }
}
