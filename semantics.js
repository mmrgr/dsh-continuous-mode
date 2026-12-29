// One vote per automatic step. A mixed batch with a positive observation
// breaks a run of negative outcomes. Never store response text or search terms.
const advice = {
  empty:['停止换词空搜，先列目录、核对根路径与文件类型。','改查入口或引用方；说明已查范围和缺失材料。'],
  permission:['停止换命令重试，核对授权与可读范围。','改用已授权证据；缺权限则报告具体条件。'],
  unavailable:['核对可执行文件与项目声明的工具链。','使用项目已有入口；缺依赖则报告，勿自行安装。'],
  planning:['停止改述计划，立即交付一个结果或验证一个缺口。','缩小到一项可交付内容；做不到就说明缺少的输入。'],
  churn:['停止反复改读同一文件，先固定失败样例。','对照上游契约，改用独立验证，勿继续盲改。'],
  failing:['停止调整命令参数重试，定位首个失败断言。','用最小输入复现，核对依赖或说明阻塞。'],
}

export function classify(turn,c,call,o) {
  if (o.kind==='admin') return
  let result='other'
  const text=o.text.trim()
  if (o.failed && /permission denied|access (?:is )?denied|unauthorized|拒绝访问|权限不足|无权|未授权/i.test(text)) result='permission'
  else if (o.failed && /command not found|not recognized as|无法将.+识别为|找不到命令/i.test(text)) result='unavailable'
  else if ((/^(?:grep|glob)$/.test(call.name) || (o.kind==='shell' && /^\s*(?:rg|grep|git grep|select-string)\s/i.test(o.args.command))) &&
      !o.pending && /^(?:\(no output\)|no (?:files? |results? |matches? )?found|no matches|未找到(?:匹配|结果)|没有匹配项|0 matches)[.!。]?(?:\s*\[exit code: 1\])?$/i.test(text)) result='empty'
  else if (o.suite && o.failed) {
    result='failing'
    turn.subject=o.suite.runner
  }
  else if (o.paths?.length===1 && c.changedAt.has(o.paths[0]) &&
      (o.kind==='write' || (o.valid && /^(read|read_file)$/.test(call.name)))) {
    result='churn'
    // Match read→write by the previous write event, without retaining a path.
    turn.subject=c.changedAt.get(o.paths[0])
    turn.previousWrite=o.previousWrite
    turn.edit=o.kind==='write'
  }
  turn.signal=turn.signal && turn.signal!==result ? 'other' : result
}

export function semanticStep(c,turn,report) {
  const prior=c.semantic
  let kind=turn.signal
  if (!kind && turn.reported && report.length<=240 &&
      /^(?:我(?:会|将|准备|打算|计划|接下来)|接下来|下一步|计划|准备|将继续|继续(?:分析|计划|检查)|(?:i(?:'ll| will| plan to)|next|plan|equivalent plan)\b)/i.test(report.trim()) &&
      !/已完成|已验证|结果是|交付如下|\n[-*#]/.test(report)) kind='planning'
  if (!advice[kind] || (c.milestones ?? 0)>c.window.best) { delete c.semantic; return }
  const repeat=prior?.kind===kind &&
    (kind!=='churn' || (prior.subject===(turn.edit ? turn.previousWrite : turn.subject) && prior.edit!==turn.edit)) &&
    (kind!=='failing' || prior.subject===turn.subject)
  c.semantic={kind,count:repeat ? prior.count+1 : 1}
  if (kind==='churn' || kind==='failing') Object.assign(c.semantic,{subject:turn.subject,edit:turn.edit})
}

export function semanticAdvice(c) {
  const s=c.semantic
  return s?.count>=3 ? advice[s.kind]?.[s.count>=6 ? 1 : 0] : ''
}

export function stalled(c) {
  // Alternating writes/reads or different failing tests can be productive.
  // Give advice, but leave those pauses to the existing long-window guard.
  return c.semantic?.count>=9 && ['empty','permission','unavailable','planning'].includes(c.semantic.kind)
}
