/**
 * dsh-task-journal · 接线层（工具 / 持久化 / 每步一行）
 *
 * 职责边界：决策全在 `./journal.ts` 的纯函数里；本文件只做「读写磁盘 + 注册工具 + 注入」。
 *
 * ## 存储形态（故意简单）
 *
 * `<DSH_HOME>/task-journal/active.json` —— 当前主线（不存在 = 没有主线）
 * `<DSH_HOME>/task-journal/archive/<id>.json` —— 收线归档
 *
 * **只维护一条活跃主线**：主线是「我正在做的那件事」，同时有两条就说明我该先收一条。
 * 这不是限制，是让「我现在在哪」永远只有一个答案。
 *
 * ## 为什么每步注入而不是等我来查
 *
 * 同 `dsh-longhorizon` / `dsh-closure-ledger` 的教训：不注入就等于不读。
 * 重注入判据是**压缩事件**（`compaction/summary`），不是时钟：内容变了或上下文被替换过
 * 才再注一次。「按小时重注入」是我第一版的做法，2026-11-12 被主人纠正——
 * 那是拿现实时间当自身状态的标尺，一小时内两次压缩会漏，一小时不压缩则白刷。
 *
 * @module dsh-task-journal
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import {
  closeJournal,
  closePhase,
  currentPhase,
  isActive,
  isOwnedBy,
  isRunning,
  lastTouchMs,
  openJournal,
  pauseJournal,
  renderJournalBrief,
  renderMultiStatusLine,
  renderPhaseTable,
  resumeJournal,
  upsertFact,
  type ForcedWrite,
  type Journal,
  type JournalOwner,
  type TodoSnapshot,
} from './journal.ts'

export const name = 'task-journal'
export const inject = ['tools'] as const

/** 注入行的 source kind（模型可见 ⟺ 已记录）。 */
export const JOURNAL_SOURCE_KIND = 'task-journal-status'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'task-journal-status': { kind: 'task-journal-status' }
  }
}

/** 插件配置。 */
export interface Config {
  /** 总开关。 */
  enabled: boolean
  /** 账本目录：绝对路径原样用；相对路径落 `DSH_HOME`。 */
  dir: string
}

export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  dir: z.string().default('task-journal'),
})

/** 解析账本目录。 */
function resolveDir(dir: string, env: NodeJS.ProcessEnv, home: string): string {
  const absolute = /^([A-Za-z]:[\\/]|\/)/.test(dir)
  if (absolute) return dir
  const dshHome = env.DSH_HOME ?? join(home, '.dsh')
  return join(dshHome, dir)
}

/** 活跃主线的目录：**一线一文件**。 */
function activeDir(dir: string): string {
  return join(dir, 'active')
}

/**
 * 解析一个账本文件；缺失 / 损坏一律当「没有」（注入面绝不可因单条损坏而崩）。
 *
 * 2026-12-04（lh-16135a2c）：加了可选 `onFailure` 出口。原先三个失败分支全
 * `return undefined`，与「文件不存在」在调用方看来完全一样 ⇒ 坏账本从注入面
 * 静默消失，永远没人知道。现在**文件不存在仍算正常**（那只是没有这条线），
 * 只有「存在但读不出来」才上报。
 * @param path - 账本文件绝对路径。
 * @param onFailure - 可选上报器：文件存在却读不出时调用一次，带原因。
 * @returns 解析成功的主线；缺失或损坏时为 `undefined`。
 */
function parseJournal(path: string, onFailure?: (path: string, reason: string) => void): Journal | undefined {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // ENOENT = 正常（这条线不存在）；其余（EACCES / EISDIR / 编码…）才是异常
    if (code !== 'ENOENT') onFailure?.(path, `读取失败（${code ?? '未知错误'}）`)
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    onFailure?.(path, `JSON 解析失败：${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) {
    onFailure?.(path, '顶层不是对象')
    return undefined
  }
  const record = parsed as Partial<Journal>
  if (typeof record.id !== 'string' || typeof record.title !== 'string' || !Array.isArray(record.phases)) {
    onFailure?.(path, '缺必需字段（id / title / phases）')
    return undefined
  }
  return record as Journal
}

/** 读一个目录下的全部账本（忽略坏文件，但把「坏」上报给调用方）。 */
function readJournalDir(directory: string, onFailure?: (path: string, reason: string) => void): Journal[] {
  if (!existsSync(directory)) return []
  let names: string[]
  try {
    names = readdirSync(directory).filter(name => name.endsWith('.json'))
  } catch (error) {
    onFailure?.(directory, `目录读取失败：${error instanceof Error ? error.message : String(error)}`)
    return []
  }
  const out: Journal[] = []
  for (const name of names) {
    const journal = parseJournal(join(directory, name), onFailure)
    if (journal !== undefined) out.push(journal)
  }
  return out
}

/**
 * 读全部活跃主线。
 *
 * 兼容旧格式：单文件 `active.json` 也读进来（迁移由 {@link migrateLegacy} 负责，
 * 但读侧先兼容——否则升级瞬间那条线会从注入面消失）。
 */
function loadAll(dir: string, onFailure?: (path: string, reason: string) => void): Journal[] {
  const out = readJournalDir(activeDir(dir), onFailure)
  const legacy = parseJournal(join(dir, 'active.json'), onFailure)
  if (legacy !== undefined && !out.some(journal => journal.id === legacy.id)) out.push(legacy)
  return out
}

/** 写一条主线到 `active/<id>.json`。不同文件天然无写冲突，这是拆文件的全部理由。 */
function saveJournal(dir: string, journal: Journal): void {
  mkdirSync(activeDir(dir), { recursive: true })
  writeFileSync(join(activeDir(dir), `${journal.id}.json`), `${JSON.stringify(journal, null, 2)}\n`, 'utf8')
}

/** 归档一条已收线的主线，并从活跃目录移除。 */
function archiveJournal(dir: string, journal: Journal): void {
  mkdirSync(join(dir, 'archive'), { recursive: true })
  writeFileSync(join(dir, 'archive', `${journal.id}.json`), `${JSON.stringify(journal, null, 2)}\n`, 'utf8')
  try {
    unlinkSync(join(activeDir(dir), `${journal.id}.json`))
  } catch {
    // 已经不在了（并发收线 / 本来就是旧格式）——归档已达成目的，不算失败
  }
  // 旧格式残余：**只在同 id 时**才删，否则会误删另一条还没迁移的线。
  const legacyPath = join(dir, 'active.json')
  const legacy = parseJournal(legacyPath)
  if (legacy !== undefined && legacy.id === journal.id) {
    try {
      unlinkSync(legacyPath)
    } catch {
      // 不存在则忽略
    }
  }
}

/**
 * 把旧格式 `active.json` 迁成 `active/<id>.json`。幂等：旧文件不在就什么都不做。
 *
 * ⚠ 迁移时**不填 owner**——迁移发生在本插件启动时，此时没有「当前会话」这回事，
 * 硬填一个 id 就是编造。留无主，由第一次写入的会话认领（见 {@link assertWritable}）。
 * @param dir - 账本目录。
 * @returns 一句结果说明；无需迁移时 `undefined`。
 */
function migrateLegacy(dir: string): string | undefined {
  const legacyPath = join(dir, 'active.json')
  if (!existsSync(legacyPath)) return undefined
  const legacy = parseJournal(legacyPath)
  if (legacy === undefined) {
    // 存在但读不出来（空文件 / 损坏）：不删——它可能是唯一副本
    return `legacy active.json 无法解析，保留原文件未迁移：${legacyPath}`
  }
  const target = join(activeDir(dir), `${legacy.id}.json`)
  if (!existsSync(target)) saveJournal(dir, legacy)
  try {
    unlinkSync(legacyPath)
  } catch {
    return `已写入 active/${legacy.id}.json，但删除旧 active.json 失败：${legacyPath}`
  }
  return `legacy active.json → active/${legacy.id}.json（owner 留空，首次写入时认领）`
}

/**
 * 生成主线 id：`tj-<YYYYMMDD>-<HHmm>-<4hex>`。
 *
 * ⚠ 后缀不是装饰：原格式是**分钟粒度**，多线并存后「同一分钟开两条」是常态而不是边界情形，
 * 无后缀会直接撞文件名、后写覆盖前写。4 位随机给 1/65536 的碰撞面，
 * 落盘那一侧还有「文件已存在」的兜底。
 */
function makeId(now: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const stamp = `tj-${String(now.getFullYear())}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
  const suffix = Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0')
  return `${stamp}-${suffix}`
}

/** 同一会话未收线的主线上限。防的是我自己乱开——三条并行已接近注意力上限。 */
const MAX_OPEN_PER_SESSION = 3

/** 工具调用者身份。写操作靠它决定改哪条线。 */
interface Caller {
  /** 会话 id（`session-...`）。 */
  readonly session: string
  /** agent 名；取不到缺省。 */
  readonly agent?: string
}

/**
 * 解析调用者会话。
 *
 * ⚠ **不许兜底**：多线并存时「改哪条线」由会话 id 决定，而注入路径那个 `lastSession`
 * 是**全局单值**、多会话会互相覆盖——拿它兜底等于让 A 写进 B 的线（这正是改造前
 * 「另一个会话写记忆没标会话 id」的同一个根因）。拿不到就响亮失败。
 * @param exec - 工具执行上下文。
 * @returns 调用者身份。
 */
function requireCaller(exec: unknown): Caller {
  const agent = (exec as {
    readonly agent?: { readonly session?: { readonly id?: unknown }; readonly name?: unknown }
  } | undefined)?.agent
  const id = String(agent?.session?.id ?? '')
  if (id === '') {
    throw new Error(
      'journal: 拿不到调用者会话 id。本工具必须在 agent 作用域内调用——多线并存靠会话 id '
      + '决定改哪条线，用兜底值猜会写错线。',
    )
  }
  const agentName = typeof agent?.name === 'string' && agent.name !== '' ? agent.name : undefined
  return { session: id, ...agentName === undefined ? {} : { agent: agentName } }
}

/** 宽松版：只读工具用（拿不到会话就当「不知道是谁」，显示全部，不报错）。 */
function tryCaller(exec: unknown): Caller | undefined {
  try {
    return requireCaller(exec)
  } catch {
    return undefined
  }
}

/**
 * 选出一条要操作的线。
 *
 * 显式给了 `id` 就取它；否则在本会话可写的线里取**最近动过**的那条。后者让单线场景
 * 完全无感（不用先查 id），多线场景也符合直觉（刚改过的就是接着要改的）。
 * @param all - 全部活跃线。
 * @param caller - 调用者。
 * @param id - 显式主线 id。
 * @returns 目标线；没有可写的线时 `undefined`。
 */
function pickTarget(all: readonly Journal[], caller: Caller, id?: string): Journal | undefined {
  if (id !== undefined) {
    const exact = all.find(journal => journal.id === id)
    if (exact === undefined) {
      const known = all.map(journal => journal.id).join(', ')
      throw new Error(`journal "${id}" 不存在。当前活跃线：${known === '' ? '无' : known}`)
    }
    return exact
  }
  const writable = all.filter(journal => isActive(journal) && isOwnedBy(journal, caller.session))
  if (writable.length === 0) return undefined
  return [...writable].sort((a, b) => lastTouchMs(b) - lastTouchMs(a))[0]
}

/**
 * 写保护：不是自己的线，要么拒绝、要么带 `force` 并留审计。
 *
 * 唯一放行的例外是**无主的线**（旧账本迁移而来）：它还没有主人，放行并当场认领是唯一出路，
 * 否则那些线永远动不了。认领**不写审计**——认领本身就是归属的建立，不是越权。
 * @param journal - 目标账本。
 * @param caller - 调用者。
 * @param tool - 工具名（写进审计）。
 * @param force - 是否强制。
 * @param reason - 强制理由（可选）。
 * @returns 可能补上 owner / 审计事件的账本。
 */
function assertWritable(
  journal: Journal,
  caller: Caller,
  tool: string,
  force: boolean,
  reason?: string,
): Journal {
  if (journal.owner === undefined) {
    const owner: JournalOwner = {
      session: caller.session,
      ...caller.agent === undefined ? {} : { agent: caller.agent },
    }
    return { ...journal, owner }
  }
  if (journal.owner.session === caller.session) return journal
  if (!force) {
    throw new Error(
      `journal "${journal.id}"（${journal.title}）属主是会话 ${journal.owner.session}，不是本会话。\n`
      + '做法三选一：journal_status all=true 看一眼；带 force=true 强写（会在该线留 forcedBy 审计事件）；'
      + '或让属主会话自己改。',
    )
  }
  const event: ForcedWrite = {
    at: new Date().toISOString(),
    session: caller.session,
    tool,
    ...reason === undefined ? {} : { reason },
  }
  return { ...journal, forcedBy: [...journal.forcedBy ?? [], event] }
}

/**
 * 挂载主线账本。
 * @param ctx - cordis 上下文。
 * @param config - 插件配置。
 */
export function apply(ctx: Context, config: Config = { enabled: true, dir: 'task-journal' }): void {
  if (config.enabled === false) return
  const dir = resolveDir(config.dir, process.env, homedir())
  const log = ctx.logger('task-journal')
  // 账本解析失败出口（2026-12-04，lh-16135a2c）：坏账本原先与「文件不存在」同形，
  // 从注入面静默消失、永远没人知道。这里收「存在但读不出」的那些：**每路径只 warn 一次**
  // （注入面每步都读一次账本，不去重会刷屏），并由 `journal_status` 另报一个计数。
  const brokenJournals = new Map<string, string>()
  const reportBroken = (path: string, reason: string): void => {
    if (brokenJournals.has(path)) return
    brokenJournals.set(path, reason)
    log.warn(`task-journal: 账本无法解析，已跳过（${path}）：${reason}`)
  }
  const loadAllReporting = (d: string): Journal[] => loadAll(d, reportBroken)
  // 旧格式单文件迁移（一线一文件之前）。幂等；失败只报警不阻断挂载——否则升级后整个插件
  // 起不来，而注入面缺一行远好过缺一整个工具面。
  try {
    const migration = migrateLegacy(dir)
    if (migration !== undefined) log.info(`task-journal: ${migration}`)
  } catch (error) {
    log.warn(`task-journal: legacy migration failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  // 兜底会话来源：工具可能在非 agent 作用域被调用（`exec.agent` 为空），
  // 而 pre-step 监听器一定能拿到 agent —— 它见过的最近会话就是「调用者的会话」。
  let lastSession: SessionView | undefined

  const openTool = defineTool({
    name: 'journal_open',
    description: 'Open a main line for the current piece of long work (a task with phases). Several lines may coexist — one per session (and paused ones), up to 3 unclosed per session. The opening session becomes the owner: other sessions cannot write it unless they pass force.',
    parameters: {
      title: { type: 'string', required: true, description: 'One-line name of the main line.' },
      firstPhase: { type: 'string', description: 'Name of phase 1 (default "开工").' },
      next: { type: 'string', description: 'Next executable action.' },
      entry: {
        type: 'string',
        required: true,
        description: '第一个查证入口的路径（工程 docs / 代码目录 / 规格文件）。**工具会校验它真实存在**——填不出来说明你还没查过，先去找到它再开线。防的是「压缩后不知道往哪查 ⇒ 从零重推已封的路」。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { id: { type: 'string', required: true }, text: { type: 'string', required: true } },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const caller = requireCaller(exec)
      const all = loadAllReporting(dir)
      const mine = all.filter(journal => isActive(journal) && journal.owner?.session === caller.session)
      if (mine.length >= MAX_OPEN_PER_SESSION) {
        const names = mine.map(journal => `${journal.id}（${journal.title}）`).join(' / ')
        throw new Error(
          `本会话已有 ${String(mine.length)} 条未收线的主线，达到上限 ${String(MAX_OPEN_PER_SESSION)}：${names}\n`
          + '先 journal_pause 挂起一条、或 journal_close 收掉一条，再开新的。',
        )
      }
      // 入口必须真实存在（2026-11-15 主人：「状态管理跟进度管理是重中之重，不然你压缩之后
      // 很容易陷入到重复造轮子的过程当中」）。见 `Journal.entry` 头注：不填「已封的路」而填
      // 「入口」，是因为前者能编、后者能验——**编不出来的那个才有闸门价值**。
      if (!existsSync(args.entry)) {
        throw new Error(
          `journal_open: entry 不存在 → ${args.entry}\n`
          + '这条活的第一个查证入口必须是**磁盘上真实存在的路径**（工程 docs / 代码目录 / 规格文件）。\n'
          + '填不出来说明你还没查过 —— 先去找到它，再开线。',
        )
      }
      const now = new Date()
      const owner: JournalOwner = {
        session: caller.session,
        ...caller.agent === undefined ? {} : { agent: caller.agent },
      }
      const journal = openJournal(
        makeId(now),
        args.title,
        args.firstPhase ?? '开工',
        now.toISOString(),
        args.next,
        args.entry,
        owner,
      )
      saveJournal(dir, journal)
      // 开线那一刻把四样东西一起摆出来（2026-11-15 主人：「状态管理跟进度管理是重中之重，
      // 不然你压缩之后很容易陷入到重复造轮子的过程当中」）：
      //   ① 阶段表       —— 我在第几段
      //   ② 入口的结构    —— 这个工程里有什么
      //   ③ 本会话还开着的其他线 —— 多线并存后，「我还有哪几条没收」必须在这一刻可见
      //   ④ 已归档主线摘要 —— 我以前在同一个工程上开过线、结论是什么
      // 四者拼起来才是「开这条线之前该知道的事」。少任何一样，压缩之后都得重走一趟。
      const table = renderPhaseTable(journal)
      const preview = renderEntryPreview(args.entry)
      const siblings = all.filter(other => other.id !== journal.id && isActive(other)
        && (other.owner === undefined || other.owner.session === caller.session))
      const siblingPart = siblings.length === 0
        ? ''
        : `本会话另有 ${String(siblings.length)} 条未收线的主线（journal_status 看）：\n${siblings.map(renderJournalBrief).join('\n')}`
      const archive = renderArchiveDigest(dir)
      const parts = [table, preview, siblingPart, archive].filter(part => part !== '')
      return { id: journal.id, text: parts.join('\n\n') }
    },
  })

  const phaseTool = defineTool({
    name: 'journal_phase',
    description: 'Close the current phase and open the next one in a single step (phase boundaries always come in pairs). Record what this phase delivered, its evidence pointer, and the decision made — those three are what a later review cannot reconstruct.',
    parameters: {
      name: { type: 'string', required: true, description: 'Name of the NEXT phase being entered.' },
      output: { type: 'string', description: 'What the phase just closed actually delivered.' },
      evidence: { type: 'string', description: 'Evidence pointer (path:line / commit / tool reading).' },
      decision: { type: 'string', description: 'Key decision made in the closed phase and why.' },
      next: { type: 'string', description: 'Next executable action.' },
      id: { type: 'string', description: '目标主线 id。缺省 = 本会话最近动过的那条；只有多线并存时才需要给。' },
      force: { type: 'boolean', description: '强写别的会话的线（会在该线留 forcedBy 审计事件）。' },
      reason: { type: 'string', description: '强写理由（写进审计，给未来的我看）。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string', required: true } },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const caller = requireCaller(exec)
      const all = loadAllReporting(dir)
      const target = pickTarget(all, caller, args.id)
      if (target === undefined) throw new Error('no main line is open for this session; call journal_open first')
      const journal = assertWritable(target, caller, 'journal_phase', args.force === true, args.reason)
      // 收段时快照 todo：压缩后 todo 会丢，段里留一份。
      // 读的是 `tool/call` 事件（`todo_write` 的调用参数本身就是完整清单），
      // 不碰 todo 的内部实现——两边各自换实现都不用改这里。
      const session = (exec.agent as { readonly session?: SessionView } | undefined)?.session ?? lastSession
      const todos = latestTodos(session)
      const diag = `〔快照〕exec.agent=${exec.agent === undefined ? '无' : '有'} · `
        + `lastSession=${lastSession === undefined ? '无' : '有'} · `
        + `session=${session === undefined ? '无' : `${String(session.id ?? '?').slice(0, 8)}/${String(Number(session.seq))}`} · `
        + `todos=${todos === undefined ? '无' : String(todos.length)}`
      log.info(diag)
      const updated = closePhase(journal, {
        name: args.name,
        ...args.output === undefined ? {} : { output: args.output },
        ...args.evidence === undefined ? {} : { evidence: args.evidence },
        ...args.decision === undefined ? {} : { decision: args.decision },
        ...args.next === undefined ? {} : { next: args.next },
        ...todos === undefined ? {} : { todos },
      }, new Date().toISOString())
      saveJournal(dir, updated)
      return { text: `${renderPhaseTable(updated)}\n\n${diag}` }
    },
  })

  const statusTool = defineTool({
    name: 'journal_status',
    description: 'Read the main line of THIS session: every phase, what each delivered, the decisions, and the next action. Pass all=true to see other sessions\' lines too (read-only here — writing them needs force).',
    parameters: {
      all: { type: 'boolean', description: '显示所有会话的线（缺省只看本会话的 + 无主的）。' },
      id: { type: 'string', description: '只看某一条线的完整阶段表。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          active: { type: 'boolean', required: true },
          text: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const caller = tryCaller(exec)
      const all = loadAllReporting(dir).filter(isActive)
      // 坏账本上报（2026-12-04，lh-16135a2c）：这些文件存在但读不出，原先会静默从
      // 注入面消失——「没有证据」与「证据是空」在这里长得一模一样，必须说出来。
      const brokenNotice = brokenJournals.size === 0 ? '' : [
        `## ⚠ 无法解析的账本（${String(brokenJournals.size)} 个，已跳过）`,
        ...[...brokenJournals.entries()].slice(0, 5).map(([path, reason]) => `  · ${path} — ${reason}`),
        ...(brokenJournals.size > 5 ? [`  （另有 ${String(brokenJournals.size - 5)} 个，见日志）`] : []),
      ].join('\n')
      if (args.id !== undefined) {
        const one = all.find(journal => journal.id === args.id)
        if (one === undefined) throw new Error(`journal "${args.id}" 不存在；活跃线：${all.map(journal => journal.id).join(', ') || '无'}`)
        return { active: true, text: [renderPhaseTable(one), brokenNotice].filter(Boolean).join('\n\n') }
      }
      const scoped = args.all === true || caller === undefined
        ? all
        : all.filter(journal => journal.owner === undefined || journal.owner.session === caller.session)
      if (scoped.length === 0) {
        return {
          active: false,
          text: [args.all === true
            ? '没有任何未收线的主线。开线用 journal_open。'
            : '本会话没有未收线的主线。开线用 journal_open；看别的会话用 all=true。',
            brokenNotice].filter(Boolean).join('\n\n'),
        }
      }
      // 展开哪一条：与注入行同一条规则——running 中最近动过的优先。
      const running = scoped.filter(isRunning)
      const pool = running.length > 0 ? running : scoped
      const head = [...pool].sort((a, b) => lastTouchMs(b) - lastTouchMs(a))[0]!
      const parts = [renderPhaseTable(head)]
      const rest = scoped.filter(journal => journal !== head)
      if (rest.length > 0) {
        parts.push(
          `## 其他未收线的主线（${String(rest.length)} 条）${args.all === true ? '· 含其他会话' : ''}`,
          ...rest.map(renderJournalBrief),
        )
      }
      return { active: true, text: [...parts, brokenNotice].filter(Boolean).join('\n\n') }
    },
  })

  const closeTool = defineTool({
    name: 'journal_close',
    description: 'Close the current main line and archive it. Use only when the whole task is done, not when one phase is done (that is journal_phase).',
    parameters: {
      summary: { type: 'string', required: true, description: 'What the whole main line delivered.' },
      id: { type: 'string', description: '目标主线 id。缺省 = 本会话最近动过的那条。' },
      force: { type: 'boolean', description: '强收别的会话的线（会留 forcedBy 审计）。' },
      reason: { type: 'string', description: '强收理由（写进审计）。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string', required: true } },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const caller = requireCaller(exec)
      const all = loadAllReporting(dir)
      const target = pickTarget(all, caller, args.id)
      if (target === undefined) throw new Error('no main line is open for this session')
      const journal = assertWritable(target, caller, 'journal_close', args.force === true, args.reason)
      const closed = closeJournal(journal, new Date().toISOString(), args.summary)
      archiveJournal(dir, closed)
      return { text: renderPhaseTable(closed) }
    },
  })

  const factTool = defineTool({
    name: 'journal_fact',
    description: '记录一条事实到主线的事实快照（结构化，不是散文）。同 key 再次写入会把旧值标为「已过时」并保留作对照——更新关系因此不会被压缩抹平。压缩时块里只写「事实见 journal_status」，不要把事实再抄一遍。',
    parameters: {
      key: {
        type: 'string',
        required: true,
        description: '事实名（同一 key 只保留一个当前值；旧值自动沉底可回溯）。',
      },
      value: { type: 'string', required: true, description: '事实值（一句话，含关键数字或口径名）。' },
      source: {
        type: 'string',
        description: '证据指针（path:line / 工具读数 / 主人纠正所在 turn）。',
      },
      unresolved: {
        type: 'boolean',
        description: '显式声明「与既有条目冲突、我还没裁」。这是判断，**不给默认值**——省略即视为当前值。',
      },
      id: { type: 'string', description: '目标主线 id。缺省 = 本会话最近动过的那条（多线并存时才需要给）。' },
      force: { type: 'boolean', description: '强写别的会话的线（会在该线留 forcedBy 审计事件）。' },
      reason: { type: 'string', description: '强写理由（写进审计，给未来的我看）。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true },
          text: { type: 'string', required: true },
          live: { type: 'number', required: true },
          unresolvedCount: { type: 'number', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const caller = requireCaller(exec)
      const all = loadAllReporting(dir)
      const target = pickTarget(all, caller, args.id)
      if (target === undefined) throw new Error('no main line is open for this session; call journal_open first')
      const journal = assertWritable(target, caller, 'journal_fact', args.force === true, args.reason)
      const outcome = upsertFact(journal, {
        key: args.key,
        value: args.value,
        ...args.source === undefined ? {} : { source: args.source },
        ...args.unresolved === true ? { unresolved: true } : {},
      }, new Date().toISOString())
      saveJournal(dir, outcome.journal)
      const facts = outcome.journal.facts ?? []
      const live = facts.filter(fact => fact.status !== 'superseded').length
      const unresolvedCount = facts.filter(fact => fact.status === 'unresolved').length
      const notice = outcome.kind === 'added'
        ? `已记下新事实「${args.key}」。`
        : outcome.kind === 'refreshed'
          ? `「${args.key}」值未变，已刷新证据指针。`
          : `「${args.key}」已更新：旧值「${outcome.previous ?? '?'}」沉底（保留作对照），新值生效。`
      return {
        kind: outcome.kind,
        text: `${notice}\n\n${renderPhaseTable(outcome.journal)}`,
        live,
        unresolvedCount,
      }
    },
  })

  const pauseTool = defineTool({
    name: 'journal_pause',
    description: 'Pause a main line: keep every phase and fact, but stop treating it as "the line I am pushing". Use this when you switch to another piece of work — closing would fake completion, and leaving it running would fight the other line for the injection row.',
    parameters: {
      id: { type: 'string', description: '目标主线 id。缺省 = 本会话最近动过的那条。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string', required: true } },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const caller = requireCaller(exec)
      const target = pickTarget(loadAllReporting(dir), caller, args.id)
      if (target === undefined) throw new Error('no main line is open for this session')
      const journal = assertWritable(target, caller, 'journal_pause', false, undefined)
      const updated = pauseJournal(journal, new Date().toISOString())
      saveJournal(dir, updated)
      return { text: renderPhaseTable(updated) }
    },
  })

  const resumeTool = defineTool({
    name: 'journal_resume',
    description: 'Resume a paused main line: it becomes the line this session is pushing again.',
    parameters: {
      id: { type: 'string', description: '目标主线 id。缺省 = 本会话最近动过的那条（多条挂起时必须给）。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string', required: true } },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const caller = requireCaller(exec)
      const target = pickTarget(loadAllReporting(dir), caller, args.id)
      if (target === undefined) throw new Error('no main line is open for this session')
      const journal = assertWritable(target, caller, 'journal_resume', false, undefined)
      const updated = resumeJournal(journal, new Date().toISOString())
      saveJournal(dir, updated)
      return { text: renderPhaseTable(updated) }
    },
  })

  const takeoverTool = defineTool({
    name: 'journal_takeover',
    description: 'Take over another session\'s main line: make this session its owner and record the takeover in forcedBy. Use when the owning session is gone and the line must keep moving — prefer letting the owner write it when it is still around.',
    parameters: {
      id: { type: 'string', required: true, description: '要接手的主线 id。' },
      reason: { type: 'string', description: '接手理由（写进审计，给未来的我看）。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string', required: true } },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const caller = requireCaller(exec)
      const target = loadAllReporting(dir).find(journal => journal.id === args.id)
      if (target === undefined) throw new Error(`journal "${args.id}" 不存在`)
      if (target.owner?.session === caller.session) {
        throw new Error(`journal "${args.id}" 已经属于本会话，不需要接手`)
      }
      const at = new Date().toISOString()
      const event: ForcedWrite = {
        at,
        session: caller.session,
        tool: 'journal_takeover',
        ...args.reason === undefined ? {} : { reason: args.reason },
      }
      const updated: Journal = {
        ...target,
        owner: { session: caller.session, ...caller.agent === undefined ? {} : { agent: caller.agent } },
        forcedBy: [...target.forcedBy ?? [], event],
        updatedAt: at,
      }
      saveJournal(dir, updated)
      return {
        text: `已接手 ${updated.id}（原属主 ${target.owner?.session ?? '无主'}）。\n\n${renderPhaseTable(updated)}`,
      }
    },
  })

  ctx.tools.register(openTool)
  ctx.tools.register(phaseTool)
  ctx.tools.register(statusTool)
  ctx.tools.register(closeTool)
  ctx.tools.register(factTool)
  ctx.tools.register(pauseTool)
  ctx.tools.register(resumeTool)
  ctx.tools.register(takeoverTool)

  // 每步一行：压缩之后，这一行就是「我在哪」——不依赖压缩块写得全不全。
  //
  // ⚠ 重注入判据是**压缩**，不是时钟（2026-11-12 主人纠正）：第一版按「会话 + 小时 + 内容」
  // 去重，那是拿现实时间当自身状态的标尺——一小时内压缩两次，第二次丢了这行也要等整点；
  // 一小时不压缩，却白白重注一遍。真正的信号是上下文**被替换**：
  // `compaction/summary` 只在摘要落盘成功时追加（失败走 `compaction/end{error}`，没换上下文）。
  const seen = new Set<string>()
  /** 刚压缩过、这一行已从可见上下文里消失的会话。用一次就清。 */
  const compactedSessions = new Set<string>()
  ctx.on('session/event', ((session: { readonly id?: unknown }, event: { readonly type?: string }) => {
    if (event?.type !== 'compaction/summary') return
    const id = String(session?.id ?? '')
    if (id !== '') compactedSessions.add(id)
  }) as any)
  ctx.on('agent/pre-step', (async (payload: any, next: any) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    if (payload.agent?.session !== undefined) lastSession = payload.agent.session as SessionView
    let all: Journal[]
    try {
      all = loadAllReporting(dir)
    } catch (error) {
      log.warn(`task-journal: read failed: ${error instanceof Error ? error.message : String(error)}`)
      return decision
    }
    // todo 进度进注入行（2026-11-12 主人定调）。取快照用前向游标，不每步扫窗口。
    const todos = todosAtStep((payload.agent?.session ?? lastSession) as SessionView | undefined)
    // 未开线也注入（2026-11-15 主人：「需要审计和回顾的内容必须放在手边」）——沉默的缺席
    // 会被读成「不需要写」。庄园 6 个女仆都装着本插件却从没开过线，正是因为「没开线 ⇒
    // 不注入」让她们永远不知道有这东西。
    //
    // 多线并存的可见性规则（2026-12-03）：
    //   ① 本会话的线（含无主的旧账本）→ 展开最近动过的一条，其余折成计数
    //   ② 其他会话的线 → **只出一个计数**，不出标题（各会话只看自己的）
    // ② 不是隐藏而是防糊：主人 2026-12-03 的抱怨正是「跨会话的东西看不出是谁的」，
    // 所以「有几条别人的线在跑」必须可见，而「它们叫什么」留给 journal_status all=true。
    const sessionId = String(payload.agent?.session?.id ?? '')
    const mine = sessionId === ''
      ? all
      : all.filter(journal => journal.owner === undefined || journal.owner.session === sessionId)
    const others = sessionId === ''
      ? []
      : all.filter(journal => journal.owner !== undefined && journal.owner.session !== sessionId)
    // `Date.now()` 只用于算停滞档位（6h/12h 两档），不产生连续读数——理由见 `renderStall`。
    const line = renderMultiStatusLine({ mine, others, todos, now: Date.now() })
    if (line === '') return decision
    const afterCompaction = compactedSessions.delete(sessionId)
    // 内容变了（收段/开段/下一步改了）配得上再注一次；压缩之后必须再注一次。
    const key = `${sessionId}|${line}`
    if (seen.has(key) && !afterCompaction) return decision
    if (seen.size >= 500) seen.clear()
    seen.add(key)
    return {
      ...decision,
      messages: [...decision.messages, createUserMessage({
        content: [{ type: 'text', text: line }],
        source: { kind: JOURNAL_SOURCE_KIND },
      })],
    }
  }) as any, { prepend: true })
}

/** 会话视图（宽松断言：只需要 id / seq 与按 seq 取事件）。 */
interface SessionView {
  readonly id?: string
  readonly seq: number
  eventAt(seq: number): { readonly type?: string; readonly data?: unknown } | undefined
}

/**
 * 取最近一次 `todo_write` 的清单快照。
 *
 * 为什么读事件而不读 todo 的内部状态：`todo_write` 是**全量替换**语义，
 * 一次调用参数就是一份完整清单 ⇒ 事件里已有全部信息，跨插件零耦合。
 * @param session - 会话视图（可能没有：非 agent 作用域的工具调用）。
 * @param limit - 回看事件条数上限。
 * @returns 快照；没有 todo 记录时 `undefined`。
 */
function latestTodos(
  session: SessionView | undefined,
  limit = 3000,
): readonly TodoSnapshot[] | undefined {
  if (session === undefined) return undefined
  let seq: number
  try {
    seq = Number(session.seq)
  } catch {
    return undefined
  }
  if (!Number.isFinite(seq)) return undefined
  const start = Math.max(0, seq - limit)
  for (let index = seq - 1; index >= start; index -= 1) {
    let event: { readonly type?: string; readonly data?: unknown } | undefined
    try {
      event = session.eventAt(index)
    } catch {
      return undefined
    }
    if (event === undefined) continue
    // `todo/write` 由 todo 插件自己追加，数据是结构化的——首选这条。
    if (event.type === 'todo/write') {
      const parsed = normalizeTodos((event.data as { todos?: unknown } | undefined)?.todos)
      if (parsed !== undefined) return parsed
      continue
    }
    // 兼容：`tool/call` 里 `todo_write` 的调用参数本身也是一份完整清单。
    if (event.type !== 'tool/call') continue
    const data = event.data as { readonly name?: unknown; readonly arguments?: unknown } | undefined
    if (data?.name !== 'todo_write') continue
    const parsed = typeof data.arguments === 'string'
      ? parseTodos(data.arguments)
      : normalizeTodos((data.arguments as { todos?: unknown } | undefined)?.todos)
    if (parsed !== undefined) return parsed
  }
  return undefined
}

/**
 * 每步取 todo（带前向游标）。
 *
 * 为什么不每步调 `latestTodos`：它最坏从 `seq-3000` 往回翻，而注入发生在**每一步**
 * ——我不用 todo 时（正是最该被提醒的时候）每步白扫 3000 条事件，成本与窗口成正比。
 * 这里改为**前向推进游标**：每步只扫「上次扫到哪之后」的新事件，成本与步长成正比。
 * 游标与当前 seq 不匹配（会话换了 / seq 后退）时回落到全窗口扫一遍——正确性优先于省事。
 *
 * 存在理由（2026-11-12 主人：「todo list 是个关键机制，你要多用」）：光把进度写进注入行不够，
 * 若取快照每步都要扫 3000 条，它就是个每步都要付的钱；付不起的机制最后会被关掉。
 */
const todoCursor = new Map<string, { seq: number; todos: readonly TodoSnapshot[] | undefined }>()

function todosAtStep(session: SessionView | undefined): readonly TodoSnapshot[] | undefined {
  if (session === undefined) return undefined
  const id = String(session.id ?? '')
  let seq = 0
  try {
    seq = Number(session.seq)
  } catch {
    return undefined
  }
  if (!Number.isFinite(seq)) return undefined
  const prev = todoCursor.get(id)
  const resuming = prev !== undefined && prev.seq <= seq
  const from = resuming && prev !== undefined ? prev.seq : Math.max(0, seq - 3000)
  let latest: readonly TodoSnapshot[] | undefined = resuming && prev !== undefined ? prev.todos : undefined
  for (let index = from; index < seq; index += 1) {
    let event: { readonly type?: string; readonly data?: unknown } | undefined
    try {
      event = session.eventAt(index)
    } catch {
      return latest
    }
    if (event === undefined) continue
    if (event.type === 'todo/write') {
      const parsed = normalizeTodos((event.data as { todos?: unknown } | undefined)?.todos)
      if (parsed !== undefined) latest = parsed
      continue
    }
    if (event.type !== 'tool/call') continue
    const data = event.data as { readonly name?: unknown; readonly arguments?: unknown } | undefined
    if (data?.name !== 'todo_write') continue
    const parsed = typeof data.arguments === 'string'
      ? parseTodos(data.arguments)
      : normalizeTodos((data.arguments as { todos?: unknown } | undefined)?.todos)
    if (parsed !== undefined) latest = parsed
  }
  if (todoCursor.size >= 64) todoCursor.clear()
  todoCursor.set(id, { seq, todos: latest })
  return latest
}

/**
 * 解析 `todo_write` 的调用参数为快照。
 * @param rawArguments - 模型产出的原始 JSON 串。
 * @returns 快照；格式不符时 `undefined`（坏输入不该打断工具调用）。
 */
function parseTodos(rawArguments: string): TodoSnapshot[] | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawArguments)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  return normalizeTodos((parsed as { todos?: unknown }).todos)
}

/**
 * 把任意清单形状规整成快照。
 * @param items - `{ content, status }` 条目数组（未知来源，需校验）。
 * @returns 快照；为空或格式不符时 `undefined`。
 */
function normalizeTodos(items: unknown): TodoSnapshot[] | undefined {
  if (!Array.isArray(items)) return undefined
  const out: TodoSnapshot[] = []
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    if (typeof record.content !== 'string' || typeof record.status !== 'string') continue
    out.push({ content: record.content, status: record.status })
  }
  return out.length === 0 ? undefined : out
}

/** 供测试用：把一条主线写进临时目录。 */
export function __writeActiveForTest(dir: string, journal: Journal): void {
  saveJournal(dir, journal)
}

/** 供测试用：读一条主线（多线时取第一条；测试夹具都是单线）。 */
export function __loadActiveForTest(dir: string): Journal | undefined {
  return loadAll(dir)[0]
}

/** 供测试用：读全部活跃主线。 */
export function __loadAllForTest(dir: string): Journal[] {
  return loadAll(dir)
}

/**
 * 供测试用：读全部活跃主线并收集「存在但解析失败」的文件（lh-16135a2c 的验收入口）。
 * @param dir - 账本根目录。
 * @param onFailure - 每个读不出的文件调用一次，带原因。
 * @returns 成功解析的活跃主线。
 */
export function __loadAllWithFailureForTest(
  dir: string,
  onFailure: (path: string, reason: string) => void,
): Journal[] {
  return loadAll(dir, onFailure)
}

/** 供测试用：跑一次旧格式迁移（返回说明，无迁移时 `undefined`）。 */
export { migrateLegacy as __migrateLegacyForTest }

/** 供测试用：当前阶段。 */
export { currentPhase }

/** 供测试用：从会话快照里取最近一次 todo 清单。 */
export { latestTodos as __latestTodosForTest }

/**
 * 入口的结构预览（`journal_open` 用）。
 *
 * 存在理由（2026-11-15 主人：「状态管理跟进度管理是重中之重，不然你压缩之后很容易陷入到
 * 重复造轮子的过程当中」）：光给一个路径，压缩之后我还得再走一趟才知道里面有什么；给结构，
 * 开线那一刻我就能看见这个工程分成哪几节、该读哪一节。**这才是「别重推」的实际抓手。**
 *
 * 三种形态：目录 ⇒ 前 20 项；`.md` ⇒ 一到三级标题（最多 30 条）；其他文件 ⇒ 前 20 行。
 * 读失败一律返回空串——**开线不该因为预览失败而失败**。
 * @param path - 入口路径（调用方已校验它存在）。
 * @returns 多行预览；读不出来时空串。
 */
function renderEntryPreview(path: string): string {
  try {
    const st = statSync(path)
    if (st.isDirectory()) {
      const names = readdirSync(path).slice(0, 20)
      if (names.length === 0) return ''
      return `入口是目录，前 ${String(names.length)} 项：\n  ${names.join('\n  ')}`
    }
    const text = readFileSync(path, 'utf8')
    const lines = text.split('\n')
    if (path.endsWith('.md')) {
      const heads = lines.filter(line => /^#{1,3}\s/.test(line)).slice(0, 30)
      if (heads.length > 0) {
        return `入口标题结构（共 ${String(heads.length)} 节）：\n  ${heads.join('\n  ')}`
      }
    }
    const head = lines.slice(0, 20)
    return `入口前 ${String(head.length)} 行：\n  ${head.join('\n  ')}`
  } catch {
    return ''
  }
}

/**
 * 已归档主线的摘要（`journal_open` 用）。
 *
 * 存在理由（2026-11-15 主人：「不然你压缩之后很容易陷入到重复造轮子的过程当中」）：
 * 前两道闸（entry 存在校验 + 入口结构预览）管的是「**这个工程里有什么**」；这一道管的是
 * 「**我以前在同一个工程上开过线、结论是什么**」——归档线不再进注入行，若不在这里露脸，
 * 下一条主线就会从零重推。活标本：归档 `tj-20261113-2137` 末段明写「离场层封线并写下四条
 * 重开条件」，而当天下午我恰好重推了离场层的「放大止盈」。
 *
 * 只取最近 3 条、每条末段 output 前 160 字：再多就成噪音，3 条足够让我判断「这次是不是
 * 又走在同一条路上」。
 * @param dir - 账本目录（`<DSH_HOME>/task-journal`）。
 * @returns 多行摘要；没有归档时返回空串。
 */
function renderArchiveDigest(dir: string): string {
  try {
    const archDir = join(dir, 'archive')
    if (!existsSync(archDir)) return ''
    const files = readdirSync(archDir).filter(name => name.endsWith('.json'))
    if (files.length === 0) return ''
    const rows: { title: string; closedAt: string; tail: string }[] = []
    for (const name of files) {
      try {
        const raw = JSON.parse(readFileSync(join(archDir, name), 'utf8')) as {
          title?: unknown
          closedAt?: unknown
          phases?: { output?: unknown }[]
        }
        const title = typeof raw.title === 'string' ? raw.title : '(无标题)'
        const closedAt = typeof raw.closedAt === 'string' ? raw.closedAt.slice(0, 10) : '?'
        const phases = Array.isArray(raw.phases) ? raw.phases : []
        const last = phases.length > 0 ? phases[phases.length - 1] : undefined
        const out = last !== undefined && typeof last.output === 'string' ? last.output : ''
        rows.push({ title, closedAt, tail: out.replace(/\s+/gu, ' ').slice(0, 160) })
      } catch {
        continue
      }
    }
    if (rows.length === 0) return ''
    rows.sort((a, b) => (a.closedAt < b.closedAt ? 1 : -1))
    const top = rows.slice(0, 3)
    const lines = top.map(r => `  · ${r.title}（收线 ${r.closedAt}）${r.tail === '' ? '' : `\n    ${r.tail}`}`)
    return `已归档主线（最近 ${String(top.length)} 条 / 共 ${String(rows.length)} 条）——**开这条线之前先看这里，别重推**：\n${lines.join('\n')}`
  } catch {
    return ''
  }
}
