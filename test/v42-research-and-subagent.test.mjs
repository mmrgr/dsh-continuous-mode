import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  PAUSE_REASONS, AUTO_RESUMABLE_REASONS, describePauseReason,
  setSuspended, shouldAutoResumeOnEvent, clearSuspended,
} from '../pause-fsm.js'
import {
  createSubagentTracker, catalogChildIds, linkSubagent, recordSubagentEvent,
  hasActiveSubagents, activeSubagentCount, subagentSummary, resolveManagedParent,
  disposeParentSubagents,
} from '../subagent-tracker.js'
import { newUsage, recordUsage, usageSummary, budgetDecision } from '../usage.js'
import {
  resetDiscipline, beginDecision, observeResult, settleDecision, disciplineStatus,
} from '../discipline.js'
import { evaluateDecision } from '../governor.js'
import { pruneToolOutput } from '../output-pruner.js'
import { captureWorkspaceSnapshot, diffWorkspaceSnapshot } from '../artifacts.js'
import { parseTimeBudgetMinutes } from '../contract.js'
import {
  newController, observation, recordAction, recordSubagentMilestone,
  resolveUnknownWritePaths, pollThrottleHint, progressOf, pauseReason,
} from '../controller.js'
import { workState, workReminder } from '../work-context.js'
import { ContinuousModeService } from '../index.js'

test('v4.2: pause-fsm auto-resumes runtime stalls on user or subagent wake, keeps hard pauses locked', () => {
  assert.ok(PAUSE_REASONS.includes('no-progress'))
  assert.ok(AUTO_RESUMABLE_REASONS.has('no-progress'))
  assert.match(describePauseReason('no-progress'), /进展/)

  const state = { control: newController(resolve('tmp-v42')) }
  state.control.window.strategy = 3
  const rec = {}
  setSuspended(rec, 'no-progress', 'paused')
  assert.equal(shouldAutoResumeOnEvent(rec, { type: 'user/message', data: { source: { kind: 'agent-message' } } }), true)
  assert.equal(shouldAutoResumeOnEvent(rec, { type: 'user/message', data: { source: { kind: 'subagent-settled' } } }), true)
  assert.equal(shouldAutoResumeOnEvent(rec, { type: 'user/message', data: { source: { kind: 'user' } } }), true)
  assert.equal(shouldAutoResumeOnEvent(rec, { type: 'tool/result', data: {} }), false)

  clearSuspended(rec, state)
  assert.equal(rec.suspended, undefined)
  assert.equal(rec.pauseReason, undefined)
  assert.equal(state.control.window.strategy, 0)

  // Hard budget / review-unavailable pauses must NOT auto-resume on agent-message.
  for (const hard of ['work-budget-exhausted', 'unknown-usage', 'review-unavailable', 'preset-conflict']) {
    setSuspended(rec, hard, 'hard')
    assert.equal(shouldAutoResumeOnEvent(rec, { type: 'user/message', data: { source: { kind: 'agent-message' } } }), false, hard)
  }
})

test('v4.2: subagent-tracker links catalog/nested children, aggregates credits & feeds budgetDecision', () => {
  const tracker = createSubagentTracker()
  const managed = id => id === 'main-1'

  const catIds = catalogChildIds({
    type: 'subagent/catalog',
    data: { children: [{ childSessionId: 'sub-a', label: 'legal-verifier' }] },
  })
  assert.deepEqual(catIds, [{ id: 'sub-a', label: 'legal-verifier' }])
  linkSubagent(tracker, 'sub-a', 'main-1', { label: 'legal-verifier', active: true })
  assert.equal(resolveManagedParent(tracker, 'sub-a', managed), 'main-1')
  linkSubagent(tracker, 'sub-b', resolveManagedParent(tracker, 'sub-a', managed), { label: 'nested', active: true })
  assert.equal(hasActiveSubagents(tracker, 'main-1'), true)
  assert.equal(activeSubagentCount(tracker, 'main-1'), 2)

  recordSubagentEvent(tracker, 'sub-a', {
    seq: 1,
    type: 'assistant/message',
    data: { turn: 1, step: 1, usage: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 2000, workbuddyCredits: 12.5 } },
  })
  recordSubagentEvent(tracker, 'sub-b', {
    seq: 1,
    type: 'assistant/message',
    data: { turn: 1, step: 1, usage: { inputTokens: 500, outputTokens: 200, workbuddyCredits: 3.25 } },
  })
  recordSubagentEvent(tracker, 'sub-a', { seq: 2, type: 'turn/end', data: { reason: { kind: 'completed' } } })

  const sum = subagentSummary(tracker, 'main-1')
  assert.equal(sum.count, 2)
  assert.equal(sum.active, 1)
  assert.equal(sum.total, 4200)
  assert.equal(sum.credits, 15.75)

  const work = { total: 1000, unknown: 0, credits: 2.0 }
  const review = { total: 0, unknown: 0, credits: 0 }
  const dec = budgetDecision(work, review, { maxTokens: 5000, reserveTokens: 500, reviewPercent: 0 }, 'work', sum)
  assert.equal(dec.allowed, false)
  assert.equal(dec.reason, 'work-budget-exhausted')

  disposeParentSubagents(tracker, 'main-1')
  assert.equal(subagentSummary(tracker, 'main-1').count, 0)
})

test('v4.2: usage.js exposes credits and work-context records real byCategory buckets', () => {
  const u = newUsage()
  recordUsage(u, { seq: 1, type: 'assistant/message', data: { usage: { inputTokens: 100, outputTokens: 50, workbuddyCredits: 1.2 } } }, 'work', 'lookup')
  const s = usageSummary(u)
  assert.equal(s.credits, 1.2)
  assert.equal(s.byCategory.lookup.credits, 1.2)

  const rec = { goalId: 'g1', requestSeq: 0, governance: 'active', hasActiveSubagents: () => true }
  const events = [
    { seq: 0, type: 'goal/change', data: { operation: 'create', goal: { id: 'g1' } } },
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '调研报告，约30min完成' }] } } },
    { seq: 2, type: 'step/start', data: {} },
    { seq: 3, type: 'assistant/message', data: { usage: { inputTokens: 200, outputTokens: 80, workbuddyCredits: 0.5 }, message: { content: [{ type: 'text', text: 'working' }] } } },
    { seq: 4, type: 'step/end', data: {} },
  ]
  const session = { seq: events.length, header: { cwd: resolve('tmp-v42') }, snapshotEvents: from => events.slice(from) }
  const st = workState(rec, session)
  assert.ok(Object.keys(st.control.usage.byCategory).length >= 1)
  assert.equal(st.timeBudget?.budgetMinutes, 30)
  // Because hasActiveSubagents() returned true, no-progress window steps must stay 0.
  assert.equal(st.control.window.steps, 0)
})

test('v4.2: discipline pipeline A inspects non-lookup steps (wait_agent/web_fetch/pwsh) & drives economy', () => {
  const state = {
    requests: [{ seq: 0, text: '研究并输出报告', clauses: [{ id: 'U0.1', start: 0, end: 7, kind: 'request' }] }],
    control: newController(resolve('tmp-v42')),
  }
  const c = state.control
  resetDiscipline(c, 'active')
  const turn = { continuing: true, automatic: true, human: false, calls: new Map() }
  beginDecision(c, {
    usage: { inputTokens: 500, outputTokens: 12000 },
    message: { content: [{ type: 'tool-call', id: 'w1', name: 'wait_agent', arguments: { timeout_ms: 30000 } }] },
  }, true)
  settleDecision(c, turn, {})
  const st = disciplineStatus(c)
  assert.equal(st.reason, 'costly-overhead')
  assert.equal(st.pressure, 1)
  const dec = evaluateDecision(state)
  assert.equal(dec.recommendedEffort, 'economy')
})

test('v4.2: output-pruner folds oversized web_fetch, non-test shell dumps, and giant full reads without touching failures', () => {
  const webBody = 'HEAD\n' + 'a'.repeat(5200) + '\n' + Array.from({ length: 80 }, (_, i) => `item ${i} https://example.com/doc/${i}`).join('\n') + '\n' + 'x'.repeat(5000) + '\nTAIL'
  const prunedWeb = pruneToolOutput({ name: 'web_fetch' }, { kind: 'lookup', failed: false }, webBody)
  assert.ok(prunedWeb)
  assert.match(prunedWeb, /omitted \d+ chars from web_fetch/)
  assert.match(prunedWeb, /links found in omitted section:/)

  const shellBody = Array.from({ length: 210 }, (_, i) => `line ${i}: ok data`).join('\n')
  const prunedShell = pruneToolOutput({ name: 'pwsh' }, { kind: 'shell', failed: false, args: { command: 'python dump.py' } }, shellBody)
  assert.ok(prunedShell)
  assert.match(prunedShell, /omitted \d+ shell output lines/)

  const bigRead = Array.from({ length: 260 }, (_, i) => `${i + 1}: ` + 'a'.repeat(110)).join('\n')
  const prunedRead = pruneToolOutput({ name: 'read' }, { kind: 'lookup', failed: false, args: { file_path: 'dump.txt' } }, bigRead)
  assert.ok(prunedRead)
  assert.match(prunedRead, /use offset\/limit/)

  // Failures are never pruned.
  const failBody = shellBody + '\nTraceback (most recent call last):\nValueError: boom'
  assert.equal(pruneToolOutput({ name: 'pwsh' }, { kind: 'shell', failed: true }, failBody), null)
})

test('v4.2: non-code milestones, workspace snapshot diff resolving unknown-write, and progress field disambiguation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v42-snap-'))
  try {
    const before = captureWorkspaceSnapshot(dir)
    const c = newController(dir)

    // 3 unique web_fetch sources earn 1 milestone.
    for (let i = 1; i <= 3; i++) {
      const call = { id: 'wf' + i, name: 'web_fetch', arguments: { url: `https://site${i}.example.com/page` }, batch: ++c.step }
      const ev = { seq: i, data: { message: { toolCallId: call.id, isError: false, content: [{ type: 'text', text: 'content' }] } } }
      recordAction(c, call, ev, observation(call, ev), [], true, {})
    }
    assert.equal(c.milestones, 1)

    // Simulate python script generating a docx (unknown shell write -> resolved by stat diff).
    const unkCall = { id: 'py1', name: 'pwsh', arguments: { command: 'python build.py > $out' }, batch: ++c.step }
    const unkEv = { seq: 10, data: { message: { toolCallId: unkCall.id, isError: false, content: [{ type: 'text', text: 'done' }] } } }
    recordAction(c, unkCall, unkEv, observation(unkCall, unkEv), [], true, {})
    assert.equal(c.unknownWrite, true)

    await writeFile(join(dir, 'report_v7.docx'), 'fake-docx-bytes')
    const changed = diffWorkspaceSnapshot(dir, before)
    assert.deepEqual(changed, ['report_v7.docx'])
    assert.equal(resolveUnknownWritePaths(c, changed, 10), true)
    assert.equal(c.dirty.has('*'), false)
    assert.equal(c.dirty.has('report_v7.docx'), true)

    // Binary doc validation clears dirty docx & adds milestone.
    const valCall = { id: 'val1', name: 'pwsh', arguments: { command: 'officecli validate report_v7.docx' }, batch: ++c.step }
    const valEv = { seq: 12, data: { message: { toolCallId: valCall.id, isError: false, content: [{ type: 'text', text: '0 schema errors' }] } } }
    recordAction(c, valCall, valEv, observation(valCall, valEv), [], true, {})
    assert.equal(c.dirty.has('report_v7.docx'), false)
    assert.equal(c.unknownWrite, false)
    assert.equal(recordSubagentMilestone(c, 'sub-1'), true)
    assert.equal(recordSubagentMilestone(c, 'sub-1'), false)

    const prog = progressOf(c)
    assert.equal(prog.dirtyCount, prog.pendingChecks)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('v4.2: time budget parsing, two-phase wrap-up banner, and poll throttle hint', () => {
  assert.deepEqual(parseTimeBudgetMinutes('你一共有约30min来完成，不要延后超过5min'), { budgetMinutes: 30, graceMinutes: 5 })
  assert.deepEqual(parseTimeBudgetMinutes('请在 1小时 内完成'), { budgetMinutes: 60, graceMinutes: null })
  assert.equal(parseTimeBudgetMinutes('修复一个 typo'), null)

  const c = newController(resolve('tmp-v42'))
  const base = {
    requests: [{ seq: 0, text: '研究报告', clauses: [{ id: 'U0.1', start: 0, end: 4, kind: 'request' }] }],
    control: c,
    timeBudget: { budgetMinutes: 30, graceMinutes: 5 },
    startedAt: Date.now() - 27 * 60_000,
    last: [], noAction: 0, lookups: 0, allFailed: false, repeated: false, usedTools: false, report: '',
  }
  assert.match(workReminder(base, '研究报告'), /时间收口预警/)
  base.startedAt = Date.now() - 31 * 60_000
  assert.match(workReminder(base, '研究报告'), /已到时间·请尽快收尾/)

  // 3 rapid list_agents calls trigger soft throttle hint.
  for (let i = 1; i <= 3; i++) {
    const call = { id: 'la' + i, name: 'list_agents', arguments: {}, batch: ++c.step }
    const ev = { seq: 100 + i, data: { message: { toolCallId: call.id, isError: false, content: [{ type: 'text', text: '[]' }] } } }
    recordAction(c, call, ev, observation(call, ev), [], true, {})
  }
  assert.match(pollThrottleHint(c), /60秒内已重复调用 3 次/)
  assert.equal(pauseReason(c, 4), null)
})

test('v4.2: TokenMeter real shape computes contextPressure & tools/post-execute returns canonical accept', async () => {
  const listeners = new Map()
  const fakeCtx = {
    on(evt, fn) {
      if (!listeners.has(evt)) listeners.set(evt, [])
      listeners.get(evt).push(fn)
      return () => {}
    },
    get(name) {
      if (name === 'tokenMeter') {
        return { measure: () => ({ logRevision: 10, baseline: { kind: 'usage', tokens: 120000 }, surfaceDeltaTokens: 0, totalTokens: 120000, surfaceTokens: 1000, nodes: [] }) }
      }
      return undefined
    },
    agents: { get: id => id === 'main' ? { id: 'main', session: { id: 'main', seq: 1, header: { cwd: process.cwd() } } } : undefined },
    goals: { get: () => ({ id: 'g1', phase: 'active', revision: 1, objective: 'test' }) },
    tools: {},
    systemPrompt: { section: () => () => {}, getSectionOrder: () => 1, context: () => () => {} },
    llm: {},
  }
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v42-svc-'))
  try {
    const svc = new ContinuousModeService(fakeCtx, { stateDir: dir })
    assert.equal(svc.streamLoopAbort(), 'active')
    assert.equal(svc.maxAutonomousSubagents(), 2)
    svc.start()
    await svc.ready
    const rec = { goalId: 'g1', phase: 'work', contextWindow: 200000, work: workState({ goalId: 'g1', requestSeq: 0 }, { seq: 0, header: { cwd: process.cwd() }, snapshotEvents: () => [] }) }
    svc.records.set('main', rec)
    const view = svc.runtimeView(rec, rec.work)
    assert.equal(view.contextPressure, 0.6)
    assert.equal(view.credits, 0)
    assert.equal(view.subagent.count, 0)

    // Verify tools/post-execute returns kind: 'accept' and supports multi-block content array.
    const postHook = listeners.get('tools/post-execute')?.[0]
    assert.ok(postHook)
    const big = Array.from({ length: 220 }, (_, i) => `row ${i}`).join('\n')
    const out = await postHook(
      { agent: { id: 'main' }, name: 'pwsh', arguments: { command: 'python dump.py' } },
      { isError: false, content: [{ type: 'text', text: 'header' }, { type: 'text', text: big }] },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(out.kind, 'accept')
    assert.equal(out.content.length, 2)
    assert.equal(out.content[0].text, 'header')
    assert.match(out.content[1].text, /omitted \d+ shell output lines/)
    svc.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
