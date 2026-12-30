import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, unlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { checkArtifacts } from '../artifacts.js'
import { newController, observation, recordAction, denyTool, isWorkspaceScratchPath } from '../controller.js'
import { evaluateDecision } from '../governor.js'
import { ContinuousModeService } from '../index.js'

test('v4.4: checkArtifacts clears dirty & artifacts when a previously written file is deleted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-v44-art-'))
  try {
    const file = join(dir, '_dump.py')
    writeFileSync(file, 'print(1)\n', 'utf8')
    const c = newController(dir)
    c.changedAt.set('_dump.py', 10)
    c.artifacts.add('_dump.py')
    c.dirty.set('_dump.py', { step: 1, seq: 10, automatic: true, writeKind: 'edit' })
    c.uncheckedWrites = 3
    const state = { control: c, requests: [] }

    // First check records real file stamp.
    checkArtifacts(state, true)
    assert.equal(c.dirty.has('_dump.py'), true)
    assert.notEqual(c.versions.get('_dump.py')?.stamp, 'missing')

    // Now delete the file and re-check: must auto-clear instead of re-dirtying.
    unlinkSync(file)
    checkArtifacts(state, false, true)
    assert.equal(c.dirty.has('_dump.py'), false)
    assert.equal(c.artifacts.has('_dump.py'), false)
    assert.equal(c.uncheckedWrites, 0)
    assert.equal(c.versions.get('_dump.py')?.stamp, 'missing')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v4.4: delete_file, Remove-Item and ENOENT read clear dirty entries cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-v44-del-'))
  try {
    const c = newController(dir)
    c.dirty.set('_a.py', { step: 1, seq: 10, automatic: true, writeKind: 'edit' })
    c.dirty.set('_b.txt', { step: 1, seq: 11, automatic: true, writeKind: 'edit' })
    c.dirty.set('_c.py', { step: 1, seq: 12, automatic: true, writeKind: 'edit' })
    c.uncheckedWrites = 3

    // 1) delete_file
    const delCall = { name: 'delete_file', id: 'd1', batch: 2, arguments: { file_path: join(dir, '_a.py') } }
    const delEv = { seq: 20, type: 'tool/result', data: { message: { toolCallId: 'd1', content: 'deleted' } } }
    recordAction(c, delCall, delEv, observation(delCall, delEv), [], true, { checks: [] })
    assert.equal(c.dirty.has('_a.py'), false)

    // 2) pwsh Remove-Item
    const rmCall = { name: 'pwsh', id: 'd2', batch: 3, arguments: { command: 'Remove-Item -Path _b.txt -Force' } }
    const rmEv = { seq: 21, type: 'tool/result', data: { message: { toolCallId: 'd2', content: 'ok' } } }
    recordAction(c, rmCall, rmEv, observation(rmCall, rmEv), [], true, { checks: [] })
    assert.equal(c.dirty.has('_b.txt'), false)

    // 3) read returning ENOENT / not found
    const rdCall = { name: 'read', id: 'd3', batch: 4, arguments: { file_path: join(dir, '_c.py') } }
    const rdEv = { seq: 22, type: 'tool/result', data: { message: { toolCallId: 'd3', isError: true, content: 'Error: cannot read "_c.py": not found' } } }
    recordAction(c, rdCall, rdEv, observation(rdCall, rdEv), [], true, { checks: [] })
    assert.equal(c.dirty.has('_c.py'), false)
    assert.equal(c.uncheckedWrites, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v4.4: workspace scratch scripts clear on partial read or execution; real files stay strict', () => {
  assert.equal(isWorkspaceScratchPath('_dump_docx.py'), true)
  assert.equal(isWorkspaceScratchPath('_work/helper.txt'), true)
  assert.equal(isWorkspaceScratchPath('report.md'), false)
  assert.equal(isWorkspaceScratchPath('src/app.js'), false)

  const dir = mkdtempSync(join(tmpdir(), 'dsh-v44-scr-'))
  try {
    const c = newController(dir)
    c.dirty.set('_dump_docx.py', { step: 1, seq: 10, automatic: true, writeKind: 'edit' })
    c.dirty.set('_run.py', { step: 1, seq: 11, automatic: true, writeKind: 'edit' })
    c.dirty.set('app.js', { step: 1, seq: 12, automatic: true, writeKind: 'edit' })
    c.uncheckedWrites = 3

    // Partial read on _dump_docx.py clears it.
    const r1 = { name: 'read', id: 'r1', batch: 2, arguments: { file_path: join(dir, '_dump_docx.py'), limit: 30 } }
    const e1 = { seq: 20, type: 'tool/result', data: { message: { toolCallId: 'r1', isError: false, content: '<path>_dump_docx.py</path>\n<type>file</type>\n<content>\n1: a\n2: b\n(Showing lines 1-30 of 80. Use offset=31 to continue.)\n</content>' } } }
    recordAction(c, r1, e1, observation(r1, e1), [], true, { checks: [] })
    assert.equal(c.dirty.has('_dump_docx.py'), false)

    // Executing _run.py cleanly via pwsh clears it.
    const r2 = { name: 'pwsh', id: 'r2', batch: 3, arguments: { command: 'python _run.py' } }
    const e2 = { seq: 21, type: 'tool/result', data: { message: { toolCallId: 'r2', isError: false, content: 'done' } } }
    recordAction(c, r2, e2, observation(r2, e2), [], true, { checks: [] })
    assert.equal(c.dirty.has('_run.py'), false)

    // Partial read on real file app.js MUST NOT clear dirty!
    const r3 = { name: 'read', id: 'r3', batch: 4, arguments: { file_path: join(dir, 'app.js'), limit: 20 } }
    const e3 = { seq: 22, type: 'tool/result', data: { message: { toolCallId: 'r3', isError: false, content: '<path>app.js</path>\n<type>file</type>\n<content>\n1: const x = 1\n(Showing lines 1-20 of 100. Use offset=21 to continue.)\n</content>' } } }
    recordAction(c, r3, e3, observation(r3, e3), [], true, { checks: [] })
    assert.equal(c.dirty.has('app.js'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v4.4: observe denial names exact paths & EOF offset hint; blocks lock-bypass subagents', () => {
  const c = newController(resolve('proj'))
  c.dirty.set('report.md', { step: 1, seq: 81, automatic: true, writeKind: 'edit', through: 40 })
  c.uncheckedWrites = 4
  const msg = denyTool(c, { name: 'write', arguments: { file_path: 'other.md', content: 'x' } }, null, null)
  assert.match(String(msg), /report\.md/)
  assert.match(String(msg), /offset=41/)

  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-v44-grd-'))
  try {
    const fakeAgent = { id: 'main-1', session: { header: { cwd: resolve('proj') } } }
    const svc = new ContinuousModeService({
      agents: { get: () => fakeAgent, list: () => [fakeAgent], create: async () => ({}) },
      goals: { get: () => ({ id: 'g1', phase: 'active', revision: 1 }) },
      systemPrompt: { section: () => () => {} },
      tools: { register: () => () => {} },
    }, { stateDir, mode: 'persistent' })
    svc.records.set('main-1', { phase: 'work', goalId: 'g1', startedAt: Date.now(), work: { control: c, requests: [] } })
    const blocked = svc.guardTool({
      agent: fakeAgent,
      name: 'subagent',
      arguments: { name: 'helper', description: '创建占位文件解除写锁' },
    })
    assert.match(String(blocked), /continuous:observe/)
    svc.dispose()
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('v4.4: governor lowers effort to economy during consecutive pure lookup streaks', () => {
  const state = {
    control: newController(resolve('proj')),
    requests: [{ seq: 1, text: 'research', clauses: [{ id: 'U1.1', start: 0, end: 8, kind: 'request' }] }],
    lookups: 2,
  }
  assert.equal(evaluateDecision(state).recommendedEffort, 'economy')
})
