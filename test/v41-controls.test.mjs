import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  newController, observation, recordAction, recordBlockerDenial,
  clearResolvedBlocker, pauseReason, denyTool, writeLockWarning, mustObserve,
} from '../controller.js'
import { evaluateDecision, taskRules } from '../governor.js'
import {
  resetDiscipline, beginDecision, observeResult, settleDecision, disciplineStatus, efficiencyHint,
} from '../discipline.js'
import { newUsage, recordUsage, markGateWaste, usageSummary } from '../usage.js'
import { loadCheckpoint, saveCheckpoint } from '../ledger.js'
import { workState, workReminder } from '../work-context.js'
import { factDebt, remember } from '../facts.js'
import { inputEpoch } from '../checks.js'

const CWD = resolve(process.cwd(), 'tmp-v41-ctrl')

function runStep(c, seq, name, args, text, { isError = false, rules } = {}) {
  const batch = ++c.step
  const call = { id: 'c' + seq, name, arguments: args, batch }
  const event = { seq, data: { message: { toolCallId: call.id, isError, content: [{ type: 'text', text }] } } }
  const obs = observation(call, event)
  recordAction(c, call, event, obs, [], true, rules ?? {})
  remember(c, call, event, obs, 0)
  return obs
}

test('v4.1: blockerStreaks ignores unrelated reads and pauses after 2 unchanged attempts', () => {
  const state = {
    requests: [{ seq: 0, text: '开发工具并运行测试', clauses: [{ id: 'U0.1', start: 0, end: 9, kind: 'request' }] }],
    control: newController(CWD),
  }
  const c = state.control
  runStep(c, 10, 'write', { file_path: CWD + '\\app.py', content: 'x=1' }, 'Created file')
  const dec1 = evaluateDecision(state)
  assert.equal(dec1.canComplete, false)
  assert.ok(dec1.primaryBlocker)

  const r1 = recordBlockerDenial(c, dec1.primaryBlocker, 20, 2)
  assert.deepEqual(r1, { count: 1, exhausted: false })
  assert.equal(pauseReason(c, 4), null)

  // Unrelated read of another file MUST NOT reset the blocker streak.
  runStep(c, 21, 'read', { file_path: CWD + '\\other.txt' }, '1: note\n(End of file - total 1 lines)')
  assert.equal(c.blockerStreaks[dec1.primaryBlocker.key].count, 1)

  const r2 = recordBlockerDenial(c, dec1.primaryBlocker, 22, 2)
  assert.deepEqual(r2, { count: 2, exhausted: true })
  assert.equal(pauseReason(c, 4), 'blocker-exhausted')

  // Reading the actual dirty file clears the resolved blocker.
  runStep(c, 23, 'read', { file_path: CWD + '/app.py' }, '1: x=1\n(End of file - total 1 lines)')
  clearResolvedBlocker(c, dec1.primaryBlocker.key)
  assert.equal(c.exhaustedBlocker, null)
  assert.equal(pauseReason(c, 4), null)
})

test('v4.1: unresolvable unknown-write blocker pauses with unresolvable-debt', () => {
  const state = {
    requests: [{ seq: 0, text: '检查状态', clauses: [{ id: 'U0.1', start: 0, end: 4, kind: 'request' }] }],
    control: newController(CWD),
  }
  const c = state.control
  runStep(c, 10, 'pwsh', { command: 'echo hi > $dynamicPath' }, 'ok')
  assert.equal(c.unknownWrite, true)
  const dec = evaluateDecision(state)
  assert.equal(dec.primaryBlocker?.resolvable, false)
  recordBlockerDenial(c, dec.primaryBlocker, 11, 2)
  recordBlockerDenial(c, dec.primaryBlocker, 12, 2)
  assert.equal(pauseReason(c, 4), 'unresolvable-debt')
})

test('v4.1: tiered write-lock warns at 2/locks at 3 for edits; allows 6 batches for fresh creates', () => {
  const baseState = () => ({
    requests: [{ seq: 0, text: '实现模块', clauses: [{ id: 'U0.1', start: 0, end: 4, kind: 'request' }] }],
    control: newController(CWD),
    last: [],
    noAction: 0,
    lookups: 0,
    allFailed: false,
    repeated: false,
    usedTools: false,
    report: '',
  })
  // Edits keep strict 3-batch lock (warning at 2).
  const sEdit = baseState()
  runStep(sEdit.control, 1, 'edit', { file_path: 'a.py', content: '1' }, 'ok')
  runStep(sEdit.control, 2, 'edit', { file_path: 'b.py', content: '2' }, 'ok')
  assert.equal(writeLockWarning(sEdit.control), true)
  assert.equal(mustObserve(sEdit.control), false)
  assert.match(workReminder(sEdit, '实现模块'), /写锁预警/)
  runStep(sEdit.control, 3, 'edit', { file_path: 'c.py', content: '3' }, 'ok')
  assert.equal(mustObserve(sEdit.control), true)
  assert.match(workReminder(sEdit, '实现模块'), /\[WRITE LOCKED\]/)

  // Fresh file creates allow up to 6 batches (warning at 5).
  const sNew = baseState()
  for (let i = 1; i <= 4; i++) runStep(sNew.control, i, 'write', { file_path: `new${i}.py`, content: '1' }, 'Created file')
  assert.equal(mustObserve(sNew.control), false)
  assert.equal(writeLockWarning(sNew.control), false)
  runStep(sNew.control, 5, 'write', { file_path: 'new5.py', content: '1' }, 'Created file')
  assert.equal(writeLockWarning(sNew.control), true)
  runStep(sNew.control, 6, 'write', { file_path: 'new6.py', content: '1' }, 'Created file')
  assert.equal(mustObserve(sNew.control), true)
})

test('v4.1: cached full-read guard blocks redundant unchanged re-reads, respects edits & refresh', () => {
  const c = newController(CWD)
  const rules = { refresh: false }
  runStep(c, 1, 'read', { file_path: 'README.md' }, '1: hello\n(End of file - total 1 lines)', { rules })
  const dup = denyTool(c, { name: 'read', arguments: { file_path: 'README.md' } }, null, rules)
  assert.match(dup ?? '', /\[continuous:cached-read\]/)

  // Partial range read is allowed.
  assert.equal(denyTool(c, { name: 'read', arguments: { file_path: 'README.md', offset: 1, limit: 1 } }, null, rules), undefined)
  // Refresh tasks are allowed to re-read.
  assert.equal(denyTool(c, { name: 'read', arguments: { file_path: 'README.md' } }, null, { refresh: true }), undefined)
  // After an edit, full read-back is allowed again.
  runStep(c, 2, 'write', { file_path: 'README.md', content: 'updated' }, 'Created file', { rules })
  assert.equal(denyTool(c, { name: 'read', arguments: { file_path: 'README.md' } }, null, rules), undefined)
})

test('v4.1: detects costly-overhead when reasoningTokens=0 on high-output lightweight probes', () => {
  const c = newController(CWD)
  resetDiscipline(c, 'active')
  const call = { id: 'p1', name: 'pwsh', type: 'tool-call', arguments: { command: 'where.exe python' } }
  beginDecision(c, {
    message: { content: [call] },
    usage: { inputTokens: 589, outputTokens: 28217, reasoningTokens: 0 },
  }, true)
  observeResult(c, call, { valid: true, text: 'C:\\Python314\\python.exe' }, 'C:\\Python314\\python.exe')
  settleDecision(c, { automatic: true, calls: new Map() }, {})
  assert.equal(disciplineStatus(c).reason, 'costly-overhead')
  assert.equal(disciplineStatus(c).pressure, 1)
  assert.match(efficiencyHint(c), /思考开销高/)
})

test('v4.1: usage tracks credits and gateWasteRatio additively without breaking base fields', () => {
  const u = newUsage()
  recordUsage(u, { seq: 1, type: 'assistant/message', data: { turn: 1, step: 1, usage: { inputTokens: 100, outputTokens: 50, workbuddyCredits: 3.0 } } })
  recordUsage(u, { seq: 2, type: 'assistant/message', data: { turn: 1, step: 2, usage: { inputTokens: 100, outputTokens: 20, workbuddyCredits: 1.0 } } })
  markGateWaste(u, { inputTokens: 100, outputTokens: 20, workbuddyCredits: 1.0 })
  const s = usageSummary(u)
  assert.equal(s.total, 270)
  assert.equal(s.credits, 4.0)
  assert.equal(s.byCategory.gateWaste.credits, 1.0)
  assert.equal(s.gateWasteRatio, 0.25)
})

test('v4.1: legacy v4.0 percentage-only obligations re-verify on restore; real conflicts stay active', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cont-v41-mig-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const events = []
  const session = { seq: 0, cwd: CWD, header: { cwd: CWD }, snapshotEvents: from => events.filter(e => e.seq >= from) }
  const add = (type, data) => events.push({ type, data, seq: session.seq++ })
  add('user/message', { content: '完成任务并运行测试', source: { kind: 'user' } })
  add('goal/change', { operation: 'create', goal: { id: 'g1' } })
  add('assistant/message', { message: { content: 'working' }, usage: { inputTokens: 10, outputTokens: 5 } })
  add('step/end', {})

  const rec = { goalId: 'g1', startedAt: 100 }
  const state = workState(rec, session)
  state.control.obligations = [
    { path: 'readme.md', seq: 1, claim: { kind: 'suite', percent: 25, full: false } },
    { path: 'delivery.md', seq: 2, claim: { kind: 'suite', runner: 'pytest', count: 99, full: true } },
  ]
  const saved = {}
  await saveCheckpoint(dir, rec, saved, 'sess-mig')

  const restored = { startedAt: 100, goalId: 'g1', requestSeq: 0 }
  await loadCheckpoint(dir, restored, saved, 'sess-mig')
  const obs = restored.checkpoint.control.obligations
  assert.equal(obs[0].needsReverify, true, 'suspicious legacy bare % must be marked needsReverify')
  assert.equal(obs[1].needsReverify, undefined, 'genuine pytest 99 conflict must stay enforced')
  assert.match(factDebt(restored.checkpoint.control), /delivery\.md/)
})

test('v4.1: bench40-style full task clears completion gates cleanly after all fixes', () => {
  const c = newController(CWD)
  const rules = taskRules({ requests: [{ seq: 0, text: '开发账本并运行全部测试。', clauses: [{ id: 'U0.1', start: 0, end: 11, kind: 'request' }] }] })
  runStep(c, 41, 'pwsh', { command: 'where.exe python 2>$null; where.exe py 2>$null' }, 'C:\\Python314\\python.exe\n', { rules })
  const ledgerWin = CWD + '\\ledger.py'
  runStep(c, 54, 'write', { file_path: ledgerWin, content: 'v1' }, 'Created file', { rules })
  runStep(c, 59, 'apply_patch', { input: '*** Begin Patch\n*** Update File: ' + ledgerWin + '\n@@\n-v1\n+v2\n*** End Patch' }, 'Success. Updated the following files:\nM ' + ledgerWin, { rules })
  runStep(c, 96, 'read', { file_path: CWD + '/ledger.py' }, '1: v2\n(End of file - total 1 lines)', { rules })
  const fullWrap = "$log = & python -B -m unittest discover -v 2>&1 | Out-String -Width 240; $code = $LASTEXITCODE; [IO.File]::WriteAllText((Join-Path (Get-Location) 'evidence\\test_run.log'), $log, [Text.UTF8Encoding]::new($false)); Write-Output $log; Write-Output \"EXIT=$code\""
  runStep(c, 484, 'pwsh', { command: fullWrap }, 'test_ok ... ok\n\nRan 48 tests in 12.0s\n\nOK\n\nEXIT=0\n', { rules })
  runStep(c, 485, 'read', { file_path: CWD + '/evidence/test_run.log' }, '1: ok\n(End of file - total 1 lines)', { rules })
  const state = { requests: [{ seq: 0, text: '开发账本并运行全部测试。', clauses: [{ id: 'U0.1', start: 0, end: 11, kind: 'request' }] }], control: c }
  assert.equal(c.unknownWrite, false)
  assert.equal(c.completeSuiteEpoch, inputEpoch(c))
  assert.equal(c.testGeneration, inputEpoch(c))
  assert.equal(evaluateDecision(state).canComplete, true)
})
