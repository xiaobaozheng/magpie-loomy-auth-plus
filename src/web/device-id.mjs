// X-Loomy-Device-ID 的纯 JS 生成与持久化。
// 来源：pigman18/magpie-loomy 0.3.3（MIT）。

import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const DEVICE_ID_RE = /^desktop-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const configHome = () => process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
export const deviceIdPath = () => process.env.LOOMY_DEVICE_ID_FILE || join(configHome(), "magpie", "loomy-device-id")
const legacyPath = () => join(process.env.USERPROFILE || process.env.HOME || homedir(), ".loomy", "device-id")

export function validDeviceId(value) {
  return typeof value === "string" && DEVICE_ID_RE.test(value.trim())
}

function readValid(path) {
  try {
    const value = readFileSync(path, "utf8").trim()
    return validDeviceId(value) ? value : null
  } catch {
    return null
  }
}

function save(id) {
  try {
    mkdirSync(dirname(deviceIdPath()), { recursive: true })
    writeFileSync(deviceIdPath(), `${id}\n`, { encoding: "utf8", mode: 0o600 })
  } catch {
    // 写不了也能用本次生成的 id，只是下次会重新生成
  }
}

let cached = null

export function resolveDeviceId({ fresh = false } = {}) {
  if (cached && !fresh) return cached
  const envId = process.env.LOOMY_DEVICE_ID?.trim()
  if (envId && validDeviceId(envId)) return (cached = envId)
  const own = readValid(deviceIdPath())
  if (own) return (cached = own)
  const legacy = existsSync(legacyPath()) ? readValid(legacyPath()) : null
  const id = legacy || `desktop-${randomUUID()}`
  save(id)
  return (cached = id)
}

export function resetDeviceIdCache() {
  cached = null
}
