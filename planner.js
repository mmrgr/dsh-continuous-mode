import {resolve,relative,isAbsolute} from 'node:path'
import {suiteObserves,inputEpoch} from './checks.js'

// This whitelist concerns the format of the chat reply only, not edits to a deliverable.
export function presentationOnly(text) {
  return /^(?:请|仅|只|请只)?(?:将|把)?(?:最终|最后的?|对话|最终的)?(?:回复|回答|说明|总结|答复)(?:语言)?(?:请|改|换|使用|用|改为|换成|改成|改用|使用)?(?:为|成)?(?:中文|英文|简体中文|繁体中文|英语|汉语)(?:回复|回答)?(?:[，,]\s*(?:代码|产物|文件)不变)?[。！.!]?$|^(?:please )?(?:reply|respond|answer) in (?:english|chinese)[.!]?$/i.test(text.trim())
}

export function scopeRules(texts) {
  const only=[]
  for(const text of texts) {
    for(const m of text.matchAll(/(?:只(?:能|允许)?|仅(?:允许)?)(?:修改|编辑|写入)\s*([\x60"']?[a-z0-9_./\\-]+\.[a-z0-9]+[\x60"']?(?:\s*(?:和|与|及|、|,|，|\band\b)\s*[\x60"']?[a-z0-9_./\\-]+\.[a-z0-9]+[\x60"']?)*)(?=[，。；,;\s]|$)/gi)) {
      for (const fileMatch of m[1].matchAll(/[\x60"']?([a-z0-9_./\\-]+\.[a-z0-9]+)[\x60"']?/gi)) {
        only.push(fileMatch[1])
      }
    }
  }
  return {
    only:[...new Set(only)], noExtras:texts.some(t=>/不要扩项|不扩项|不要额外|不做额外|不要优化|只做要求|no extra/i.test(t)),
    noEval:texts.some(t=>/(?:不|别|禁止|跳过|无需|不要)(?:再|进行|运行|做)?(?:评测|跑分|基准测试|benchmark)/i.test(t)),
    noInstall:texts.some(t=>/(?:不|禁止|别|不要)(?:再)?安装|do not install/i.test(t)),
    noPublish:texts.some(t=>/(?:不|禁止|别|不要)(?:再)?(?:发布|推送|上传)|do not publish/i.test(t)),
    noDelegation:texts.some(t=>/(?:不|禁止|别|不要)(?:再)?(?:委派|使用子代理|调用子模型)/.test(t)),
  }
}

export function restrictedAction(c,rules,name,args,shell) {
  const cmd=String(args.command ?? args.cmd ?? '')
  if (rules.noDelegation && /^(?:spawn_agent|agent_spawn|delegate|team_task_create)$/.test(name)) return '用户不允许委派。'
  if (shell && rules.noEval && /(?:^|[\s/\\])(?:bench(?:mark)?|eval(?:uate)?|perf_test|run_benchmarks)(?:[._/-]|\s|$)/i.test(cmd)) return '用户已排除评测，勿启动基准或评分任务。'
  if (shell && rules.noInstall && /\b(?:npm|pnpm|yarn|pip3?|bun|uv|winget|dsh plugin)\s+(?:install|i|add|ci)\b/i.test(cmd)) return '用户禁止安装。'
  if (shell && rules.noPublish && /\b(?:git push|npm publish|gh release create|pnpm publish)\b/i.test(cmd)) return '用户禁止发布。'
  if (!rules.only.length) return
  if (shell && !/^\s*(?:cat|ls|rg|grep|get-content|git (?:diff|status|show|log))\b[^;\r\n|&><$()\x60]*$/i.test(cmd)) return '用户只允许修改指定文件，不能确认该命令的写入范围。'
  if (!/^(write|edit|apply_patch|delete_file|move_file)$/.test(name)) return
  const paths=name==='apply_patch' ? [...String(args.input ?? args.patch).matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map(m=>m[1].trim()) :
    [args.file_path ?? args.path ?? args.filePath,args.destination].filter(Boolean)
  const cwd=c.cwd || '.'
  if (!paths.length || name==='move_file' || paths.some(p=>typeof p!=='string' || (!c.cwd && isAbsolute(p)) ||
      !rules.only.some(path=>relative(resolve(cwd,path),resolve(cwd,p))===''))) return '目标不在用户明确指定的文件范围内。'
}

// Only typed hints survive. Never cache source snippets or issue executable instructions from them.
const risks=[
 ['atomic',5,2,/\b(?:writeFile|writeFileSync|renameSync|os\.replace|write_text|write_bytes|fsync)\b/i,'核对写入中断时原文件能否保留。'],
 ['resume',5,2,/checkpoint|restoreState|resumeFrom|断点|恢复状态/i,'核对中断恢复后是否重复提交或丢失进度。'],
 ['race',4,3,/Promise\.all|AbortController|asyncio\.|concurrent\.futures|mutex|threading\./i,'核对取消和并发返回的先后顺序。'],
 ['cache',4,2,/cacheKey|invalidate|cache\.get|lru_cache/i,'核对上游变化后旧缓存是否仍会命中。'],
 ['number',4,2,/\b(?:parseFloat|Decimal|toFixed|round|BigInt)\b/,'核对舍入、零值或大数的边界。'],
 ['ui',3,3,/addEventListener|onClick|aria-label|@media/,'核对键盘和窄屏下的主要操作。'],
 ['scale',3,3,/readFileSync|readlines\(|\.read_bytes\(|JSON\.parse/,'核对大输入或异常输入是否导致失控的内存占用。'],
]

export function recordValue(c,obs,event,failedBefore) {
  const v=c.value ??= {risks:[],confirmed:0,repairs:0,tools:0,admin:0,probes:0}
  if (obs.kind==='admin') {v.admin++;return}
  v.tools++
  const read=obs.readCoverage
  if(read && !read.complete && read.repeats>0) {
    v.read={seq:event.seq,next:read.nextOffset,repeats:read.repeats}
  } else delete v.read
  if(obs.failed && /not recognized|command not found|找不到命令|无法将.+识别为/i.test(obs.text)) {
    const name=String(obs.args.command ?? '').trim().match(/^[a-zA-Z0-9_.-]{1,40}(?=\s|$)/)?.[0]
    if (name) v.missing={name,seq:event.seq}
  } else if(obs.valid && v.missing && String(obs.args.command ?? '').trim().split(/\s/)[0]===v.missing.name) delete v.missing
  if (obs.failed) v.lastFailure=event.seq
  if (obs.kind==='write' && obs.paths?.length && !obs.failed) {
    const source=String(obs.args.content ?? obs.args.new_string ?? obs.args.patch ?? obs.args.input ?? '').slice(0,64000)
    for(const [id,,,pattern] of risks) if(pattern.test(source)) {
      v.risks=v.risks.filter(r=>r.id!==id)
      v.risks.push({id,seq:event.seq,generation:c.generation})
    }
  }
  if (!obs.checked || !obs.suite?.test) return
  const row=c.facts?.suites.find(r=>r.seq===event.seq)
  if (!row?.passed) return
  if (c.failedSuites.size<failedBefore && v.repairedEpoch!==inputEpoch(c)) {
    v.repairedEpoch=inputEpoch(c);v.repairs++;c.milestones++
  }
  if (!row.count || c.completeSuiteEpoch!==inputEpoch(c) || c.failedSuites.size) return
  // A higher count alone is not progress: require a new non-test source edit
  // covered by the runner since the last confirmed result.
  const source=[...c.changedAt].some(([p,seq])=>seq>(v.confirmedSeq ?? -1) &&
    suiteObserves(row.runner,p) && c.verifiedPaths.has(p) && !/(?:^|[\\/._-])(?:tests?|spec|fixtures?|__tests__)(?:[\\/._-]|$)/i.test(p))
  if(source && row.count>(v.best ?? 0) && v.epoch!==inputEpoch(c)) {
    v.confirmed++;v.epoch=inputEpoch(c);v.best=row.count;v.confirmedSeq=event.seq
    c.milestones++
  }
}

export function riskHint(c,rules) {
  const v=c.value
  if (!v || rules.noExtras || rules.noTools || rules.readOnly || rules.skipTests ||
      v.probes>=2 || c.window.strategy || c.dirty.size || c.open.length || c.failedSuites.size || c.denied) return ''
  const candidates=v.risks.filter(r=>!r.offered && risks.some(x=>x[0]===r.id)).map(r=>{
    const [,impact,cost,,hint]=risks.find(x=>x[0]===r.id)
    const gap=c.testSeq>r.seq ? 1 : 2
    return {r,hint,score:impact*gap/(cost+(v.lastFailure>r.seq?2:0))}
  }).sort((a,b)=>b.score-a.score)
  const best=candidates[0]
  if(!best || best.score<1.5) return ''
  return '可选反例 W'+best.r.seq+' ['+best.r.id+']：'+best.hint+'已有依据则直接收尾，不扩项。'
}

export function issuedRisk(c,text) {
  const action=text.split('\n').findLast(line=>/^v\d+\//.test(line)) ?? ''
  if (c.value && action.includes('反例：') && !c.value.genericOffered) {
    c.value.genericOffered=true
    c.value.probes++
  }
  const id=action.match(/可选反例 W\d+ \[([a-z]+)\]/)?.[1]
  const row=id && c.value?.risks.find(r=>r.id===id)
  if(row && !row.offered){row.offered=true;c.value.probes++}
}

export function evidenceLevel(c) {
  const row=c.facts?.suites.find(r=>r.seq===c.testSeq)
  if(c.testGeneration===inputEpoch(c) && row?.passed) return c.completeSuiteEpoch===inputEpoch(c)?4:3
  return c.testGeneration===inputEpoch(c)?2:c.attempts?1:0
}
