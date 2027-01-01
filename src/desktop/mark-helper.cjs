#!/usr/bin/env node
// 原生签名助手：用 Loomy 自带的 Electron 运行时（ELECTRON_RUN_AS_NODE=1 Loomy.exe）加载 loomy-native.node 并计算 mark。
//
// 为什么要单独起一个 Electron 进程：loomy-native.node 的 hasMark('2.0.2') 在 Bun / 普通 Node 下都是 false，
// 只有 Electron 自带的 Node（24.x）里才返回 true（实测 2026-12-23）。
//
// 协议：stdin 每行一条 JSON 请求，stdout 每行一条 JSON 响应。
//   {"op":"hasMark","appVersion":"2.0.2"}
//   {"op":"mark","appVersion":"2.0.2","minute":29966954,"method":"POST","path":"/api/v1/chat/completions","digest":"<32hex>","b":"<8hex>","sessionHash":"<64hex>"}
// 响应：{"ok":true,"marked":true,"mark":"41268343"} 或 {"ok":false,"error":"..."}
"use strict"

const nativePath = process.argv[2] || process.env.LOOMY_NATIVE_MODULE
let native = null
let loadError = null
try {
  native = require(nativePath)
} catch (e) {
  loadError = String((e && e.message) || e)
}

function reply(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n")
}

function handle(line) {
  let req
  try {
    req = JSON.parse(line)
  } catch {
    return
  }
  if (loadError) return reply({ ok: false, error: "load loomy-native.node failed: " + loadError })
  try {
    const marked = typeof native.hasMark === "function" && native.hasMark(req.appVersion) === true
    if (req.op === "hasMark") return reply({ ok: true, marked })
    if (req.op === "mark") {
      if (!marked) return reply({ ok: false, error: `loomy-native.node hasMark(${JSON.stringify(req.appVersion)}) is false` })
      const v = native.mark(req.minute, req.method, req.path, req.digest, req.b, req.sessionHash)
      if (typeof v !== "string" || !/^[0-9a-f]{8}$/.test(v)) return reply({ ok: false, error: "unexpected mark value: " + JSON.stringify(v) })
      return reply({ ok: true, marked, mark: v })
    }
    return reply({ ok: false, error: "unknown op" })
  } catch (e) {
    return reply({ ok: false, error: String((e && e.message) || e) })
  }
}

let buf = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buf += chunk
  let i
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    if (line.trim()) handle(line)
  }
})
process.stdin.on("end", () => process.exit(0))
