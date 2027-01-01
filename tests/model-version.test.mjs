// Loomy · DeepSeek 固定版本与实时目录的离线回归。
// 1214 对齐 magpie-loomy 0.3.0 静态表。历史版本与裸名由模拟目录分别覆盖。

import { test } from "node:test"
import assert from "node:assert/strict"

import { _internal } from "../index.mjs"

const { staticModels, liveModels } = _internal

/** 上游的固定日期 id —— 它自己就是出站 `model` 字符串，写死在名字里的快照。 */
const DATED = "deepseek-v4.1-flash-1214"
/** 上游的未固定裸名 —— **不作为选项**（同一 id 可能落到旧快照）。 */
const ALIAS = "DeepSeek-V4.1-Flash"

/** 对应 1214 离线兜底值。 */
const CONTEXT = 1_000_000
const OUTPUT = 393_216

/**
 * 裸名不许以任何形态回到可选目录里。
 *
 * 三个位置都要查：表键、条目自身的 `id`、真正出站的 `api.id`
 * —— 只改展示名、把裸名留在 `api.id` 里是这类修法最典型的漏法。
 */
function assertNoAlias(models, where) {
  const keys = Object.keys(models)
  assert.equal(ALIAS in models, false, `${where} 里出现了裸名 ${ALIAS}：${keys.join(", ")}`)

  const reverted = Object.entries(models).filter(
    ([key, m]) => m?.id === ALIAS || m?.api?.id === ALIAS || key.toLowerCase() === ALIAS.toLowerCase(),
  )
  assert.deepEqual(
    reverted.map(([key]) => key),
    [],
    `${where} 有条目仍然把裸名 ${ALIAS} 当出站 model 上报（只改展示名不算修好）`,
  )
}

/** 从上游目录里摘出来的一行（字段与 `GET /api/v1/models` 实测响应同形）。 */
const upstreamRow = (id, name, extra = {}) => ({
  id,
  name,
  object: "model",
  owned_by: "loomy",
  type: "chat",
  protocol: "openai_chat",
  created: 1792487959,
  reasoning_efforts: ["none", "low", "medium", "high", "xhigh"],
  default_reasoning_effort: "low",
  context_length: CONTEXT,
  max_output_tokens: OUTPUT,
  capabilities: {
    reasoning: true,
    vision: true,
    function_calling: true,
    streaming: true,
    system_message: true,
    input_modalities: ["text", "image"],
    output_modalities: ["text"],
  },
  ...extra,
})

/** 上游仍在下发的裸名行（未固定裸名）。 */
const ALIAS_ROW = upstreamRow(ALIAS, "DeepSeek V4.1 Flash(x2.0)")
/** 上游的 dated 1214 行 —— 唯一该进的选项。 */
const DATED_ROW = upstreamRow(DATED, "DeepSeek V4.1 Flash 1214(x2.0)")

test("历史快照与小写裸名同时出现时保留实际下发的版本", async () => {
  for (const id of ["deepseek-v4.1-flash-1017", "deepseek-v4-flash-1017"]) {
    const rows = [upstreamRow(ALIAS.toLowerCase(), ALIAS), upstreamRow(id, id)]
    const models = await liveModels("offline", staticModels(), catalogFetcher(rows))
    assertNoAlias(models, id)
    assert.equal(models[id].api.id, id)
    assert.equal(models[DATED], undefined)
  }
})

test("精简目录使用嵌套限额，缺省能力按同一版本补齐，显式关闭优先", async () => {
  const row = { id: DATED, display_name: "Flash 1214", limit: { context: 900_000, output: 300_000 } }
  const models = await liveModels("offline", staticModels(), catalogFetcher([row]))
  assert.equal(models[DATED].name, row.display_name)
  assert.deepEqual(models[DATED].limit, row.limit)
  assert.equal(models[DATED].capabilities.input.image, true)
  assert.equal(models[DATED].capabilities.reasoning, true)

  const caps = { vision: false, reasoning: false, function_calling: false }
  const updated = { ...row, max_tokens: 120_000, capabilities: caps }
  const next = await liveModels("offline", staticModels(), catalogFetcher([updated]))
  assert.equal(next[DATED].limit.output, 120_000)
  assert.equal(next[DATED].capabilities.input.image, false)
  assert.equal(next[DATED].capabilities.reasoning, false)
  assert.equal(next[DATED].capabilities.toolcall, false)
})

/**
 * 完全离线的 fetcher：只认模型目录端点，别的 URL 直接报错。
 *
 * 桩里不放任何真实上游地址，也不允许回落到全局 `fetch` ——
 * 这样「离线」不是口头承诺：一旦实现里多打了什么请求，用例当场红。
 */
function catalogFetcher(rows) {
  const calls = []
  const fetcher = async (url, init) => {
    const target = String(url)
    calls.push({ url: target, method: init?.method ?? "GET" })
    assert.match(target, /\/api\/v1\/models$/, `离线 fetcher 只允许目录端点，实际请求了 ${target}`)
    return new Response(JSON.stringify({ code: "000000", data: rows }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  }
  fetcher.calls = calls
  return fetcher
}

// ── ① 静态兜底表（未登录 / 目录拉取失败时就是这张表）──────────────────

test("静态表：收录 dated，不收录裸名（dated 才是能承诺固定版本的入口）", () => {
  const models = staticModels()
  assert.ok(models[DATED], `静态表缺 ${DATED}，现有：${Object.keys(models).join(", ")}`)
  assert.equal(ALIAS in models, false, `静态表不该收录裸名 ${ALIAS}：${Object.keys(models).join(", ")}`)
})

test("静态表：出站 api.id 就是当前 dated —— 不许指向历史 id", () => {
  const m = staticModels()[DATED]
  assert.equal(m.id, DATED)
  assert.equal(m.api.id, DATED, "api.id 才是真正发给上游的 model 字符串，必须是当前 dated")
  assert.equal(m.status, "active")
  assert.ok(String(m.api.url).includes("loomyad.xunfei.cn"), `api.url 不对：${m.api.url}`)
})

test("静态表：展示名写清快照、不带倍率文本", () => {
  const m = staticModels()[DATED]
  assert.match(m.name, /deepseek/i, `展示名不对：${m.name}`)
  assert.match(m.name, /1214/, `展示名要能看出是 1214 快照：${m.name}`)
  assert.equal(/[（(]/.test(m.name), false, `展示名里还带着倍率文本：${m.name}`)
})

test("静态表：上下文/输出/视觉/工具/倍率是实测值，不是猜的", () => {
  const m = staticModels()[DATED]
  assert.equal(m.limit.context, CONTEXT, "1M 档不许被「保守填小」（路由组按组内最大值算窗口）")
  assert.equal(m.limit.output, OUTPUT)
  assert.equal(m.capabilities.reasoning, true)
  assert.equal(m.capabilities.attachment, true, "上游 capabilities.vision = true")
  assert.equal(m.capabilities.input.image, true)
  assert.equal(m.capabilities.toolcall, true, "上游 capabilities.function_calling = true")
  assert.equal(m.rate, undefined, "1214 静态目录不沿用旧版倍率")
  assert.equal(m.free, false, "未知倍率不能标为免费")
  for (const effort of ["none", "low", "medium", "high", "xhigh"]) {
    assert.ok(effort in m.variants, `缺推理档位 ${effort}：${Object.keys(m.variants).join(", ")}`)
  }
})

test("静态表：已下架条目一条都不许留（回归护栏）", () => {
  const models = staticModels()
  // 上游 2.0.0 目录里没有它们；请求仍 200，但模型会被静默换成 spark-x2.6
  const removed = ["MiniMax-M3", "Kimi-k2.6", "qwen-3.8-max", "mimo-v2.5", "spark-x"]
  for (const id of removed) {
    assert.equal(id in models, false, `${id} 已被上游下架，静态表不该再列出（选中会被静默换成 spark-x2.6）`)
  }
  // 视频条目：上游把 type 标成 chat，但输出模态只有 video，实测一律 404
  for (const id of ["seedance-2-0-fast", "seedance-2-0", "seedance-2-5"]) {
    assert.equal(id in models, false, `${id} 是视频模型，不该进对话目录`)
  }
  // 仍然在的条目一条不能少
  for (const id of ["spark-x2.6", "Hy4-Flash", "GLM-5.3-Flash", "qwen3.8-flash", "auto"]) {
    assert.ok(models[id], `静态表少了 ${id}`)
  }
  assert.equal(models["Hy4-Flash"].limit.context, 1_000_000)
  assert.equal(models["spark-x2.6"].free, false, "2026-11-20 起 Spark-X2.6 是 x2.5 收费（上游默认模型），标免费会让 Free-first 白烧积分")
  assert.equal("Hy-Image-3.5-preview" in models, false, "image 型条目不许进对话目录")
})

// ── ② 活目录：上游同时下发裸名与 dated ───────────────────────────────

test("活目录：上游同时下发裸名与 dated 时，裸名被过滤、dated 保留且字段正确", async () => {
  const fetcher = catalogFetcher([
    ALIAS_ROW,
    DATED_ROW,
    upstreamRow("Kimi-k2.6", "Kimi k2.6(x6.5)", { context_length: 262_144, max_output_tokens: 65_536 }),
  ])
  const models = await liveModels("S-offline-both", staticModels(), fetcher)

  assertNoAlias(models, "活目录（上游同时下发裸名与 dated）")

  const m = models[DATED]
  assert.ok(m, `${DATED} 被漏掉了：${Object.keys(models).join(", ")}`)
  assert.equal(m.id, DATED)
  assert.equal(m.api.id, DATED, "出站 model 必须是 dated，不能回落成裸名")
  assert.equal(m.name, "DeepSeek V4.1 Flash 1214", "展示名要保留上游的 1214（倍率已剥到 rate）")
  assert.equal(m.limit.context, CONTEXT)
  assert.equal(m.limit.output, OUTPUT)
  assert.equal(m.capabilities.input.image, true)
  assert.equal(m.capabilities.toolcall, true)
  assert.equal(m.rate, "x2.0")
  assert.equal(m.free, false)

  // 同一次拉取里别的模型不受影响
  assert.equal(models["Kimi-k2.6"].limit.context, 262_144)
  // 真的只打了一次目录端点（离线 fetcher 会拒绝别的 URL）
  assert.equal(fetcher.calls.length, 1)
  assert.match(fetcher.calls[0].url, /\/api\/v1\/models$/)
})

test("活目录：上游只回 dated 时原样保留，且不会凭空生出裸名", async () => {
  const fetcher = catalogFetcher([DATED_ROW])
  const models = await liveModels("S-offline-dated", staticModels(), fetcher)
  assertNoAlias(models, "活目录（上游只回 dated）")
  assert.equal(models[DATED].api.id, DATED)
  assert.equal(models[DATED].limit.context, CONTEXT)
})

// ── ③ 活目录：上游只回裸名 —— 不许被 fallback「补回」 ────────────────

test("活目录：上游只剩裸名时保留裸名，且不许把已移除的 dated 补回菜单", async () => {
  const fetcher = catalogFetcher([
    ALIAS_ROW,
    upstreamRow("Kimi-k2.6", "Kimi k2.6(x6.5)", { context_length: 262_144, max_output_tokens: 65_536 }),
  ])
  const models = await liveModels("S-offline-alias-only", staticModels(), fetcher)

  // 核心判据（issue #25）：上游给裸名就必须收下它
  assert.ok(models[ALIAS], `裸名被漏掉了：${Object.keys(models).join(", ")}`)
  assert.equal(models[ALIAS].api.id, ALIAS)
  assert.equal(models[ALIAS].limit.context, CONTEXT)

  // 反向判据：上游已经没有 dated，就不许从静态兜底里把它补回来
  assert.equal(DATED in models, false, `dated 已被上游移除，不该被补回：${Object.keys(models).join(", ")}`)

  assert.equal(models["Kimi-k2.6"].limit.context, 262_144)
})

// ── ④ 2026-12-03 上游 2.0.0 的两个新坑 ────────────────────────────────

/** 上游把视频模型标成 type:"chat"，但输出模态只有 video。 */
const VIDEO_ROW = upstreamRow("seedance-2-5", "Seedance 2.5", {
  context_length: undefined,
  max_output_tokens: undefined,
  reasoning_efforts: undefined,
  capabilities: {
    reasoning: false,
    vision: true,
    function_calling: false,
    streaming: false,
    system_message: true,
    input_modalities: ["text", "image", "video", "audio"],
    output_modalities: ["video"],
  },
})

test("活目录：输出模态只有 video 的条目不许进对话目录（哪怕 type 写着 chat）", async () => {
  const fetcher = catalogFetcher([
    DATED_ROW,
    VIDEO_ROW,
    upstreamRow("GLM-5.3-Flash", "GLM 5.3 Flash", { context_length: 1_048_576, max_output_tokens: 131_072 }),
  ])
  const models = await liveModels("S-offline-video", staticModels(), fetcher)

  // 判据：上游把 seedance 的 type 标成 chat，但这三条实测一律 404「该模型暂未开放」
  assert.equal("seedance-2-5" in models, false, `视频模型混进对话目录：${Object.keys(models).join(", ")}`)
  // 正常的对话模型不受影响
  assert.ok(models["GLM-5.3-Flash"] || models[DATED], `正常模型被误杀：${Object.keys(models).join(", ")}`)
})

test("活目录：静态表里已下架的模型不许被补回菜单（否则选中会被静默换模型）", async () => {
  const fetcher = catalogFetcher([
    DATED_ROW,
    upstreamRow("GLM-5.3-Flash", "GLM 5.3 Flash", { context_length: 1_048_576, max_output_tokens: 131_072 }),
  ])
  const models = await liveModels("S-offline-removed", staticModels(), fetcher)

  // 上游这一轮只给了两条，静态表里其它条目（Hy4-Flash / qwen3.8-flash / spark-x2.6）
  // **不许**补回来：它们的请求会 200，但 served_model 被换成 spark-x2.6。
  for (const id of ["Hy4-Flash", "qwen3.8-flash", "spark-x2.6"]) {
    assert.equal(id in models, false, `${id} 上游这轮没下发，不该靠静态表补回菜单`)
  }
  // auto 是唯一例外：语义别名，补回它没有「选了 A 得到 B」的风险
  assert.ok(models.auto, "auto 必须补回（上游偶发不下发）")
})

test("活目录：上游换 dated id 后仍能认出带日期的入口", async () => {
  // 历史 id（v4）已经不存在，新的是 v4.1 —— 不许因为死认旧 id 就误判成「只有裸名」
  const fetcher = catalogFetcher([
    ALIAS_ROW,
    DATED_ROW, // v4.1
    upstreamRow("GLM-5.3-Flash", "GLM 5.3 Flash", { context_length: 1_048_576, max_output_tokens: 131_072 }),
  ])
  const models = await liveModels("S-offline-newdated", staticModels(), fetcher)
  assert.ok(models[DATED], `换 id 后 dated 入口被漏掉：${Object.keys(models).join(", ")}`)
  assertNoAlias(models, "两条都在时的活目录")
})
