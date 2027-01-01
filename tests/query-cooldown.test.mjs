// 查询通道的限流冷却（只按上游等待头）+ 流水只取一页（R5.1）+ 跨日错峰（R5.2）+ 模型目录进通道（R5.3）
//
// 背景（实测画像）：查询通道没有任何限流退避，撞 429 之后失败只缓存 5 秒 ——
// 于是「每 60 秒轮询」变成「每分钟主动再撞一次」，`clearUsageCache()` 更狠，
// 等于立刻再撞一次。上游惩罚窗口实测 83 秒起步，继续打只会把窗口越拖越长。
//
// ⚠ 全离线：fetcher 都是桩，不打真实上游、不读凭据、不读环境变量。
// ⚠ 每个用例用**不同的 session 字符串**：冷却表是模块级按 session 共享的，
//   共用一个 session 会让上一条用例留下的冷却污染下一条。

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  createCycleStagger,
  fetchDailyLedger,
  fetchModels,
  queryCoolingFor,
  queryDayOffsetMs,
  tokenRequest,
} from "../src/api.mjs"

const json = (body, status = 200, extraHeaders = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  })

/** 前 n 次按 `status` 失败，之后成功；返回 fetcher 与调用计数。 */
function scripted(responses) {
  const calls = []
  const fetcher = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers ?? {} })
    const step = responses[Math.min(calls.length - 1, responses.length - 1)]
    return typeof step === "function" ? step(calls.length) : step
  }
  return { fetcher, calls }
}

const ok = (data = { ok: true }) => () => json({ code: "000000", data })
const throttled = (status = 429) => () => json({ code: "100005", desc: "请求过于频繁" }, status)
const throttledWith = (status, headers) => () =>
  json({ code: "100005", desc: "请求过于频繁" }, status, headers)

// ── R2 ① 没有上游等待头 → 不在本地冻结 ────────────────────────────────

test("429 没有上游等待头：失败带 stale:true，但不本地暂停，下一次请求照常出站", async () => {
  const session = "cooldown-zero-egress-session"
  const { fetcher, calls } = scripted([throttled(429), ok()])

  await assert.rejects(
    () => tokenRequest("GET", "/api/v1/points/balance", session, undefined, "积分查询", fetcher),
    (error) => {
      assert.equal(error.status, 429, "限流对外一律是 429（宿主按词表分支）")
      assert.equal(error.code, "rate_limited")
      assert.equal(error.stale, true, "没有新读数 → 调用方要沿用上次成功读数")
      assert.equal(error.cooldownMs, 0, "上游没给等待时长，本地不许发明冷却")
      assert.doesNotMatch(error.message, /秒内不再重试/)
      return true
    },
  )
  assert.equal(calls.length, 1)
  assert.equal(queryCoolingFor(session), 0, "没有上游等待头就不得进入本地冷却")

  const data = await tokenRequest("GET", "/api/v1/points/balance", session, undefined, "积分查询", fetcher)
  assert.deepEqual(data, { ok: true })
  assert.equal(calls.length, 2, "下一次请求应真的出站，由上游决定是否继续限流")
})

test("403 / 503 同样按限流处理；上游给 Retry-After 才按它冻结", async () => {
  for (const status of [403, 503]) {
    const session = `cooldown-status-${status}`
    const { fetcher, calls } = scripted([throttledWith(status, { "retry-after": "30" }), ok()])
    await assert.rejects(
      () => tokenRequest("GET", "/api/v1/points/identity", session, undefined, "团队身份查询", fetcher),
      (error) => {
        assert.equal(error.status, 429, `${status} 对外映射成 429，别让宿主当鉴权失败`)
        assert.equal(error.stale, true)
        assert.equal(error.upstreamStatus, status, "上游原状态码留在结构化字段里")
        assert.equal(error.cooldownMs, 30_000, "冻结时长完全取上游的 Retry-After")
        assert.doesNotMatch(error.message, /401|403|登录|失效/, "文案里不能出现让宿主误判「登录失效」的词")
        return true
      },
    )
    assert.ok(queryCoolingFor(session) > 25_000, "上游要求等待就必须真的冷却")
    await assert.rejects(() => tokenRequest("GET", "/api/v1/points/identity", session, undefined, "团队身份查询", fetcher))
    assert.equal(calls.length, 1, `${status} 之后也必须零出站`)
  }
})

test("登录失效（HTTP 200 + code 100002）不进限流冷却", async () => {
  const session = "cooldown-auth-expired-session"
  const { fetcher } = scripted([() => json({ code: "100002", desc: "登录已失效" })])
  await assert.rejects(
    () => tokenRequest("GET", "/api/v1/points/balance", session, undefined, "积分查询", fetcher),
    (error) => error.signIn === "expired" && error.status === 401 && !error.stale,
  )
  assert.equal(queryCoolingFor(session), 0, "鉴权失效该由宿主标记重新登录，不该被当成限流冻住")
})

// ── R2 ② 冷却时长只取上游头：没有本地指数、没有抖动 ────────────────────

test("冷却时长只取上游头：Retry-After 与 guard-retry-after-ms 原样生效", async () => {
  const cases = [
    [{ "retry-after": "30" }, 30_000],
    [{ "guard-retry-after-ms": "1215768" }, 1_216_000],
  ]
  for (const [headers, expected] of cases) {
    const session = `cooldown-header-${expected}`
    const { fetcher } = scripted([throttledWith(429, headers)])
    await assert.rejects(
      () => tokenRequest("GET", "/api/v1/points/balance", session, undefined, "积分查询", fetcher),
      (error) => error.cooldownMs === expected,
    )
    const cooling = queryCoolingFor(session)
    assert.ok(cooling > expected - 5_000 && cooling <= expected, `冷却应等于上游要求，实际 ${cooling}`)
  }
})

// ── R5.1 流水只取一页 ───────────────────────────────────────────────

const LEDGER_TODAY = "2026-11-14"

function ledgerStub(pages, total) {
  const calls = []
  const fetcher = async (url) => {
    calls.push(String(url))
    const pageNo = Number(new URL(String(url)).searchParams.get("pageNo"))
    const list = pages[pageNo - 1] ?? []
    return json({ code: "000000", data: { list, total } })
  }
  return { fetcher, calls }
}

const debitRow = (points) => ({
  direction: "debit",
  consumeSource: "daily",
  dailyCycleDate: LEDGER_TODAY,
  pointsActual: points,
})

test("maxPages=1：只发 1 次 records，并带回原始行（供 4 小时校准复用）", async () => {
  const pages = Array.from({ length: 6 }, () => Array.from({ length: 50 }, () => debitRow(10)))
  const { fetcher, calls } = ledgerStub(pages, 100_000) // 长账本：默认路径会翻满 6 页

  const out = await fetchDailyLedger("ledger-maxpage1-session", LEDGER_TODAY, fetcher, { maxPages: 1 })

  assert.equal(calls.length, 1, "只要一页就只许发一次 records")
  assert.match(calls[0], /pageNo=1&pageSize=50/, "仍然是实测能拿到当天记录的 pageSize=50")
  assert.equal(out.partial, true, "只翻一页必然是 partial —— 校准不读 consumed，只读 rows")
  assert.equal(out.rows.length, 50, "把原始行带回去，否则调用方要再翻一遍")
  assert.equal(out.rows[0].pointsActual, 10)
})

test("maxPages 默认仍是 6 页封顶；非法值退回默认，不会返回假的 partial", async () => {
  const pages = Array.from({ length: 8 }, () => [debitRow(1)])
  const capped = ledgerStub(pages, 100_000)
  await fetchDailyLedger("ledger-default-session", LEDGER_TODAY, capped.fetcher)
  assert.equal(capped.calls.length, 6, "默认行为不变：6 页封顶")

  const zero = ledgerStub(pages, 100_000)
  await fetchDailyLedger("ledger-zero-session", LEDGER_TODAY, zero.fetcher, { maxPages: 0 })
  assert.equal(zero.calls.length, 6, "maxPages=0 不能变成「一页都不翻」")
})

// ── R5.2 跨日错峰 ───────────────────────────────────────────────────

test("指纹偏移落在 0~600 秒，同一账号恒定、不同账号散开", () => {
  const sessions = Array.from({ length: 24 }, (_, i) => `stagger-session-${i}`)
  const offsets = sessions.map((s) => queryDayOffsetMs(s))
  for (const ms of offsets) {
    assert.ok(ms >= 0 && ms <= 600_000, `偏移必须在 0~600 秒，实际 ${ms}`)
    assert.equal(ms % 1000, 0, "整秒粒度")
  }
  assert.equal(queryDayOffsetMs("stagger-session-7"), queryDayOffsetMs("stagger-session-7"), "同一账号每天固定先后")
  assert.ok(new Set(offsets).size > 1, "固定偏移若不分散就失去错峰意义")
})

test("错峰只作用于跨日后的首次读取，正常轮询与进程首次读取不加延迟", async () => {
  let clock = new Date("2026-11-14T12:00:00Z").getTime()
  const slept = []
  const stagger = createCycleStagger({
    now: () => clock,
    sleep: async (ms) => { slept.push(ms) },
    offsetMs: () => 123_000,
  })
  const session = "stagger-behavior-session"

  assert.equal(await stagger(session), 0, "进程刚起来那次不加延迟（首屏不该等）")
  assert.equal(await stagger(session), 0, "同一天的正常轮询不加延迟")
  assert.deepEqual(slept, [])

  clock += 24 * 3600_000 // 跨到下一个业务日
  assert.equal(await stagger(session), 123_000, "跨日后的首次读取按指纹偏移错峰")
  assert.deepEqual(slept, [123_000])
  assert.equal(await stagger(session), 0, "当天第二次起恢复正常，不再延迟")
  assert.deepEqual(slept, [123_000])
})

// ── R5.3 模型目录接入查询通道 ───────────────────────────────────────

test("fetchModels 走查询通道：目录撞 429 一样冻结账号", async () => {
  const session = "models-cooldown-session"
  const { fetcher, calls } = scripted([throttledWith(429, { "retry-after": "30" })])

  await assert.rejects(() => fetchModels(session, fetcher), (error) => error.stale === true && error.status === 429)
  assert.equal(calls.length, 1)
  assert.ok(queryCoolingFor(session) > 0, "模型目录不许在账号冷却期单独出站")

  // 戴上官方 UA（模型目录也是同一套 token 双头，不能留 fetch 默认的 node UA）
  assert.equal(calls[0].headers["user-agent"], "Loomy|Desktop|Electron|macOS")
})

test("fetchModels 不要求信封 code（目录端点实测形状与积分端点不同），仍然解析出目录", async () => {
  const session = "models-lenient-session"
  const { fetcher } = scripted([
    () => json({ data: [{ id: "auto", type: "chat", capabilities: { output_modalities: ["text"] } }] }),
  ])
  const models = await fetchModels(session, fetcher)
  assert.equal(models.length, 1)
  assert.equal(models[0].id, "auto")
})
