// Loomy 2.0.2 native mark 的纯 JS 实现。
// 来源：pigman18/magpie-loomy 0.3.3（MIT），按原位算法移植。
// 已用 Loomy.exe 的 loomy-native.node 做随机向量对拍，输出必须逐位一致。

import { createHmac } from "node:crypto"

const KEY_A = Buffer.from("3a821101cc2e1ce2664afa50ddf3b7ed614683810097de0c0ee49fd2b1882d96", "hex")
const KEY_B = Buffer.from("680c57f3e251377c290486fa69b0d1232e419ae8fbd7242e7eb51bdf79839d22", "hex")
const PERM = [1, 2, 0, 3]

const MASK = (() => {
  const out = Buffer.alloc(32)
  let outer = 0
  for (let i = 0; i < 4; i++) {
    let inner = 0
    for (let j = 0; j < 8; j++) {
      const idx = i * 8 + j
      const mixed = (outer - inner + 0x543e5724) >>> 0
      const xored = (mixed ^ (mixed >>> 15)) >>> 0
      const generated = (Math.imul(xored, 0x19660d) + 0x3c6ef35f) >>> 0
      out[(PERM[i] & 3) * 8 + j] = KEY_A[idx] ^ KEY_B[idx] ^ ((generated >>> 24) & 0xff)
      inner = (inner + 0xfa694c03) >>> 0
    }
    outer = (outer + 0x2cb59fe8) >>> 0
  }
  return out
})()

export function markMask() {
  return Buffer.from(MASK)
}

function hmac(key, data) {
  return createHmac("sha256", key).update(data).digest()
}

function validHex(value, length) {
  return typeof value === "string" && value.length === length && /^[0-9a-f]+$/.test(value)
}

export function validMarkInputs({ minute, method, path, digest, b, sessionHash }) {
  if (!Number.isInteger(minute) || minute < 0 || minute >= 2 ** 40) return false
  if (typeof method !== "string" || !/^[A-Z]{1,17}$/.test(method)) return false
  if (typeof path !== "string" || path.length < 5 || path.length > 0x801 || !path.startsWith("/api/")) return false
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i)
    if (code < 0x21 || code > 0x7e) return false
  }
  if (digest !== "-" && !validHex(digest, 32)) return false
  if (!validHex(b, 8)) return false
  if (!validHex(sessionHash, 64)) return false
  return true
}

export function computeMark(input) {
  if (!validMarkInputs(input)) return null
  const { minute, method, path, digest, b, sessionHash } = input
  const k1 = hmac(MASK, Buffer.from(sessionHash, "utf8"))
  const message = `lm1\n${minute}\n${method}\n${path}\n${digest}\n${b}`
  const k2 = hmac(k1, Buffer.from(message, "utf8"))
  return k2.subarray(0, 4).toString("hex")
}
