// 可选的本机客户端协议通道。
//
// 普通路径继续支持纯网络登录；只有本机 Loomy 2.0 正在运行、且读到的是同一账号时，
// 才用它的设备令牌、设备号和 loomy-native.node 签名构造聊天请求。这样无需安装
// 客户端的用户不受影响，已安装客户端的账号则能获得与官方客户端一致的请求形状。

import { createSignedModelRequest } from "./protocol.mjs"
import { getClientCredentials } from "./memory.mjs"

let retryProbeAt = 0

function signingDisabled() {
  return /^(0|off|false|disabled)$/i.test(String(process.env.LOOMY_NATIVE_SIGNING ?? "").trim())
}

function probeIntervalMs() {
  const value = Number(process.env.LOOMY_NATIVE_PROBE_MS)
  return Number.isFinite(value) && value >= 1_000 ? value : 60_000
}

function sameAccount(credential, session, live) {
  if (live?.session && live.session === session) return true
  const uid = String(credential?.uid ?? "").trim()
  const liveUid = String(live?.userId ?? "").trim()
  return !!uid && !!liveUid && uid === liveUid
}

/**
 * 同一账号的本机客户端可用时返回原生签名请求头；任何条件不满足都返回 null，
 * 由调用方原样走既有的纯网络请求路径。
 */
export async function desktopSignedRequest({
  credential,
  session,
  method,
  pathname,
  body,
  purpose,
  kernel = true,
  extraHeaders = {},
  dependencies = {},
}) {
  if (signingDisabled()) return null
  const sessionText = String(session ?? "").trim()
  const uid = String(credential?.uid ?? "").trim()
  // 生产登录态是 32 位十六进制 session（或至少带账号 uid）；测试桩和畸形凭据
  // 不触发本机进程扫描，避免为一个不可能匹配的请求做昂贵的只读取证。
  if (!uid && !/^[0-9a-f]{32}$/i.test(sessionText)) return null
  const getCredentials = dependencies.getClientCredentials ?? getClientCredentials
  const createSigned = dependencies.createSignedModelRequest ?? createSignedModelRequest
  const now = Date.now()
  if (now < retryProbeAt) return null
  try {
    const live = getCredentials()
    if (!live?.deviceToken || !live?.session) {
      retryProbeAt = now + probeIntervalMs()
      return null
    }
    if (!sameAccount(credential, sessionText, live)) return null
    const signed = await createSigned({
      session: live.session,
      method,
      pathname,
      body,
      kernel,
      purpose,
      deviceToken: live.deviceToken,
      extraHeaders,
    })
    return {
      headers: signed.headers,
      session: live.session,
      mode: "desktop-native",
    }
  } catch {
    // 没装客户端、没运行或暂时读不到令牌时，不让每次纯网络聊天都重复
    // 启动 PowerShell / tasklist 探测；默认一分钟后再看客户端是否已打开。
    retryProbeAt = now + probeIntervalMs()
    return null
  }
}
