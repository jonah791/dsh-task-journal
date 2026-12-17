import assert from 'node:assert/strict'
import test from 'node:test'
import { __latestTodosForTest as latestTodos } from '../lib/index.js'

/** 造一个只实现 `latestTodos` 用到的两个成员（seq / eventAt）的会话。 */
function fakeSession(events) {
  return { id: 'sess-1', seq: events.length, eventAt: index => events[index] }
}

test('优先读 todo/write 事件：取最近一次整份清单', () => {
  const events = [
    { type: 'turn/start', data: {} },
    { type: 'todo/write', data: { todos: [{ content: '旧', status: 'pending' }] } },
    { type: 'assistant/message', data: {} },
    { type: 'todo/write', data: { todos: [
      { content: '甲', status: 'completed' },
      { content: '乙', status: 'in_progress' },
    ] } },
  ]
  const got = latestTodos(fakeSession(events))
  assert.equal(got.length, 2)
  assert.equal(got[0].content, '甲')
  assert.equal(got[1].status, 'in_progress')
})

test('没有 todo/write 时退回 todo_write 的调用参数（JSON 串）', () => {
  const events = [
    { type: 'tool/call', data: {
      name: 'todo_write',
      arguments: JSON.stringify({ todos: [{ content: '丙', status: 'pending' }] }),
    } },
  ]
  const got = latestTodos(fakeSession(events))
  assert.equal(got.length, 1)
  assert.equal(got[0].content, '丙')
})

test('调用参数已是对象（未序列化）也认', () => {
  const events = [
    { type: 'tool/call', data: { name: 'todo_write', arguments: { todos: [{ content: '丁', status: 'completed' }] } } },
  ]
  assert.equal(latestTodos(fakeSession(events))[0].content, '丁')
})

test('坏输入不打断：参数不是 JSON / 清单为空 → undefined', () => {
  assert.equal(latestTodos(fakeSession([{ type: 'tool/call', data: { name: 'todo_write', arguments: '{坏' } }])), undefined)
  assert.equal(latestTodos(fakeSession([{ type: 'todo/write', data: { todos: [] } }])), undefined)
})

test('没有会话 / 会话取不到事件 → undefined（不让注入面崩）', () => {
  assert.equal(latestTodos(undefined), undefined)
  assert.equal(latestTodos({ seq: 3, eventAt: () => { throw new Error('boom') } }), undefined)
})
