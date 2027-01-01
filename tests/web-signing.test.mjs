// 网页登录账号的纯 JS 签名通道：全离线，只注入桩 fetch。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { _pure } from "../src/pure.mjs"
import { computeMark, validMarkInputs } from "../src/web/mark-algo.mjs"
import { WebSigningUnavailableError, webSignedRequest } from "../src/web/transport.mjs"
import { chatFetch } from "../src/chat.mjs"

const CHAT_URL = "https://loomyad.xunfei.cn/api/v1/chat/completions"
const CHAT_BODY = JSON.stringify({
  model: "deepseek-v4-flash-1017",
  messages: [{ role: "user", content: "hi" }],
})

test("credentialOf 保留网页登录账号的 metadata（websiteCookie 等）", () => {
  const credential = _pure.credentialOf({
    loomy: {
      access: "a".repeat(32),
      uid: "user-1",
      metadata: {
        websiteCookie: "loomy-web-cookie",
        deviceToken: "v2:device-token",
        deviceTokenExpiresAt: 123,
      },
    },
  })
  assert.equal(credential.metadata.websiteCookie, "loomy-web-cookie")
  assert.equal(credential.metadata.deviceToken, "v2:device-token")
  assert.equal(credential.metadata.deviceTokenExpiresAt, 123)
})

test("computeMark 与 Loomy 2.0.2 native 的固定向量一致", () => {
  const vectors = [
    {
      minute: 29966954,
      method: "POST",
      path: "/api/v1/chat/completions",
      digest: "09a156fec385db0829d42a7c04751be4",
      b: "bd5af93b",
      sessionHash: "a".repeat(64),
      expect: "5106ab82",
    },
    {
      minute: 0,
      method: "GET",
      path: "/api/v1/desktop/models",
      digest: "-",
      b: "77432d10",
      sessionHash: "26706d7e805da846a32c3bb81e3c29b62179273c8eb5bb682575ec87a171ac82",
      expect: "180e9628",
    },
  ]
  for (const { expect, ...input } of vectors) {
    assert.equal(validMarkInputs(input), true)
    assert.equal(computeMark(input), expect)
  }
  assert.equal(computeMark({ ...vectors[0], method: "post" }), null)
})

test("webSignedRequest：有 websiteCookie 必须走设备令牌 + 纯 JS 签名", async () => {
  let seen
  const result = await webSignedRequest({
    credential: { metadata: { websiteCookie: "cookie-1" } },
    session: "a".repeat(32),
    method: "POST",
    pathname: "/api/v1/chat/completions",
    body: CHAT_BODY,
    extraHeaders: { chatid: "chat-1" },
    dependencies: {
      resolveDeviceToken: async () => "v2:device-token",
      createJsSignedModelRequest: async (input) => {
        seen = input
        return { headers: new Headers({ "x-signed": "1" }) }
      },
    },
  })
  assert.equal(result.mode, "web-js")
  assert.equal(seen.deviceToken, "v2:device-token")
  assert.equal(seen.extraHeaders.chatid, "chat-1")
  assert.equal(result.headers.get("x-signed"), "1")
})

test("webSignedRequest：续期失败明确报错，不静默回退弱请求头", async () => {
  await assert.rejects(
    () =>
      webSignedRequest({
        credential: { metadata: { websiteCookie: "cookie-2" } },
        session: "a".repeat(32),
        method: "POST",
        pathname: "/api/v1/chat/completions",
        body: CHAT_BODY,
        dependencies: {
          resolveDeviceToken: async () => {
            throw new Error("设备资料采集未完成（state=timeout）")
          },
        },
      }),
    (error) => error instanceof WebSigningUnavailableError,
  )
})

test("webSignedRequest：没有 websiteCookie 的旧账号不走网页签名", async () => {
  const result = await webSignedRequest({
    credential: { metadata: {} },
    session: "a".repeat(32),
    method: "POST",
    pathname: "/api/v1/chat/completions",
    body: CHAT_BODY,
    dependencies: {
      resolveDeviceToken: async () => {
        throw new Error("不应触发设备令牌续期")
      },
    },
  })
  assert.equal(result, null)
})

function withTempTokenCache(t) {
  const dir = mkdtempSync(join(tmpdir(), "loomy-web-test-"))
  const previousToken = process.env.LOOMY_DEVICE_TOKEN_FILE
  const previousDevice = process.env.LOOMY_DEVICE_ID
  process.env.LOOMY_DEVICE_TOKEN_FILE = join(dir, "loomy-device-token.json")
  process.env.LOOMY_DEVICE_ID = "desktop-00000000-0000-0000-0000-000000000001"
  t.after(() => {
    if (previousToken === undefined) delete process.env.LOOMY_DEVICE_TOKEN_FILE
    else process.env.LOOMY_DEVICE_TOKEN_FILE = previousToken
    if (previousDevice === undefined) delete process.env.LOOMY_DEVICE_ID
    else process.env.LOOMY_DEVICE_ID = previousDevice
  })
}

test("chatFetch：网页账号走纯 JS 签名，带设备头与签名 traceparent", async (t) => {
  withTempTokenCache(t)
  const previousNative = process.env.LOOMY_NATIVE_SIGNING
  process.env.LOOMY_NATIVE_SIGNING = "0"
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const method = init?.method ?? "GET"
    calls.push({ url: String(url), method, headers: new Headers(init?.headers) })
    if (method === "GET") {
      return new Response("{}", { status: 200, headers: { date: new Date().toUTCString() } })
    }
    return new Response('data: {"choices":[]}\n\n', {
      status: 200,
      headers: { "content-type": "text/event-stream", date: new Date().toUTCString() },
    })
  }
  t.after(() => {
    globalThis.fetch = original
    if (previousNative === undefined) delete process.env.LOOMY_NATIVE_SIGNING
    else process.env.LOOMY_NATIVE_SIGNING = previousNative
  })

  const session = "b".repeat(32)
  const res = await chatFetch({
    input: CHAT_URL,
    init: { method: "POST", body: CHAT_BODY, headers: { "x-loomy-session": "sess-web" } },
    credential: {
      uid: "user-1",
      metadata: {
        websiteCookie: "cookie-3",
        deviceToken: "v2:test-device-token",
        deviceTokenExpiresAt: Date.now() + 10 * 60_000,
      },
    },
    session,
    usageValue: undefined,
  })
  assert.equal(res.status, 200)

  const post = calls.find((call) => call.method === "POST")
  assert.ok(post, "应发起聊天请求")
  const h = post.headers
  assert.equal(h.get("authorization"), `Bearer ${session}`)
  assert.equal(h.get("x-loomy-client"), "loomy-desktop/2.0.2")
  assert.equal(h.get("x-loomy-device-id"), "desktop-00000000-0000-0000-0000-000000000001")
  assert.equal(h.get("x-loomy-kernel"), "pi/1.4.0")
  assert.equal(h.get("x-loomy-risk-authorized"), "true")
  assert.ok([...h.values()].includes("v2:test-device-token"), "设备令牌必须进入出站请求")
  assert.match(h.get("traceparent"), /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
  assert.match(h.get("ChatId"), /^chat-/)
  assert.equal(h.get("x-loomy-session"), null)
})

test("chatFetch：网页账号签名失败返回 503，不退回弱请求头", async (t) => {
  withTempTokenCache(t)
  const previousNative = process.env.LOOMY_NATIVE_SIGNING
  process.env.LOOMY_NATIVE_SIGNING = "0"
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? "GET" })
    throw new Error("network down")
  }
  t.after(() => {
    globalThis.fetch = original
    if (previousNative === undefined) delete process.env.LOOMY_NATIVE_SIGNING
    else process.env.LOOMY_NATIVE_SIGNING = previousNative
  })

  const res = await chatFetch({
    input: CHAT_URL,
    init: { method: "POST", body: CHAT_BODY, headers: {} },
    credential: {
      uid: "user-2",
      metadata: { websiteCookie: `cookie-${Date.now()}-${Math.random()}` },
    },
    session: "c".repeat(32),
    usageValue: undefined,
  })
  assert.equal(res.status, 503)
  const payload = await res.json()
  assert.match(payload.error.message, /网页登录/)
  assert.ok(calls.every((call) => !call.url.includes("/chat/completions")), "签名失败绝不能发出弱请求")
})

test("chatFetch：网页账号 429 后仍遵守 Retry-After 冷却", async (t) => {
  withTempTokenCache(t)
  const previousNative = process.env.LOOMY_NATIVE_SIGNING
  process.env.LOOMY_NATIVE_SIGNING = "0"
  let posts = 0
  const original = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    const method = init?.method ?? "GET"
    if (method === "GET") {
      return new Response("{}", { status: 200, headers: { date: new Date().toUTCString() } })
    }
    posts += 1
    return new Response(JSON.stringify({ error: "rate limited" }), {
      status: 429,
      headers: { "retry-after": "30", "content-type": "application/json", date: new Date().toUTCString() },
    })
  }
  t.after(() => {
    globalThis.fetch = original
    if (previousNative === undefined) delete process.env.LOOMY_NATIVE_SIGNING
    else process.env.LOOMY_NATIVE_SIGNING = previousNative
  })

  const credential = {
    uid: "user-3",
    metadata: {
      websiteCookie: "cookie-429",
      deviceToken: "v2:test-device-token",
      deviceTokenExpiresAt: Date.now() + 10 * 60_000,
    },
  }
  const session = "d".repeat(32)
  const first = await chatFetch({
    input: CHAT_URL,
    init: { method: "POST", body: CHAT_BODY, headers: {} },
    credential,
    session,
    usageValue: undefined,
  })
  assert.equal(first.status, 429)
  assert.equal(first.headers.get("retry-after"), "30")
  assert.equal(posts, 1)

  const second = await chatFetch({
    input: CHAT_URL,
    init: { method: "POST", body: CHAT_BODY, headers: {} },
    credential,
    session,
    usageValue: undefined,
  })
  assert.equal(second.status, 429)
  assert.equal(posts, 1, "冷却期内不应再打上游")
})
