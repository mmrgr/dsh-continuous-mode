import { scopeRules, restrictedAction, evidenceLevel } from './planner.js'
import { disciplineStatus } from './discipline.js'
import { factDebt } from './facts.js'
import { linkRisk } from './inference.js'
import { compileStages, stageView } from './stages.js'
import { semanticAdvice } from './semantics.js'
import { inputEpoch, namedChecks, missingChecks, prohibitedTest } from './checks.js'
import { activeText } from './contract.js'
import { effortTokens, resetWindow, blockerKeyFor, mustObserve, writeLockWarning, writeLockLimit } from './state-primitives.js'
export { effortTokens } from './state-primitives.js'

// One window measures actual automatic steps, not how often status was polled.
// Non-identical searches, rewrites and paraphrases are all charged.
export function finishStep(c, rec) {
  const w = c.window
  if ((c.milestones ?? 0) > w.best) return resetWindow(c)
  const spent = effortTokens(c)
  if (++w.steps < (rec.windowSteps ?? 15) && spent - w.start < (rec.windowTokens ?? 50000)) return
  w.steps = 0
  w.start = spent
  w.strategy = Math.min(3, w.strategy + 1)
}

const strategies = [
  '',
  '换策略：停止泛搜，固定最小反例，列出预期和实际差异。',
  '换验证路径：从失败条件反查依赖或拆小当前项，给一条可复现探针。',
  '暂无新证据：保留已查范围，列出缺口与继续所需条件。',
]

export function taskRules(state) {
  if (state.rules) return state.rules
  const texts = state.requests.map(activeText)
  const test = regex => texts.some(text => regex.test(text))
  const skipTests = test(/(?:暂时别|先别|别|先不|不必|不用|无需|不要|禁止|不得|不能|不允许|暂不)(?:执行|运行|跑)?\s*(?:任何|相关|自动化|单元)?测试|\b(?:do not|don't|never) run (?:the )?tests\b/i)
  const {groups,forbidden} = namedChecks(state.requests)
  const checks = skipTests ? [] : groups
  return state.rules = {
    ...scopeRules(texts),
    mustPass: !skipTests && test(/(?:测试|用例|pytest|npm test|node --test)\s*(?:必须|务必|需要|应当|应|全部|均|都)+通过|(?:确保|请|必须)通过(?:相关|单元|回归)?测试|\btests? must pass\b/i),
    fullSuite: !skipTests && test(/(?:运行|执行|跑通|通过|跑|验收)(?:全部|所有|全量|全套|完整)(?:现有|单元|集成|回归|自动化)?测试|(?:全部|所有|全量|全套)测试(?:必须|应)?通过|\brun (?:the )?(?:full (?:test )?suite|all tests)\b/i),
    refresh:test(/轮询|刷新|持续监控|监测变化|反复读取|重新读取|定时检查|每(?:轮|隔|次).{0,8}(?:查|读|取)|\b(?:poll(?:ing)?|refresh|monitor|watch for|re-read)\b/i),
    // Only a single, directly supplied passage. A project mentioning
    // translation, a request for sources, or attached inputs need real tools.
    simpleText:texts.length===1 &&
      /^\s*(?:(?:请)?(?:直接|仅)?(?:翻译|润色|改写|校对|缩写|总结|提炼)(?:以下|这段|下面的?|如下)?(?:文字|文本|句子|原文|内容)?|(?:translate|rewrite|proofread|summarize)(?: (?:this|the following)(?: text)?)?)\s*[:：]\s*\S/i.test(texts[0]) &&
      !test(/查证|核验|文件|附件|搜索|项目|验证|代码|联网|https?:|[\\/]|核实|查阅|参考|资料|术语|调研|保存|来源|工具|链接|\b(?:file|verify|source|search|browse|research|save|check|look up)\b/i),
    noTools:texts.some(text=>/^(?:请)?(?:不要|禁止|不得|不允许)(?:使用|调用)(?:任何)?工具(?=$|[，,。；;！\s])|^(?:please )?(?:do not|never|don't) (?:use|call) (?:any )?tools\b/i.test(text.trim())),
    documentInput:test(/doctest|--doctest|文档测试|测试文档|可执行示例|(?:阶段|依赖|读取|解析|校验|构建|生成器|测试输入|从|消费|检查|验证|input|depend|read|parse|build|verify|consume)[^。；;\n]{0,60}\.md\b|(?:\.md\b|报告|文档)[^。；;\n]{0,60}(?:作为输入|作为依赖|参与构建|作为测试|修改后.{0,10}测试|为输入|为依赖)|每次(?:改动|修改).{0,20}测试|(?:依赖|测试读取|读入|测试使用)(?:当前)?(?:文档|报告)/i),
    checks, forbidden, graph:compileStages(state.requests),
    offline: test(/(?:禁止|不可|不许|不准|不能|不要|不得|不允许|不)(?:直接)?(?:联网|访问网络|发起网络请求)|\b(?:no network|must not go online|do not access the internet)\b/i),
    readOnly: test(/(?:只读(?=[，,。；;！\s]|$)|不要动手|不要改动文件|只读(?:分析|审查|检查|调研|查明|调查)|停止修改(?:任何)?文件|不要编辑|(?:禁止|不得|不允许|不要)(?:写入|修改)(?:任何|项目|源|本地)?(?:文件|代码))|\bread.only (?:audit|review)\b/i),
    skipTests,
    tests: !!checks.length || (!skipTests && test(/(?:必须|务必|要求|需要|请|且|并|交付前|改完后|随后|再)(?:实际|重新|完整)?(?:运行|执行|跑通|跑|通过)\s*(?:\d+\s*(?:个|项)?\s*)?(?:全部|现有|所有|全套|相关|单元|回归|自动化|功能|集成)*测试|\b(?:must pass|run) (?:the |all )?tests\b/i)),
  }
}

// Native high-confidence actions only. This is not a shell sandbox.
export function policyDenial(state, exec) {
  const rules = taskRules(state)
  if (rules.noTools && !/^(?:create_goal|update_goal|get_goal|continuous_mode_enable|todo_write)$/.test(exec.name)) {
    return '[continuous:scope] 用户明确禁止使用工具。依据给定材料直接交付，缺失信息请说明。'
  }
  const shell = /^(?:bash|pwsh)(?:_persistent)?$/.test(exec.name)
  const limit=restrictedAction(state.control,rules,exec.name,exec.arguments ?? {},shell)
  if (limit) return '[continuous:scope] '+limit
  if (shell && prohibitedTest(String(exec.arguments?.command ?? exec.arguments?.cmd ?? ''),rules)) {
    return '[continuous:scope] 用户要求不要运行测试或已排除此命令；只核对授权范围内的项目。'
  }
  if (rules.readOnly && (/^(?:write|edit|apply_patch|delete_file|move_file)$/.test(exec.name) ||
      (shell && !/^\s*(?:cat|ls|rg|grep|get-content|git (?:diff|status|show|log))\b[^;\r\n|&><$()‘’\x60]*$/i.test(exec.arguments?.command ?? '')))) {
    return '[continuous:scope] 用户限定只读；改用原生读取、检索或说明缺口。'
  }
  if (rules.offline && (/^(?:web_.*|browser_.*|fetch)$/.test(exec.name) ||
      (shell && /\b(?:curl|wget|invoke-webrequest|invoke-restmethod|git\s+(?:push|fetch|pull|clone))\b/i.test(exec.arguments?.command ?? '')))) {
    return '[continuous:scope] 用户禁止联网；仅核对本地材料。'
  }
}

export function testDebt(state) {
  const c = state.control
  const rules = taskRules(state)
  const stage=stageView(c,rules.graph)
  if (stage.action) {
    if ((rules.skipTests && stage.next?.suite?.test) || (rules.readOnly && stage.next?.kind!=='read') ||
        rules.forbidden.includes(stage.next?.suite?.runner)) return '阶段要求与当前授权冲突，先说明缺口，请用户更正。'
    return stage.action
  }
  if ((rules.skipTests || rules.readOnly) && (c.failedSuites.size || c.unknownWrite || c.requireRetest || (rules.tests && c.testGeneration !== inputEpoch(c)))) {
    return '当前授权不足以消除验证缺口。先按要求报告现状与风险，未经用户许可不要运行额外测试。'
  }
  if (c.failedSuites.size) return '检查 F' + c.failedSuites.values().next().value.seq + ' 未见原调用成功重跑。修复后重跑，确实受阻则交代条件。'
  if (c.unknownWrite) return '写入结果不明。逐个完整读回涉及的文件；范围无法确定则报告验证边界。'
  if (rules.fullSuite && c.completeSuiteEpoch!==inputEpoch(c)) return rules.readOnly ?
    '完整测试缺证；当前只读，不能执行。' : '需要完整测试通过记录；筛选、跳过、只收集或只读回不能代替全套验证。'
  if (rules.fullSuite && !c.facts?.suites.some(r=>r.seq===c.testSeq && r.passed && r.count>0)) return '没有可确认的全套通过记录。'
  const missing = missingChecks(c,rules.checks)
  if (missing.length) {
    const group=missing[0]
    const label=group.options.map(x=>x.runner+(x.args?'（按原参数）':'')).join(' 或 ')
    return '尚缺 '+group.id+' 的 '+label+'。按用户原文单独运行；不能用缩小范围的检查替代。'
  }
  if ((rules.tests || c.requireRetest) && c.testGeneration !== inputEpoch(c)) {
    return '读回不等于测试。请对当前版本运行相关测试（如 node --test、npm test、pytest），不可执行则说明阻塞。'
  }
  if (rules.mustPass && !c.facts?.suites.some(r=>r.seq===c.testSeq && r.passed && r.generation===inputEpoch(c))) {
    return rules.readOnly ? '当前只读，尚缺通过记录。' : '仅有调用记录不足以证明测试通过，请取得当前用例的明确通过结果。'
  }
  return factDebt(c)
}

// The frontier is derived, never accepted from a model. Each dependency must
// resolve before its consumer; ready evidence work outranks optional ideas.
function frontier(state) {
  const c = state.control
  const nodes = []
  const add = (id, action, weight, needs = []) => nodes.push({ id, action, weight, needs })
  const graph=taskRules(state).graph
  const stage=stageView(c,graph)
  if (stage.action) add('S'+(graph.nodes.indexOf(stage.next)+1),testDebt(state),110)
  if (c.failedSuites.size) add('F'+c.failedSuites.values().next().value.seq, testDebt(state), 100)
  if (c.dirty.size) {
    const [path,w]=c.dirty.entries().next().value
    const target=JSON.stringify(path.slice(0,130))
    const offset=w.through ? '，从 offset='+(w.through+1)+' 续读至 EOF' : ''
    const action=w.report ? '只需用 read 完整读回报告 '+target+offset+'；不要重跑测试。' :
      path==='*' ? testDebt(state) || '核对实际写入范围。' : '先单独读回 '+target+offset+'，核实本次修改。'
    add('W'+w.seq,action,90)
  }
  if (c.value?.read && !taskRules(state).refresh && !c.dirty.size)
    add('D'+c.value.read.seq,'该区间已读；仍有必要时用 read 从 offset='+c.value.read.next+' 续读，否则直接使用已有结果。',65)
  if (c.value?.missing && state.allFailed)
    add('M'+c.value.missing.seq,'命令 '+c.value.missing.name+' 不可用；优先改用原生 read、grep 或 glob，不重复试探或自行安装。',75)
  const conflict=factDebt(c)
  if (conflict) add('Q',conflict,95)
  const risk=linkRisk(c)[0]
  if (risk) add('L','上游已变，核对引用方 '+risk.path.slice(0,96)+'；仅是线索，不自动改写。',55)
  if (!c.attempts && !c.open.length && !state.report) add('I','',60)
  if (c.open.length) add('T'+(c.total-c.open.length+1), c.open.some(t=>t.quarantined) ? '对照现行要求重排待办，不沿用旧指令。' : '执行当前待办，核对交付后更新清单。', 70)
  if (!c.failedSuites.size && testDebt(state)) add('V', testDebt(state), 80, nodes.map(n=>n.id))
  if (!nodes.length && c.checks && c.testGeneration !== inputEpoch(c)) add('C','',5)
  add('R', '', 1, nodes.map(n=>n.id))
  const ready = nodes.filter(n => !n.needs.length).sort((a,b)=>b.weight-a.weight)
  return { nodes, next:ready[0] }
}

export function ticket(state, fallback) {
  const c = state.control
  const { next } = frontier(state)
  const recovery = next.id.startsWith('W') ? [
    '', '停止累积写入，单独读回该项。', '核对最早未验改动，受阻则报原因。', '缺写入证据，暂停核查。',
  ][c.window.strategy] : strategies[c.window.strategy]
  const rules=taskRules(state)
  const action = next.id==='Q' ? next.action : rules.noTools ?
    '只据现有材料交付，不调用工作工具；必验项缺证则说明授权冲突。' : rules.readOnly && next.id!=='L' && !next.id.startsWith('S') ? '只读核查现状、风险和依据，不编辑文件。' : (next.id.startsWith('W') && (c.dirty.values().next().value?.report || c.dirty.values().next().value?.through) || /^[DM]\d/.test(next.id)) ? next.action : semanticAdvice(c) || (next.id.startsWith('S') ? next.action : recovery) || (c.denied || c.repeats >= 2 || state.allFailed ? fallback : next.action || fallback)
  const proofs=Object.values(c.testProofs ?? {}).filter(item=>item.generation===inputEpoch(c))
  const evidence = next.id==='Q' ? '陈述待更正' : next.id.startsWith('S') ? '顺序待验' : c.failedSuites.size ? '失败未解除'
    : proofs.length ? '调用成功 '+proofs.slice(0,3).map(p=>p.runner+'#'+p.seq).join('、')
    : c.testGeneration === inputEpoch(c) ? (c.facts?.suites.some(r=>r.seq===c.testSeq && r.passed) ? '测试返回成功 E'+c.testSeq+'，范围待审' : '调用返回 E'+c.testSeq+'，用例结果待核')
    : c.generation && !c.dirty.size ? '未测' : ''
  return ['v'+state.requests.length+'/'+next.id, evidence, action].filter(Boolean).join(' ')
}

// Single source of truth consumed by guardTool, ticket, workReminder,
// tuneEffort and pauseReason so hints and hard gates never contradict.
export function evaluateDecision(state, goal = null) {
  const c = state.control
  const rules = taskRules(state)
  const revision = state.requests.length
  const epoch = inputEpoch(c)
  const debts = []
  const pushDebt = (kind, target, reasonCode, message, action, resolvable = true, severity = 'block') => {
    if (!message) return
    const key = blockerKeyFor(revision, kind, target, epoch, reasonCode)
    debts.push({ key, kind, target, reasonCode, severity, message, action, resolvable })
  }

  const td = testDebt(state)
  if (td) {
    const authConflict = (rules.skipTests || rules.readOnly) && (c.failedSuites.size || c.unknownWrite || c.requireRetest || (rules.tests && c.testGeneration !== epoch))
    if (c.failedSuites.size) {
      const f = c.failedSuites.values().next().value
      pushDebt('failed-suite', f.runner, 'F' + f.seq, td, '修复并重跑失败测试 ' + f.runner + '。', !authConflict)
    } else if (c.unknownWrite) {
      const unknownTargets = [...(c.uncertainPaths ?? [])]
      const resolvable = unknownTargets.length > 0 && !unknownTargets.includes('*') && !authConflict
      pushDebt('unknown-write', unknownTargets.join(',') || '*', 'unknown-write', td,
        resolvable ? '逐个完整读回涉及文件。' : '当前无法确定写入目标，停止盲读并交付现状与验证边界。', resolvable)
    } else {
      pushDebt('test-debt', rules.checks[0]?.id ?? 'suite', 'missing-test', td, td, !authConflict)
    }
  }

  const fd = factDebt(c)
  if (fd && fd !== td) {
    const path = c.obligations?.find(o => !o.needsReverify)?.path ?? 'report'
    pushDebt('fact-debt', path, 'fact-conflict', fd, '核对并更正报告声明，或完整读回报告。', true)
  }

  if (c.open.length) {
    pushDebt('todo', 'open:' + c.open.length, 'open-todo', '尚有 ' + c.open.length + ' 个未结事项。对照实际交付校正 todo_write，先完成缺项。', '推进并更新当前待办。', true)
  }

  if (c.dirty.size) {
    const first = c.dirty.entries().next().value
    const [path, w] = first
    const target = path === '*' ? '*' : path
    const unknownStar = path === '*' && c.unknownWrite
    if (!unknownStar || !debts.some(d => d.kind === 'unknown-write')) {
      const msg = w.report
        ? '报告须用原生 read 完整核对 ' + path + '。'
        : path === '*' ? '存在范围不明的写入，需确认影响或说明验证边界。'
        : '修改后还缺 ' + c.dirty.size + ' 项独立观察（如 ' + path + '）。'
      pushDebt('dirty', target, 'W' + w.seq, msg,
        unknownStar ? '范围不明，直接说明边界并交付。' : '读回 ' + path + ' 或运行获准测试。', !unknownStar)
    }
  }

  const primaryBlocker = debts[0] ?? null
  const writeLocked = mustObserve(c)
  const warnLock = writeLockWarning(c)
  const pressure = disciplineStatus(c).pressure ?? 0

  let recommendedEffort = 'balanced'
  const disc = disciplineStatus(c)
  let inWrapUp = false
  if (state.timeBudget?.budgetMinutes && state.startedAt) {
    const bm = state.timeBudget.budgetMinutes
    const elapsedMin = Math.max(0, (Date.now() - state.startedAt) / 60_000)
    const warnLead = Math.min(5, Math.max(2, Math.floor(bm * 0.15)))
    inWrapUp = elapsedMin >= bm - warnLead
  }
  if (rules.simpleText || rules.noTools || disc.pressure >= 2 ||
      (disc.pressure >= 1 && (disc.reason === 'costly-overhead' || disc.reason === 'reasoning-churn' || disc.reason === 'reasoning-repeat'))) {
    recommendedEffort = 'economy'
  } else if (c.failedSuites.size > 0 && c.semantic?.kind === 'failing' && c.semantic.count >= 2) {
    recommendedEffort = 'diagnose'
  } else if (inWrapUp || (writeLocked && !c.failedSuites.size) || (state.lookups >= 2 && !c.failedSuites.size && !c.dirty.size)) {
    recommendedEffort = 'economy'
  }

  const limit = writeLockLimit(c)
  const nextAction = writeLocked
    ? '[WRITE LOCKED] 写工具已暂停，先 ' + (primaryBlocker?.action ?? '读回最近修改或运行获准测试。')
    : warnLock
      ? `写锁预警：已积压 ${limit - 1} 批未核修改，本步后须先读回或运行测试。` + (primaryBlocker?.action ?? '')
      : primaryBlocker?.action ?? (goal?.phase === 'active' ? '核对交付并提交完成。' : '等待用户指令。')

  const stopBoundary = primaryBlocker && !primaryBlocker.resolvable
    ? '该阻塞当前无法通过继续读文件消除；直接说明已验证与未验证边界并交付。'
    : '勿重复读未变文件；同因缺口最多尝试两次，无法补证则交代边界。'

  return {
    primaryBlocker,
    debts,
    canComplete: debts.length === 0,
    writeLocked,
    writeLockWarning: warnLock,
    recommendedEffort,
    nextAction,
    stopBoundary,
  }
}

export function runtimeStatus(state) {
  const c = state.control
  const graph=taskRules(state).graph
  const decision=evaluateDecision(state)
  return {
    evidenceLevel:evidenceLevel(c),fullRequired:taskRules(state).fullSuite,unresolvedFacts:c.obligations?.length ?? 0,
    value:c.value ? {tools:c.value.tools,admin:c.value.admin,verifiedAdvances:c.value.confirmed,repairs:c.value.repairs,probes:c.value.probes,risks:c.value.risks.map(x=>x.id)} : null,
    governance:disciplineStatus(c),
    blocker:decision.primaryBlocker ? {kind:decision.primaryBlocker.kind,reasonCode:decision.primaryBlocker.reasonCode,resolvable:decision.primaryBlocker.resolvable,streak:c.blockerStreaks?.[decision.primaryBlocker.key]?.count ?? 0} : null,
    writeLocked:decision.writeLocked,
    recommendedEffort:decision.recommendedEffort,
    inferred:graph.nodes.filter(n=>n.inferred).length, affected:linkRisk(c).length,
    factCount:(c.facts?.files.length ?? 0)+(c.facts?.suites.length ?? 0), disputed:!!factDebt(c),
    quarantined:c.open.filter(t=>t.quarantined).length,
    stages:graph.nodes.length, stagesDone:stageView(c,graph).done.size, stageError:!!graph.error,
    signal:c.semantic?.kind ?? null, signalSteps:c.semantic?.count ?? 0,
    revision:state.requests.length, obligations:state.requests.reduce((n,i)=>n+i.clauses.filter(a=>a.supersededBy==null).length,0),
    ticket:frontier(state).next.id, recovery:c.window.strategy, idleSteps:c.window.steps, idleTokens:Math.max(0,effortTokens(c)-c.window.start),
    inputGeneration:inputEpoch(c), artifactGeneration:c.generation,
    testSeq:c.testGeneration===inputEpoch(c) ? c.testSeq : null, stale:c.invalidations,
    requiredChecks:taskRules(state).checks.length, pendingChecks:missingChecks(c,taskRules(state).checks).length, pendingRequiredChecks:missingChecks(c,taskRules(state).checks).length,
    milestones:c.milestones, missingHistory:!!state.gap,
  }
}

