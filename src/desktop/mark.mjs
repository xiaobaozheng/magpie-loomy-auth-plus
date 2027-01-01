// 客户端原生签名（loomy-native.node）与 traceparent 计算
//
// 与 Loomy 2.0.2 客户端 createClientMark 完全一致（2026-12-23 用抓包请求 17:14:50 离线验证：
//   native.mark(29966954,'POST','/api/v1/chat/completions','09a156fec385db0829d42a7c04751be4','bd5af93b',sessionHash)
//   === '41268343'，与线上 traceparent 的 span 后半段一致）：
//   traceparent = 00-<32hex traceId>-<8hex 随机 b><8hex mark>-01
//   mark = native.mark(floor((Date.now()+serverOffset)/60000), METHOD, path, bodyDigest, b, sha256(session.trim()))
//   bodyDigest = sha256(Buffer.from(body.slice(0, 65537), 'utf8').subarray(0, 65536)).hex.slice(0, 32)
//   serverOffset 由响应 Date 头校准：Date.parse(date) + 500 - Date.now()（客户端 observe()）

import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const HELPER = join(dirname(fileURLToPath(import.meta.url)), "mark-helper.cjs")

export function sha256hex(buf) {
  return createHash("sha256").update(buf).digest("hex")
}

export function randomHex(bytes) {
  return randomBytes(bytes).toString("hex")
}

/** 客户端 bodyDigest：body 字符串前 65537 个 UTF-16 字符 → UTF-8 → 前 65536 字节 → sha256 → 前 32 hex */
export function bodyDigestString(body) {
  if (body == null) return sha256hex(Buffer.alloc(0)).slice(0, 32)
  const s = typeof body === "string" ? body : Buffer.from(body).toString("utf8")
  const head = Buffer.from(s.slice(0, 65537), "utf8").subarray(0, 65536)
  return sha256hex(head).slice(0, 32)
}

export function sessionHashOf(session) {
  return sha256hex(Buffer.from(String(session).trim(), "utf8"))
}

/** 客户端 SU(pathname)：从 "/api/" 开始截取；没有则 null（客户端此时跳过签名） */
export function apiPathOf(pathname) {
  const i = String(pathname || "").indexOf("/api/")
  return i < 0 ? null : String(pathname).slice(i)
}

/**
 * 构造 traceparent 的初始值（随机 traceId + 16hex span）；
 * 随后 signTraceparent 会把 span 换成 <b><mark>，与客户端一致。
 */
export function initialTraceparent() {
  const traceId = randomBytes(16).toString("hex")
  const span = randomBytes(8).toString("hex")
  return `00-${traceId}-${span}-01`
}

/**
 * 计算一次签名参数（不调用 native，纯函数）。
 * 返回 { minute, method, path, digest, b, traceparentFields… }
 */
export function markInputs({ method, pathname, body, session, offsetMs = 0, now = Date.now() }) {
  const path = apiPathOf(pathname)
  if (!path) throw new Error(`不是 /api/ 路径，无法签名: ${pathname}`)
  return {
    minute: Math.floor((now + offsetMs) / 60000),
    method: String(method || "GET").toUpperCase(),
    path,
    digest: bodyDigestString(body),
    b: randomHex(4),
    sessionHash: sessionHashOf(session),
  }
}

/** 把 traceId + b + mark 拼回 traceparent */
export function assembleTraceparent(traceId, b, mark) {
  return `00-${traceId}-${b}${mark}-01`
}

/**
 * 启动一次 Electron-as-node 助手进程，让 loomy-native.node 计算 mark。
 * 返回 { marked: boolean, mark?: string }
 */
export function runNativeMark(install, req, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!install?.exe) return reject(new Error("缺少 Loomy.exe 路径"))
    if (!install?.native) return reject(new Error("缺少 loomy-native.node"))
    let child
    try {
      child = spawn(install.exe, [HELPER, install.native], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      })
    } catch (e) {
      return reject(new Error(`启动 Loomy.exe 原生签名助手失败：${e?.message ?? e}`))
    }
    let out = ""
    let err = ""
    let done = false
    const timer = setTimeout(() => finish(new Error(`loomy-native mark 超时（${timeoutMs}ms）`)), timeoutMs)
    function finish(e, v) {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        child.kill()
      } catch {}
      e ? reject(e) : resolve(v)
    }
    child.on("error", (e) => finish(new Error(`启动 Loomy.exe 原生签名助手失败：${e.message}`)))
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (d) => {
      out += d
      const nl = out.indexOf("\n")
      if (nl < 0) return
      const line = out.slice(0, nl)
      let j
      try {
        j = JSON.parse(line)
      } catch {
        return finish(new Error(`mark 助手返回了无法解析的内容：${line.slice(0, 160)}`))
      }
      if (!j.ok) return finish(new Error(j.error || "loomy-native mark 失败"))
      finish(null, j)
    })
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (d) => {
      if (err.length < 4000) err += d
    })
    try {
      child.stdin.end(JSON.stringify(req) + "\n")
    } catch (e) {
      finish(new Error(`写入 mark 助手失败：${e?.message ?? e}`))
    }
  })
}

/**
 * 给一个模型请求算好签名后的 traceparent（调用原生组件）。
 * 返回 { traceparent, inputs }
 */
export async function signedTraceparent(install, { method, pathname, body, session, offsetMs = 0, appVersion, markFn = runNativeMark, now = Date.now() }) {
  const inputs = markInputs({ method, pathname, body, session, offsetMs, now })
  const traceId = randomBytes(16).toString("hex")
  const r = await markFn(install, {
    op: "mark",
    appVersion: appVersion ?? install.version ?? "2.0.2",
    minute: inputs.minute,
    method: inputs.method,
    path: inputs.path,
    digest: inputs.digest,
    b: inputs.b,
    sessionHash: inputs.sessionHash,
  })
  if (!r?.marked || typeof r.mark !== "string") throw new Error("loomy-native.node 未返回 mark（hasMark=false？）")
  return { traceparent: assembleTraceparent(traceId, inputs.b, r.mark), inputs }
}
