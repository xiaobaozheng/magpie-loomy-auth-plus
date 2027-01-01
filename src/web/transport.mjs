// 网页登录账号的签名通道。
//
// 只要凭据带 websiteCookie，就必须使用设备令牌与纯 JS mark；令牌续期失败时
// 明确失败，绝不静默退回弱请求头。历史客户端导入/短信/粘贴账号没有
// websiteCookie，会继续由 desktopSignedRequest 或原纯网络路径处理。

import { resolveDeviceToken } from "./device-token.mjs"
import { createJsSignedModelRequest } from "./protocol.mjs"

export class WebSigningUnavailableError extends Error {
  constructor(message) {
    super(message)
    this.name = "WebSigningUnavailableError"
  }
}

function signingDisabled() {
  return /^(0|off|false|disabled)$/i.test(String(process.env.LOOMY_WEB_SIGNING ?? "").trim())
}

export async function webSignedRequest({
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
  const cookie = String(credential?.metadata?.websiteCookie ?? "").trim()
  if (!cookie) return null
  const sessionText = String(session ?? credential?.session ?? "").trim()
  if (!sessionText) throw new WebSigningUnavailableError("网页登录账号缺少模型会话，请重新网页登录。")
  const getToken = dependencies.resolveDeviceToken ?? resolveDeviceToken
  const createSigned = dependencies.createJsSignedModelRequest ?? createJsSignedModelRequest
  try {
    const deviceToken = await getToken(credential)
    const signed = await createSigned({
      session: sessionText,
      method,
      pathname,
      body,
      kernel,
      purpose,
      deviceToken,
      extraHeaders,
    })
    return {
      headers: signed.headers,
      session: sessionText,
      mode: "web-js",
    }
  } catch (error) {
    if (error instanceof WebSigningUnavailableError) throw error
    throw new WebSigningUnavailableError(String(error?.message ?? error))
  }
}
