// 网页登录账号的纯 JS 客户端形状请求；不依赖本机 Loomy 客户端。
// 来源：pigman18/magpie-loomy 0.3.3（MIT）。

import { CLIENT_FALLBACK_VERSION, CLIENT_UA, INTEGRATION_BASE } from "../constants.mjs"
import { buildSignedHeaders } from "../desktop/protocol.mjs"
import { computeMark } from "./mark-algo.mjs"
import { resolveDeviceId } from "./device-id.mjs"

let serverOffsetMs = 0
let calibratedAt = 0

export function getServerOffsetMs() {
  return serverOffsetMs
}

export function observeDateHeader(response) {
  try {
    const value = Date.parse(response?.headers?.get?.("date") || "")
    if (Number.isFinite(value)) serverOffsetMs = value + 500 - Date.now()
  } catch {}
}

export function resetProtocolStateForTests() {
  serverOffsetMs = 0
  calibratedAt = 0
}

async function ensureCalibrated(session, fetchImpl = fetch) {
  if (calibratedAt && Date.now() - calibratedAt < 10 * 60_000) return
  try {
    const response = await fetchImpl(`${INTEGRATION_BASE}/api/v1/desktop/models`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${session}`,
        "X-Loomy-Client": `loomy-desktop/${CLIENT_FALLBACK_VERSION}`,
        accept: "application/json",
        "user-agent": CLIENT_UA,
      },
      signal: AbortSignal.timeout(8000),
    })
    observeDateHeader(response)
    calibratedAt = Date.now()
  } catch {
    // 校准失败就使用本地时钟
  }
}

export async function createJsSignedModelRequest({
  session,
  method,
  pathname,
  body,
  kernel = true,
  purpose,
  extraHeaders = {},
  deviceToken,
  now,
  fetchImpl = fetch,
}) {
  if (!session) throw new Error("缺少 Loomy 登录态（model session）")
  if (!deviceToken) throw new Error("缺少 Loomy 设备令牌，请重新网页登录")
  const deviceId = resolveDeviceId()
  await ensureCalibrated(session, fetchImpl)
  const install = { version: CLIENT_FALLBACK_VERSION }
  const headers = await buildSignedHeaders({
    install,
    deviceId,
    deviceToken,
    session,
    method,
    pathname,
    body,
    kernel,
    purpose,
    extraHeaders,
    offsetMs: serverOffsetMs,
    appVersion: CLIENT_FALLBACK_VERSION,
    now,
    markFn: async (_install, input) => ({ marked: true, mark: computeMark(input) }),
  })
  return { headers, install, creds: { deviceToken }, deviceId }
}
