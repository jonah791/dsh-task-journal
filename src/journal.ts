/**
 * dsh-task-journal · 主线账本（纯函数层，可离线单测）
 *
 * ## 要治的是什么
 *
 * 记忆库是**碎片化事实**：一条条带时间戳的结论，检索得到「我查到过什么」，
 * 检索不到「这条主线走到第几段、为什么这么走、下一段是什么」。
 * 主线大任务需要的是**结构化查询**——按任务聚合、按阶段排序、能一眼看出当前位置。
 *
 * ## 为什么它必须独立于上下文（核心设计）
 *
 * 压缩块是**一次性写完就不可修订**的：写的时候漏了状态，压缩之后历史已被替换，
 * **没有任何办法补**。所以主线状态不能只活在块里——它要在压缩**之前**就落到
 * 独立载体（磁盘），压缩只影响上下文，不影响它。
 * 由此得到两条硬约束：
 *  - **阶段边界必须当场落盘**，不能攒到最后一次写块时回忆（回忆是丢状态的开始）
 *  - **压缩后的第一眼**必须能从一行注入里重建「我在哪一段、下一步做什么」，
 *    而不依赖块的完整性
 *
 * ## 与其它载体的分工
 *
 * | 载体 | 管什么 |
 * |---|---|
 * | 记忆库 | 碎片事实（一条一个结论，检索驱动） |
 * | `longhorizon` | 跨任务的未完成项（谁在等、下一步） |
 * | `taskboard` | 待办队列（pending / claimed / done） |
 * | **本账本** | **一条主线的阶段史**（任务内：走过哪几段、每段产出与判据） |
 * | `evolution_history` | 动作留痕（改了什么） |
 *
 * ## 为什么「收上一段」与「开下一段」是一个动作
 *
 * 阶段边界总是成对发生——上一段收尾的那一刻，就是下一段开始。拆成两个工具会
 * 制造「只收不开」的半状态（下一个阶段没有名字，注入行就空一格）；合成一个，
 * 状态机永远处于「有一个当前阶段」或「已收线」两种合法态之一。
 *
 * @module dsh-task-journal/journal
 */

/** 一个阶段。 */
export interface Phase {
  /** 阶段序号，从 1 开始。 */
  readonly n: number
  /** 阶段名（短，会出现在注入行里）。 */
  readonly name: string
  /** 开始时刻（ISO）。 */
  readonly openedAt: string
  /** 收尾时刻（ISO）；未收尾则缺省。 */
  readonly closedAt?: string
  /** 本段交付了什么（可核的产物描述）。 */
  readonly output?: string
  /** 证据指针（path:line / 提交号 / 工具读数）。 */
  readonly evidence?: string
  /** 本段做的关键决策与理由（压缩后最容易被忘、也最贵的一格）。 */
  readonly decision?: string
  /** 本段收尾时的 todo 快照（压缩后 todo 会丢，这里留一份）。 */
  readonly todos?: readonly TodoSnapshot[]
}

/**
 * todo 快照的一格。
 *
 * 来源是 `todo_write` 工具的调用参数——它本来就是「全量替换」语义，一次调用
 * 就是一份完整清单 ⇒ **不需要读 todo 的内部实现**，读会话里的 `tool/call` 即可。
 * 这也让两个机制保持松耦合：todo 换实现、换数据载体，这里都不用改。
 */
export interface TodoSnapshot {
  /** 待办内容。 */
  readonly content: string
  /** 状态（`completed` / `in_progress` / `pending`）。 */
  readonly status: string
}

/** 一条主线。 */
export interface Journal {
  /** 标识（`tj-<日期>-<序号>`）。 */
  readonly id: string
  /** 主线名（一句话）。 */
  readonly title: string
  /** 开线时刻（ISO）。 */
  readonly openedAt: string
  /** 收线时刻（ISO）；未收线则缺省。 */
  readonly closedAt?: string
  /** 下一步可执行动作（未收线时必填）。 */
  readonly next?: string
  /**
   * 这条活的**第一个查证入口**（工程文档 / 代码目录 / 规格文件的绝对路径）。
   *
   * 存在理由（2026-11-15 主人：「状态管理跟进度管理是重中之重，不然你压缩之后很容易陷入到
   * 重复造轮子的过程当中，无法实质性的推展任务」）：压缩丢的不是结论，是「我刚才试过什么」。
   * 结论只要有外部载体就还在，致命的是**压缩之后不知道往哪查** ⇒ 从零重推。
   * 当天的活标本：我在 v9 策略上花 6 小时重推三项已证伪的路，而 `STRATEGY_MAP.md` 就在
   * 工程仓里、记忆里也有「已收敛」——不是没资源，是没有「先去查」的触发。
   *
   * ⚠ **为什么是「入口」而不是「已封的路」**：后者要我**先搜过**才写得出来，而没搜过的人
   * 同样能编一个出来——填空题拦不住敷衍。入口是**路径**，`journal_open` 会校验它真实存在
   * （见 `index.ts`），**编不出来**。而且「写一个真实路径」这个动作本身就逼我先去那个目录
   * 看一眼，不能停在「我记得好像有」。
   */
  readonly entry?: string
  /** 阶段列表（按 n 升序，最后一格可能是进行中的）。 */
  readonly phases: readonly Phase[]
  /**
   * 结构化事实快照（State Snapshot）。
   *
   * 存在理由（2026-11-17 主人诊断：「压缩摘要是散文，T1→T2→T3 的更新关系在压缩时会被抹平」）：
   * 阶段史记的是**我走过哪几段**，事实记的是**现在什么是真的**。两件事，前者增补、后者替换。
   * 散文里「复权口径改成 ratio 了」和「复权口径是 diff」可以同时存在而无从分辨谁新——
   * 结构化之后，旧值带 `supersededBy` 沉底、新值带 `since` 浮上来，**更新关系不会被抹平**。
   *
   * 为什么挂在 Journal（跨阶段）而不是 Phase（阶段内）：**事实的变更时刻不等于阶段边界**。
   * 主人一句纠正、一次实测推翻，都可能不伴随阶段推进；硬塞进阶段会让「改了个口径」变成
   * 「开了新阶段」，污染阶段史。反过来，阶段收尾时事实已经是最新的，压缩块只需带指针。
   */
  readonly facts?: readonly Fact[]
  /**
   * 谁开的这条线（2026-12-03 加）。
   *
   * 存在理由（主人 2026-12-03 23:12：「你在另一个会话写记忆的时候没标注会话id」）：没有这一格时，
   * 多个会话写同一份账本**在数据上不可分辨**——读者无法知道某次改动来自哪个会话，也无法拒绝
   * 别的会话改我的线。缺省 = **无主**：旧账本迁移而来，任何会话首次写入即认领（认领是唯一
   * 允许的「写别人的线」，因为此时它还没有主人）。
   */
  readonly owner?: JournalOwner
  /** 未收线时的挂起态。缺省 = `active`。收线后本格无意义（`closedAt` 优先）。 */
  readonly status?: JournalStatus
  /** 最后写入时刻（ISO）。多线并存时用它挑「默认改哪一条」——不另设选择器。 */
  readonly updatedAt?: string
  /** 被非 owner 强制写入的审计事件（只追加、不覆盖）。强制是允许的，但必须留痕。 */
  readonly forcedBy?: readonly ForcedWrite[]
}

/** 主线的执行者。`session` 必填（会话 id 是唯一标识），`agent` 能取到就填。 */
export interface JournalOwner {
  /** 开线会话 id（`session-...`）。 */
  readonly session: string
  /** agent 名（如 `alice-v3`）；取不到则缺省。 */
  readonly agent?: string
}

/** 未收线时主线的状态。`paused` = 挂起（不该推进，但不该被切掉）。 */
export type JournalStatus = 'active' | 'paused'

/** 一次非 owner 强制写入。 */
export interface ForcedWrite {
  /** 发生时刻（ISO）。 */
  readonly at: string
  /** 发起写入的会话 id。 */
  readonly session: string
  /** 触发的工具名（`journal_phase` / `journal_fact` / `journal_close` / …）。 */
  readonly tool: string
  /** 调用方给的理由（可选）。 */
  readonly reason?: string
}

/** 一条事实的生命周期状态。 */
export type FactStatus = 'current' | 'superseded' | 'unresolved'

/**
 * 一条事实。
 *
 * 三种状态的来源**故意不对称**（判断型字段禁默认值，AGENTS.md §1.3）：
 *  - `current` —— **动作的结果**：我刚写入这个值，它就是当前值。不是我判断出来的，是结构性事实。
 *  - `superseded` —— **只能由机制产生**：同 key 二次写入时旧值自动沉底。**不许手填**，
 *    否则它会退化成「我不想要这条了」的删除捷径，而删除正是这套机制要防的（旧值要可回溯）。
 *  - `unresolved` —— **必须显式声明**：两条各自有据、我还没裁。这是判断，不给默认值。
 */
export interface Fact {
  /** 事实名（同一 key 只能有一个 `current`/`unresolved`，其余沉为 `superseded`）。 */
  readonly key: string
  /** 事实值。 */
  readonly value: string
  /** 生命周期状态。 */
  readonly status: FactStatus
  /** 它何时成立（ISO 时刻）——新值浮上来靠这一格，不靠数组顺序。 */
  readonly since: string
  /** 证据指针（path:line / 工具读数 / 主人原话所在 turn）。 */
  readonly source?: string
  /** 被替代时刻（ISO）；仅 `superseded` 有。 */
  readonly supersededAt?: string
  /** 替代它的那个值；仅 `superseded` 有。**只留一层，不建版本树**。 */
  readonly supersededBy?: string
}

/** 写入一条事实所需输入。 */
export interface FactInput {
  /** 事实名。 */
  readonly key: string
  /** 事实值。 */
  readonly value: string
  /** 证据指针。 */
  readonly source?: string
  /** 显式声明「与既有条目冲突且未裁」。省略 ⇒ 按 `current` 处理（动作结果，非判断）。 */
  readonly unresolved?: boolean
}

/** 写入一条事实的结果（调用方要能把三种结局说清楚）。 */
export interface FactOutcome {
  /** 写入后的账本。 */
  readonly journal: Journal
  /** `added` 新事实 / `refreshed` 同 key 同值 / `superseded` 同 key 异值（旧值已沉底）。 */
  readonly kind: 'added' | 'refreshed' | 'superseded'
  /** 被替代的旧值（仅 `superseded`）。 */
  readonly previous?: string
}

/**
 * 写入一条事实，同 key 旧值自动沉底。
 *
 * 为什么「沉底」而不是「删除」：旧值承载的是**为什么改成这样**——新值只有结论，旧值是对照。
 * 压缩时最容易丢的恰恰是这层对照（「以前用 diff，因为成本模型要 tick 尺度；后来改 ratio，
 * 因为……」，后半句一丢，下一个人会再试一遍 diff）。
 *
 * 为什么只留一层：记忆库不是事件溯源库。完整版本树会让注入与检索里旧值持续挤占位置，
 * 而真正需要多层回溯的场景（口径怎么演化的）属于文档与 git，不属于每步注入的状态行。
 * @param journal - 当前账本。
 * @param input - 事实输入。
 * @param at - 时刻（ISO）。
 * @returns 新账本与结局。
 */
export function upsertFact(journal: Journal, input: FactInput, at: string): FactOutcome {
  const facts = journal.facts ?? []
  const same = facts.filter(fact => fact.key === input.key)
  const live = same.find(fact => fact.status !== 'superseded')

  // 同 key 同值 ⇒ 刷新证据，不产生新条目（幂等：我可能反复确认同一件事）。
  if (live !== undefined && live.value === input.value) {
    const refreshed: Fact = {
      ...live,
      ...input.source === undefined ? {} : { source: input.source },
      ...input.unresolved === true ? { status: 'unresolved' as const } : {},
    }
    return {
      journal: { ...journal, facts: facts.map(fact => fact === live ? refreshed : fact), updatedAt: at },
      kind: 'refreshed',
    }
  }

  // 旧的非 superseded 条目沉底（含 unresolved —— 被新值裁掉了）。
  const demoted = live === undefined ? [] : [{
    ...live,
    status: 'superseded' as const,
    supersededAt: at,
    supersededBy: input.value,
  }]
  const created: Fact = {
    key: input.key,
    value: input.value,
    status: input.unresolved === true ? 'unresolved' : 'current',
    since: at,
    ...input.source === undefined ? {} : { source: input.source },
  }
  return {
    journal: { ...journal, facts: [...facts.map(fact => fact === live ? demoted[0]! : fact), created], updatedAt: at },
    kind: live === undefined ? 'added' : 'superseded',
    ...live === undefined ? {} : { previous: live.value },
  }
}

/**
 * 渲染事实表（给 `journal_status` / `journal_open`）。
 *
 * 沉底的旧值**仍然打印**，但用具名后缀标出「← 被 X 替代」——它们的价值就是对照。
 * 未决条目排在最前并加 ⚠：冲突不显形，等于没记。
 * @param journal - 账本。
 * @returns 多行文本；没有事实时返回空串。
 */
export function renderFactTable(journal: Journal): string {
  const facts = journal.facts ?? []
  if (facts.length === 0) return ''
  const order: Record<FactStatus, number> = { unresolved: 0, current: 1, superseded: 2 }
  const sorted = [...facts].sort((a, b) => order[a.status] - order[b.status])
  const lines = sorted.map((fact) => {
    const mark = fact.status === 'unresolved' ? '⚠ 未决' : fact.status === 'current' ? '·' : '↩ 已过时'
    const source = fact.source === undefined ? '' : `（${fact.source}）`
    const replaced = fact.supersededBy === undefined ? '' : ` ← 被「${fact.supersededBy}」替代 @${fact.supersededAt ?? '?'}`
    return `  ${mark} ${fact.key}：${fact.value}${source}${replaced}`
  })
  const live = facts.filter(fact => fact.status !== 'superseded').length
  const unresolved = facts.filter(fact => fact.status === 'unresolved').length
  const head = `## 事实快照（当前 ${String(live)} 条${unresolved === 0 ? '' : ` · ⚠ 未决 ${String(unresolved)} 条`} · 含已过时 ${String(facts.length - live)} 条对照）`
  return [head, ...lines].join('\n')
}

/** 收一段、开一段所需的输入。 */
export interface PhaseCloseInput {
  /** **新**阶段名（收掉当前段之后进入的段）。 */
  readonly name: string
  /** 刚收掉那段的交付。 */
  readonly output?: string
  /** 刚收掉那段的证据指针。 */
  readonly evidence?: string
  /** 刚收掉那段的决策与理由。 */
  readonly decision?: string
  /** 新的下一步。 */
  readonly next?: string
  /** 收尾时的 todo 快照；缺省 ⇒ 本段没有 todo 记录。 */
  readonly todos?: readonly TodoSnapshot[]
}

/**
 * 开一条主线：立刻带上第 1 阶段（空名阶段也算——状态机不许「无阶段」）。
 * @param id - 标识。
 * @param title - 主线名。
 * @param firstPhase - 第 1 阶段名。
 * @param at - 时刻（ISO）。
 * @param next - 下一步。
 * @returns 新账本。
 */
export function openJournal(
  id: string,
  title: string,
  firstPhase: string,
  at: string,
  next?: string,
  entry?: string,
  owner?: JournalOwner,
): Journal {
  return {
    id,
    title,
    openedAt: at,
    updatedAt: at,
    ...next === undefined ? {} : { next },
    ...entry === undefined ? {} : { entry },
    ...owner === undefined ? {} : { owner },
    phases: [{ n: 1, name: firstPhase, openedAt: at }],
  }
}

/**
 * 收掉当前（最后一个未收）阶段并开启下一阶段。
 *
 * 已收线、或当前阶段已收尾，都视为非法状态并抛错——账本宁可不写，
 * 也不许写出「两个进行中的阶段」这种无法回看的状态。
 * @param journal - 当前账本。
 * @param input - 收段参数。
 * @param at - 时刻（ISO）。
 * @returns 新账本。
 */
export function closePhase(journal: Journal, input: PhaseCloseInput, at: string): Journal {
  if (journal.closedAt !== undefined) {
    throw new Error(`journal "${journal.id}" is closed; reopen a new one instead`)
  }
  const current = currentPhase(journal)
  if (current === undefined) {
    throw new Error(`journal "${journal.id}" has no open phase`)
  }
  const closed: Phase = {
    ...current,
    closedAt: at,
    ...input.output === undefined ? {} : { output: input.output },
    ...input.evidence === undefined ? {} : { evidence: input.evidence },
    ...input.decision === undefined ? {} : { decision: input.decision },
    ...input.todos === undefined || input.todos.length === 0 ? {} : { todos: input.todos },
  }
  const next: Phase = { n: current.n + 1, name: input.name, openedAt: at }
  return {
    ...journal,
    ...input.next === undefined ? {} : { next: input.next },
    updatedAt: at,
    phases: [...journal.phases.slice(0, -1), closed, next],
  }
}

/**
 * 收线。
 * @param journal - 当前账本。
 * @param at - 时刻（ISO）。
 * @param summary - 收线说明（写进最后一阶段）。
 * @returns 新账本。
 */
export function closeJournal(journal: Journal, at: string, summary: string): Journal {
  if (journal.closedAt !== undefined) {
    throw new Error(`journal "${journal.id}" is already closed`)
  }
  const current = currentPhase(journal)
  const closed: Phase = current === undefined
    ? { n: 1, name: '（无阶段）', openedAt: at, closedAt: at, output: summary }
    : { ...current, closedAt: at, output: summary }
  return {
    ...journal,
    closedAt: at,
    updatedAt: at,
    phases: current === undefined ? [closed] : [...journal.phases.slice(0, -1), closed],
  }
}

/**
 * 取当前进行中的阶段（最后一个未收尾的）。
 * @param journal - 账本。
 * @returns 阶段，或 `undefined`（已收线 / 全部收完）。
 */
export function currentPhase(journal: Journal): Phase | undefined {
  const last = journal.phases.at(-1)
  if (last === undefined || last.closedAt !== undefined) return undefined
  return last
}

/**
 * 主线是否还在进行。
 * @param journal - 账本。
 * @returns 未收线为 `true`。
 */
export function isActive(journal: Journal): boolean {
  return journal.closedAt === undefined
}

/**
 * 主线是否挂起。
 *
 * 与 `isActive` 的分工：`isActive` 答「这条线收没收回」，`isPaused` 答「没收线，但此刻该不该推」。
 * 两件事都要有——挂起线未收线（所以 `isActive` 为真），但把它读成「进行中」会让注入行
 * 催促我推进一条我主动挂起的活。
 * @param journal - 账本。
 * @returns 未收线且 `status === 'paused'` 时为 `true`。
 */
export function isPaused(journal: Journal): boolean {
  return journal.closedAt === undefined && journal.status === 'paused'
}

/**
 * 主线此刻是否在推进（未收线、且未挂起）。
 * @param journal - 账本。
 * @returns 应当推进时为 `true`。
 */
export function isRunning(journal: Journal): boolean {
  return journal.closedAt === undefined && journal.status !== 'paused'
}

/**
 * 挂起一条主线：保留全部内容，只是把它从「正在推」移到「暂不推」。
 *
 * 存在理由（2026-12-03）：改造前只有「开着」和「收掉」两态，于是换主线时只能二选一——
 * 收掉会**按完成归档**（假的完成），开着会**抢注入行**（真的混乱）。下午那条生图线本该被
 * 挂起，实际被切掉了。
 * @param journal - 账本。
 * @param at - 时刻（ISO）。
 * @returns 新账本。
 */
export function pauseJournal(journal: Journal, at: string): Journal {
  if (journal.closedAt !== undefined) {
    throw new Error(`journal "${journal.id}" is closed; cannot pause`)
  }
  if (journal.status === 'paused') {
    throw new Error(`journal "${journal.id}" is already paused`)
  }
  return { ...journal, status: 'paused', updatedAt: at }
}

/**
 * 恢复一条挂起的主线。
 * @param journal - 账本。
 * @param at - 时刻（ISO）。
 * @returns 新账本。
 */
export function resumeJournal(journal: Journal, at: string): Journal {
  if (journal.closedAt !== undefined) {
    throw new Error(`journal "${journal.id}" is closed; open a new one instead`)
  }
  if (journal.status !== 'paused') {
    throw new Error(`journal "${journal.id}" is not paused`)
  }
  return { ...journal, status: 'active', updatedAt: at }
}

/**
 * 这条线是否归某个会话。
 *
 * 无主（`owner === undefined`）对**任何**会话都返回 `true`：旧账本迁移而来时没有 owner，
 * 此时「谁能写」只能放行，否则那些线永远动不了。首次写入时由调用方认领（写入 owner）。
 * @param journal - 账本。
 * @param session - 会话 id。
 * @returns 可写时为 `true`。
 */
export function isOwnedBy(journal: Journal, session: string): boolean {
  if (journal.owner === undefined) return true
  return journal.owner.session === session
}

/**
 * 渲染注入行——**压缩后第一眼看到的就是这一行**，所以要短且自带位置。
 *
 * 2026-11-12 主人定调「todo list 是个关键机制，你要多用」⇒ 加入 todo 进度。
 * 为什么放在这一行而不是另开一行：这一行**每步都在**（内容变了才重注），是唯一
 * 必然经过的位置；另开一行会让注入面多一条只在特定时刻出现的噪音。
 * 判据形态两种都要能表达：「有清单」报进度，「没有清单」**明确说没写**——
 * 后者才是提醒（沉默的缺席会被读成「不需要写」）。
 * @param journal - 账本。
 * @param todos - 当前 todo 快照；`undefined` = 没有清单（尚未调用 `todo_write`）。
 * @returns 一行；未在进行时返回空串（空串 ⇒ 不注入）。
 */
/**
 * 主线未开线时的注入行。
 *
 * 存在理由（2026-11-15 主人：「需要审计和回顾的内容必须放在手边」）：原来的行为是
 * 主线不存在 ⇒ **整行不注入**。于是从没开过线的会话，永远不知道有这个东西——沉默的
 * 缺席被读成「不需要写」。这与本文件 `renderStatusLine` 里 `todo` 那一格是同一个毛病
 * （见该函数 `todoPart` 的注释：后者才是提醒）。改成「没开线也明说」之后，每个会话
 * （含庄园 6 个女仆）每步都至少看见一次。
 * @returns 一行。
 */
export function renderNoJournalLine(): string {
  return '【主线】未开线（非平凡任务先 journal_open：标题 + 首阶段 + 下一步）'
}

export function renderStatusLine(
  journal: Journal,
  todos?: readonly TodoSnapshot[] | undefined,
  now?: number,
): string {
  if (!isActive(journal)) return ''
  const current = currentPhase(journal)
  const total = journal.phases.length
  const closed = journal.phases.filter(phase => phase.closedAt !== undefined).length
  const where = current === undefined ? '（无进行中阶段）' : `第 ${String(current.n)} 阶段（${current.name}）`
  // 入口进注入行：压缩后的第一眼要能看见「这条活该去查哪里」，而不是只看见「我在第几段」。
  // 旧账本没有这一格 ⇒ 空串（向后兼容，不显示「入口：undefined」）。
  const entryPart = journal.entry === undefined ? '' : ` · 入口：${journal.entry}`
  const next = journal.next === undefined ? '' : ` · 下一步：${journal.next}`
  const todoPart = todos === undefined || todos.length === 0
    ? ' · todo 未写（非平凡任务先列步骤）'
    : ` · todo ${String(todos.filter(todo => todo.status === 'completed').length)}/${String(todos.length)}`
  const stallPart = renderStall(current, now)
  // 事实计数进注入行（2026-11-17）：未决要显形，否则「两条各自有据」这种冲突只活在磁盘里，
  // 而注入行是我每步唯一必然经过的位置。已过时的**不报数**——它是沉底的对照，不是待办。
  const facts = journal.facts ?? []
  const liveFacts = facts.filter(fact => fact.status !== 'superseded').length
  const unresolvedFacts = facts.filter(fact => fact.status === 'unresolved').length
  const factPart = liveFacts === 0
    ? ''
    : ` · 事实 ${String(liveFacts)} 条${unresolvedFacts === 0 ? '' : ` · ⚠ 未决 ${String(unresolvedFacts)}`}`
  const pausedPart = isPaused(journal) ? ' · ⏸ 挂起（journal_resume 恢复）' : ''
  const line = `【主线】${journal.title} · ${where}${entryPart} · 已完成 ${String(closed)}/${String(total)} 段${next}${todoPart}${factPart}${stallPart}${pausedPart}`
  return line
}

/** 多线注入行的输入。 */
export interface MultiStatusInput {
  /** 本会话的线（含挂起的）；顺序无所谓，本函数自己排。 */
  readonly mine: readonly Journal[]
  /** 其他会话的线：**只出计数，不出标题**（各会话只看自己的，见 `docs/plans/journal-多主线并存-20261203.md`）。 */
  readonly others: readonly Journal[]
  /** 当前 todo 快照（只作用于被展开的那一条）。 */
  readonly todos?: readonly TodoSnapshot[] | undefined
  /** 当前时刻（毫秒），用于停滞档位。 */
  readonly now?: number
}

/** 取「最后写入时刻」毫秒；缺 `updatedAt` 的旧账本回落到开线时刻。 */
export function lastTouchMs(journal: Journal): number {
  const raw = journal.updatedAt ?? journal.openedAt
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : 0
}

/** 折叠行里的一条线：标题 + 状态，够我认出「还有哪几条」即可。 */
function briefTag(journal: Journal): string {
  const state = isPaused(journal) ? '挂起' : '活跃'
  return `${journal.title}【${state}】`
}

/**
 * 多线并存的注入行。
 *
 * 形状规则（2026-12-03 定）：**只展开一条**（正在推进的、最近动过的那条），其余本会话线折成
 * 一行计数，其他会话的线只留一个计数。理由——注入行每步都在，全展开会挤占上下文；而
 * 「还有几条、哪条该恢复」用一行就够，需要细节时调 `journal_status`。
 *
 * 展开对象的选择顺序：**running 中最近动过**的 > 全是挂起时取最近动过的。这样一条活跃线
 * 永远压过挂起线，不会出现「挂起的旧线抢了注入行」。
 * @param input - 见 {@link MultiStatusInput}。
 * @returns 一行；三种情形都有输出（未开线也说，沉默会被读成「不需要写」）。
 */
export function renderMultiStatusLine(input: MultiStatusInput): string {
  const mine = input.mine.filter(isActive)
  const others = input.others.filter(isActive)
  const othersPart = others.length === 0
    ? ''
    : ` · 其他会话 ${String(others.length)} 条线在跑（journal_status all=true 看）`
  if (mine.length === 0) {
    if (others.length === 0) return renderNoJournalLine()
    return `【主线】本会话未开线（非平凡任务先 journal_open：标题 + 首阶段 + 下一步）${othersPart}`
  }
  const running = mine.filter(isRunning)
  const pool = running.length > 0 ? running : mine
  const head = [...pool].sort((a, b) => lastTouchMs(b) - lastTouchMs(a))[0]!
  const rest = mine.filter(journal => journal !== head)
  const restPart = rest.length === 0
    ? ''
    : ` · 另 ${String(rest.length)} 条（${rest.map(briefTag).join(' / ')}）`
  return `${renderStatusLine(head, input.todos, input.now)}${restPart}${othersPart}`
}

/**
 * 一条主线的单行摘要（多线列表用）。
 * @param journal - 账本。
 * @returns 一行。
 */
export function renderJournalBrief(journal: Journal): string {
  const current = currentPhase(journal)
  const total = journal.phases.length
  const closed = journal.phases.filter(phase => phase.closedAt !== undefined).length
  const where = current === undefined ? '（无进行中阶段）' : `第 ${String(current.n)} 阶段（${current.name}）`
  const state = isPaused(journal) ? '挂起' : '活跃'
  const owner = journal.owner === undefined ? '无主' : journal.owner.session.slice(0, 18)
  const next = journal.next === undefined ? '' : ` · 下一步：${journal.next}`
  return `· [${state}] ${journal.title}（${journal.id}）· ${where} · 已完成 ${String(closed)}/${String(total)} 段 · 属主 ${owner}${next}`
}

/**
 * 停滞阈值（毫秒）。
 *
 * 为什么是**档位**而不是「距上次推进 14 小时」这类连续读数：这一行「内容变了才重注」，
 * 而 2026-11-12 主人明确否过「按小时重注入」——那是拿现实时间当自身状态的标尺。
 * 报具体小时数会让这行每小时变一次，正好踩回那个坑。档位把变化次数压到「一天最多
 * 两次」，同时保住「停滞会自己显形」这个回报。
 */
const STALL_WARN_MS = 6 * 60 * 60 * 1000
const STALL_ALERT_MS = 12 * 60 * 60 * 1000

/**
 * 当前阶段的停滞档位。
 *
 * 判据是「当前阶段开了多久还没收」，不是「距上次 `journal_phase` 多久」——后者在刚开段
 * 时也是 0，会把「这阶段开了 14 小时手上没记一笔」这种真停滞读成健康。
 * @param current - 当前阶段（没有进行中阶段时 `undefined`）。
 * @param now - 当前时刻（毫秒）；缺省不判（保持旧行为，供测试与非注入路径用）。
 * @returns 空串（未超阈值）/ ⚠ / ⚠⚠ 后缀。
 */
function renderStall(current: Phase | undefined, now: number | undefined): string {
  if (current === undefined || now === undefined) return ''
  const opened = Date.parse(current.openedAt)
  if (!Number.isFinite(opened)) return ''
  const elapsed = now - opened
  if (elapsed >= STALL_ALERT_MS) return ' · ⚠⚠ 主线停滞 12h+：推进前先说明为什么不动它'
  if (elapsed >= STALL_WARN_MS) return ' · ⚠ 主线停滞：当前阶段已开 6h 未收'
  return ''
}

/**
 * 渲染阶段表（给 `journal_status` 的返回）。
 * @param journal - 账本。
 * @returns 多行文本。
 */
export function renderPhaseTable(journal: Journal): string {
  const lines = [
    `# ${journal.title}（${journal.id}）`,
    `状态：${isActive(journal) ? (isPaused(journal) ? '挂起' : '进行中') : '已收线'} · 开线 ${journal.openedAt}`,
    ...journal.next === undefined ? [] : [`下一步：${journal.next}`],
    '',
    ...journal.phases.map((phase) => {
      const mark = phase.closedAt === undefined ? '▸' : '✔'
      const head = `${mark} ${String(phase.n)}. ${phase.name}${phase.closedAt === undefined ? '（进行中）' : ''}`
      const detail: string[] = []
      if (phase.output !== undefined) detail.push(`交付：${phase.output}`)
      if (phase.evidence !== undefined) detail.push(`证据：${phase.evidence}`)
      if (phase.decision !== undefined) detail.push(`决策：${phase.decision}`)
      if (phase.todos !== undefined && phase.todos.length > 0) {
        const done = phase.todos.filter(todo => todo.status === 'completed').length
        detail.push(`步骤：${String(done)}/${String(phase.todos.length)} 完成`)
      }
      return [head, ...detail.map(line => `   ${line}`)].join('\n')
    }),
  ]
  // 事实快照拼在同一张表里（2026-11-17）：四个工具（open / phase / status / close）都调本函数，
  // 改这一处 ⇒ 全部消费者自动带上，不必逐个补渲染（「单一真源」做法，见 persisted-field-extension
  // 判据 8）。反过来若在每个调用点各拼一次，就是四份渲染、四份漂移。
  const facts = renderFactTable(journal)
  if (facts !== '') lines.push('', ...facts.split('\n'))
  return lines.join('\n')
}
