/**
 * 事实快照（facts）的聚焦测试。
 *
 * 存在理由（2026-11-17 主人诊断）：压缩摘要是散文，T1→T2→T3 的更新关系在压缩时会被抹平。
 * 事实段要治的就是这个——旧值沉底但可回溯，新值带 since 浮上来。
 *
 * 判据（照着数，别凭记忆）：
 *  ① 零拷贝：未写入事实的账本，facts 保持 undefined，阶段行为逐项不变（旧账本零回归）
 *  ② 端到端存活：写入 → 序列化往返 → 读回，字段与状态一个不少（走真 JSON，不用内存 mock）
 *  ③ 尸体样本：存量无 facts 的旧格式账本，渲染不出「事实」字样
 *  ④ 替代关系只留一层：同 key 三次写入 ⇒ 恰好 1 个 current + 2 个 superseded（不建版本树）
 *  ⑤ 旧值可回溯：沉底条目仍带 value 与 supersededBy（对照是它的全部价值）
 *  ⑥ 未决必须显形：unresolved 进注入行；已过时**不计入**计数（它是沉底的对照，不是待办）
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  closePhase,
  openJournal,
  renderFactTable,
  renderPhaseTable,
  renderStatusLine,
  upsertFact,
} from '../lib/journal.js'

const T0 = '2026-11-17T05:00:00.000Z'
const T1 = '2026-11-17T05:10:00.000Z'
const T2 = '2026-11-17T05:20:00.000Z'
const T3 = '2026-11-17T05:30:00.000Z'

/** 造一条开着的账本。 */
const base = () => openJournal('tj-f', '复权口径', '诊断', T0, '改 ratio')

describe('事实快照 · 写入与替代', () => {
  it('① 零拷贝：不写事实时 facts 不出现，阶段行为不变', () => {
    const open = base()
    assert.equal(open.facts, undefined)
    const next = closePhase(open, { name: '第二段', output: 'A' }, T1)
    assert.equal(next.facts, undefined)
    // 阶段史一字不动
    assert.equal(next.phases.length, 2)
    assert.equal(next.phases[0].output, 'A')
    // 渲染不出事实段
    assert.doesNotMatch(renderPhaseTable(next), /事实快照/)
    assert.doesNotMatch(renderStatusLine(next), /事实/)
  })

  it('新增：kind=added，值为 current，带 since 与来源', () => {
    const out = upsertFact(base(), { key: '复权口径', value: 'diff', source: 'turn_260' }, T1)
    assert.equal(out.kind, 'added')
    assert.equal(out.previous, undefined)
    const fact = out.journal.facts.at(-1)
    assert.equal(fact.key, '复权口径')
    assert.equal(fact.value, 'diff')
    assert.equal(fact.status, 'current')
    assert.equal(fact.since, T1)
    assert.equal(fact.source, 'turn_260')
  })

  it('同 key 同值：kind=refreshed，不新增条目（幂等）', () => {
    const first = upsertFact(base(), { key: 'k', value: 'v1' }, T1)
    const again = upsertFact(first.journal, { key: 'k', value: 'v1', source: 'turn_9' }, T2)
    assert.equal(again.kind, 'refreshed')
    assert.equal(again.journal.facts.length, 1)
    assert.equal(again.journal.facts[0].source, 'turn_9')
  })

  it('④ 同 key 异值：旧值沉底，且只留一层（三次写入 = 1 current + 2 superseded）', () => {
    let journal = base()
    journal = upsertFact(journal, { key: 'k', value: 'v1' }, T1).journal
    journal = upsertFact(journal, { key: 'k', value: 'v2' }, T2).journal
    const last = upsertFact(journal, { key: 'k', value: 'v3' }, T3)
    assert.equal(last.kind, 'superseded')
    assert.equal(last.previous, 'v2')

    const facts = last.journal.facts
    assert.equal(facts.length, 3, '旧值不删，保留作对照')
    assert.equal(facts.filter(f => f.status === 'current').length, 1)
    assert.equal(facts.filter(f => f.status === 'superseded').length, 2)
    // 当前值永远是最后写的那个
    assert.equal(facts.filter(f => f.status === 'current')[0].value, 'v3')
  })

  it('⑤ 旧值可回溯：沉底条目带 value / supersededBy / supersededAt', () => {
    const a = upsertFact(base(), { key: 'k', value: 'v1' }, T1)
    const b = upsertFact(a.journal, { key: 'k', value: 'v2' }, T2)
    const dead = b.journal.facts.find(f => f.status === 'superseded')
    assert.equal(dead.value, 'v1')
    assert.equal(dead.supersededBy, 'v2')
    assert.equal(dead.supersededAt, T2)
    // 沉底条目仍在渲染里（对照的价值就在这）
    assert.match(renderFactTable(b.journal), /已过时.*k：v1.*被「v2」替代/)
  })

  it('不同 key 互不影响', () => {
    let journal = upsertFact(base(), { key: 'a', value: '1' }, T1).journal
    journal = upsertFact(journal, { key: 'b', value: '2' }, T2).journal
    assert.equal(journal.facts.length, 2)
    assert.equal(journal.facts.filter(f => f.status === 'current').length, 2)
  })

  it('unresolved 必须显式声明，且同样被新值裁掉', () => {
    const a = upsertFact(base(), { key: 'k', value: 'v1', unresolved: true }, T1)
    assert.equal(a.journal.facts[0].status, 'unresolved')
    // 不显式给 unresolved 就是 current —— 判断型字段不给默认值，而 current 是动作结果
    const b = upsertFact(a.journal, { key: 'k', value: 'v2' }, T2)
    assert.equal(b.journal.facts.filter(f => f.status === 'current').length, 1)
    assert.equal(b.journal.facts.filter(f => f.status === 'unresolved').length, 0)
  })
})

describe('事实快照 · 序列化与渲染', () => {
  it('② 端到端存活：写入 → JSON 往返 → 字段一个不少', () => {
    let journal = upsertFact(base(), { key: '复权口径', value: 'diff', source: 'turn_260' }, T1).journal
    journal = upsertFact(journal, { key: '复权口径', value: '1min_main_ratio', source: 'commit 682ed0c' }, T2).journal
    const revived = JSON.parse(JSON.stringify(journal))
    assert.deepEqual(revived.facts, journal.facts)
    const live = revived.facts.find(f => f.status === 'current')
    assert.equal(live.value, '1min_main_ratio')
    assert.equal(live.since, T2)
    const dead = revived.facts.find(f => f.status === 'superseded')
    assert.equal(dead.value, 'diff')
    assert.equal(dead.supersededBy, '1min_main_ratio')
  })

  it('③ 尸体样本：无 facts 的旧格式账本渲染不出「事实」', () => {
    const legacy = {
      id: 'tj-old',
      title: '旧账本',
      openedAt: T0,
      next: '继续',
      phases: [{ n: 1, name: '第一段', openedAt: T0 }],
    }
    assert.equal(renderFactTable(legacy), '')
    assert.doesNotMatch(renderPhaseTable(legacy), /事实/)
    // 注入行也不许多出一个空段
    assert.doesNotMatch(renderStatusLine(legacy), /事实/)
  })

  it('⑥ 未决进注入行；已过时不计入', () => {
    let journal = upsertFact(base(), { key: 'a', value: '1', unresolved: true }, T1).journal
    journal = upsertFact(journal, { key: 'b', value: '2' }, T2).journal
    journal = upsertFact(journal, { key: 'b', value: '3' }, T3).journal
    const line = renderStatusLine(journal)
    // a 未决 + b 当前 = 2 条活事实；b 的旧值「2」沉底不计
    assert.match(line, /事实 2 条/)
    assert.match(line, /⚠ 未决 1/)
  })

  it('事实表：未决排最前并加 ⚠', () => {
    let journal = upsertFact(base(), { key: 'z', value: '定论' }, T1).journal
    journal = upsertFact(journal, { key: 'a', value: '待裁', unresolved: true }, T2).journal
    const table = renderFactTable(journal)
    const lines = table.split('\n')
    assert.match(lines[0], /当前 2 条.*未决 1 条/)
    assert.match(lines[1], /⚠ 未决 a：待裁/, '未决必须排第一行——冲突不显形等于没记')
  })
})
