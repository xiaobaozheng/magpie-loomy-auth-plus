// 隔离浏览器登录：一次性 temp profile + CDP 捕获 Loomy 登录回调。
// 来源：pigman18/magpie-loomy 0.3.3（MIT），并参考 magpie-marvis。

import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

const WIN_EXES = [
  "chrome.exe",
  "360ChromeX.exe",
  "360chrome.exe",
  "360se.exe",
  "QQBrowser.exe",
  "Brave.exe",
  "vivaldi.exe",
  "opera.exe",
  "SogouExplorer.exe",
  "2345Explorer.exe",
  "liebao.exe",
  "Maxthon.exe",
  "UCBrowser.exe",
  "Quark.exe",
  "msedge.exe",
]

const CALLBACK_RE = /loomy-desktop:\/\/auth\/callback\?[A-Za-z0-9_=&%.-]+/

export function extractCallbackUrl(text) {
  if (!text) return null
  const value = String(text).replace(/\\u0026/g, "&").replace(/&amp;/g, "&").replace(/\\\//g, "/")
  const match = CALLBACK_RE.exec(value)
  return match ? match[0] : null
}

export function registryAppPath(exe) {
  if (process.platform !== "win32") return ""
  for (const root of ["HKCU", "HKLM"]) {
    for (const tail of [
      `SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`,
      `SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`,
    ]) {
      try {
        const out = execFileSync("reg", ["query", `${root}\\${tail}`, "/ve"], {
          encoding: "utf8",
          timeout: 5000,
          stdio: ["ignore", "pipe", "ignore"],
        })
        const line = out.split("\n").find((item) => /REG_SZ/i.test(item))
        const value = line?.split("REG_SZ")[1]?.trim()
        if (value && existsSync(value)) return value
      } catch {
        // 注册表没有这一项时继续找下一个浏览器
      }
    }
  }
  return ""
}

export function browserCandidates({ platform = process.platform, env = process.env, lookup = registryAppPath } = {}) {
  if (platform !== "win32") return []
  const local = env.LOCALAPPDATA || ""
  const roaming = env.APPDATA || ""
  const programFiles = env.PROGRAMFILES || ""
  const programFiles86 = env["PROGRAMFILES(X86)"] || env["ProgramFiles(x86)"] || ""
  const list = []
  const add = (name, path) => {
    if (path) list.push({ name, path })
  }
  for (const exe of WIN_EXES) {
    const found = lookup(exe)
    if (found) add(exe.replace(/\.exe$/i, ""), found)
  }
  add("Chrome", join(programFiles, "Google", "Chrome", "Application", "chrome.exe"))
  add("Chrome", join(programFiles86, "Google", "Chrome", "Application", "chrome.exe"))
  add("Chrome", join(local, "Google", "Chrome", "Application", "chrome.exe"))
  add("Chromium", join(local, "Chromium", "Application", "chrome.exe"))
  add("Chromium", join(programFiles, "Chromium", "Application", "chrome.exe"))
  add("360极速浏览器X", join(local, "360ChromeX", "Chrome", "Application", "360ChromeX.exe"))
  add("360浏览器", join(local, "360Chrome", "Chrome", "Application", "360chrome.exe"))
  add("360安全浏览器", join(roaming, "secoresdk", "360se6", "Application", "360se.exe"))
  add("QQ浏览器", join(local, "Tencent", "QQBrowser", "Application", "QQBrowser.exe"))
  add("Brave", join(programFiles, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"))
  add("Brave", join(local, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"))
  add("Vivaldi", join(local, "Vivaldi", "Application", "vivaldi.exe"))
  add("Opera", join(local, "Programs", "Opera", "opera.exe"))
  add("Opera", join(roaming, "Opera Software", "Opera Stable", "opera.exe"))
  add("搜狗浏览器", join(local, "SogouExplorer", "SogouExplorer.exe"))
  add("2345浏览器", join(local, "2345Explorer", "2345Explorer.exe"))
  add("猎豹浏览器", join(local, "liebao", "liebao.exe"))
  add("Maxthon", join(roaming, "Maxthon3", "Bin", "Maxthon.exe"))
  add("UC浏览器", join(local, "UCBrowser", "Application", "UCBrowser.exe"))
  add("夸克浏览器", join(local, "Quark", "Quark.exe"))
  add("Edge", join(programFiles86, "Microsoft", "Edge", "Application", "msedge.exe"))
  add("Edge", join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"))
  const seen = new Set()
  return list.filter((item) => {
    const key = item.path.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

let browserCache = null
let browserCached = false

export function findBrowser({ exists = existsSync, lookup = registryAppPath } = {}) {
  if (browserCached) return browserCache
  browserCache = browserCandidates({ lookup }).find((browser) => exists(browser.path)) ?? null
  browserCached = true
  return browserCache
}

export function resetBrowserCache() {
  browserCache = null
  browserCached = false
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

async function getJson(url, timeoutMs = 1000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json()
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const DONE_PAGE =
  "data:text/html;charset=utf-8," +
  encodeURIComponent("<!doctype html><meta charset=utf-8><title>登录完成</title><body style='font:16px sans-serif;padding:40px'>✓ 登录已完成，本窗口即将关闭。</body>")

export async function openIsolatedLogin({ browser, url, timeoutMs = 5 * 60_000, settleMs = 300, signal }) {
  if (!browser?.path) throw new Error("没有找到可用的 Chromium 内核浏览器（Chrome / Edge / 360 / QQ 浏览器都行）。")

  const profile = mkdtempSync(join(tmpdir(), "magpie-loomy-login-"))
  const port = await freePort()
  const child = spawn(
    browser.path,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-sync",
      "--exclude-switches=enable-automation",
      "--lang=zh-CN",
      "about:blank",
    ],
    { stdio: "ignore", windowsHide: false },
  )

  const cleanup = () => {
    try {
      child.kill()
    } catch {}
    try {
      rmSync(profile, { recursive: true, force: true })
    } catch {}
  }

  const deadline = Date.now() + timeoutMs
  let socket = null
  try {
    let pageSocket = ""
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error("登录已取消")
      if (child.exitCode !== null) throw new Error("登录窗口已关闭，已取消登录。")
      try {
        const pages = await getJson(`http://127.0.0.1:${port}/json/list`, 1000)
        pageSocket = pages.find((page) => page.type === "page" && page.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? ""
        if (pageSocket) break
      } catch {}
      await sleep(250)
    }
    if (!pageSocket) {
      throw new Error("隔离浏览器没有打开调试端口（可能浏览器吞掉了 --remote-debugging-port，或安全软件拦截）。请换一个 Chromium 内核浏览器再试。")
    }

    socket = new WebSocket(pageSocket)
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true })
      socket.addEventListener("error", () => reject(new Error("CDP WebSocket 连不上")), { once: true })
    })

    let nextId = 0
    const pending = new Map()
    const send = (method, params = {}, commandTimeout = 10_000) =>
      new Promise((resolve, reject) => {
        const id = ++nextId
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`CDP ${method} 超时`))
        }, commandTimeout)
        timer.unref?.()
        pending.set(id, { resolve, reject, timer })
        try {
          socket.send(JSON.stringify({ id, method, params }))
        } catch (error) {
          clearTimeout(timer)
          pending.delete(id)
          reject(error)
        }
      })

    let hit = null
    const inflightBodies = new Set()
    const requestUrls = new Map()

    const scanText = (text, via) => {
      if (hit) return
      const found = extractCallbackUrl(text)
      if (found) hit = { url: found, capturedBy: via }
    }

    const onMessage = (event) => {
      const raw = typeof event.data === "string" ? event.data : ""
      if (!raw) return
      let message
      try {
        message = JSON.parse(raw)
      } catch {
        return
      }
      if (message.id !== undefined) {
        const waiting = pending.get(message.id)
        if (!waiting) return
        pending.delete(message.id)
        clearTimeout(waiting.timer)
        if (message.error) waiting.reject(new Error(message.error.message || "CDP error"))
        else waiting.resolve(message.result)
        return
      }
      if (!hit && raw.includes("loomy-desktop://auth/callback")) scanText(raw, "event:" + (message.method || ""))

      if (message.method === "Network.requestWillBeSent") {
        const params = message.params || {}
        if (params.requestId && params.request?.url) requestUrls.set(String(params.requestId), String(params.request.url))
        if (!hit && typeof params.request?.url === "string" && params.request.url.startsWith("loomy-desktop://auth/callback")) {
          scanText(params.request.url, "requestWillBeSent")
        }
        return
      }
      if (message.method === "Network.responseReceived") {
        const params = message.params || {}
        const requestId = String(params.requestId || "")
        const responseUrl = String(params.response?.url || requestUrls.get(requestId) || "")
        const mimeType = String(params.response?.mimeType || "")
        if (requestId && /\/api\/auth\/(desktop|workspace)\//.test(responseUrl) && /json/i.test(mimeType) && !inflightBodies.has(requestId)) {
          inflightBodies.add(requestId)
          send("Network.getResponseBody", { requestId }, 5000)
            .then((result) => {
              const rawBody = String(result?.body ?? "")
              const text = result?.base64Encoded ? Buffer.from(rawBody, "base64").toString("utf8") : rawBody
              scanText(text, "network:" + responseUrl.replace(/^https?:\/\/[^/]+/, "").split("?")[0])
            })
            .catch(() => {})
            .finally(() => inflightBodies.delete(requestId))
        }
        return
      }
      if (message.method === "Page.frameRequestedNavigation" || message.method === "Page.frameScheduledNavigation") {
        const nextUrl = String(message.params?.url || "")
        if (!hit && nextUrl.startsWith("loomy-desktop://auth/callback")) scanText(nextUrl, message.method)
      }
    }

    const failPending = () => {
      for (const [id, waiting] of pending) {
        clearTimeout(waiting.timer)
        waiting.reject(new Error("CDP 连接已关闭"))
        pending.delete(id)
      }
    }
    socket.addEventListener("message", onMessage)
    socket.addEventListener("close", failPending)

    try {
      await send("Network.enable").catch(() => {})
      await send("Page.enable").catch(() => {})
      await send("Page.addScriptToEvaluateOnNewDocument", {
        source: "Object.defineProperty(navigator,'webdriver',{get:()=>undefined})",
      }).catch(() => {})
      await send("Page.navigate", { url }).catch(() => {})

      while (Date.now() < deadline) {
        if (signal?.aborted) throw new Error("登录已取消")
        if (hit) {
          try {
            await send("Page.navigate", { url: DONE_PAGE }, 3000)
          } catch {}
          if (settleMs > 0) await sleep(settleMs)
          return { url: hit.url, browser: browser.name, capturedBy: hit.capturedBy }
        }
        await sleep(150)
      }
      throw new Error(`等了 ${Math.round(timeoutMs / 1000)} 秒还没完成登录。可以重新点一次登录。`)
    } finally {
      socket.removeEventListener("message", onMessage)
      socket.removeEventListener("close", failPending)
      failPending()
      try {
        socket.close()
      } catch {}
    }
  } finally {
    cleanup()
  }
}
