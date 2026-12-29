import { recordValue, presentationOnly, riskHint } from './planner.js'
import { boundaryHint } from './bounds.js'
import { autonomous, beginDecision, observeResult, observeRoute, settleDecision, resetDiscipline, ensureDiscipline, efficiencyHint } from './discipline.js'
import { remember } from './facts.js'
import { quarantineTodos, recordReport, resetDerived } from './memory.js'
import { classify, semanticStep } from './semantics.js'
import { recordStage, refreshStages } from './stages.js'
import { recordUsage, markGateWaste } from './usage.js'
import { isWrite } from './mutations.js'
import { inputEpoch, invalidateTests } from './checks.js'
import { effortTokens, finishStep, ticket, taskRules, evaluateDecision } from './governor.js'
import {
  clip, indexRequest, parseTimeBudgetMinutes, requestBrief, startOfWork, textFromContent, userRequest,
} from './contract.js'
import {
  argsOf, finishAutomatic, newController, observation, pollThrottleHint, recordAction, recordBlockerDenial, resetLoop, setTodos,
} from './controller.js'

export { requestBrief } from './contract.js'

function newTurn() {
  return { calls: new Map(), recent: [], actions: 0, failed: 0, automatic: false, lookupOnly: true, gateDenied: 0, stepTools: 0 }
}

function recordResult(state, event) {
  const { turn, control } = state
  const message = event.data.message
  const call = turn.calls.get(message?.toolCallId ?? message?.source?.callId)
  if (!call) return
  turn.calls.delete(call.id)
  const obs = observation(call, event)
  turn.stepTools = (turn.stepTools ?? 0) + 1
  if (obs.failed && obs.text.includes('[continuous:')) {
    turn.gateDenied = (turn.gateDenied ?? 0) + 1
    if (call.name === 'update_goal' && argsOf(call).action === 'complete') {
      const dec = evaluateDecision(state)
      if (dec.primaryBlocker) recordBlockerDenial(control, dec.primaryBlocker, event.seq, 2, call.id)
    }
  }
  // A test and a mutation in the same parallel batch have no ordering,
  // including when the test result arrives first.
  obs.parallelWrite = turn.writeBatch === call.batch ||
    [...turn.calls.values()].some(other => isWrite(other.name,argsOf(other)))
  if (obs.kind === 'shell' && obs.parallelWrite) obs.valid = false
  if (obs.kind === 'write') turn.writeBatch = call.batch
  const failedBefore=control.failedSuites.size
  recordAction(control,call,event,obs,obs.suite ? taskRules(state).checks : [],autonomous(turn),taskRules(state))
  observeResult(control,call,obs,message.content)
  if (obs.kind === 'admin') { recordValue(control,obs,event,failedBefore); return }
  remember(control,call,event,obs,state.requests.length)
  recordValue(control,obs,event,failedBefore)
  if (obs.kind==='write' || obs.suite) quarantineTodos(control)
  recordStage(control,taskRules(state).graph,call,event,obs)
  if (autonomous(turn)) classify(turn,control,call,obs)
  state.usedTools = true
  turn.actions++
  turn.lookupOnly &&= obs.kind === 'lookup'
  if (obs.failed) turn.failed++
  turn.recent.push({ name: clip(call.name, 32), failed: obs.failed })
  if (turn.recent.length > 3) turn.recent.shift()
}

function finishTurn(state) {
  const { turn, control } = state
  if (turn.automatic) {
    state.noAction = turn.actions ? 0 : state.noAction + 1
    finishAutomatic(control, state.report, turn.actions)
  }
  state.repeated = control.repeats >= 2
  if (turn.actions) {
    state.lookups = turn.lookupOnly ? state.lookups + 1 : 0
    state.last = turn.recent
    state.allFailed = turn.failed === turn.actions
  }
  state.turn = newTurn()
}

function resetAdvice(state, keepWindow = false) {
  state.last = []
  state.lookups = state.noAction = 0
  state.allFailed = state.repeated = false
  state.report = ''
  resetLoop(state.control, keepWindow)
  resetDiscipline(state.control)
}

function consume(state, event, rec) {
  const { type, data } = event
  const c = state.control
  if (event.type === 'compaction/end' || event.surfaceOp?.op ||
      (event.type === 'user/message' && (event.data?.source?.kind === 'compact-checkpoint' || event.data?.message?.source?.kind === 'compact-checkpoint'))) {
    c.fullReads = {}
    c.compactions = (c.compactions ?? 0) + 1
  }
  if (type === 'assistant/message' || type === 'assistant/attempt' || type === 'llm/retry-started') {
    const cat = c.denied > 0 || state.allFailed ? 'recovery'
      : c.steps <= 2 ? 'startup'
      : state.turn?.lookupOnly && state.turn?.actions > 0 ? 'lookup'
      : 'work'
    recordUsage(c.usage, event, 'work', cat)
  }
  if (type === 'goal/change' && data.operation === 'create' && data.goal?.id === rec.goalId) {
    resetAdvice(state)
    state.turn.managed=true
    delete c.claims
    delete c.claimSeq
    c.lastSuite = -1
    setTodos(c, [])
  } else if (type === 'user/message') {
    if (data.source?.kind==='user' || data.message?.source?.kind==='user') {
      state.turn.continuing=false
      state.turn.human=true
      state.turn.directInStep=!!state.inStep
      state.turn.managed=!!rec.goalId && event.seq>=rec.requestSeq
    }
    const text = userRequest(event)
    if (text) {
      state.turn.human = true
      const presentation=state.requests.length>0 && presentationOnly(text)
      if (!presentation && state.requests.length && (c.testGeneration >= 0 || Object.keys(c.testProofs ?? {}).length)) {
        invalidateTests(c)
        c.invalidations++
      }
      if (!presentation && state.requests.length) {
        quarantineTodos(c,true)
        resetDerived(c)
      }
      indexRequest(state, event, text)
      if (!state.timeBudget) {
        const tb = parseTimeBudgetMinutes(text)
        if (tb) state.timeBudget = tb
      }
      if (c.facts) c.facts.revision=state.requests.length
      delete state.rules
      if (!presentation && c.stageProofs) refreshStages(c,taskRules(state).graph)
      // Corrections replace stale advice, not evidence of how long we have been stuck.
      resetAdvice(state, true)
    }
    const source = data.source ?? data.message?.source
    if (!text && source?.kind==='user') resetDiscipline(c)
    if (source?.kind === 'goal') {
      if (!state.turn.directInStep) state.turn.human=false
      state.turn.automatic = true
      state.report = ''
      // DSH commits step/start before the incoming user/message.
      if (state.inStep && !state.turn.countedGoal) {
        state.turn.countedGoal=true
        c.autoSteps++
      }
    }
  } else if (type === 'todo/write') {
    setTodos(c, data.todos)
    quarantineTodos(c,false,taskRules(state))
  } else if (type === 'step/start') {
    state.inStep = true
    state.turn.beforeTokens=effortTokens(c)
    c.steps++
    if (state.turn.automatic) {
      c.autoSteps++
      state.turn.countedGoal=true
    }
  } else if (type === 'assistant/message') {
    beginDecision(c,data,autonomous(state.turn))
    state.turn.lastUsage = data.usage ?? null
    state.turn.gateDenied = 0
    state.turn.stepTools = 0
    state.reportSeq=event.seq
    state.turn.reported=true
    const content = data.message?.content
    const text = textFromContent(content)
    if (text) recordReport(c,text,event.seq)
    const reportLimit = state.usedTools ? 2400 : 8000
    state.reportClipped = text.length > reportLimit
    state.report = clip(text, reportLimit)
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block.type === 'tool-call' && block.id && block.name) {
          state.turn.calls.set(block.id, { ...block, batch: c.step })
        }
      }
    }
  } else if (type === 'tool/result') recordResult(state, event)
  else if (type === 'step/end') {
    if (state.turn.stepTools > 0 && state.turn.gateDenied === state.turn.stepTools && state.turn.lastUsage) {
      markGateWaste(c.usage, state.turn.lastUsage)
    }
    const managed=autonomous(state.turn)
    if (managed) semanticStep(c,state.turn,state.report)
    settleDecision(c,state.turn,taskRules(state))
    // A native turn can contain dozens of model steps. Only the direct
    // user step is exempt; never rewrite the origin or bill a Goal round.
    if (managed) {
      if (!state.turn.automatic && state.turn.reported) c.continuationSteps=(c.continuationSteps ?? 0)+1
      if (!rec.hasActiveSubagents?.()) finishStep(c,rec)
    } else if (state.turn.beforeTokens!=null) {
      c.window.start+=Math.max(0,effortTokens(c)-state.turn.beforeTokens)
      c.window.start=Math.min(c.window.start,effortTokens(c))
    }
    if (state.turn.countedGoal && !managed) c.directGoalSteps=(c.directGoalSteps ?? 0)+1
    delete state.turn.countedGoal
    delete state.turn.beforeTokens
    delete state.turn.directInStep
    if ((state.turn.managed || state.turn.automatic) && state.turn.reported) state.turn.continuing=true
    for (const key of ['signal','subject','previousWrite','edit','reported','lastUsage','gateDenied','stepTools']) delete state.turn[key]
    state.turn.calls.clear()
    state.inStep = false
    c.step++
  } else if (type === 'turn/end') {
    if (data.reason?.kind === 'completed') finishTurn(state)
    else {state.turn = newTurn();resetDiscipline(c)}
    c.step++
    state.inStep = false
  }
}

// Checkpoints hold completed steps. Apply only a contiguous tail.
export function resumeWork(rec) {
  const state=rec.work ?? rec.checkpoint
  if (!state) return
  const report=state.report
  resetAdvice(state)
  state.report=report
}

export function workState(rec, session) {
  let state = rec.work ?? rec.checkpoint
  if (state && (!state.session || state.session.deref() !== session || state.goalId !== rec.goalId)) {
    resetDiscipline(state.control,rec.governance)
    state.session = new WeakRef(session)
    delete rec.checkpoint
    rec.work = state
    if (state.goalId !== rec.goalId) {
      state.goalId = rec.goalId
      resetAdvice(state)
      state.turn = newTurn()
    }
  }
  if (!state) {
    state = rec.work = {
      session: new WeakRef(session), goalId: rec.goalId, cursor: 0, turn: newTurn(), noAction: 0,
      requests: [], last: [], report: '', usedTools: false, lookups: 0, control: newController(session.header?.cwd),
    }
  }
  ensureDiscipline(state.control,rec.governance)
  if (state.control.cwd && session.header?.cwd && state.control.cwd !== session.header.cwd &&
      (state.control.changedAt.size || state.control.facts?.files.length || state.control.facts?.suites.length)) {
    state.gap = true
    return state
  }
  if (!state.control.changedAt.size && session.header?.cwd) state.control.cwd = session.header.cwd
  if (state.cursor > session.seq) { state.gap = true; return state }
  if (state.cursor === session.seq) return state
  const events = session.snapshotEvents?.(state.cursor) ?? session.events?.slice(state.cursor) ?? []
  // A fresh import starting mid-log cannot prove it has the original brief.
  if (!state.cursor && rec.requestSeq == null && events[0]?.seq > 0) state.gap = true
  rec.requestSeq ??= startOfWork(events, rec.goalId)
  for (const event of events) {
    if (event.seq < state.cursor) continue
    if (event.seq !== state.cursor && event.seq > rec.requestSeq) state.gap = true
    state.cursor = event.seq + 1
    if (event.type==='model/selection') observeRoute(state.control,event.data)
    if (event.surfaceOp?.op || ['sandbox/mode','approval/policy','llm/retry-started','assistant/attempt'].includes(event.type)) resetDiscipline(state.control)
    if (event.type === 'compaction/end' || event.surfaceOp?.op ||
        (event.type === 'user/message' && (event.data?.source?.kind === 'compact-checkpoint' || event.data?.message?.source?.kind === 'compact-checkpoint'))) {
      state.control.fullReads = {}
      state.control.compactions = (state.control.compactions ?? 0) + 1
    }
    if (event.seq >= rec.requestSeq && !event.surfaceOp?.op) consume(state, event, rec)
    if (state.cursor === rec.resumedAtSeq) resumeWork(rec)
  }
  if (state.cursor < session.seq) state.gap = true
  return state
}

export function nextAction(state) {
  const c = state.control
  if (c.denied) return '上次动作被拦：先解决工具反馈指出的前置条件，不重复提交。'
  if (state.repeated && state.allFailed) return '相同操作连续报错。别再重试原命令，检查输入、权限或前置条件，改走可行路径。'
  if (state.allFailed && !state.noAction) return '上次操作均报错。先定位首个错误，换最小可验证路径；缺外部条件则报告阻塞。'
  if (c.repeats >= 2) return '相同操作及结果重复，周期 ' + c.cycle + '。换反例或查上游输入。'
  if (state.noAction >= 2) return '连续多轮无实质工具记录。立即验证一项缺口或交付正文；真受阻说明所缺条件。'
  if (state.last.at(-1)?.failed) return '先核对最后一次失败的影响，别把失败当完成。'
  if (c.failedSuites.size) return '核对未见成功重跑的检查（事件 ' + [...c.failedSuites.values()].at(-1).seq + '）。能修复就重跑；受阻则说明失败与验证边界。'
  if (c.dirty.size) return '以修改收尾：单独读回改动或执行测试，检查实际结果及失败边界。'
  if (state.noAction) return '需要外部证据时先查实物；纯文本任务直接产出并核对。'
  if (state.lookups >= 2) return '连续多轮只在检索。用已有材料验证一个反例或交付结论。'
  if (c.open.length) return '先执行当前项，验证后更新 todo_write，再推进下一项。'
  if (c.observations) return '找最可能遗漏的验收项，做一次反例检查；有影响就修复，否则收尾。'
  return '先核对现状，执行最影响交付的一项。'
}

// One concrete counterexample after a read-back, not an endless polishing
// phase. It is a suggestion, never a reason to override user scope.
function challenge(state, objective) {
  const c = state.control
  if (c.value?.genericOffered || c.value?.probes>=2 || !c.checks || c.failedSuites.size || c.lastSuite === inputEpoch(c) || c.dirty.size || c.open.length ||
      c.denied || c.repeats >= 2 || state.noAction || state.allFailed) return ''
  const rules=taskRules(state)
  const hint=state.requests.length ? (rules.boundary ??= boundaryHint(state.requests)) : boundaryHint([],objective)
  if (hint) return hint
  const brief = state.requests.length ? requestBrief(state) : objective
  if (/取消|恢复|并发|重试|异步|cancel|resume|retry|async/i.test(brief)) return '反例：中断后再恢复，旧响应会覆盖新结果或重复执行吗？'
  if (/导入|解析|表格|CSV|TSV|parser|import/i.test(brief)) return '反例：混合空行、坏行和重复项，核对错误位置与剩余记录。'
  if (/界面|按钮|页面|交互|布局|组件|keyboard|layout/i.test(brief)) return '反例：窄屏与键盘操作能否完成主路径？用真实界面核验。'
  if (/离线|禁止联网|offline/i.test(brief)) return '反例：无网络、无缓存时主路径仍可用吗？不要发起联网请求。'
  return '反例：试一个与正常输入仅差一个边界条件的样本，核对实际输出。'
}

export function workReminder(state, objective, improve = true) {
  const c = state.control
  const focus = c.open.find(t => t.status === 'in_progress') ?? c.open[0]
  const rules=taskRules(state)
  const decision=evaluateDecision(state)
  const optional=improve && !rules.noExtras && !rules.skipTests
  const fallback = optional ? riskHint(c,rules) || challenge(state, objective) || nextAction(state)
    : c.observations && !c.open.length && !c.dirty.size && !c.failedSuites.size && !c.denied && !state.allFailed && !state.repeated
      ? '核对必要验收项，满足后收尾。' : nextAction(state)
  const hint=efficiencyHint(c,taskRules(state))
  const action=ticket(state,hint || fallback)
  const lockBanner = decision.writeLocked
    ? '[WRITE LOCKED] 写工具已暂停；' + (decision.primaryBlocker?.action ?? '先读回最近修改或运行获准测试。')
    : decision.writeLockWarning
      ? '[写锁预警] 即将触发写锁，下一步完成修改后必须先读回或运行测试。'
      : ''
  const rewriteHint = c.lastFullRewrite && c.lastWriteEvent === c.lastFullRewrite.seq
    ? '提示：修改既有大文件（' + c.lastFullRewrite.path + '）优先用 edit/apply_patch，勿整篇 write 重写。'
    : ''
  const boundary = decision.primaryBlocker && !decision.primaryBlocker.resolvable ? decision.stopBoundary : ''
  const throttle = pollThrottleHint(c)
  let timeBanner = ''
  if (state.timeBudget?.budgetMinutes && state.startedAt) {
    const elapsedMin = Math.max(0, (Date.now() - state.startedAt) / 60_000)
    const bm = state.timeBudget.budgetMinutes
    const warnLead = Math.min(5, Math.max(2, Math.floor(bm * 0.15)))
    if (elapsedMin >= bm) {
      timeBanner = '【已到时间·请尽快收尾】请停止新增调研与扩项，立即完成当前收尾修改、重新生成最终交付文件、按需清理临时目录（如 _work）并在对话中给出简洁完整的交付总结。'
    } else if (elapsedMin >= bm - warnLead) {
      const rem = Math.max(1, Math.ceil(bm - elapsedMin))
      timeBanner = `【时间收口预警】剩余约 ${rem} 分钟，停止新开子代理与新增调研扩项，优先合稿编译最终产物并完成校验。`
    }
  }
  return [
    state.requests.some(r=>r.supersedes?.length) ? '目标以现行用户条款为准。' : '目标（更正优先）' + clip(objective, 180),
    requestBrief(state),
    timeBanner,
    focus && (focus.quarantined ? '旧待办已隔离，按用户原文更新清单。' : '当前项（待验）：' + focus.content),
    lockBanner,
    rewriteHint,
    throttle,
    !lockBanner && action,
    boundary,
    hint && !action.includes(hint) && !/^v\d+\/(Q|S|W|V|L)/.test(action) && hint,
  ].filter(Boolean).join('\n')
}
