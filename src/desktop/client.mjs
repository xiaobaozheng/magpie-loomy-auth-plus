// 本机 Loomy 客户端发现
//
// 插件要求本机装有 Loomy 桌面客户端（2.0.x）：
//   - <安装目录>/Loomy.exe                       用 Electron 自带 Node 跑 mark 助手（loomy-native.node）
//   - resources/native/<platform>-<arch>/loomy-native.node   traceparent 的 mark 签名（hasMark/mark）
//   - resources/loomy-build.json / loomy-release.json        客户端版本与线上地址
//   - %USERPROFILE%/.loomy/device-id             X-Loomy-Device-ID（desktop-<uuid>）
//
// LOOMY_EXE 环境变量一旦设置就只用它（测试/自定义安装路径用），不会再回落到常见路径。

import { existsSync, readFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { join, dirname, normalize } from "node:path"
import { homedir } from "node:os"

const COMMON_EXE = [
  "D:\\Program Files\\Loomy\\Loomy.exe",
  "C:\\Program Files\\Loomy\\Loomy.exe",
  join(process.env.LOCALAPPDATA || "", "Programs", "Loomy", "Loomy.exe"),
  join(process.env.ProgramFiles || "C:\\Program Files", "Loomy", "Loomy.exe"),
]

let cached = null

function fromRegistry() {
  if (process.platform !== "win32") return null
  // 卸载项 DisplayIcon 常见形态: "D:\Program Files\Loomy\Loomy.exe",0
  try {
    const out = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$k = @('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'); " +
          "Get-ItemProperty $k -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match 'Loomy' -and $_.DisplayIcon } | ForEach-Object { $_.DisplayIcon }",
      ],
      { encoding: "utf8", windowsHide: true, timeout: 15_000 },
    )
    for (const line of out.split(/\r?\n/)) {
      const p = line.trim().replace(/^"|"$/g, "").replace(/,\s*-?\d+$/, "")
      if (p && /Loomy\.exe$/i.test(p) && existsSync(p)) return normalize(p)
    }
  } catch {
    /* 注册表没找到就算了 */
  }
  return null
}

function fromRunningProcess() {
  if (process.platform !== "win32") return null
  try {
    const out = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-Process -Name Loomy -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object -First 1 -ExpandProperty Path",
      ],
      { encoding: "utf8", windowsHide: true, timeout: 15_000 },
    ).trim()
    if (out && /Loomy\.exe$/i.test(out) && existsSync(out)) return normalize(out)
  } catch {
    /* 进程已退出或系统不允许读取路径时继续走注册表 */
  }
  return null
}

function fromProtocolHandler() {
  if (process.platform !== "win32") return null
  for (const protocol of ["loomy", "loomy-desktop"]) {
    try {
      const out = execFileSync(
        "reg",
        ["query", `HKCU\\Software\\Classes\\${protocol}\\shell\\open\\command`, "/ve"],
        { encoding: "utf8", windowsHide: true, timeout: 5_000 },
      )
      const match = out.match(/REG_(?:EXPAND_)?SZ\s+"?([^"\r\n]+?Loomy\.exe)"?/i)
      if (match?.[1] && existsSync(match[1])) return normalize(match[1])
    } catch {
      /* 该协议没有注册时继续找下一个 */
    }
  }
  return null
}

export function resolveLoomyInstall({ fresh = false } = {}) {
  if (cached && !fresh) return cached
  const envExe = process.env.LOOMY_EXE?.trim()
  let exe = null
  if (envExe) {
    if (existsSync(envExe)) exe = normalize(envExe)
  } else {
    for (const c of COMMON_EXE) {
      if (existsSync(c)) { exe = normalize(c); break }
    }
    if (!exe) exe = fromRunningProcess()
    if (!exe) exe = fromProtocolHandler()
    if (!exe) exe = fromRegistry()
  }
  if (!exe) {
    if (fresh) cached = null
    return null
  }
  const root = dirname(exe)
  const resources = join(root, "resources")
  const nativeCandidates = [
    process.env.LOOMY_NATIVE_MODULE?.trim(),
    join(resources, "native", `${process.platform}-${process.arch}`, "loomy-native.node"),
    join(resources, "native", "win32-x64", "loomy-native.node"),
  ].filter(Boolean)
  const native = nativeCandidates.find((p) => existsSync(p)) || null
  let version = "2.0.2"
  let release = {}
  try {
    const build = JSON.parse(readFileSync(join(resources, "loomy-build.json"), "utf8"))
    if (build?.version) version = String(build.version)
  } catch {}
  try {
    release = JSON.parse(readFileSync(join(resources, "loomy-release.json"), "utf8"))
  } catch {}
  cached = { exe, root, resources, native, version, release }
  return cached
}

export function clearInstallCache() {
  cached = null
}

/** X-Loomy-Device-ID: ~/.loomy/device-id 里的 desktop-<uuid> */
export function readDeviceId() {
  const home = process.env.USERPROFILE || process.env.HOME || homedir()
  const p = join(home, ".loomy", "device-id")
  try {
    const v = readFileSync(p, "utf8").trim()
    if (/^desktop-[0-9a-f-]{36}$/i.test(v)) return v
  } catch {}
  return null
}

/** 正在运行的 Loomy.exe 的 PID 列表 */
export function loomyPids() {
  if (process.platform !== "win32") return []
  try {
    const out = execFileSync("tasklist", ["/FI", "IMAGENAME eq Loomy.exe", "/FO", "CSV", "/NH"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
    })
    return [...out.matchAll(/"[^"]+","(\d+)"/g)].map((m) => Number(m[1]))
  } catch {
    return []
  }
}

export function loomyRunning() {
  return loomyPids().length > 0
}

/** 客户端缺失时的统一中文错误 */
export const MISSING_CLIENT_TEXT =
  "没找到本机 Loomy 客户端（Loomy.exe）。本插件要求本机安装并运行 Loomy 桌面客户端（提供 loomy-native.node 签名、登录态与设备令牌）。请先安装最新版 Loomy 并打开；自定义安装路径可设置环境变量 LOOMY_EXE。"
