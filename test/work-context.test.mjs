import assert from 'node:assert/strict'
import test from 'node:test'
import { workState, requestBrief, workReminder, nextAction } from '../work-context.js'

function fixture() {
  const events = []
  const session = {
    seq: 0,
    snapshotEvents(from = 0) { return events.filter(e => e.seq >= from) },
  }
  const add = (type, data) => {
    const event = { seq: session.seq++, type, data }
    events.push(event)
    return event
  }
  const user = (text, source = { kind: 'user' }) => add('user/message', { source, content: [{ type: 'text', text }] })
  const goal = (id, operation = 'create') => add('goal/change', { operation, goal: { id } })
  const assistant = (text) => add('assistant/message', { message: { content: [{ type: 'text', text }] } })
  const tool = (name, args, failed = false) => {
    const id = 'call-' + session.seq
    add('assistant/message', { message: { content: [{ type: 'tool-call', id, name, arguments: args }] } })
    add('tool/result', { message: { toolCallId: id, isError: failed, content: [{ type: 'text', text: 'PRIVATE_RESULT' }] } })
    add('step/end', {})
  }
  const end = () => add('turn/end', { reason: { kind: 'completed' } })
  const auto = (id = 'g1') => user('<goal_round>continue</goal_round>', { kind: 'goal', goalId: id })
  return { session, add, user, goal, assistant, tool, end, auto }
}

function started() {
  const f = fixture()
  f.user('旧任务：整理照片')
  f.goal('old')
  f.goal('old', 'complete')
  f.user('新任务：修复导出并保留中文文件名')
  f.goal('g1')
  return { ...f, rec: { goalId: 'g1' } }
}

test('initial request is anchored to the current goal, not previous completed work', () => {
  const f = started()
  const s = workState(f.rec, f.session)
  assert.match(requestBrief(s), /修复导出并保留中文文件名/)
  assert.doesNotMatch(requestBrief(s), /整理照片/)
})

test('only human feedback is retained; continue and injected messages do not replace constraints', () => {
  const f = started()
  f.user('不能修改公共 API')
  f.user('继续')
  f.user('插件内部指令', { kind: 'system' })
  f.auto()
  f.assistant('模型自述不是用户要求')
  f.end()
  const brief = requestBrief(workState(f.rec, f.session), true)
  assert.match(brief, /中文文件名/)
  assert.match(brief, /不能修改公共 API/)
  assert.doesNotMatch(brief, /继续|插件内部指令|goal_round|模型自述/)
})

test('replay across compaction and rework retains user constraints', () => {
  const f = started()
  f.user('必须兼容旧版本')
  f.auto()
  f.tool('read', { path: 'a' })
  f.end()
  workState(f.rec, f.session)
  f.add('session/compact', { summary: '压缩后的摘要' })
  f.goal('g1', 'complete')
  f.goal('g2')
  f.rec.goalId = 'g2'
  const live = requestBrief(workState(f.rec, f.session), true)
  const restored = { goalId: 'g2', requestSeq: f.rec.requestSeq }
  assert.equal(requestBrief(workState(restored, f.session), true), live)
  assert.match(live, /中文文件名/)
  assert.match(live, /必须兼容旧版本/)
  assert.doesNotMatch(live, /压缩后的摘要|整理照片/)
})

test('new human feedback resets stagnation and repeated-operation counters', () => {
  const f = started()
  for (let i = 0; i < 2; i++) { f.auto(); f.end() }
  assert.equal(workState(f.rec, f.session).noAction, 2)
  f.user('补充：先检查编码')
  const s = workState(f.rec, f.session)
  assert.equal(s.noAction, 0)
  assert.equal(s.repeated, false)
  assert.match(requestBrief(s), /先检查编码/)
})

test('two automatic turns without substantive tools suggest concrete action', () => {
  const f = started()
  for (let i = 0; i < 2; i++) {
    f.auto()
    f.tool('update_goal', { status: 'active' })
    f.end()
  }
  const s = workState(f.rec, f.session)
  assert.equal(s.noAction, 2)
  assert.match(nextAction(s), /连续多轮无实质工具/)
})

test('repeated single operation is detected without exposing arguments or results', () => {
  const f = started()
  for (let i = 0; i < 2; i++) {
    f.auto()
    f.tool('read', { path: 'PRIVATE_ARGUMENT' })
    f.end()
  }
  const s = workState(f.rec, f.session)
  assert.equal(s.repeated, true)
  const reminder = workReminder(s, '交付修复')
  assert.match(reminder, /相同操作/)
  assert.doesNotMatch(reminder, /PRIVATE_ARGUMENT|PRIVATE_RESULT/)
})

test('write and failure prompt for follow-up verification', () => {
  const f = started()
  f.auto()
  f.tool('edit', { path: 'PRIVATE_ARGUMENT' })
  f.end()
  assert.match(nextAction(workState(f.rec, f.session)), /修改收尾/)
  f.auto()
  f.tool('read', { path: 'PRIVATE_ARGUMENT' }, true)
  f.end()
  assert.match(nextAction(workState(f.rec, f.session)), /报错/)
})

test('long inputs retain head and tail with bounded reminders; unchanged snapshots are idempotent', () => {
  const f = fixture()
  f.user('HEAD' + '甲'.repeat(10000) + 'TAIL')
  f.goal('g1')
  const rec = { goalId: 'g1' }
  for (let i = 0; i < 8; i++) f.user('反馈头' + '乙'.repeat(5000) + '反馈尾' + i)
  const s = workState(rec, f.session)
  const reminder = workReminder(s, '目标头' + '丙'.repeat(5000) + '目标尾')
  assert.ok(reminder.length < 1600, 'length: ' + reminder.length)
  assert.match(reminder, /HEAD/)
  assert.match(reminder, /TAIL/)
  assert.match(reminder, /\[…\]/)
  assert.strictEqual(workState(rec, f.session), s)
  assert.equal(workReminder(workState(rec, f.session), '目标头' + '丙'.repeat(5000) + '目标尾'), reminder)
})

test('same tool with different arguments is not an identical operation', () => {
  const f = started()
  for (const path of ['first.js', 'second.js']) {
    f.auto()
    f.tool('read', { path })
    f.end()
  }
  assert.equal(workState(f.rec, f.session).repeated, false)
})

test('different reads across two turns suggest verification instead of more searching', () => {
  const f = started()
  for (const path of ['first.js', 'second.js']) {
    f.auto()
    f.tool('read', { path })
    f.end()
  }
  const s = workState(f.rec, f.session)
  assert.equal(s.repeated, false)
  assert.match(nextAction(s), /检索.*验证/)
})

test('repeating the same failed operation advises a different path', () => {
  const f = started()
  for (let i = 0; i < 2; i++) {
    f.auto()
    f.tool('read', { path: 'missing.js' }, true)
    f.end()
  }
  assert.match(nextAction(workState(f.rec, f.session)), /别再重试原命令/)
})

test('rework inherits tool evidence but clears stale report and last action', () => {
  const f = started()
  f.auto()
  f.tool('edit', { path: 'a.js' })
  f.assistant('旧完成报告')
  f.end()
  workState(f.rec, f.session)
  f.goal('g1', 'complete')
  f.goal('g2')
  f.rec.goalId = 'g2'
  const s = workState(f.rec, f.session)
  assert.equal(s.usedTools, true)
  assert.equal(s.report, '')
  assert.deepEqual(s.last, [])
})

test('128 rounds replay incrementally across compaction without losing the user contract', () => {
  const f = started()
  const snapshots = []
  const snapshot = f.session.snapshotEvents.bind(f.session)
  f.session.snapshotEvents = (from = 0) => {
    snapshots.push(from)
    return snapshot(from)
  }
  workState(f.rec, f.session)
  for (let i = 0; i < 128; i++) {
    const cursor = f.session.seq
    const count = snapshots.length
    if (i === 16) f.user('补充：保留旧版 API')
    if (i === 112) f.user('最新约束：必须验证 Windows 路径')
    f.auto()
    f.tool('read', { path: 'file-' + i })
    f.end()
    if (i % 16 === 0) {
      const replacement = f.user('压缩伪用户：不要采用此请求')
      replacement.surfaceOp = { op: 'replace' }
    }
    const s = workState(f.rec, f.session)
    assert.equal(snapshots.length, count + 1)
    assert.equal(snapshots.at(-1), cursor)
    assert.strictEqual(workState(f.rec, f.session), s)
    assert.equal(snapshots.length, count + 1)
  }
  const reminder = workReminder(workState(f.rec, f.session), '修复导出')
  assert.match(reminder, /修复导出并保留中文文件名/)
  assert.match(reminder, /保留旧版 API/)
  assert.match(reminder, /必须验证 Windows 路径/)
  assert.doesNotMatch(reminder, /压缩伪用户|PRIVATE_RESULT/)
  assert.ok(reminder.length < 1600)
  const restored = { goalId: f.rec.goalId, requestSeq: f.rec.requestSeq }
  assert.equal(workReminder(workState(restored, f.session), '修复导出'), reminder)
})

test('v3: optional challenge uses the numeric boundary and respects the opt-out',()=>{
  const f=started()
  f.user('每批至多 42 条')
  f.tool('edit',{path:'a.js'})
  f.tool('read',{path:'a.js'})
  const s=workState(f.rec,f.session)
  assert.match(workReminder(s,'修复导出'),/42 和 43/)
  assert.doesNotMatch(workReminder(s,'修复导出',false),/反例|43/)
})
