import { test } from "node:test"
import assert from "node:assert/strict"

import { buildSignedHeaders } from "../src/desktop/protocol.mjs"
import { desktopSignedRequest } from "../src/desktop/transport.mjs"

const SESSION_A = "a".repeat(32)
const SESSION_B = "b".repeat(32)

test("本机客户端协议：同一账号会使用设备令牌、设备号与原生 mark 构造官方请求头", async () => {
  let markInput
  const headers = await buildSignedHeaders({
    install: { version: "2.0.2" },
    deviceId: "desktop-00000000-0000-0000-0000-000000000001",
    deviceToken: "v2:device-proof",
    session: SESSION_A,
    method: "POST",
    pathname: "/api/v1/chat/completions",
    body: '{"model":"spark-x2.6"}',
    markFn: async (_install, input) => {
      markInput = input
      return { marked: true, mark: "41268343" }
    },
  })

  assert.equal(markInput.method, "POST")
  assert.equal(markInput.path, "/api/v1/chat/completions")
  assert.match(markInput.digest, /^[0-9a-f]{32}$/)
  assert.match(markInput.b, /^[0-9a-f]{8}$/)
  assert.match(markInput.sessionHash, /^[0-9a-f]{64}$/)
  assert.equal(headers.get("authorization"), `Bearer ${SESSION_A}`)
  assert.equal(headers.get("x-loomy-client"), "loomy-desktop/2.0.2")
  assert.equal(headers.get("x-loomy-kernel"), "pi/1.4.0")
  assert.equal(headers.get("x-loomy-device-id"), "desktop-00000000-0000-0000-0000-000000000001")
  assert.equal(headers.get("x-loomy-risk-authorized"), "true")
  assert.match(headers.get("traceparent"), new RegExp(`^00-[0-9a-f]{32}-${markInput.b}41268343-01$`))
  assert.ok([...headers.values()].includes("v2:device-proof"), "设备令牌必须进入专用请求头")
})

test("本机客户端协议：只给同一 uid 的账号签名，并改用客户端当前 session", async () => {
  const previous = process.env.LOOMY_NATIVE_SIGNING
  process.env.LOOMY_NATIVE_SIGNING = "1"
  let seen
  try {
    const result = await desktopSignedRequest({
      credential: { uid: "user-1" },
      session: SESSION_A,
      method: "POST",
      pathname: "/api/v1/chat/completions",
      body: "{}",
      dependencies: {
        getClientCredentials: () => ({
          userId: "user-1",
          session: SESSION_B,
          deviceToken: "v2:same-account",
        }),
        createSignedModelRequest: async (input) => {
          seen = input
          return { headers: new Headers({ "x-test-signed": "1" }) }
        },
      },
    })
    assert.equal(result.mode, "desktop-native")
    assert.equal(seen.session, SESSION_B)
    assert.equal(seen.deviceToken, "v2:same-account")
    assert.equal(result.headers.get("x-test-signed"), "1")
  } finally {
    if (previous === undefined) delete process.env.LOOMY_NATIVE_SIGNING
    else process.env.LOOMY_NATIVE_SIGNING = previous
  }
})

test("本机客户端协议：不同账号绝不串用客户端 session", async () => {
  const result = await desktopSignedRequest({
    credential: { uid: "user-1" },
    session: SESSION_A,
    method: "POST",
    pathname: "/api/v1/chat/completions",
    body: "{}",
    dependencies: {
      getClientCredentials: () => ({
        userId: "user-2",
        session: SESSION_B,
        deviceToken: "v2:other-account",
      }),
      createSignedModelRequest: async () => {
        throw new Error("不同账号不应进入签名")
      },
    },
  })
  assert.equal(result, null)
})

test("本机客户端协议：关闭开关后不读取进程，也不改变现有请求", async () => {
  const previous = process.env.LOOMY_NATIVE_SIGNING
  process.env.LOOMY_NATIVE_SIGNING = "0"
  try {
    const result = await desktopSignedRequest({
      credential: { uid: "user-1" },
      session: SESSION_A,
      method: "POST",
      pathname: "/api/v1/chat/completions",
      body: "{}",
      dependencies: {
        getClientCredentials: () => {
          throw new Error("关闭时不应读取客户端")
        },
      },
    })
    assert.equal(result, null)
  } finally {
    if (previous === undefined) delete process.env.LOOMY_NATIVE_SIGNING
    else process.env.LOOMY_NATIVE_SIGNING = previous
  }
})

test("本机客户端协议：客户端未运行时负缓存探测，不给纯网络请求反复加延迟", async () => {
  const previous = process.env.LOOMY_NATIVE_PROBE_MS
  process.env.LOOMY_NATIVE_PROBE_MS = "60000"
  let scans = 0
  try {
    const run = () => desktopSignedRequest({
      credential: { uid: "user-1" },
      session: SESSION_A,
      method: "POST",
      pathname: "/api/v1/chat/completions",
      body: "{}",
      dependencies: {
        getClientCredentials: () => {
          scans += 1
          throw new Error("client not running")
        },
      },
    })
    assert.equal(await run(), null)
    assert.equal(await run(), null)
    assert.equal(scans, 1)
  } finally {
    if (previous === undefined) delete process.env.LOOMY_NATIVE_PROBE_MS
    else process.env.LOOMY_NATIVE_PROBE_MS = previous
  }
})
