/**
 * 多主线并存（2026-12-03）的聚焦测试。
 *
 * 改造的根因是三条症状同时出现（主人原话：「生图线跟你没关系」/「或许该设计出多主线并存的机制」/
 * 「你在另一个会话写记忆的时候没标注会话id」），所以判据也按这三条症状立：
 *
 *  ① 归属三态：无主的线谁都能写（旧账本迁移的唯一出路）· 自己的线自己写 · 别人的线要 force
 *  ② 挂起/恢复：状态机合法，非法转移**抛错**而不是静默吞掉
 *  ③ 注入行只展开一条：多条时展开 running 中最近动过的那条，其余折成计数
 *  ④ 其他会话的线**只出计数、不出标题**（防糊：看得见有几条在跑，但各会话只看自己的）
 *  ⑤ 全挂起时也展开一条——否则注入行会空掉，等于「没有线」
 *  ⑥ 摘要带属主，跨会话可辨
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  closeJournal,
  isOwnedBy,
  isPaused,
  isRunning,
  lastTouchMs,
  openJournal,
  pauseJournal,
  renderJournalBrief,
  renderMultiStatusLine,
  resumeJournal,
} from '../lib/journal.js'

const T0 = '2026-12-03T15:00:00.000Z'
const T1 = '2026-12-03T15:10:00.000Z'
const T2 = '2026-12-03T15:20:00.000Z'

const A = { session: 'session-aaa' }
const B = { session: 'session-bbb' }

/** 造一条带属主的主线。 */
function line(id, title, at, owner, extra = {}) {
  return { ...openJournal(id, title, '开工', at, '下一步', undefined, owner), ...extra }
}

describe('多主线 · 归属三态', () => {
  it('无主的线（旧账本迁移而来）任何会话都能写——否则那些线永远动不了', () => {
    const legacy = openJournal('tj-1', '旧线', '开工', T0)
    assert.equal(legacy.owner, undefined)
    assert.equal(isOwnedBy(legacy, A.session), true)
    assert.equal(isOwnedBy(legacy, B.session), true)
  })

  it('自己的线可写；别人的线不可写', () => {
    const mine = line('tj-2', '我的线', T0, A)
    assert.equal(mine.owner.session, A.session)
    assert.equal(isOwnedBy(mine, A.session), true)
    assert.equal(isOwnedBy(mine, B.session), false)
  })
})

describe('多主线 · 挂起与恢复', () => {
  it('挂起后不是 running，但内容一条不少，updatedAt 前进', () => {
    const open = line('tj-3', '要挂起的线', T0, A)
    const paused = pauseJournal(open, T1)
    assert.equal(isPaused(paused), true)
    assert.equal(isRunning(paused), false)
    assert.equal(paused.phases.length, open.phases.length)
    assert.equal(paused.title, open.title)
    assert.equal(paused.updatedAt, T1)
  })

  it('恢复后重新 running', () => {
    const paused = pauseJournal(line('tj-4', '线', T0, A), T1)
    const resumed = resumeJournal(paused, T2)
    assert.equal(isPaused(resumed), false)
    assert.equal(isRunning(resumed), true)
    assert.equal(resumed.updatedAt, T2)
  })

  it('重复挂起 / 恢复未挂起的线 ⇒ 抛错（不许静默吞）', () => {
    const paused = pauseJournal(line('tj-5', '线', T0, A), T1)
    assert.throws(() => pauseJournal(paused, T2), /already paused/u)
    const running = line('tj-6', '线', T0, A)
    assert.throws(() => resumeJournal(running, T2), /not paused/u)
  })

  it('已收线的线不能挂起 / 恢复', () => {
    const closed = closeJournal(line('tj-7', '线', T0, A), T1, '做完了')
    assert.throws(() => pauseJournal(closed, T2), /closed/u)
    assert.throws(() => resumeJournal(closed, T2), /closed/u)
  })
})

describe('多主线 · 注入行只展开一条', () => {
  it('多条时展开最近动过的那条，其余折成计数', () => {
    const older = line('tj-a', '量化线', T0, A)
    const newer = line('tj-b', '生图线', T1, A, { updatedAt: T2 })
    const out = renderMultiStatusLine({ mine: [older, newer], others: [], now: Date.parse(T2) })
    assert.match(out, /【主线】生图线/u)
    assert.match(out, /另 1 条/u)
    assert.match(out, /量化线【活跃】/u)
    assert.doesNotMatch(out, /【主线】量化线/u)
  })

  it('running 压过挂起：挂起线即便更新也不抢注入行', () => {
    const running = line('tj-c', '在推的线', T0, A, { updatedAt: T0 })
    const paused = pauseJournal(line('tj-d', '挂起的线', T1, A), T2)
    const out = renderMultiStatusLine({ mine: [running, paused], others: [] })
    assert.match(out, /【主线】在推的线/u)
    assert.match(out, /挂起的线【挂起】/u)
  })

  it('全挂起时也展开一条——注入行不许空掉（空掉等于没有线）', () => {
    const first = pauseJournal(line('tj-e', '挂起甲', T0, A), T1)
    const second = pauseJournal(line('tj-f', '挂起乙', T1, A), T2)
    const out = renderMultiStatusLine({ mine: [first, second], others: [] })
    assert.notEqual(out, '')
    assert.match(out, /挂起（journal_resume 恢复）/u)
  })

  it('其他会话的线只出计数、不出标题', () => {
    const mine = line('tj-g', '我的线', T0, A)
    const other = line('tj-h', '别人的秘密线', T1, B)
    const out = renderMultiStatusLine({ mine: [mine], others: [other] })
    assert.match(out, /其他会话 1 条线在跑/u)
    assert.doesNotMatch(out, /别人的秘密线/u)
  })

  it('一条线都没有 ⇒ 明说未开线（沉默的缺席会被读成「不需要写」）', () => {
    const out = renderMultiStatusLine({ mine: [], others: [] })
    assert.match(out, /未开线/u)
  })

  it('只有别人的线 ⇒ 说本会话未开线，同时报别人的条数', () => {
    const out = renderMultiStatusLine({ mine: [], others: [line('tj-i', '别人的线', T0, B)] })
    assert.match(out, /本会话未开线/u)
    assert.match(out, /其他会话 1 条线在跑/u)
    assert.doesNotMatch(out, /别人的线/u)
  })
})

describe('多主线 · 摘要与时间', () => {
  it('摘要带属主，跨会话可辨（主人 2026-12-03 的抱怨正落在这一格）', () => {
    const brief = renderJournalBrief(line('tj-j', '线', T0, A))
    assert.match(brief, /session-aaa/u)
    assert.match(brief, /活跃/u)
  })

  it('无主的线在摘要里明说「无主」，不许留空让人猜', () => {
    assert.match(renderJournalBrief(openJournal('tj-k', '旧线', '开工', T0)), /无主/u)
  })

  it('lastTouchMs 缺 updatedAt 时回落到开线时刻（旧账本没有这一格）', () => {
    const { updatedAt, ...withoutUpdated } = openJournal('tj-l', '旧线', '开工', T0)
    assert.equal(updatedAt, T0)
    assert.equal(lastTouchMs(withoutUpdated), Date.parse(T0))
  })
})
