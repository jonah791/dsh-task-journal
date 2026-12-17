/**
 * journal.ts 的聚焦测试：状态机、渲染、以及「压缩后能重建位置」这件事的可证伪判据。
 *
 * 判据：
 *  ① 开线即有第 1 阶段（状态机不许「无阶段」）
 *  ② 收段与开段是**一个动作**：收完立刻有下一段，且 n 递增
 *  ③ 已收线的账本不许再收段（防「两个进行中」这类无法回看的状态）
 *  ④ 进行中时注入行含「第 N 阶段」与「已完成 X/Y 段」——压缩后靠它定位
 *  ⑤ 已收线时注入行为空串（不注入）
 *  ⑥ decision / output / evidence 三格必须能持久化（回看时最贵的就是它们）
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  closeJournal,
  closePhase,
  currentPhase,
  isActive,
  openJournal,
  renderPhaseTable,
  renderStatusLine,
} from '../lib/journal.js'

const T0 = '2026-11-12T13:00:00.000Z'
const T1 = '2026-11-12T13:10:00.000Z'
const T2 = '2026-11-12T13:20:00.000Z'

describe('主线账本 · 状态机', () => {
  it('开线即有第 1 阶段，且处于进行中', () => {
    const journal = openJournal('tj-1', '技能面改造', '机制查死', T0, '落地域索引')
    assert.equal(journal.phases.length, 1)
    assert.equal(journal.phases[0].n, 1)
    assert.equal(journal.phases[0].name, '机制查死')
    assert.equal(isActive(journal), true)
    assert.equal(journal.next, '落地域索引')
  })

  it('收段即成对：上一段收尾，下一段开始，n 递增', () => {
    const open = openJournal('tj-1', '主线', '第一段', T0)
    const next = closePhase(open, {
      name: '第二段',
      output: '做完了 A',
      evidence: 'commit abc123',
      decision: '选了互斥而非遮蔽',
      next: '做 B',
    }, T1)

    assert.equal(next.phases.length, 2)
    assert.equal(next.phases[0].closedAt, T1)
    assert.equal(next.phases[0].output, '做完了 A')
    assert.equal(next.phases[0].evidence, 'commit abc123')
    assert.equal(next.phases[0].decision, '选了互斥而非遮蔽')
    assert.equal(next.phases[1].n, 2)
    assert.equal(next.phases[1].closedAt, undefined)
    assert.equal(next.next, '做 B')
    // 进行中的永远只有一个
    assert.equal(currentPhase(next)?.name, '第二段')
  })

  it('已收线的账本再收段 ⇒ 抛错（防无法回看的状态）', () => {
    const open = openJournal('tj-1', '主线', '第一段', T0)
    const closed = closeJournal(open, T1, '全部做完了')
    assert.equal(isActive(closed), false)
    assert.throws(() => closePhase(closed, { name: '第二段' }, T2), /is closed/)
  })

  // ─── todo 进度进注入行（2026-11-12 主人定调「todo list 是个关键机制，你要多用」）───
  //
  // 这两条是**成对的**，缺一条就测不出「有没有分辨力」：
  // 只测「有清单时报进度」⇒ 一个永远印 `todo 0/0` 的实现也过；
  // 只测「没清单时报未写」⇒ 一个永远印 `todo 未写` 的实现也过。
  it('★ 有 todo 时报进度（不是只印清单存在）', () => {
    const journal = openJournal('tj-1', '主线', '第一段', T0)
    const line = renderStatusLine(journal, [
      { content: '一', status: 'completed' },
      { content: '二', status: 'in_progress' },
    ])
    assert.match(line, /todo 1\/2/, '必须数出「完成了几条 / 共几条」，否则读者拿不到位置')
  })

  it('★ 没有 todo 时明说「未写」——沉默的缺席会被读成「不需要写」', () => {
    const journal = openJournal('tj-1', '主线', '第一段', T0)
    assert.match(renderStatusLine(journal, undefined), /todo 未写/)
    assert.match(renderStatusLine(journal, []), /todo 未写/, '空清单与没有清单同义，都要说没写')
  })

  it('收线后注入行变空串（不注入）', () => {
    const open = openJournal('tj-1', '主线', '第一段', T0)
    assert.notEqual(renderStatusLine(open), '')
    const closed = closeJournal(open, T1, '完成')
    assert.equal(renderStatusLine(closed), '')
  })
})

describe('主线账本 · 渲染（压缩后靠这一行定位）', () => {
  it('进行中：含阶段序号、阶段名、已完成进度、下一步', () => {
    const journal = closePhase(
      openJournal('tj-1', '技能面四层改造', '机制查死', T0, '落地'),
      { name: '存储', output: '11 域索引', next: '做加载' },
      T1,
    )
    const line = renderStatusLine(journal)
    assert.match(line, /技能面四层改造/)
    assert.match(line, /第 2 阶段（存储）/)
    assert.match(line, /已完成 1\/2 段/)
    assert.match(line, /下一步：做加载/)
  })

  it('阶段表逐段列出交付 / 证据 / 决策', () => {
    const journal = closePhase(
      openJournal('tj-1', '主线', '第一段', T0),
      { name: '第二段', output: '交付物', evidence: 'path:12', decision: '因为 X' },
      T1,
    )
    const table = renderPhaseTable(journal)
    assert.match(table, /✔ 1\. 第一段/)
    assert.match(table, /▸ 2\. 第二段（进行中）/)
    assert.match(table, /交付：交付物/)
    assert.match(table, /证据：path:12/)
    assert.match(table, /决策：因为 X/)
  })
})

describe('主线账本 · 入口（防「压缩后重复造轮子」）', () => {
  // 判据来源（主人 2026-11-15 17:15）：「状态管理跟进度管理是重中之重，不然你压缩之后很容易
  // 陷入到重复造轮子的过程当中」。这一格是把「该去哪查」也顶进注入行——只记「我在第几段」
  // 不够，压缩后还得知道**别重推什么**。

  it('entry 进注入行——压缩后第一眼能看见该去查哪里', () => {
    const journal = openJournal('tj-entry', '策略机制层', '先读地图', T0, '按地图推进', 'E:/alice/AGENTS.md')
    const line = renderStatusLine(journal)
    assert.match(line, /入口：E:\/alice\/AGENTS\.md/)
  })

  it('旧账本没有 entry ⇒ 整格不出现（不许渲染成「入口：undefined」）', () => {
    const journal = openJournal('tj-old', '旧主线', '开工', T0, '下一步')
    const line = renderStatusLine(journal)
    assert.doesNotMatch(line, /入口/)
    assert.doesNotMatch(line, /undefined/)
  })

  it('入口与「下一步」并列在同一条注入行里（少一个就少一条线索）', () => {
    const journal = openJournal('tj-both', '主线', '考察', T0, '读 X', 'E:/alice/AGENTS.md')
    const line = renderStatusLine(journal)
    assert.match(line, /入口：E:\/alice\/AGENTS\.md/)
    assert.match(line, /下一步：读 X/)
  })
})

describe('主线账本 × todo 快照', () => {
  it('收段时把 todo 快照存进该段', () => {
    const journal = closePhase(
      openJournal('tj-1', '主线', '第一段', T0),
      {
        name: '第二段',
        todos: [
          { content: '写纯函数', status: 'completed' },
          { content: '接线', status: 'in_progress' },
        ],
      },
      T1,
    )
    assert.equal(journal.phases[0].todos?.length, 2)
    assert.equal(journal.phases[0].todos?.[1].status, 'in_progress')
  })

  it('阶段表显示步骤进度——压缩后 todo 丢了，这里还能看出那一段做过几步', () => {
    const journal = closePhase(
      openJournal('tj-1', '主线', '第一段', T0),
      {
        name: '第二段',
        todos: [
          { content: 'a', status: 'completed' },
          { content: 'b', status: 'completed' },
          { content: 'c', status: 'pending' },
        ],
      },
      T1,
    )
    assert.match(renderPhaseTable(journal), /步骤：2\/3 完成/)
  })

  it('没有 todo 时不留这一格（不制造空记录）', () => {
    const journal = closePhase(openJournal('tj-1', '主线', '第一段', T0), { name: '第二段' }, T1)
    assert.equal(journal.phases[0].todos, undefined)
    assert.equal(renderPhaseTable(journal).includes('步骤：'), false)
  })
})

describe('主线账本 · 边界', () => {
  it('收线把 summary 落到最后一段的 output', () => {
    const open = openJournal('tj-1', '主线', '唯一一段', T0)
    const closed = closeJournal(open, T1, '整条线交付了什么')
    assert.equal(closed.closedAt, T1)
    assert.equal(closed.phases.at(-1)?.output, '整条线交付了什么')
  })

  it('多段连续收：n 严格递增，不重复', () => {    let journal = openJournal('tj-1', '主线', 'A', T0)
    journal = closePhase(journal, { name: 'B' }, T1)
    journal = closePhase(journal, { name: 'C' }, T2)
    assert.deepEqual(journal.phases.map(phase => phase.n), [1, 2, 3])
    assert.deepEqual(journal.phases.map(phase => phase.name), ['A', 'B', 'C'])
  })
})
