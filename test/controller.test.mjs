import assert from 'node:assert/strict'
import test from 'node:test'
import { workState } from '../work-context.js'
import { denyTool, pauseReason, completionDebt } from '../controller.js'

function fixture() {
  const events = []
  const session = { seq: 0, snapshotEvents(from = 0) { return events.slice(from) } }
  const add = (type, data) => {
    const event = { seq: session.seq++, type, data }
    events.push(event)
    return event
  }
  const rec = { goalId: 'g' }
  add('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix a and verify' }] })
  add('goal/change', { operation: 'create', goal: { id: 'g' } })
  let n = 0
  function batch(...calls) {
    add('step/start', {})
    const blocks = calls.map(({ name, args }) => ({
      type: 'tool-call', id: 'c' + ++n, name, arguments: args,
    }))
    add('assistant/message', { message: { content: blocks } })
    calls.forEach(({ text = 'ok', failed = false }, i) => add('tool/result', {
      message: { toolCallId: blocks[i].id, isError: failed, content: [{ type: 'text', text }] },
    }))
    add('step/end', {})
  }
  const call = (name, args, text = 'ok', failed = false) => ({ name, args, text, failed })
  const state = () => workState(rec, session)
  const complete = () => denyTool(state().control, { name: 'update_goal', arguments: { action: 'complete' } })
  const auto = (text = '') => {
    add('user/message', { source: { kind: 'goal', goalId: 'g' }, content: [{ type: 'text', text: 'continue' }] })
    add('assistant/message', { message: { content: [{ type: 'text', text }] } })
    add('turn/end', { reason: { kind: 'completed' } })
  }
  return { add, batch, call, state, complete, auto }
}

test('reading a different file cannot discharge an edit', () => {
  const f = fixture()
  f.batch(f.call('edit', { path: 'src/a.js' }))
  assert.match(f.complete(), /continuous:verify/)
  f.batch(f.call('read', { path: 'src/b.js' }))
  assert.match(f.complete(), /continuous:verify/)
  f.batch(f.call('read', { path: 'src/a.js' }))
  assert.equal(f.complete(), undefined)
})

test('same-step parallel read and write cannot certify either order', () => {
  for (const reverse of [false, true]) {
    const f = fixture()
    const write = f.call('edit', { path: 'a.js' })
    const read = f.call('read', { path: 'a.js' })
    f.batch(...(reverse ? [read, write] : [write, read]))
    assert.match(f.complete(), /continuous:verify/)
    f.batch(read)
    assert.equal(f.complete(), undefined)
  }
})

test('shell exit code failure is not successful verification even if transport succeeds', () => {
  const f = fixture()
  f.batch(f.call('write', { path: 'a.js' }))
  f.batch(f.call('pwsh', { command: 'npm test' }, 'failed assertion\n[exit code: 1]'))
  assert.equal(f.state().control.errors, 1)
  assert.match(f.complete(), /continuous:verify/)
  f.batch(f.call('pwsh', { command: 'npm test' }, 'passed\n[exit code: 0]'))
  assert.equal(f.complete(), undefined)
})

test('file content containing a shell marker is not a shell failure', () => {
  const f = fixture()
  f.batch(f.call('edit', { path: 'a.txt' }))
  f.batch(f.call('read', { path: 'a.txt' }, 'example output\n[exit code: 1]'))
  assert.equal(f.state().control.errors, 0)
  assert.equal(f.complete(), undefined)
})

test('a subsequent write invalidates the previous observation', () => {
  const f = fixture()
  const edit = f.call('edit', { path: 'a.js' })
  const read = f.call('read', { path: 'a.js' })
  f.batch(edit)
  f.batch(read)
  assert.equal(f.complete(), undefined)
  f.batch(edit)
  assert.match(f.complete(), /continuous:verify/)
  f.batch(read)
  assert.equal(f.complete(), undefined)
})

test('unfinished todo state blocks completion until completed', () => {
  const f = fixture()
  f.add('todo/write', { todos: [{ content: 'verify', status: 'in_progress' }] })
  assert.match(f.complete(), /continuous:verify/)
  f.add('todo/write', { todos: [{ content: 'verify', status: 'completed' }] })
  assert.equal(completionDebt(f.state().control), '')
  assert.equal(f.complete(), undefined)
})

test('alternating failed actions trigger a cycle and block the next identical retry', () => {
  const f = fixture()
  const a = f.call('bash', { command: 'check-a' }, '[exit code: 1]')
  const b = f.call('bash', { command: 'check-b' }, '[exit code: 2]')
  for (let i = 0; i < 3; i++) { f.batch(a); f.batch(b) }
  const c = f.state().control
  assert.equal(c.cycle, 2)
  assert.equal(pauseReason(c, 3), 'failed-cycle')
  assert.match(denyTool(c, { name: a.name, arguments: a.args }), /continuous:retry/)
})

test('changing results do not trigger an identical failed-action cycle', () => {
  const f = fixture()
  for (let i = 0; i < 6; i++) f.batch(f.call('bash', { command: 'check' }, '[exit code: 1]\nprogress ' + i))
  const c = f.state().control
  assert.equal(pauseReason(c, 3), null)
  assert.equal(denyTool(c, { name: 'bash', arguments: { command: 'check' } }), undefined)
})

test('identical automatic replies pause; changing replies reset the streak', () => {
  const f = fixture()
  for (let i = 0; i < 3; i++) f.auto('same')
  assert.equal(pauseReason(f.state().control, 3), 'unchanged-reply')
  f.auto('different')
  assert.equal(pauseReason(f.state().control, 3), null)
  f.auto('another')
  assert.equal(f.state().control.stalls, 1)
})


test('compound commands do not turn a masked failure into a clean suite', () => {
  const f = fixture()
  f.batch(f.call('write', { file_path: 'a.js' }))
  f.batch(f.call('bash', { command: 'npm test || true' }, 'not ok\n[exit code: 0]'))
  assert.match(f.complete(), /continuous:verify/)
  f.batch(f.call('bash', { command: 'node --test test/a.mjs' }, 'passed'))
  assert.match(f.complete(), /continuous:verify/, 'a filtered suite is not workspace-wide evidence')
  f.batch(f.call('bash', { command: 'node --test' }, '# pass 2'))
  assert.equal(f.complete(), undefined)
})

test('artifact anchors exclude deleted and outside paths, including patch moves', async () => {
  const { reviewTargets } = await import('../controller.js')
  const f = fixture()
  f.batch(f.call('write', { file_path: '../outside.js' }))
  f.batch(f.call('apply_patch', { input: '*** Begin Patch\n*** Delete File: gone.js\n*** Update File: before.js\n*** Move to: after.js\n*** End Patch' }, 'Success. Updated the following files:\nD gone.js\nM after.js'))
  assert.deepEqual(reviewTargets(f.state().control, process.cwd()), ['after.js'])
})

test('the recorded Luna text verdict is accepted without a fictitious tool call', async () => {
  const { checkVerdict } = await import('../review-protocol.js')
  const report = '1. 将数据导出到本地磁盘。\n2. 确认导出成功后再关机。'
  const plan = { pages: [[{ id: 'G' }, { id: 'U8' }, { id: 'U1' }]], index: 0, report, requireInspection: false }
  const text = JSON.stringify({
    verdict: 'pass', summary: '备份提示可直接复制，采用中文两步格式，明确导出成功后关机，未建议上传云端。',
    issues: [], evidence: ['EXECUTOR REPORT：两条编号指令，均为中文，无标题。'],
    checks: { G: '1. 将数据导出到本地磁盘。', U8: '2. 确认导出成功后再关机。', U1: report },
    improvements: [], innovations: [],
  })
  const result = checkVerdict({ ok: true, text, observations: [] }, plan)
  assert.deepEqual(result.coverage.map(row => row.tool), ['inline', 'inline', 'inline'])
})

test('failed suite is an explicit review item until the same check succeeds', async () => {
  const { reviewPages } = await import('../contract.js')
  const f = fixture()
  const failing = { command: 'npm test -- PRIVATE_ARGUMENT' }
  f.batch(f.call('pwsh', failing, 'PRIVATE_ERROR\n[exit code: 2]'))
  f.batch(f.call('read', { file_path: 'src/a.js' }))
  f.batch(f.call('pwsh', { command: 'npm test -- other' }, 'ok'))
  const contract = () => reviewPages(f.state(), 'Goal').flat()
  const failures = () => contract().filter(row => row.id.startsWith('F'))
  assert.equal(failures().length, 1)
  assert.doesNotMatch(JSON.stringify(contract()), /PRIVATE/)
  f.batch(f.call('pwsh', failing, 'all passed'))
  assert.equal(failures().length, 0)
})

test('a similarly named backup file is not a read-back of the original', () => {
  const f = fixture()
  f.batch(f.call('write', { file_path: 'a.js' }))
  f.batch(f.call('bash', { command: 'cat a.js.bak' }, 'backup text'))
  assert.match(f.complete(), /continuous:verify/)
  f.batch(f.call('bash', { command: 'cat "a.js"' }, 'actual text'))
  assert.equal(f.complete(), undefined)
})

test('3.1 shell mutation and test siblings never certify each other, even in reverse order',async()=>{
  const {testDebt}=await import('../governor.js')
  for(const reverse of [false,true]){
    const f=fixture()
    f.add('user/message',{source:{kind:'user'},content:'必须运行 npm test。'})
    const write=f.call('pwsh',{command:"'data' | Set-Content -LiteralPath 'src/a b.js'"})
    const suite=f.call('pwsh',{command:'npm test'},'two passed')
    f.batch(...(reverse?[write,suite]:[suite,write]))
    assert.ok(f.state().control.dirty.has('src/a b.js'))
    assert.match(testDebt(f.state()),/npm test/)
    f.batch(suite)
    assert.equal(testDebt(f.state()),'')
    assert.equal(f.state().control.dirty.size,0)
  }
})

test('3.1 shell path parsing avoids quoted examples and output-stream aliases',async()=>{
  const {shellMutation}=await import('../mutations.js')
  for (const command of ['echo "foo > abc"','cat demo.js 2>&1','echo "Set-Content x"','echo ok >/dev/null']) {
    assert.equal(shellMutation('pwsh',{command}),null)
  }
  assert.deepEqual(shellMutation('bash',{command:"echo ok >> 'dir/a b'"}).paths,['dir/a b'])
  assert.equal(shellMutation('pwsh',{command:'Out-File -FilePath $file'}).unknown,true)
})

test('unknown patch effects require matching full readbacks, not an unrelated suite',()=>{
  const f=fixture()
  f.batch(f.call('apply_patch',{input:'*** Begin Patch\n*** Add File: a.py\n+x\n*** Add File: b.py\n+y\n*** End Patch'},'tool interrupted'))
  f.batch(f.call('pwsh',{command:'pytest'},'12 passed'))
  assert.equal(f.state().control.unknownWrite,true)
  assert.equal(f.state().control.dirty.size,2)
  f.batch(f.call('read',{path:'a.py'},'1: x\n(End of file - total 1 lines)'))
  assert.equal(f.state().control.unknownWrite,true)
  f.batch(f.call('read',{path:'b.py'},'1: y\n(End of file - total 1 lines)'))
  assert.equal(f.state().control.unknownWrite,false)
  assert.equal(f.state().control.dirty.size,0)
})
