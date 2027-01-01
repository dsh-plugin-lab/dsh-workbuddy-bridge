/**
 * Fetch one WorkBuddy CN device token from the installed WorkBuddy app's
 * Turing Shield native SDK, in a short-lived child process hosted by the
 * installed app's signed Electron binary (`WorkBuddy-app.exe`).
 *
 *   ELECTRON_RUN_AS_NODE=1 WorkBuddy-app.exe workbuddy-turing-worker.cjs
 *
 * Environment (set by cn-device-identity.ts):
 *   WORKBUDDY_TURING_SDK_DIR         directory containing index.cjs of the SDK
 *   WORKBUDDY_TURING_CHANNEL_ID      turingSdk.channelId from product.json
 *   WORKBUDDY_TURING_PRODUCT_NAME    applicationName / productName
 *   WORKBUDDY_TURING_PRODUCT_VERSION desktop version, e.g. 5.13.2
 *   WORKBUDDY_TURING_TIMEOUT_MS      SDK timeout
 *
 * stdout: one JSON line {"ok":true,"token":"..."} or {"ok":false,"reason":"..."}.
 * The token is never written to stderr, disk, or logs.
 */
'use strict'

const sdkDir = String(process.env.WORKBUDDY_TURING_SDK_DIR || '').trim()
const timeoutMs =
  Number.parseInt(String(process.env.WORKBUDDY_TURING_TIMEOUT_MS || ''), 10) || 15000
const channelId = Number.parseInt(String(process.env.WORKBUDDY_TURING_CHANNEL_ID || ''), 10)
const productName = String(process.env.WORKBUDDY_TURING_PRODUCT_NAME || 'WorkBuddy')
const productVersion = String(process.env.WORKBUDDY_TURING_PRODUCT_VERSION || '')

let finished = false
function finish(code, payload) {
  if (finished) return
  finished = true
  process.stdout.write(JSON.stringify(payload) + '\n', () => process.exit(code))
}

const watchdog = setTimeout(() => {
  finish(3, { ok: false, reason: 'timeout' })
}, timeoutMs + 5000)
watchdog.unref?.()

function fail(reason, detail) {
  finish(2, {
    ok: false,
    reason,
    detail: detail === undefined ? undefined : String(detail).slice(0, 200),
  })
}

if (sdkDir === '') fail('missing-sdk-dir')
else if (!Number.isInteger(channelId) || channelId <= 0) fail('missing-channel-id')
else {
  let sdk
  try {
    // Plugins cannot be `import`ed at runtime here: the SDK path comes from the
    // installed desktop, resolved only when the worker starts.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    sdk = require(sdkDir)
  } catch (error) {
    fail('load-failed', error && error.message)
  }
  if (sdk !== undefined) {
    try {
      if (typeof sdk.isSupported === 'function' && sdk.isSupported() !== true) {
        fail('unsupported', typeof sdk.getLoadError === 'function' ? sdk.getLoadError() : undefined)
      } else {
        // Official win32 path: configure(channelId, productName, productVersion).
        sdk.configure(channelId, productName, productVersion)
        Promise.resolve(
          sdk.fetchDeviceToken({
            usingCachedMessage: true,
            includesOutdatedMessage: true,
            includesDeviceInfo: true,
            timeoutMs: Math.max(1000, timeoutMs),
          }),
        ).then(
          (value) => {
            const token = typeof value === 'string' ? value.trim() : ''
            if (token === '') {
              fail('empty-token')
              return
            }
            finish(0, { ok: true, token })
          },
          (error) => {
            fail('fetch-failed', error && (error.codeName || error.message || error))
          },
        )
      }
    } catch (error) {
      fail('fetch-threw', error && error.message)
    }
  }
}
