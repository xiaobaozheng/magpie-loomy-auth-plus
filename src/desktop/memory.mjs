// 读取本机 Loomy 客户端运行态（只读扫描进程内存，不写、不注入、不 hook）
//
// Loomy 2.0.2 客户端把当前有效的：
//   - model session: {"success":true,"data":{"userId":"…","session":"<32hex>","baseUrl":"https://loomyad.xunfei.cn/api/v1","expiresAt":<ms>}}
//   - device token : {"deviceToken":"v2:…"}（TDID 设备证据，约 20~25 分钟续期一次）
// 保存在主进程（Loomy.exe，无 --type= 参数的那个）内存里。
//
// 实现与 magpie-marvis 的「从本机 Marvis 导入」同路：临时写全 ASCII 的 C# + ps1，
// 由 powershell -File 调用 Add-Type 编译后做 ReadProcessMemory 字节级扫描（不需要管理员权限）。
//
// 实测（2026-12-23）：扫描主进程一次约 1.3 秒（含 PowerShell 启动 + 编译），
// 所以扫描结果做进程内缓存（默认 2 分钟），过期/强制时重扫。

import { execFileSync } from "node:child_process"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resolveLoomyInstall, loomyPids, MISSING_CLIENT_TEXT } from "./client.mjs"

export class ClientUnavailableError extends Error {}

const CS = `
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class LoomyMemScan
{
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(int access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out IntPtr read);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern int VirtualQueryEx(IntPtr h, IntPtr addr, ref MBI mbi, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr h);

    [StructLayout(LayoutKind.Sequential)]
    public struct MBI
    {
        public IntPtr BaseAddress;
        public IntPtr AllocationBase;
        public uint AllocationProtect;
        public uint Pad1;
        public IntPtr RegionSize;
        public uint State;
        public uint Protect;
        public uint Type;
        public uint Pad2;
    }
    private static bool Readable(uint p)
    {
        switch (p)
        {
            case 0x02: case 0x04: case 0x06: case 0x08:
            case 0x20: case 0x40: case 0x80:
            case 0x42: case 0x44: case 0x60: case 0x62: case 0x64:
                return true;
            default:
                return false;
        }
    }
    private static int Find(byte[] buf, int from, int len, byte[] needle)
    {
        int n = needle.Length;
        int last = len - n;
        if (last < from) return -1;
        byte first = needle[0];
        for (int i = from; i <= last; i++)
        {
            if (buf[i] != first) continue;
            int j = 1;
            while (j < n && buf[i + j] == needle[j]) j++;
            if (j == n) return i;
        }
        return -1;
    }
    private static bool IsHex(byte b)
    {
        return (b >= '0' && b <= '9') || (b >= 'a' && b <= 'f');
    }
    private static bool HasDeviceTokenHeader(byte[] buf, int from, int to)
    {
        if (to <= from) return false;
        string s = Encoding.ASCII.GetString(buf, from, to - from).ToLowerInvariant();
        return s.Contains("device-token");
    }
    public static string Scan(int pid)
    {
        IntPtr h = OpenProcess(0x0410, false, pid);
        if (h == IntPtr.Zero) return "";
        StringBuilder sb = new StringBuilder();
        HashSet<string> seen = new HashSet<string>();
        long addr = 0;
        MBI mbi = new MBI();
        const long MAX_REGION = 64L * 1024 * 1024;
        byte[] nSession = Encoding.ASCII.GetBytes("\\"session\\":\\"");
        byte[] nToken = Encoding.ASCII.GetBytes("v2:");
        Dictionary<string, int> tokCount = new Dictionary<string, int>();
        Dictionary<string, int> tokHeader = new Dictionary<string, int>();
        Dictionary<string, int> tokPid = new Dictionary<string, int>();
        while (VirtualQueryEx(h, new IntPtr(addr), ref mbi, Marshal.SizeOf(typeof(MBI))) != 0)
        {
            long size = (long)mbi.RegionSize;
            if (mbi.State == 0x1000 && size > 0 && size < MAX_REGION && Readable(mbi.Protect))
            {
                byte[] buf = new byte[size];
                IntPtr read;
                if (ReadProcessMemory(h, new IntPtr(addr), buf, (int)size, out read))
                {
                    int len = (int)read;
                    int pos = 0;
                    while (true)
                    {
                        int at = Find(buf, pos, len, nSession);
                        if (at < 0) break;
                        pos = at + 1;
                        int st = at + nSession.Length;
                        if (st + 32 > len) continue;
                        bool hex = true;
                        for (int k = 0; k < 32; k++) if (!IsHex(buf[st + k])) { hex = false; break; }
                        if (!hex) continue;
                        string sess = Encoding.ASCII.GetString(buf, st, 32);
                        string userId = "";
                        int ua = at - 80; if (ua < 0) ua = 0;
                        string pre = Encoding.ASCII.GetString(buf, ua, at - ua);
                        int ui = pre.LastIndexOf("\\"userId\\":\\"");
                        if (ui >= 0)
                        {
                            string rest = pre.Substring(ui + 10);
                            int q = rest.IndexOf('"');
                            if (q > 0) userId = rest.Substring(0, q);
                        }
                        if (userId.Length == 0) continue;
                        long exp = 0;
                        int fa = st + 32; int fe = fa + 160; if (fe > len) fe = len;
                        string post = Encoding.ASCII.GetString(buf, fa, fe - fa);
                        int ei = post.IndexOf("\\"expiresAt\\":");
                        if (ei >= 0)
                        {
                            string rest = post.Substring(ei + 12).TrimStart();
                            int e = 0; while (e < rest.Length && rest[e] >= '0' && rest[e] <= '9') e++;
                            long.TryParse(rest.Substring(0, e), out exp);
                        }
                        if (exp < 1000000000000L) continue;
                        string key = "S|" + userId + "|" + sess + "|" + exp;
                        if (seen.Add(key)) sb.Append("{\\"k\\":\\"s\\",\\"pid\\":" + pid + ",\\"userId\\":\\"" + userId + "\\",\\"session\\":\\"" + sess + "\\",\\"expiresAt\\":" + exp + "}\\n");
                    }
                    pos = 0;
                    while (true)
                    {
                        int at = Find(buf, pos, len, nToken);
                        if (at < 0) break;
                        pos = at + 1;
                        if (at > 0)
                        {
                            byte pb = buf[at - 1];
                            bool prevBase64 = (pb >= 'A' && pb <= 'Z') || (pb >= 'a' && pb <= 'z') || (pb >= '0' && pb <= '9') || pb == '+' || pb == '/' || pb == '=' || pb == '_' || pb == '-';
                            if (prevBase64) continue;
                        }
                        int st = at + 3;
                        int e = st;
                        while (e < len && e - st < 600)
                        {
                            byte b = buf[e];
                            bool ok = (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') || b == '+' || b == '/' || b == '=' || b == '_' || b == '-';
                            if (!ok) break;
                            e++;
                        }
                        if (e - st < 100) continue;
                        string tok = "v2:" + Encoding.ASCII.GetString(buf, st, e - st);
                        int c; tokCount.TryGetValue(tok, out c); tokCount[tok] = c + 1;
                        bool hdr = HasDeviceTokenHeader(buf, Math.Max(0, at - 90), at);
                        int hc; tokHeader.TryGetValue(tok, out hc); tokHeader[tok] = hc + (hdr ? 1 : 0);
                        tokPid[tok] = pid;
                    }
                }
            }
            addr += size;
            if (addr > 0x7FFFFFFFFFFFL) break;
        }
        foreach (KeyValuePair<string, int> kv in tokCount)
        {
            sb.Append("{\\"k\\":\\"t\\",\\"pid\\":" + tokPid[kv.Key] + ",\\"token\\":\\"" + kv.Key + "\\",\\"count\\":" + kv.Value + ",\\"headerUse\\":" + tokHeader[kv.Key] + "}\\n");
        }
        CloseHandle(h);
        return sb.ToString();
    }
}
`

const PS1 = [
  "param([string]$Pids)",
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -Path (Join-Path $PSScriptRoot 'Scan.cs')",
  "if (-not $Pids) {",
  "  $main = Get-CimInstance Win32_Process -Filter \"Name='Loomy.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -notmatch '--type=' } | Select-Object -First 1",
  "  if ($main) { $Pids = [string]$main.ProcessId }",
  "}",
  "$out = New-Object System.Text.StringBuilder",
  "if ($Pids) { foreach ($p in ($Pids -split ',')) { if ($p.Trim()) { $out.Append([LoomyMemScan]::Scan([int]$p.Trim())) | Out-Null } } }",
  "$b = [System.Text.Encoding]::UTF8.GetBytes($out.ToString())",
  "[Console]::Out.Write([Convert]::ToBase64String($b))",
  "",
].join("\r\n")

/** 解析扫描器输出（base64 -> JSON lines）— 纯函数，便于单测 */
export function parseScanOutput(b64) {
  const text = b64 ? Buffer.from(String(b64).trim(), "base64").toString("utf8") : ""
  const sessions = []
  const tokens = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    let j
    try {
      j = JSON.parse(line)
    } catch {
      continue
    }
    if (j.k === "s" && /^[0-9a-f]{32}$/.test(j.session || "")) {
      sessions.push({ pid: j.pid, userId: String(j.userId || ""), session: j.session, expiresAt: Number(j.expiresAt) || 0 })
    } else if (j.k === "t" && typeof j.token === "string" && j.token.startsWith("v2:")) {
      tokens.push({ pid: j.pid, token: j.token, count: Number(j.count) || 0, headerUse: Number(j.headerUse) || 0 })
    }
  }
  return { sessions, tokens }
}

/** 只读扫描 Loomy 进程内存（默认自动定位主进程）；返回 { sessions, tokens } */
export function scanClientMemory({ pids } = {}) {
  if (process.platform !== "win32") throw new ClientUnavailableError("读取 Loomy 客户端内存只支持 Windows。")
  const dir = mkdtempSync(join(tmpdir(), "magpie-loomy-scan-"))
  try {
    writeFileSync(join(dir, "Scan.cs"), CS, "utf8")
    writeFileSync(join(dir, "run.ps1"), PS1, "utf8")
    const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(dir, "run.ps1")]
    if (pids !== undefined) args.push("-Pids", Array.isArray(pids) ? pids.join(",") : String(pids))
    const b64 = execFileSync("powershell", args, {
      encoding: "utf8",
      windowsHide: true,
      timeout: 60_000,
      maxBuffer: 32 * 1024 * 1024,
    }).trim()
    return parseScanOutput(b64)
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 临时目录删不掉不影响主流程 */
    }
  }
}

let cache = { at: 0, sessions: [], tokens: [], failAt: 0 }

export function clearMemoryCache() {
  cache = { at: 0, sessions: [], tokens: [], failAt: 0 }
}

/**
 * 拿当前客户端凭据（带缓存）。
 * - 无客户端 / 客户端没运行 / 内存里没有 device token → 抛 ClientUnavailableError
 * 返回 { sessions, tokens, deviceToken, session, userId, expiresAt }
 */
export function getClientCredentials({ force = false, ttlMs = 120_000, failTtlMs = 5_000 } = {}) {
  const now = Date.now()
  if (!force && cache.at && now - cache.at < ttlMs && (cache.tokens.length || cache.sessions.length)) return pick(cache)
  if (!force && cache.failAt && now - cache.failAt < failTtlMs) throw new ClientUnavailableError(cache.failMsg || "Loomy 客户端暂不可用")

  const install = resolveLoomyInstall({ fresh: true })
  if (!install) throw new ClientUnavailableError(MISSING_CLIENT_TEXT)
  if (!install.native) throw new ClientUnavailableError("Loomy 客户端缺少 loomy-native.node（安装不完整或版本过旧），请更新 Loomy 客户端。")
  if (process.platform !== "win32") throw new ClientUnavailableError("模型请求需要本机 Loomy 客户端的原生签名组件，只支持 Windows。")

  const pids = loomyPids()
  if (!pids.length) {
    cache.failAt = now
    cache.failMsg = "没找到运行中的 Loomy 客户端。本插件的模型请求依赖本机 Loomy 提供设备令牌与原生签名，请先打开 Loomy 客户端并登录。"
    throw new ClientUnavailableError(cache.failMsg)
  }
  let scan
  try {
    scan = scanClientMemory()
  } catch (e) {
    cache.failAt = now
    cache.failMsg = `读取 Loomy 客户端内存失败：${e?.message ?? e}`
    throw new ClientUnavailableError(cache.failMsg)
  }
  cache = { at: now, failAt: 0, failMsg: "", pids, ...scan, installVersion: install.version }
  const out = pick(cache)
  if (!out.deviceToken) {
    // 没读到令牌就不按成功缓存，短时间内（failTtlMs）允许重扫
    cache.at = 0
    const msg = "读到了 Loomy 客户端，但内存里没有设备令牌（X-Loomy-Device-Token）。请先在 Loomy 客户端里登录，等它完成设备校验（首次打开约 10 秒）后再试。"
    cache.failAt = now
    cache.failMsg = msg
    throw new ClientUnavailableError(msg)
  }
  return out
}

function pick(c) {
  const now = Date.now()
  const sessions = [...(c.sessions || [])].sort((a, b) => (b.expiresAt || 0) - (a.expiresAt || 0))
  const live = sessions.find((s) => !s.expiresAt || s.expiresAt > now) || sessions[0] || null
  // 可能有新旧多个 token（续期后旧的字符串还在内存里）：
  // 客户端当前请求头里用的那个（紧挨着 X-Loomy-Device-Token: 出现）出现次数 headerUse 最高，优先选它；
  // 其次选在内存里出现次数最多的；再按扫描顺序。
  const tokens = [...(c.tokens || [])]
    .map((t, i) => ({ ...t, _i: i }))
    .sort((a, b) => (b.headerUse - a.headerUse) || (b.count - a.count) || (a._i - b._i))
  const token = (live && tokens.find((t) => t.pid === live.pid)?.token) || tokens[0]?.token || null
  return {
    deviceToken: token,
    session: live?.session || null,
    userId: live?.userId || null,
    expiresAt: live?.expiresAt || 0,
    allTokens: tokens.map((t) => t.token),
    allSessions: sessions,
  }
}

/**
 * 登录方法「从本机 Loomy 客户端导入」：读内存里的 model session + 设备令牌。
 */
export function importFromDesktop() {
  if (process.platform !== "win32") throw new Error("「从本机 Loomy 客户端导入」只支持 Windows。")
  const install = resolveLoomyInstall({ fresh: true })
  if (!install) throw new Error(MISSING_CLIENT_TEXT)
  if (!install.native) throw new Error("Loomy 客户端缺少 loomy-native.node（安装不完整或版本过旧），请更新 Loomy 客户端。")
  if (!loomyPids().length) throw new Error("没找到运行中的 Loomy 客户端。请先打开 Loomy 并登录，再回来点完成。")
  let scan
  try {
    scan = scanClientMemory()
  } catch (e) {
    throw new Error(`读取 Loomy 客户端内存失败：${e?.message ?? e}`)
  }
  const now = Date.now()
  const live = [...scan.sessions].sort((a, b) => b.expiresAt - a.expiresAt).find((s) => s.expiresAt > now)
  if (!live) throw new Error("读到了 Loomy 进程，但里面没有登录态。请先在 Loomy 客户端里登录一次再试。")
  cache = { at: now, failAt: 0, failMsg: "", pids: loomyPids(), ...scan, installVersion: install.version }
  const out = pick(cache)
  return {
    session: live.session,
    userId: live.userId,
    expiresAt: live.expiresAt,
    deviceToken: out.deviceToken || null,
    deviceId: null, // 调用方从 ~/.loomy/device-id 读
  }
}
