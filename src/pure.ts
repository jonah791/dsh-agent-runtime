/** dsh-agent-runtime · 纯决策层（无 IO：文件存在性/命令输出由调用方注入）。
 *
 * 本插件是 sentinel/guardian/preflight 的**共享运行时底座**（bin 发现 / 启动命令 / 端口归属 /
 * 「这个 pid 是不是我们的 web」）。这些判定原来直接写在 `apply()` 闭包里做 IO，
 * 无法离线验证——而它们恰好是**判错了会误杀进程或拉起重复 web** 的高危判定。
 * 这里只留决策；`existsSync` / `execFile` / `spawn` 全留在 `index.ts`。
 */
import { join } from 'node:path'

/** bin 发现的注入环境（IO 由调用方提供）。 */
export interface BinEnv {
  /** `process.argv[1]`（源码安装下即 dsh 的 bin.js） */
  argv1?: string | undefined
  dshHome: string
  /** 文件存在性判定（生产传 `existsSync`） */
  exists: (path: string) => boolean
}

/** bin 发现的兜底候选（顺序即优先级）。 */
export function binCandidates(dshHome: string): string[] {
  return [
    join(dshHome || process.cwd(), 'deepseek-harness', 'apps', 'cli', 'lib', 'bin.js'),
    'E:/alice/deepseek-harness/apps/cli/lib/bin.js',
  ]
}

/**
 * bin.js 发现：config 覆盖 > 当前进程 argv[1]（源码安装：跟随进程）> 兜底候选 > 空串。
 * 返回空串 = **未发现**（调用方必须响亮处理，不得当成「有个默认值」）。
 */
export function discoverBin(configBin: string, env: BinEnv): string {
  if (configBin) return configBin
  const argv1 = env.argv1
  if (argv1 && /bin\.js$/.test(argv1) && env.exists(argv1)) return argv1
  for (const c of binCandidates(env.dshHome)) {
    if (env.exists(c)) return c
  }
  return ''
}

/**
 * 拉起 web 的命令数组：
 * - 显式配置的 `launchCmd` 优先（原样使用）
 * - 否则用 `[execPath, --expose-internals, bin, --profile, <profile>, --no-open]`
 * - **bin 未发现 → 空数组**（= 明确的「不能拉起」信号，而不是拼出一条必然失败的命令）
 */
export function buildLaunchCmd(configLaunchCmd: readonly string[], bin: string, execPath: string, profile: string): string[] {
  if (configLaunchCmd.length > 0) return [...configLaunchCmd]
  if (!bin) return []
  return [execPath, '--expose-internals', bin, '--profile', profile, '--no-open']
}

/**
 * 从 `netstat -ano` 输出解析占用 `<host>:<port>` 的监听进程 pid。
 * 找不到 → null（**「不知道谁占着」必须与「知道」可区分**：单点所有权纪律 §5.19 的取证面）。
 *
 * 判据是 **Foreign = 0.0.0.0:0 / [::]:0**（监听 socket 的特征），不是状态字面值。
 *
 * 为什么改（2026-10-30 实测 · 本机 Windows）：
 * web 正在正常服务 3080，而 `netstat -ano` 报的是
 *   `TCP  127.0.0.1:3080  0.0.0.0:0  CLOSED  24340`
 * ——状态是 **CLOSED**，不是 LISTENING。旧实现只认 LISTENING，于是永远返回 null，
 * 守护据此认为「端口空着」⇒ **不 kill 就 spawn** ⇒ 新 web 因端口冲突立刻退出，
 * 而 watch 日志、`plugin_boot_status`、工具返回值**全都显示「已重启」**。
 * 表现是：改完插件重启，代码不生效，且没有任何一处读数报警。
 *
 * 保留 LISTENING 优先（正常机器上它仍权威），CLOSED 等其它状态作降级；
 * 两者都要求 Foreign 是本机通配地址，因此不会把「客户端连接」误判成监听者。
 */
export function parsePortOwner(stdout: string, port: number): number | null {
  const lineRe = /^TCP\s+(\S+):(\d+)\s+(\S+)\s+(\S+)\s+(\d+)\s*$/
  const listenerForeign = /^(?:0\.0\.0\.0|\[::\]|\[::1\]):0$/
  let fallback: number | null = null
  for (const raw of String(stdout).split(/\r?\n/)) {
    const m = raw.trim().match(lineRe)
    if (!m) continue
    const localPort = m[2]
    const foreign = m[3]
    const state = m[4]
    const pidText = m[5]
    if (localPort === undefined || foreign === undefined || state === undefined || pidText === undefined) continue
    if (Number(localPort) !== port) continue
    if (!listenerForeign.test(foreign)) continue
    // 只接受这两种状态：LISTENING 是常态，CLOSED 是实测到的本机异常形态。
    // ESTABLISHED / SYN_SENT 之类即便 Foreign 是通配也不看作监听者——判据宁窄勿宽。
    if (state !== 'LISTENING' && state !== 'CLOSED') continue
    const pid = Number(pidText)
    // pid=0 是**合法读数**（系统占位），不是「不知道」——null 与 0 不得混淆。
    if (!Number.isFinite(pid)) continue
    if (state === 'LISTENING') return pid
    if (fallback === null) fallback = pid
  }
  return fallback
}

/**
 * 「这个 pid 的进程是不是我们的 dsh web」判定（守护据此决定杀/不杀）。
 * 现状语义（**故意逐字保留，未收紧**）：`(含 bin.js 且含独立单词 web)` 或 `含 @deepseek-ai/dsh`。
 * 注意副作用：`bin\.js` 是**子串**匹配（`mybin.js` 也算），且 `web` 只要求词边界——
 * 收紧词边界会让真 web 判不出（→ 守护以为端口空闲 → 拉起重复 web，比误杀更常见），
 * 故本函数语义变更需与 sentinel/guardian 一起定调（见 docs/semantic.md §10）。
 */
export function isDshWebCommandLine(out: string): boolean {
  const s = String(out)
  return (/bin\.js/.test(s) && /\bweb\b/.test(s)) || /@deepseek-ai\/dsh/.test(s)
}
