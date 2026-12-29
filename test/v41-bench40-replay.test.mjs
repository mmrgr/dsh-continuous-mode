import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { newController, observation, recordAction, completionDebt, denyTool, patchOutcome } from '../controller.js'
import { shellMutation, isWrite } from '../mutations.js'
import { invocation, extractWrappedTest, suiteOutcome } from '../checks.js'
import { extractClaims, factDebt, evaluateFactClaim } from '../facts.js'

const TASK_DIR = resolve(process.cwd(), 'tmp-bench40-replay')
const LEDGER_WIN = TASK_DIR + '\\ledger.py'
const LEDGER_SLASH = LEDGER_WIN.replaceAll('\\', '/')

function step(c, seq, name, args, text, { isError = false, batch } = {}) {
  const b = batch ?? (c.step + 1)
  c.step = b
  const call = { id: 't' + seq, name, arguments: args, batch: b }
  const event = { seq, data: { message: { toolCallId: call.id, isError, content: [{ type: 'text', text }] } } }
  const obs = observation(call, event)
  recordAction(c, call, event, obs, [], true, {})
  return { call, event, obs }
}

test('bench40 fixture 1 (E37/E41): pwsh 2>$null probe is read-only; mixed & dynamic writes still caught', () => {
  const probeCmd = "$ErrorActionPreference='Continue'; where.exe bash 2>$null; where.exe wsl 2>$null; where.exe docker 2>$null; where.exe python 2>$null; where.exe py 2>$null"
  assert.equal(shellMutation('pwsh', { command: probeCmd }), null)
  assert.equal(isWrite('pwsh', { command: probeCmd }), false)

  const c = newController(TASK_DIR)
  const { obs } = step(c, 41, 'pwsh', { command: probeCmd }, 'C:\\Python314\\python.exe\n')
  assert.equal(obs.kind, 'shell')
  assert.equal(c.unknownWrite, false)
  assert.equal(c.dirty.size, 0)

  // Counter-examples: mixed null discard + real write, and unresolved variable target.
  const mixed = shellMutation('pwsh', { command: 'where.exe python 2>$null > out.txt' })
  assert.deepEqual(mixed, { paths: ['out.txt'], removed: [], unknown: false })

  const dynamic = shellMutation('pwsh', { command: 'echo hi > $outFile' })
  assert.equal(dynamic?.unknown, true)

  const quotedNull = shellMutation('pwsh', { command: "echo hi > '$null'" })
  assert.ok(quotedNull, 'quoted literal target must not be silently exempted')
})

test('bench40 fixture 2 (E52/E54/E59): backslash write and apply_patch share one canonical identity', () => {
  const c = newController(TASK_DIR)
  step(c, 54, 'write', { file_path: LEDGER_WIN, content: 'a' }, 'Created file')
  const patchText = '*** Begin Patch\n*** Update File: ' + LEDGER_WIN + '\n@@\n-a\n+b\n*** End Patch'
  const patchOut = 'Success. Updated the following files:\nM ' + LEDGER_WIN
  assert.equal(patchOutcome(patchText, patchOut).known, true)
  step(c, 59, 'apply_patch', { input: patchText }, patchOut)

  assert.equal(c.artifacts.size, 1)
  assert.equal(c.changedAt.size, 1)
  assert.equal([...c.changedAt.values()][0], 59)

  // Read back using forward slashes clears the single dirty entry cleanly.
  step(c, 96, 'read', { file_path: LEDGER_SLASH }, '1: b\n(End of file - total 1 lines)')
  assert.equal(c.dirty.size, 0)
  assert.equal(completionDebt(c), '')

  // Counter-example: same basename in different subdirectories must NOT merge.
  const c2 = newController(TASK_DIR)
  step(c2, 10, 'write', { file_path: TASK_DIR + '\\a\\ledger.py', content: '1' }, 'Created file')
  step(c2, 11, 'write', { file_path: TASK_DIR + '\\b\\ledger.py', content: '2' }, 'Created file')
  assert.equal(c2.artifacts.size, 2)
  assert.equal(c2.dirty.size, 2)
})

test('bench40 fixture 3 (E325/409/480/484 & E461): pwsh wrapped unittest vs scoped vs spoofed logs', () => {
  const scopedWrap = "$log = & python -B -m unittest discover -s tests -v 2>&1 | Out-String -Width 240; $code = $LASTEXITCODE; [IO.File]::WriteAllText((Join-Path (Get-Location) 'evidence\\test_run.log'), $log, [Text.UTF8Encoding]::new($false)); Write-Output $log; Write-Output \"EXIT=$code\""
  const wrapped = extractWrappedTest(scopedWrap)
  assert.ok(wrapped)
  assert.equal(wrapped.runner, 'python -m unittest')
  assert.equal(wrapped.args, 'discover -s tests -v')
  assert.equal(wrapped.test, true)

  const okOut = 'test_a (test_x.T.test_a) ... ok\n\n----------------------------------------------------------------------\nRan 48 tests in 15.201s\n\nOK\n\nEXIT=0\n'
  assert.equal(suiteOutcome(scopedWrap, okOut), 'result')

  const c = newController(TASK_DIR)
  step(c, 484, 'pwsh', { command: scopedWrap }, okOut)
  // Scoped -s tests must NOT claim workspace-wide completeSuiteEpoch!
  assert.equal(c.completeSuiteEpoch, -1)
  assert.equal(c.testGeneration, 0)

  // Wrapper log write is tracked separately from test execution.
  assert.equal(c.dirty.has('evidence/test_run.log'), true)

  // Counter-example: non-zero EXIT=1 must fail even if text ends in OK.
  const failOut = 'Ran 48 tests in 15.201s\n\nOK\n\nEXIT=1\n'
  const cFail = newController(TASK_DIR)
  const failStep = step(cFail, 500, 'pwsh', { command: scopedWrap }, failOut)
  assert.equal(failStep.obs.failed, true)
  assert.equal(cFail.testGeneration, -1)

  // Counter-example: reading an old log (E461) or echo OK must NEVER count as test run.
  const logRead = "Get-Content evidence\\test_run.log -Tail 4"
  assert.equal(invocation(logRead), null)
  assert.equal(extractWrappedTest(logRead), null)
  assert.equal(extractWrappedTest('Write-Output "Ran 48 tests in 1s\nOK\nEXIT=0"'), null)
  assert.equal(extractWrappedTest('python -B -m unittest discover -s tests -v 2>&1 | Out-String; Write-Output "Ran 0 tests in 0s\nOK"'), null)
  assert.equal(suiteOutcome('python -B -m unittest discover -s tests -v', 'Ran 0 tests in 0.001s\n\nOK'), 'empty')
  assert.equal(suiteOutcome('python -B -m unittest discover -s tests -v', '... skipped\nRan 48 tests in 1s\n\nOK (skipped=1)'), 'probe')

  // Unfiltered python -B -m unittest discover -v gets completeSuiteEpoch.
  const fullCmd = 'python -B -m unittest discover -v'
  const cFull = newController(TASK_DIR)
  step(cFull, 600, 'pwsh', { command: fullCmd }, 'test_a ... ok\n\nRan 48 tests in 12.1s\n\nOK\n')
  assert.equal(cFull.completeSuiteEpoch, 0)
})

test('bench40 fixture 4 (E428/470/573): data/memory % ignored while real pass/conflict claims enforced', () => {
  const doc = [
    '默认生成 120,000 物理行混合数据：约 75% 有效唯一、15% 有效重复、8% 坏行、2% 空行。',
    '本次单机单次实测中，sqlite 后端峰值 RSS 比 memory 低约 8.52 MiB（约 25%）。',
    '结论（仅本次实测）：sqlite 峰值 RSS 低约 8.52 MiB（约 25%），用时约为 memory 的 1.59 倍。',
  ].join('\n')
  assert.deepEqual(extractClaims(doc), [])

  const passDoc = [
    '全部 48 项测试、端到端和实验均通过。',
    '48 项 unittest 全部通过。',
    '测试结果：48/48 全绿。',
  ].join('\n')
  const claims = extractClaims(passDoc)
  assert.ok(claims.length >= 3, 'expected at least 3 suite claims, got ' + JSON.stringify(claims))
  assert.ok(claims.every(x => x.kind === 'suite' && x.count === 48))

  const c = newController(TASK_DIR)
  c.facts = { revision: 0, files: [], suites: [{ runner: 'python -m unittest', seq: 484, generation: 0, full: true, passed: true, count: 48, total: 48 }] }
  assert.equal(factDebt(c, claims), '')

  // Counter-example: 47/48 claimed as all passing MUST contradict.
  const badClaims = extractClaims('测试结果：47/48 全部通过。')
  assert.equal(badClaims.length, 1)
  assert.equal(evaluateFactClaim(c, badClaims[0]).status, 'contradicted')
  assert.ok(factDebt(c, badClaims))

  // Counter-example: explicit pass rate 100% when 42/45 MUST contradict.
  const c2 = newController(TASK_DIR)
  c2.facts = { revision: 0, files: [], suites: [{ runner: 'pytest', seq: 10, generation: 0, full: true, passed: true, count: 42, total: 45 }] }
  const badRate = extractClaims('测试结果：通过率100%。')
  assert.equal(badRate.length, 1)
  assert.equal(evaluateFactClaim(c2, badRate[0]).status, 'contradicted')
})

test('bench40 fixture 5 (E509-E757 & E766/768): unrelated reads never clear completion blocker streaks', () => {
  // This baseline test verifies the controller tracks blocker denials cleanly once implemented in Step 3.
  const c = newController(TASK_DIR)
  step(c, 54, 'write', { file_path: LEDGER_WIN, content: 'x' }, 'Created file')
  const deny = denyTool(c, { name: 'update_goal', arguments: { action: 'complete' } })
  assert.match(deny ?? '', /\[continuous:verify\]/)
})
