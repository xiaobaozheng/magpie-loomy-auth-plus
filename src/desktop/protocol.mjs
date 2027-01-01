// 客户端形状的模型请求头构造：本地设备令牌 + loomy-native.node 签名 traceparent + 客户端版本头
//
// 与 2026-12-23 抓包（Loomy 2.0.2）对齐的请求头：
//   Authorization: Bearer <model session>
//   Content-Type: application/json
//   X-Loomy-Client: loomy-desktop/<客户端版本>
//   X-Loomy-Kernel: pi/1.4.0（聊天有；画图不带）
//   X-Loomy-Request-Purpose: <画图 image_generate 等>
//   ChatId / TurnId / MsgId / X-Loomy-Request-Id: uuid
//   X-Loomy-Device-ID: desktop-<uuid>（~/.loomy/device-id）
//   X-Loomy-Device-Token: v2:…（Loomy 客户端内存里的当前设备令牌）
//   X-Loomy-Risk-Authorized: true
//   traceparent: 00-<traceId>-<b><mark>-01（mark 由 loomy-native.node 计算，见 mark.mjs）

import { randomUUID } from "node:crypto"
import { INTEGRATION_BASE } from "../constants.mjs"
import { signedTraceparent } from "./mark.mjs"
import { resolveLoomyInstall, readDeviceId } from "./client.mjs"
import { getClientCredentials, ClientUnavailableError, clearMemoryCache } from "./memory.mjs"

const KERNEL = "pi/1.4.0"
const CLIENT_FALLBACK_VERSION = "2.0.2"
const modelBase = () => `${INTEGRATION_BASE}/api/v1`

let serverOffsetMs = 0

export function getServerOffsetMs() {
  return serverOffsetMs
}

/** 客户端 observe()：用响应 Date 头校准服务器分钟 */
export function observeDateHeader(res) {
  try {
    const ms = Date.parse(res?.headers?.get?.("date") || "")
    if (Number.isFinite(ms)) serverOffsetMs = ms + 500 - Date.now()
  } catch {}
}

export function resetProtocolStateForTests() {
  serverOffsetMs = 0
}

/** 创建一次客户端形状的模型请求（已签名）；依赖本机 Loomy 客户端在运行 */
export async function createSignedModelRequest({
  session,
  method,
  pathname,
  body,
  kernel = true,
  purpose,
  extraHeaders = {},
  markFn,
  now,
  forceFreshCreds = false,
  deviceToken,
}) {
  if (!session) throw new ClientUnavailableError("缺少 Loomy 登录态（model session）")
  const install = resolveLoomyInstall({ fresh: true })
  if (!install) throw new ClientUnavailableError("没找到本机 Loomy 客户端")
  if (!install.native) throw new ClientUnavailableError("Loomy 客户端缺少 loomy-native.node")
  const deviceId = readDeviceId()
  if (!deviceId) throw new ClientUnavailableError("读不到本机 Loomy 设备号（%USERPROFILE%\\.loomy\\device-id），请先在 Loomy 客户端登录一次。")
  const creds = deviceToken ? { deviceToken } : getClientCredentials({ force: forceFreshCreds })
  if (!creds.deviceToken) throw new ClientUnavailableError("缺少 Loomy 设备令牌（X-Loomy-Device-Token）")
  const headers = await buildSignedHeaders({
    install,
    deviceId,
    deviceToken: creds.deviceToken,
    session,
    method,
    pathname,
    body,
    kernel,
    purpose,
    extraHeaders,
    offsetMs: serverOffsetMs,
    appVersion: install.version || CLIENT_FALLBACK_VERSION,
    markFn,
  })
  return { headers, install, creds, deviceId }
}

/** 组装带签名的模型请求头（纯函数式：依赖注入 markFn，便于单测） */
export async function buildSignedHeaders({
  install,
  deviceId,
  deviceToken,
  session,
  method,
  pathname,
  body,
  kernel = true,
  purpose,
  extraHeaders = {},
  offsetMs = 0,
  appVersion,
  markFn,
  now,
}) {
  const { traceparent } = await signedTraceparent(install, {
    method,
    pathname,
    body,
    session,
    offsetMs,
    appVersion: appVersion ?? install?.version ?? CLIENT_FALLBACK_VERSION,
    markFn,
    now,
  })
  const headers = new Headers()
  headers.set("Authorization", `Bearer ${session}`)
  headers.set("X-Loomy-Client", `loomy-desktop/${appVersion ?? install?.version ?? CLIENT_FALLBACK_VERSION}`)
  if (kernel) headers.set("X-Loomy-Kernel", KERNEL)
  if (purpose) headers.set("X-Loomy-Request-Purpose", purpose)
  headers.set("X-Loomy-Device-ID", deviceId)
  headers.set("X-Loomy-Device-Token", deviceToken)
  headers.set("X-Loomy-Risk-Authorized", "true")
  headers.set("traceparent", traceparent)
  headers.set("accept", "*/*")
  headers.set("accept-language", "*")
  headers.set("sec-fetch-mode", "cors")
  headers.set("user-agent", "node")
  for (const [k, v] of Object.entries(extraHeaders)) if (v !== undefined && v !== null) headers.set(k, String(v))
  return headers
}

/** 聊天请求额外头（每次请求新 UUID） */
export function chatRequestHeaders() {
  return {
    "Content-Type": "application/json",
    ChatId: randomUUID(),
    TurnId: randomUUID(),
    MsgId: randomUUID(),
    "X-Loomy-Request-Id": randomUUID(),
  }
}

/** 画图请求额外头 */
export function drawRequestHeaders() {
  return {
    "Content-Type": "application/json;charset=utf-8",
    Accept: "application/json",
  }
}

export { clearMemoryCache }
