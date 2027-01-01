// Loomy 网页登录与浏览器设备证据（TDID）。
// 来源：pigman18/magpie-loomy 0.3.3（MIT）。
//
// 网页登录产出 loomy_web_session、model session 和设备令牌。设备令牌约 28 分钟
// 过期；插件用网站会话和无头 Chromium 重跑设备证据页面自动续期，不需要本机
// Loomy 客户端。网站会话只写入本机 Magpie 的 plugin-auth.json。

import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CLIENT_FALLBACK_VERSION, WORKSPACE_BASE } from "../constants.mjs"

export const CLIENT_ID = "loomy-desktop"
export const REDIRECT_URI = "loomy-desktop://auth/callback"

const workspaceBase = () => WORKSPACE_BASE
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const clientVersion = () => CLIENT_FALLBACK_VERSION

function baseHeaders(extra = {}) {
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    "X-Loomy-Client": `loomy-desktop/${clientVersion()}`,
    ...extra,
  }
}

function cookieHeaders(cookie, extra = {}) {
  const headers = baseHeaders({
    Origin: workspaceBase(),
    Referer: `${workspaceBase()}/`,
    ...extra,
  })
  if (cookie) headers.Cookie = `loomy_web_session=${cookie}`
  return headers
}

async function postJson(url, body, headers, fetchImpl = fetch) {
  const response = await fetchImpl(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  })
  const text = await response.text().catch(() => "")
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  let setCookies = []
  try {
    if (typeof response.headers.getSetCookie === "function") setCookies = response.headers.getSetCookie()
  } catch {}
  if (!setCookies.length) {
    const setCookie = response.headers.get("set-cookie")
    if (setCookie) setCookies = [setCookie]
  }
  return { ok: response.ok, status: response.status, json, text, setCookies }
}

function errorText(response) {
  return response.json?.error || response.json?.desc || response.json?.code || `HTTP ${response.status}`
}

async function getJson(url, headers, fetchImpl = fetch) {
  const response = await fetchImpl(url, {
    method: "GET",
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  })
  const text = await response.text().catch(() => "")
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { ok: response.ok, status: response.status, json, text }
}

export async function fetchWorkspaceProfile({ cookie, fetchImpl = fetch } = {}) {
  if (!cookie) return null
  try {
    const response = await getJson(`${workspaceBase()}/api/workspace/auth/profile`, cookieHeaders(cookie), fetchImpl)
    if (!response.ok || response.json?.success !== true) return null
    const data = response.json.data || {}
    return {
      nickname: typeof data.nickname === "string" ? data.nickname.trim() : "",
      headpic: typeof data.headpic === "string" && data.headpic ? data.headpic : "",
    }
  } catch {
    return null
  }
}

export function parseCallbackUrl(raw) {
  const value = String(raw ?? "").trim()
  if (!value.startsWith(`${REDIRECT_URI}?`)) {
    throw new Error("登录回调地址格式不正确，请重新网页登录。")
  }
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error("登录回调地址无法解析，请重新网页登录。")
  }
  if (url.protocol !== "loomy-desktop:" || url.hostname !== "auth" || url.pathname !== "/callback") {
    throw new Error("登录回调地址格式不正确，请重新网页登录。")
  }
  const keys = [...new Set(url.searchParams.keys())].sort().join(",")
  if (keys !== "code,request_id,state") {
    throw new Error("登录回调地址缺少参数（需要 code、state、request_id），请重新网页登录。")
  }
  const code = url.searchParams.get("code") || ""
  const state = url.searchParams.get("state") || ""
  const requestId = url.searchParams.get("request_id") || ""
  const valid = (item) => /^[A-Za-z0-9_-]{1,256}$/.test(item)
  if (!valid(code) || !valid(state) || !valid(requestId)) {
    throw new Error("登录回调参数无效，请重新网页登录。")
  }
  return { code, state, requestId }
}

export function findWebsiteCookie(setCookies, data) {
  for (const setCookie of setCookies || []) {
    const match = /(?:^|[,\s])loomy_web_session=([^;,\s]+)/.exec(String(setCookie))
    if (match) return match[1]
  }
  for (const key of ["websiteCookie", "cookie", "sessionCookie", "loomyWebSession", "websiteSession"]) {
    const value = data?.[key]
    if (typeof value === "string" && value.trim()) return value.trim().replace(/^loomy_web_session=/, "")
  }
  return null
}

export async function startWebLogin({ fetchImpl = fetch } = {}) {
  const verifier = randomBytes(32).toString("base64url")
  const state = randomBytes(32).toString("base64url")
  const codeChallenge = createHash("sha256").update(verifier).digest("base64url")
  const response = await postJson(
    `${workspaceBase()}/api/auth/desktop/requests`,
    {
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      state,
      codeChallenge,
      codeChallengeMethod: "S256",
      deviceEvidence: { version: 1 },
    },
    baseHeaders(),
    fetchImpl,
  )
  if (!response.ok || response.json?.success !== true) {
    throw new Error(`发起网页登录失败：${errorText(response)}`)
  }
  const data = response.json.data || {}
  let url
  try {
    url = new URL(data.authorizeUrl)
  } catch {
    throw new Error("网页登录响应无效（authorizeUrl 缺失）")
  }
  const workspace = new URL(workspaceBase())
  const expectedPath = `${workspace.pathname.replace(/\/$/, "")}/auth/desktop/authorize`
  if (
    url.origin !== workspace.origin ||
    url.pathname !== expectedPath ||
    url.searchParams.get("request_id") !== data.requestId
  ) {
    throw new Error("网页登录响应无效（authorizeUrl 不匹配）")
  }
  const expiresIn = Math.min(600, Math.max(30, Number(data.expiresIn) || 600))
  return {
    requestId: data.requestId,
    verifier,
    state,
    authorizeUrl: url.href,
    expiresAt: Date.now() + expiresIn * 1000,
  }
}

export async function pollEvidenceResult({
  requestId,
  verifier,
  cookie,
  fetchImpl = fetch,
  timeoutMs = 30_000,
  intervalMs = 1500,
}) {
  const deadline = Date.now() + timeoutMs
  let last = { state: "unknown" }
  while (Date.now() < deadline) {
    let response
    try {
      response = await postJson(
        `${workspaceBase()}/api/workspace/device-evidence/result`,
        { requestId, codeVerifier: verifier },
        cookieHeaders(cookie),
        fetchImpl,
      )
    } catch (error) {
      last = { state: "error", error: String(error?.message ?? error) }
      await sleep(intervalMs)
      continue
    }
    const data = response.json?.data || {}
    last = { ...data, state: data.state || `http_${response.status}` }
    if (data.state === "delivered") return last
    if (["failed", "skipped", "cancelled", "expired", "completed"].includes(data.state)) return last
    await sleep(intervalMs)
  }
  return { ...last, state: "timeout" }
}

async function completeEvidence({ requestId, verifier, completionToken, cookie, fetchImpl = fetch }) {
  if (!completionToken) return
  return postJson(
    `${workspaceBase()}/api/workspace/device-evidence/complete`,
    { requestId, codeVerifier: verifier, completionToken },
    cookieHeaders(cookie),
    fetchImpl,
  )
}

export async function completeWebLogin({ pending, callbackUrl, fetchImpl = fetch, pollOptions = {} }) {
  const callback = parseCallbackUrl(callbackUrl)
  if (!pending?.requestId) throw new Error("登录流程已失效，请重新点一次登录。")
  if (Date.now() > pending.expiresAt) throw new Error("登录请求已过期，请重新点一次登录。")
  if (callback.state !== pending.state || callback.requestId !== pending.requestId) {
    throw new Error("登录回调与当前请求不匹配，请重新网页登录。")
  }

  const originHeaders = { Origin: workspaceBase(), Referer: pending.authorizeUrl }
  const tokenResponse = await postJson(
    `${workspaceBase()}/api/auth/desktop/token`,
    {
      requestId: pending.requestId,
      code: callback.code,
      codeVerifier: pending.verifier,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
    },
    baseHeaders(originHeaders),
    fetchImpl,
  )
  if (!tokenResponse.ok || tokenResponse.json?.success !== true) {
    throw new Error(`换取登录令牌失败：${errorText(tokenResponse)}`)
  }
  const data = tokenResponse.json.data || {}
  const cookie = findWebsiteCookie(tokenResponse.setCookies, data)
  if (!cookie) throw new Error("登录令牌已换取，但响应里没有网站会话（无法继续调用工作区接口）。")

  if (data.completionToken) {
    for (let i = 0; i < 3; i++) {
      try {
        const completed = await postJson(
          `${workspaceBase()}/api/auth/desktop/complete`,
          { requestId: pending.requestId, codeVerifier: pending.verifier, completionToken: data.completionToken },
          baseHeaders(originHeaders),
          fetchImpl,
        )
        if (completed.ok) break
      } catch {}
      await sleep(500)
    }
  }

  let evidence = { state: "none" }
  try {
    evidence = await pollEvidenceResult({
      requestId: pending.requestId,
      verifier: pending.verifier,
      cookie,
      fetchImpl,
      timeoutMs: 25_000,
      ...pollOptions,
    })
  } catch {}
  let deviceToken = null
  let deviceTokenExpiresAt = 0
  if (evidence.state === "delivered" && typeof evidence.deviceToken === "string" && evidence.deviceToken) {
    deviceToken = evidence.deviceToken
    const remaining = Number(evidence.remainingMs) || 0
    deviceTokenExpiresAt = Date.now() + Math.max(0, remaining - 5000)
    await completeEvidence({
      requestId: pending.requestId,
      verifier: pending.verifier,
      completionToken: evidence.completionToken,
      cookie,
      fetchImpl,
    }).catch(() => {})
  }

  const modelResponse = await postJson(
    `${workspaceBase()}/api/workspace/auth/model-session`,
    {},
    cookieHeaders(cookie),
    fetchImpl,
  )
  if (!modelResponse.ok || modelResponse.json?.success !== true) {
    throw new Error(`换取模型会话失败：${errorText(modelResponse)}`)
  }
  const modelSession = modelResponse.json.data || {}
  if (!modelSession.session) throw new Error("模型会话响应里没有 session")
  const profile = await fetchWorkspaceProfile({ cookie, fetchImpl })

  return {
    cookie,
    session: modelSession.session,
    userId: String(modelSession.userId || data.userId || ""),
    expiresAt: Number(modelSession.expiresAt) || 0,
    phone: data.phone || "",
    nickname: profile?.nickname || "",
    headpic: profile?.headpic || "",
    deviceToken,
    deviceTokenExpiresAt,
    evidenceState: evidence.state,
  }
}

function findHeadlessBrowser() {
  if (process.platform !== "win32") return null
  const envBrowser = process.env.LOOMY_EVIDENCE_BROWSER?.trim()
  const candidates = [
    envBrowser,
    join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
    join(process.env.ProgramFiles || "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
    join(process.env.ProgramFiles || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
    join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
  ].filter(Boolean)
  return candidates.find((path) => existsSync(path)) || null
}

export async function openEvidencePage(url, { headless = true } = {}) {
  const browser = headless ? findHeadlessBrowser() : null
  if (browser) {
    const profile = mkdtempSync(join(tmpdir(), "loomy-evidence-"))
    let child
    try {
      child = spawn(
        browser,
        [
          "--headless=new",
          "--disable-gpu",
          "--no-first-run",
          "--no-default-browser-check",
          "--no-proxy-server",
          `--user-data-dir=${profile}`,
          url,
        ],
        { stdio: "ignore", windowsHide: true },
      )
    } catch {
      try {
        rmSync(profile, { recursive: true, force: true })
      } catch {}
      throw new Error("启动浏览器打开设备资料页失败")
    }
    child.on("error", () => {})
    return {
      mode: "headless",
      close: async () => {
        try {
          child.kill()
        } catch {}
        await sleep(300)
        try {
          rmSync(profile, { recursive: true, force: true })
        } catch {}
      },
    }
  }
  if (process.platform === "win32") {
    const child = spawn("cmd", ["/c", "start", "", `"${url}"`], {
      stdio: "ignore",
      windowsHide: true,
      detached: true,
    })
    child.unref()
    return { mode: "default", close: async () => {} }
  }
  throw new Error("没有找到可用的浏览器（需要 Edge / Chrome 或默认浏览器）")
}

export async function renewDeviceTokenViaWeb({
  cookie,
  fetchImpl = fetch,
  openBrowser = openEvidencePage,
  timeoutMs = 45_000,
  intervalMs = 1500,
} = {}) {
  if (!cookie) throw new Error("缺少网站会话（loomy_web_session）")
  const verifier = randomBytes(32).toString("base64url")
  const codeChallenge = createHash("sha256").update(verifier).digest("base64url")
  const response = await postJson(
    `${workspaceBase()}/api/workspace/device-evidence/requests`,
    { clientId: CLIENT_ID, version: 1, codeChallengeMethod: "S256", codeChallenge, silent: true },
    cookieHeaders(cookie),
    fetchImpl,
  )
  if (!response.ok || response.json?.success !== true) {
    throw new Error(`发起设备资料更新失败：${errorText(response)}`)
  }
  const data = response.json.data || {}
  const requestId = data.requestId
  let openUrl
  try {
    openUrl = new URL(data.openUrl)
  } catch {
    throw new Error("设备资料响应无效（openUrl 缺失）")
  }
  const workspace = new URL(workspaceBase())
  const expectedPath = `${workspace.pathname.replace(/\/$/, "")}/auth/desktop/device-evidence`
  const hash = new URLSearchParams(openUrl.hash.slice(1))
  if (
    openUrl.origin !== workspace.origin ||
    openUrl.pathname !== expectedPath ||
    openUrl.searchParams.get("request_id") !== requestId ||
    !hash.get("launch_ticket")
  ) {
    throw new Error("设备资料打开地址无效")
  }
  const handle = await openBrowser(openUrl.href)
  try {
    const evidence = await pollEvidenceResult({
      requestId,
      verifier,
      cookie,
      fetchImpl,
      timeoutMs,
      intervalMs,
    })
    if (evidence.state !== "delivered" || typeof evidence.deviceToken !== "string" || !evidence.deviceToken) {
      throw new Error(`设备资料采集未完成（state=${evidence.state}）`)
    }
    await completeEvidence({
      requestId,
      verifier,
      completionToken: evidence.completionToken,
      cookie,
      fetchImpl,
    }).catch(() => {})
    const remainingMs = Number(evidence.remainingMs) || 0
    return {
      deviceToken: evidence.deviceToken,
      remainingMs,
      expiresAt: Date.now() + Math.max(0, remainingMs - 5000),
    }
  } finally {
    try {
      await handle?.close?.()
    } catch {}
  }
}
