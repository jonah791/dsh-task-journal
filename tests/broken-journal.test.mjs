/**
 * 账本解析失败的上报（2026-12-04，lh-16135a2c）。
 *
 * 事故：`parseJournal` 三个失败分支都 `return undefined`，与「文件不存在」在调用方
 * 看来完全一样 ⇒ 坏账本从注入面静默消失，永远没人知道（「没有证据」与「证据是空」
 * 在这里长得一模一样）。
 *
 * 验收：坏文件必须上报（带原因）；缺失文件必须保持静默——那只是「没有这条线」，
 * 不是故障，报了会把每步注入刷满。
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { __loadAllWithFailureForTest as loadAllWithFailure } from '../lib/index.js'

/** 建一个带 `active/` 的空账本根目录。 */
function fixtureDir() {
  const dir = mkdtempSync(join(tmpdir(), 'tj-broken-'))
  mkdirSync(join(dir, 'active'), { recursive: true })
  return dir
}

/** 读一次并收集失败上报。 */
function collectFailures(dir) {
  const failures = []
  const journals = loadAllWithFailure(dir, (path, reason) => failures.push({ path, reason }))
  return { journals, failures }
}

describe('坏账本必须上报（lh-16135a2c）', () => {
  it('JSON 损坏 ⇒ 上报一次，且不算一条线', () => {
    const dir = fixtureDir()
    try {
      writeFileSync(join(dir, 'active', 'bad.json'), '{ not valid json', 'utf8')
      const { journals, failures } = collectFailures(dir)
      assert.equal(journals.length, 0, '坏账本不得被当成一条线读出来')
      assert.equal(failures.length, 1, '坏账本必须上报一次')
      assert.match(failures[0].reason, /JSON 解析失败/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('文件不存在 ⇒ 保持静默（那是「没有这条线」，不是故障）', () => {
    const dir = fixtureDir()
    try {
      const { journals, failures } = collectFailures(dir)
      assert.equal(journals.length, 0)
      assert.equal(failures.length, 0, 'ENOENT 不上报——否则每条不存在的线都会刷屏')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('顶层不是对象 ⇒ 上报', () => {
    const dir = fixtureDir()
    try {
      writeFileSync(join(dir, 'active', 'scalar.json'), '"just a string"', 'utf8')
      const { failures } = collectFailures(dir)
      assert.equal(failures.length, 1)
      assert.match(failures[0].reason, /顶层不是对象/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('缺必需字段 ⇒ 上报', () => {
    const dir = fixtureDir()
    try {
      writeFileSync(join(dir, 'active', 'incomplete.json'), JSON.stringify({ id: 'tj-x' }), 'utf8')
      const { failures } = collectFailures(dir)
      assert.equal(failures.length, 1)
      assert.match(failures[0].reason, /缺必需字段/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('好账本 ⇒ 正常读出且不误报', () => {
    const dir = fixtureDir()
    try {
      const now = new Date().toISOString()
      writeFileSync(join(dir, 'active', 'tj-ok.json'), JSON.stringify({
        id: 'tj-ok',
        title: '好的一条',
        status: 'active',
        phases: [],
        facts: {},
        createdAt: now,
        updatedAt: now,
      }), 'utf8')
      const { journals, failures } = collectFailures(dir)
      assert.equal(journals.length, 1, '好账本必须读得出来')
      assert.equal(failures.length, 0, '好文件不得误报')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
