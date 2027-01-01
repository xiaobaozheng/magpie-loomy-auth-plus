import test from "node:test"
import assert from "node:assert/strict"
import { createRateBudget } from "../src/pacing.mjs"
import { tokenRequest } from "../src/api.mjs"

test("预算：先吃突发，再按每分钟速率排队", async () => {
  let t = 0
  const take = createRateBudget({
    perMinute: 60, // 1 个/秒
    burst: 2,
    now: () => t,
    sleepFn: async (ms) => { t += ms },
  })
  await take("a")
  await take("a")
  assert.equal(t, 0, "突发两个不等待")
  await take("a")
  assert.ok(t >= 1000, `第三个应等约 1 秒，实际 ${t}ms`)
})

test("预算按账号分道：一个账号排队不影响另一个", async () => {
  let t = 0
  const take = createRateBudget({ perMinute: 60, burst: 1, now: () => t, sleepFn: async (ms) => { t += ms } })
  await take("a")
  await take("b")
  assert.equal(t, 0, "b 有自己的令牌，不该等 a")
})

// ── 查询通道的限流退避（R2）：预算之外还要「撞了一次就先停」 ──────────────
//
// 令牌桶管得住匀速；这里锁住「上游明确要求等待时冷却期内零出站、别的账号不受连坐」。
// 细节（上游等待头的解析、跨日错峰）在 tests/query-cooldown.test.mjs。

const jsonRes = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

test("查询通道：上游给了 Retry-After 后同账号的后续请求不再出站（冷却中 calls 不变）", async () => {
  let calls = 0
  const fetcher = async () => {
    calls += 1
    return calls === 1
      ? new Response(JSON.stringify({ code: "100005", desc: "请求过于频繁" }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "60" },
        })
      : jsonRes({ code: "000000", data: { balance: 1 } })
  }
  const session = "rate-budget-cooldown-session"

  await assert.rejects(() => tokenRequest("GET", "/api/v1/points/balance", session, undefined, "积分查询", fetcher))
  assert.equal(calls, 1)

  for (let i = 0; i < 4; i += 1) {
    await assert.rejects(
      () => tokenRequest("GET", "/api/v1/points/balance", session, undefined, "积分查询", fetcher),
      (error) => error.stale === true && error.status === 429,
    )
  }
  assert.equal(calls, 1, "冷却期内一次都不许再打上游")
})

test("查询通道：另一个账号不受影响（冷却按 session 分道）", async () => {
  const blocked = async () => jsonRes({ code: "100005", desc: "请求过于频繁" }, 429)
  let otherCalls = 0
  const other = async () => {
    otherCalls += 1
    return jsonRes({ code: "000000", data: { balance: 7 } })
  }

  await assert.rejects(() => tokenRequest("GET", "/api/v1/points/balance", "rate-budget-a", undefined, "积分查询", blocked))
  const data = await tokenRequest("GET", "/api/v1/points/balance", "rate-budget-b", undefined, "积分查询", other)
  assert.equal(otherCalls, 1, "别的账号不该被这个号的冷却连坐")
  assert.equal(data.balance, 7)
})
