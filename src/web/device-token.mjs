// 网页登录账号的设备令牌缓存与自动续期。
// 来源：pigman18/magpie-loomy 0.3.3（MIT）。

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { renewDeviceTokenViaWeb } from "./login.mjs"

const configHome = () => process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
export const cachePath = () =>
  process.env.LOOMY_DEVICE_TOKEN_FILE || join(configHome(), "magpie", "loomy-device-token.json")

export const REFRESH_LEAD_MS = 5 * 60_000
const MIN_VALID_MS = 30_000
const cache = new Map()
const inflight = new Map()
let fileMtimeMs = 0

const keyOf = (cookie) => createHash("sha1").update(String(cookie)).digest("hex").slice(0, 16)

function readDisk() {
  const out = {}
  if (!existsSync(cachePath())) return out
  try {
    const json = JSON.parse(readFileSync(cachePath(), "utf8"))
    const tokens = json?.tokens && typeof json.tokens === "object" ? json.tokens : {}
    for (const [key, value] of Object.entries(tokens)) {
      if (typeof value?.deviceToken !== "string" || !value.deviceToken) continue
      const expiresAt = Number(value.expiresAt)
      if (!Number.isFinite(expiresAt) || expiresAt <= 0) continue
      out[key] = {
        deviceToken: value.deviceToken,
        expiresAt,
        savedAt: Number(value.savedAt) || 0,
      }
    }
  } catch {
    // 文件损坏就当没有，下一次续期会重写
  }
  return out
}

function ensureLoaded() {
  let mtime = 0
  try {
    mtime = statSync(cachePath()).mtimeMs
  } catch {
    return
  }
  if (mtime === fileMtimeMs) return
  for (const [key, value] of Object.entries(readDisk())) {
    const old = cache.get(key)
    if (!old || value.savedAt >= (old.savedAt || 0)) cache.set(key, value)
  }
  fileMtimeMs = mtime
}

function saveCache() {
  try {
    mkdirSync(dirname(cachePath()), { recursive: true })
    const merged = readDisk()
    for (const [key, value] of cache) {
      const old = merged[key]
      if (!old || (value.savedAt || 0) >= (old.savedAt || 0)) merged[key] = value
    }
    const tokens = {}
    const now = Date.now()
    for (const [key, value] of Object.entries(merged)) {
      if (value.expiresAt > now - 24 * 3600e3) {
        tokens[key] = {
          deviceToken: value.deviceToken,
          expiresAt: value.expiresAt,
          savedAt: value.savedAt || now,
        }
      }
    }
    const temp = `${cachePath()}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify({ version: 1, tokens }, null, 2), { encoding: "utf8", mode: 0o600 })
    renameSync(temp, cachePath())
    try {
      fileMtimeMs = statSync(cachePath()).mtimeMs
    } catch {}
  } catch {
    // 写不了不影响本次请求，只是下次要重新续期
  }
}

export function rememberDeviceToken(cookie, deviceToken, expiresAt) {
  if (!cookie || typeof deviceToken !== "string" || !deviceToken) return false
  const expires = Number(expiresAt) || 0
  if (!Number.isFinite(expires) || expires <= Date.now()) return false
  const key = keyOf(cookie)
  const old = cache.get(key)
  if (old && old.deviceToken === deviceToken && old.expiresAt === expires) return true
  cache.set(key, { deviceToken, expiresAt: expires, savedAt: Date.now() })
  saveCache()
  return true
}

export function clearDeviceTokenCache(cookie) {
  if (!cookie) {
    cache.clear()
    fileMtimeMs = 0
    return
  }
  const key = keyOf(cookie)
  cache.delete(key)
  ensureLoaded()
  const disk = readDisk()
  if (!disk[key]) return
  delete disk[key]
  try {
    writeFileSync(cachePath(), JSON.stringify({ version: 1, tokens: disk }, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    })
    fileMtimeMs = 0
  } catch {}
}

function entryOf(key, metadata) {
  ensureLoaded()
  const hit = cache.get(key)
  const now = Date.now()
  if (hit?.deviceToken && Number(hit.expiresAt) > now) return hit
  if (metadata?.deviceToken && Number(metadata.deviceTokenExpiresAt) > now) {
    const entry = {
      deviceToken: metadata.deviceToken,
      expiresAt: Number(metadata.deviceTokenExpiresAt),
      savedAt: now,
    }
    cache.set(key, entry)
    saveCache()
    return entry
  }
  return null
}

const backoff = new Map()
const BACKOFF_STEPS = [15_000, 30_000, 60_000, 120_000, 300_000, 600_000]

function retryBlocked(key) {
  const value = backoff.get(key)
  return !!value && value.retryAt > Date.now()
}

function noteFailure(key) {
  const previous = backoff.get(key)
  const failures = (previous?.failures || 0) + 1
  const step = BACKOFF_STEPS[Math.min(failures - 1, BACKOFF_STEPS.length - 1)]
  backoff.set(key, { failures, retryAt: Date.now() + step + Math.floor(Math.random() * 3000) })
}

function noteSuccess(key) {
  backoff.delete(key)
}

function renew(key, cookie, renewImpl) {
  let pending = inflight.get(key)
  if (pending) return pending
  pending = (async () => {
    try {
      const token = await renewImpl({ cookie })
      const expiresAt = Number(token.expiresAt) || Date.now() + Math.max(0, Number(token.remainingMs) || 0) - 5000
      if (typeof token.deviceToken !== "string" || !token.deviceToken || !(expiresAt > Date.now())) {
        throw new Error("上游返回的设备令牌无效（空值或已过期）")
      }
      const entry = { deviceToken: token.deviceToken, expiresAt, savedAt: Date.now() }
      cache.set(key, entry)
      saveCache()
      noteSuccess(key)
      return entry
    } catch (error) {
      noteFailure(key)
      throw error
    } finally {
      inflight.delete(key)
    }
  })()
  inflight.set(key, pending)
  return pending
}

export function warmDeviceToken(auth, { renewImpl = renewDeviceTokenViaWeb } = {}) {
  const metadata = auth?.metadata || {}
  const cookie = metadata.websiteCookie
  if (!cookie) return Promise.resolve(false)
  const key = keyOf(cookie)
  const hit = entryOf(key, metadata)
  if (hit && hit.expiresAt > Date.now() + REFRESH_LEAD_MS) return Promise.resolve(true)
  if (retryBlocked(key)) return Promise.resolve(false)
  return renew(key, cookie, renewImpl)
    .then(() => true)
    .catch(() => false)
}

export async function resolveDeviceToken(auth, { renewImpl = renewDeviceTokenViaWeb } = {}) {
  const metadata = auth?.metadata || {}
  const cookie = metadata.websiteCookie
  if (!cookie) {
    throw new Error("该账号没有网站会话（websiteCookie），无法获取设备令牌；请用网页登录重新登录。")
  }
  const key = keyOf(cookie)
  const now = Date.now()
  const hit = entryOf(key, metadata)
  if (hit && hit.expiresAt > now + MIN_VALID_MS) {
    if (hit.expiresAt < now + REFRESH_LEAD_MS && !retryBlocked(key)) renew(key, cookie, renewImpl).catch(() => {})
    return hit.deviceToken
  }
  try {
    return (await renew(key, cookie, renewImpl)).deviceToken
  } catch (error) {
    throw new Error(`更新 Loomy 设备令牌失败（浏览器设备证据）：${error?.message ?? error}。请重新网页登录后再试。`)
  }
}
