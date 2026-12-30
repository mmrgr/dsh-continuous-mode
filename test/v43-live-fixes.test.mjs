import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'

import {
  createSubagentTracker, catalogChildIds, linkSubagent, recordSubagentEvent,
  subagentSummary, resolveManagedParent,
} from '../subagent-tracker.js'
import { isWrite, shellMutation } from '../mutations.js'
import { ps51SyntaxError } from '../output-pruner.js'
import { isExternalTempPath } from '../paths.js'
import { newController, observation, recordAction } from '../controller.js'
import { evaluateDecision } from '../governor.js'
import { reviewPrompt } from '../review-protocol.js'
import { ContinuousModeService } from '../index.js'

test('v4.3: subagent-tracker parses DSH 0.4.x childId in catalog and excludes plugin reviewers', () => {
  const cat = catalogChildIds({
    type: 'subagent/catalog',
    data: { version: 3, childId: '218e645b-85f0-4300-b8ba-bf0c6eedb4e1', label: 'market-verifier', name: 'researcher' },
  })
  assert.deepEqual(cat, [{ id: '218e645b-85f0-4300-b8ba-bf0c6eedb4e1', label: 'market-verifier' }])

  const listCat = catalogChildIds({
    type: 'subagent/catalog',
    data: { children: [{ childId: 'child-1', label: 'helper' }], entries: [{ childId: 'child-2', name: 'fetcher' }] },
  })
  assert.deepEqual(listCat, [
    { id: 'child-1', label: 'helper' },
    { id: 'child-2', label: 'fetcher' },
  ])

  const tracker = createSubagentTracker()
  const managed = id => id === 'main-1'
  linkSubagent(tracker, 'sub-1', resolveManagedParent(tracker, 'main-1', managed), { label: 'market-verifier', active: true })
  recordSubagentEvent(tracker, 'sub-1', {
    seq: 1,
    type: 'assistant/message',
    data: { turn: 1, step: 1, usage: { inputTokens: 1000, outputTokens: 200, workbuddyCredits: 9.25 } },
  })
  assert.equal(subagentSummary(tracker, 'main-1').credits, 9.25)
  assert.equal(subagentSummary(tracker, 'main-1').total, 1200)

  // Via ContinuousModeService.onSessionEvent, quality-review-* and provider='continuous-mode' must never be tracked.
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-v43-sub-'))
  try {
    const svc = new ContinuousModeService({
      agents: { get: () => null, list: () => [] },
      goals: { get: () => null },
      systemPrompt: { section: () => () => {} },
      tools: { register: () => () => {} },
    }, { stateDir, webServer: null })
    svc.records.set('main-1', { phase: 'work', goalId: 'g1', startedAt: Date.now() })
    svc.onSessionEvent({ id: 'main-1', header: { cwd: resolve('proj') } }, {
      type: 'subagent/catalog',
      data: { version: 3, childId: 'quality-review-abc123', label: '独立质量复核' },
    })
    svc.onSessionEvent({ id: 'main-1', header: { cwd: resolve('proj') } }, {
      type: 'subagent/catalog',
      data: { version: 3, childId: 'spawn-1', label: 'market-verifier' },
    })
    svc.onSessionEvent({ id: 'spawn-1', header: { parentSession: 'main-1' } }, {
      seq: 1,
      type: 'assistant/message',
      data: { turn: 1, step: 1, usage: { inputTokens: 1000, outputTokens: 200, workbuddyCredits: 9.25 } },
    })
    svc.onSessionEvent({ id: 'quality-review-abc123', header: { parentSession: 'main-1' } }, {
      seq: 1,
      type: 'assistant/message',
      data: { turn: 1, step: 1, usage: { inputTokens: 9000, outputTokens: 9000, workbuddyCredits: 20 } },
    })
    const sum = subagentSummary(svc.subagentTracker, 'main-1')
    assert.equal(sum.count, 1)
    assert.equal(sum.credits, 9.25)
    assert.equal(sum.total, 1200)
    svc.dispose()
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('v4.3: deliveryUsage updates both rt.total and rt.credits accurately', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-v43-deliv-'))
  try {
    const svc = new ContinuousModeService({
      agents: { get: () => null, list: () => [] },
      goals: { get: () => null },
      systemPrompt: { section: () => () => {} },
      tools: { register: () => () => {} },
    }, { stateDir })
    const rt = {
      work: { total: 10000, credits: 2.5 },
      review: { total: 4000, credits: 1.25 },
      subagent: { total: 2000, credits: 0.75 },
      total: 16000,
      credits: 4.5,
    }
    svc.lastStops.set('main-1', { delivery: 'agent', runtime: rt })
    svc.onSessionEvent({ id: 'main-1' }, {
      type: 'user/message',
      data: { source: { kind: 'continuous-review' } },
    })
    svc.onSessionEvent({ id: 'main-1' }, {
      seq: 10,
      type: 'assistant/message',
      data: { turn: 1, step: 1, usage: { inputTokens: 1000, outputTokens: 500, workbuddyCredits: 0.47 } },
    })
    assert.equal(rt.delivery.total, 1500)
    assert.equal(rt.delivery.credits, 0.47)
    assert.equal(rt.total, 17500)
    assert.equal(rt.credits, 4.97)
    svc.dispose()
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('v4.3: contextPressure resolves DSH 0.4.x info.context.contextWindow', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-v43-ctx-'))
  try {
    const fakeAgent = {
      id: 'main-1',
      model: { current: () => ({ provider: 'workbuddy', model: 'deepseek-v4.1-flash' }) },
      session: { seq: 0, header: { cwd: resolve('proj') }, snapshotEvents: () => [] },
    }
    const svc = new ContinuousModeService({
      agents: { get: id => id === 'main-1' ? fakeAgent : null, list: () => [fakeAgent] },
      goals: { get: () => null },
      systemPrompt: { section: () => () => {} },
      tools: { register: () => () => {} },
      get: name => {
        if (name === 'tokenMeter') return { measure: () => ({ totalTokens: 250_000 }) }
        if (name === 'llm') return { resolveModelInfo: async () => ({ context: { contextWindow: 1_000_000 } }) }
        return undefined
      },
    }, { stateDir })
    const rec = { phase: 'work', goalId: 'g1', startedAt: Date.now() }
    svc.records.set('main-1', rec)
    await svc.ensureContextWindow(fakeAgent, rec)
    assert.equal(rec.contextWindow, 1_000_000)
    const state = { control: newController(resolve('proj')), requests: [] }
    const rv = svc.runtimeView(rec, state)
    assert.equal(rv.contextPressure, 0.25)
    svc.dispose()
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('v4.3: PowerShell here-strings do not trigger false write or shell-syntax denials', () => {
  const pyReadOnly = [
    "$env:PYTHONIOENCODING='utf-8'; $env:RP='C:\\report.docx'; @'",
    "import re, docx",
    "paras = re.findall(r'<w:p[ >].*?</w:p>', '<w:p>a || b && c</w:p>', re.S)",
    "print(len(paras), 'ok')",
    "'@ | python -",
  ].join('\n')
  assert.equal(shellMutation('pwsh', { command: pyReadOnly }), null)
  assert.equal(isWrite('pwsh', { command: pyReadOnly }), false)
  assert.equal(ps51SyntaxError('pwsh', { command: pyReadOnly }, 'win32'), null)

  const expandableHereString = "$x = @\"\nprint('a && b > c')\n\"@; Write-Output $x"
  assert.equal(isWrite('pwsh', { command: expandableHereString }), false)
  assert.equal(ps51SyntaxError('pwsh', { command: expandableHereString }, 'win32'), null)

  // Real top-level redirects and && / || must still be caught!
  assert.equal(isWrite('pwsh', { command: "echo hi > out.txt" }), true)
  assert.match(ps51SyntaxError('pwsh', { command: "echo a && echo b" }, 'win32'), /shell-syntax/)
  assert.match(ps51SyntaxError('pwsh', { command: "echo a || echo b" }, 'win32'), /shell-syntax/)
})

test('v4.3: external OS temp writes do not pollute dirty/artifacts when cwd is a real workspace', () => {
  const realCwd = process.platform === 'win32' ? 'C:\\Users\\demo\\project' : '/home/demo/project'
  const tempFile = join(tmpdir(), 'jikeqiao_work', 'edit_report.py')
  assert.equal(isExternalTempPath(tempFile, realCwd), true)
  assert.equal(isExternalTempPath(join(realCwd, 'report.docx'), realCwd), false)
  // When cwd itself is inside OS tmpdir (unit test sandbox), keep normal tracking.
  assert.equal(isExternalTempPath(tempFile, join(tmpdir(), 'sandbox-proj')), false)

  const c = newController(realCwd)
  const call = { name: 'write', id: 'c1', batch: 1, arguments: { file_path: tempFile, content: 'print(1)' } }
  const ev = { seq: 10, type: 'tool/result', data: { message: { toolCallId: 'c1', content: 'ok' } } }
  recordAction(c, call, ev, observation(call, ev), [], true, { checks: [] })
  assert.equal(c.dirty.size, 0)
  assert.equal(c.artifacts.size, 0)
  assert.equal(c.changedAt.size, 0)
})

test('v4.3: guardTool blocks duplicate self-review subagents while allowing domain verifiers', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-v43-guard-'))
  try {
    const fakeAgent = { id: 'main-1', session: { header: { cwd: resolve('proj') } } }
    const svc = new ContinuousModeService({
      agents: { get: () => fakeAgent, list: () => [fakeAgent], create: async () => ({}) },
      goals: { get: () => ({ id: 'g1', phase: 'active', revision: 1 }) },
      systemPrompt: { section: () => () => {} },
      tools: { register: () => () => {} },
    }, { stateDir, mode: 'persistent' })
    svc.records.set('main-1', { phase: 'work', goalId: 'g1', startedAt: Date.now() })

    const blocked1 = svc.guardTool({ agent: fakeAgent, name: 'subagent', arguments: { name: 'reviewer', description: '独立复核V7报告' } })
    assert.match(String(blocked1), /continuous:review-built-in/)
    const blocked2 = svc.guardTool({ agent: fakeAgent, name: 'subagent', arguments: { name: 'helper', description: 'independent review of draft' } })
    assert.match(String(blocked2), /continuous:review-built-in/)
    const allowed = svc.guardTool({ agent: fakeAgent, name: 'subagent', arguments: { name: 'market-verifier', description: '核验竞品官网手册参数' } })
    assert.equal(allowed, undefined)
    svc.dispose()
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('v4.3: reviewPrompt adds first-round focus, re-review cap and time-budget notice; governor lowers effort in wrap-up', () => {
  const basePlan = { index: 0, pages: [[{ id: 'G', text: 'goal' }]], targets: [], goal: 'optimize report' }
  const p1 = reviewPrompt(basePlan, { originalWorkspace: '/w', verificationWorkspace: '/v', iteration: 0, timeBudget: { budgetMinutes: 30 }, elapsedMin: 20 })
  assert.match(p1, /Prioritize checking blocking factual/)
  assert.doesNotMatch(p1, /RE-REVIEW ROUND/)
  assert.doesNotMatch(p1, /TIME BUDGET NOTICE/)

  const p2 = reviewPrompt(basePlan, { originalWorkspace: '/w', verificationWorkspace: '/v', iteration: 1, timeBudget: { budgetMinutes: 30 }, elapsedMin: 29 })
  assert.match(p2, /RE-REVIEW ROUND \(#2\)/)
  assert.match(p2, /TIME BUDGET NOTICE/)

  const state = {
    control: newController(resolve('proj')),
    requests: [{ seq: 1, text: '约30min完成', clauses: [{ id: 'U1.1', start: 0, end: 7, kind: 'request' }] }],
    timeBudget: { budgetMinutes: 30 },
    startedAt: Date.now() - 27 * 60_000,
  }
  assert.equal(evaluateDecision(state).recommendedEffort, 'economy')
})
