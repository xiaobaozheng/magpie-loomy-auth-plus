import test from "node:test"
import assert from "node:assert/strict"

import { LoomyAuthPlugin, _internal } from "../index.mjs"
import { chatFetch } from "../src/chat.mjs"

const member = "loomy/deepseek-v4.1-flash-1214"
const [providerId, model] = member.split("/")
const messages = [{ role: "user", content: "ping" }]

test("已有 provider 时补全静态入口，保留用户配置和同名模型", async () => {
  const plugin = await LoomyAuthPlugin({ client: {} })
  const custom = { name: "local" }
  const provider = { name: "local", models: { auto: custom } }
  const cfg = { provider: { [providerId]: provider } }
  await plugin.config(cfg)
  assert.equal(provider.name, "local")
  assert.equal(provider.models.auto, custom)
  assert.equal(provider.models[model].api.id, model)
  assert.equal(provider.npm, "@ai-sdk/openai-compatible")
  assert.ok(provider.api)
})

test("模拟路由成员从目录进入 loader，使用精确模型并原样返回 SSE", async (t) => {
  const plugin = await LoomyAuthPlugin({ client: {} })
  const auth = {
    type: "oauth", access: "offline-fixture", dailyQuota: 5000,
    dailyCycleDate: _internal.pure.beijingCycleDate(Date.now()),
  }
  const stream = new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
    headers: { "content-type": "text/event-stream" },
  })
  const sent = []
  const ok = (data) => Response.json({ code: "000000", data })
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = new URL(url).pathname
    if (path.endsWith("/models")) return ok([{ id: model, type: "chat" }])
    if (path.endsWith("/balance")) return ok({ balance: 5000, dailyBalance: 5000, availableBalance: 5000 })
    if (path.endsWith("/chat/completions/")) {
      sent.push({ body: JSON.parse(init.body), purpose: init.headers.get("X-Loomy-Request-Purpose") })
      return stream
    }
    return ok([])
  })

  assert.equal(plugin.provider.id, providerId)
  const provider = { id: providerId }
  const catalog = await plugin.provider.models(provider, { auth })
  const loader = await plugin.auth.loader(async () => auth, provider)
  const request = new Request(loader.baseURL + "/chat/completions/?demo=1", {
    method: "POST",
    body: JSON.stringify({
      model: catalog[model].api.id, messages, stream: true, max_tokens: 32,
      reasoning_effort: "minimal", reasoning: { effort: "max" },
    }),
  })
  const response = await loader.fetch(request)
  assert.equal(response, stream)
  assert.equal(response.bodyUsed, false)
  assert.deepEqual(sent, [{
    purpose: "chat.message",
    body: {
      model, messages, stream: true, max_completion_tokens: 32, store: false,
      reasoning_effort: "low", reasoning: { effort: "high" },
    },
  }])
})

function chat(body, path = "/chat/completions") {
  return chatFetch({
    input: "https://example.invalid/v1" + path,
    init: { method: "POST", body: JSON.stringify(body) },
    session: "offline-" + crypto.randomUUID(),
  })
}

test("显式上限和原生推理档位优先，其他模型及非聊天路径透传", async (t) => {
  const sent = []
  t.mock.method(globalThis, "fetch", async (_, init) => {
    const body = JSON.parse(init.body)
    sent.push(body)
    return Response.json({ model: body.model, choices: [{ message: { content: "ok" } }] })
  })
  const original = { model, messages, max_tokens: 8, max_completion_tokens: 16, store: true, reasoning_effort: "xhigh" }
  const reply = await chat(original)
  assert.equal((await reply.json()).model, model)
  assert.deepEqual(sent[0], { model, messages, max_completion_tokens: 16, store: true, reasoning_effort: "xhigh" })
  const other = { model: "other", messages, max_tokens: 8 }
  await chat(other)
  await chat(original, "/models?redirect=/chat/completions")
  assert.deepEqual(sent.slice(1), [other, original])
})

test("HTTP 200 中的业务拒绝触发路由失败，错误信息不带上游原文", async (t) => {
  let code
  t.mock.method(globalThis, "fetch", async () => Response.json({ code, desc: "fixture-detail" }))
  for (const [value, status] of [["100002", 401], [100002, 401], ["999999", 502]]) {
    code = value
    const reply = await chat({ model, messages })
    assert.equal(reply.status, status)
    assert.equal(reply.headers.get("X-Magpie-Sign-In"), status === 401 ? "expired" : null)
    assert.doesNotMatch(await reply.text(), /fixture-detail/)
  }
})
