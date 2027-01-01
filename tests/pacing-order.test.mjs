import { test } from "node:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"

import { chatFetch } from "../src/chat.mjs"

process.env.LOOMY_USAGE_REQUEST_LOG = "0"
const { fetchBalances, queryCoolingFor } = await import("../src/api.mjs")

const chatInit = () => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "spark-x2.6", messages: [{ role: "user", content: "hi" }] }),
})

async function withFetch(fetchImpl, fn) {
  const original = globalThis.fetch
  globalThis.fetch = fetchImpl
  try {
    return await fn()
  } finally {
    globalThis.fetch = original
  }
}

test("聊天：Retry-After: 60 时只发一次，不再约 5 秒后提前重试", async () => {
  const session = `strict-${randomBytes(8).toString("hex")}`
  let calls = 0
  await withFetch(async () => {
    calls += 1
    return new Response(JSON.stringify({ error: { message: "模型服务当前繁忙" } }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "60" },
    })
  }, async () => {
    const response = await chatFetch({
      input: "https://loomyad.xunfei.cn/api/v1/chat/completions",
      init: chatInit(),
      credential: { session },
      session,
    })
    assert.equal(response.status, 429)
    assert.equal(response.headers.get("retry-after"), "60")
    assert.equal(calls, 1)
  })
})

test("聊天：限流后已排队的第二个请求在真正出队时再次检查冷却，零出站", async () => {
  const session = `queued-${randomBytes(8).toString("hex")}`
  let calls = 0
  await withFetch(async () => {
    calls += 1
    await new Promise((resolve) => setTimeout(resolve, 30))
    return new Response(JSON.stringify({ error: { message: "slow down" } }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "60" },
    })
  }, async () => {
    const run = () => chatFetch({
      input: "https://loomyad.xunfei.cn/api/v1/chat/completions",
      init: chatInit(),
      credential: { session },
      session,
    })
    const responses = await Promise.all([run(), run()])
    assert.deepEqual(responses.map((response) => response.status), [429, 429])
    assert.equal(calls, 1)
  })
})

test("聊天：繁忙 503 没有上游等待头时不本地暂停，也不伪造 Retry-After", async () => {
  const session = `busy-${randomBytes(8).toString("hex")}`
  let calls = 0
  await withFetch(async () => {
    calls += 1
    return new Response(JSON.stringify({ error: { message: "模型服务当前繁忙" } }), {
      status: 503,
      headers: { "content-type": "application/json" },
    })
  }, async () => {
    const run = () => chatFetch({
      input: "https://loomyad.xunfei.cn/api/v1/chat/completions",
      init: chatInit(),
      credential: { session },
      session,
    })
    const first = await run()
    assert.equal(first.status, 503)
    assert.equal(first.headers.get("retry-after"), null, "上游没给就不许编冷却时长")
    const second = await run()
    assert.equal(second.status, 503)
    assert.equal(calls, 2, "由上游决定是否继续拒绝，插件不替它暂停")
  })
})

test("查询：上游给了 Retry-After 时，已排队的后一个请求出队前发现冷却并零出站", async () => {
  const session = randomBytes(16).toString("hex")
  let calls = 0
  const fetcher = async () => {
    calls += 1
    return new Response(JSON.stringify({ code: "100005", desc: "请求过于频繁" }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "60" },
    })
  }
  await withFetch(fetcher, async () => {
    const results = await Promise.allSettled([
      fetchBalances(session, fetcher),
      fetchBalances(session, fetcher),
    ])
    assert.equal(results[0].status, "rejected")
    assert.equal(results[1].status, "rejected")
    assert.equal(results[1].reason.stale, true)
    assert.ok(queryCoolingFor(session) > 0)
    assert.equal(calls, 1, "排队者不得沿用进队前的无冷却状态")
  })
})
