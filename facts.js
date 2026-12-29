import { basename, isAbsolute, relative, resolve } from 'node:path'
import { inputEpoch, unittestCount, invocation, mentionedRunners } from './checks.js'
import { localPath, observeModule, touchModules } from './inference.js'

const limit=96
const versionPattern=/^[0-9]+(?:\.[0-9]+){1,3}(?:[-+][\w.+-]+)?$/
const positive=/\b(?:passed|passing|tests? ok)\b|(?:测试|用例)(?:全部|均|已)?通过|^ok\s+\S+/im

// Never total partial summaries or attribute a combined number to one suite.
export function passCount(text) {
  const counts=new Set()
  for (const m of text.matchAll(/(?:^|\s)(?:#\s*pass\s+(\d+)|(\d+)\s+(?:tests?\s+)?passed\b|(\d+)\s*(?:项|个)?(?:测试|用例)通过)/gim)) {
    if (/\bsuites?\s*:\s*$/i.test(text.slice(Math.max(0,m.index-24),m.index))) continue
    counts.add(Number(m[1]??m[2]??m[3]))
  }
  if (counts.size===1 && Number.isSafeInteger([...counts][0])) return [...counts][0]
}

export function testTotal(text,passed) {
  for (const re of [/\b(\d+)\s+total\b/i,/\b(\d+)\s+tests?\b[^\n]*\b(?:passed|failed|skipped|deselected)\b/i,/\b(?:tests?|collected)\s*[:=]?\s*(\d+)\b(?!\s+(?:passed|failed|skipped|pending|todo))/i]) {
    const m=text.match(re); if(m) {const n=Number(m[1]);if(Number.isSafeInteger(n)&&n>=0)return n}
  }
  const skipped=[...text.matchAll(/\b(\d+)\s+(?:skipped|deselected|pending|todo|xfailed|failed|error)\b/gi)].reduce((n,m)=>n+Number(m[1]),0)
  if(passed!=null&&skipped)return passed+skipped
}

function rememberObligations(c,claims,path,seq) {
  const rows=claims.filter(x=>(x.kind==='suite'||x.kind==='overflow') && factDebt(c,[x]))
  if(!rows.length)return
  c.obligations ??=[]
  for(const claim of rows) {
    const key=JSON.stringify(claim)
    if(!c.obligations.some(x=>x.path===path&&JSON.stringify(x.claim)===key))
      c.obligations.push({path,seq,claim,parserVersion:2})
  }
}

function manifestVersion(text) {
  if (text.length>131072) return
  try {
    const v=JSON.parse(text.replace(/^\s*\d+[\t|]\s?/gm,'')).version
    if (typeof v==='string' && v.length<=64 && versionPattern.test(v)) return v
  } catch { /* A fragment is not a manifest. */ }
}

export function forgetPaths(c,paths) {
  const keys=new Set(paths.map(p=>localPath(c,p)))
  if (c.facts) c.facts.files=c.facts.files.filter(r=>!keys.has(r.path))
  touchModules(c,paths)
}

export function remember(c,call,event,o,revision) {
  const seq=event.seq
  const facts=c.facts ??= {files:[],suites:[],revision}
  if (o.suite) {
    const {runner,args,test}=o.suite
    const dir=o.args.cwd ?? o.args.workdir
    if (o.checked && o.outcome==='result' && (!dir || (typeof dir==='string' && c.cwd && !relative(resolve(c.cwd),resolve(c.cwd,dir))))) {
      facts.suites=facts.suites.filter(r=>r.runner!==runner)
      const count=test ? (/ (?:run_tests\.py|-m unittest)$/.test(runner) ? unittestCount(o.text, !!o.suite.wrapped) : passCount(o.text)) : undefined
      const pass=!test || (!/\b(?:not passed|did not pass|no tests? (?:run|executed))\b|未通过/i.test(o.text) && (count==null ? positive.test(o.text) : count>0))
      const total=testTotal(o.text,count) ?? (/ (?:run_tests\.py|-m unittest)$/.test(runner) && pass && count>0 ? count : undefined)
      facts.suites.push({runner,seq,generation:inputEpoch(c),full:(test ? c.completeSuiteEpoch===inputEpoch(c) && c.testSeq===seq : !args) && !/\b[1-9]\d*\s+(?:skipped|pending|todo|deselected|xfailed)\b|#\s*(?:skipped|todo)\s+[1-9]/i.test(o.text),passed:pass,count,total})
      if (facts.suites.length>32) facts.suites.shift()
    }
  }
  if (o.kind==='write' && o.paths) {
    if (!o.paths.length || o.mutation?.unknown) {
      facts.files=[]
      if (c.modules?.length) {c.modules=[];c.linksUncertain=true}
      return
    }
    forgetPaths(c,o.paths)
    if (o.pending || (!o.mutation?.partial && (o.failed || event.data.message.isError!==false))) return
    for (const name of o.mutation?.successful ?? o.paths) {
      const path=localPath(c,name)
      if (path && c.artifacts.has(name)) facts.files.push({path,write:seq})
    }
  } else if (o.valid && !o.parallelWrite && /^(read|read_file)$/.test(call.name)) {
    const path=localPath(c,o.args.file_path ?? o.args.path ?? o.args.filePath)
    if (!path) return
    const i=facts.files.findIndex(r=>r.path===path)
    const row=i<0 ? {path} : facts.files.splice(i,1)[0]
    const fragment=o.reportFragment
    if ((o.wholeRead || fragment) && /^(?:README|DELIVERY|REPORT|TEST-RESULTS)\.md$/i.test(path) && (row.write!=null || [...(c.artifacts ?? [])].some(name=>localPath(c,name)===path) || (c.obligations ?? []).some(x=>x.path===path))) {
      const claims=extractClaims(o.text.replace(/^\d+: /gm,'')).filter(a=>a.kind==='suite' || a.kind==='overflow')
      rememberObligations(c,claims,path,seq)
      const merged=fragment?.start>1 ? [...(row.fragments ?? []),...claims] : claims
      const unique=[...new Map(merged.map(claim=>[JSON.stringify(claim),claim])).values()]
      const bounded=unique.length>24 ? [{kind:'overflow'}] : unique
      if (o.wholeRead && bounded.every(claim=>!factDebt(c,[claim]))) {
        c.obligations=(c.obligations ?? []).filter(row=>row.path!==path)
      }
      if (o.wholeRead) {
        row.reportClaims=bounded
        delete row.fragments
      } else row.fragments=bounded
    }
    if (!o.wholeRead) {
      if (i>=0) facts.files.push(row)
      return
    }
    row.read=seq
    c.lastFactRead=seq
    if (basename(path)==='package.json') row.version=manifestVersion(o.text)
    facts.files.push(row)
    observeModule(c,path,o.text,seq)
  }
  if (facts.files.length>limit) {
    const priority=facts.files.filter(r=>r.reportClaims?.length || r.fragments?.length)
    const ordinary=facts.files.filter(r=>!priority.includes(r))
    facts.files=[...priority,...(priority.length>=limit ? [] : ordinary.slice(-(limit-priority.length)))]
  }
}

// Only inspect assertions, not instructions, questions, quoted examples or
// hypothetical statements. Keep the typed claim, never the sentence itself.
const qualified=/不应声称|不正确|不能据此|不能断言|未证实|尚未|未能|未见|未(?:执行|跑|运行|通过|验证|验证过|确认)|无法|不(?:能|代表|等于|确定|保证|声称|表示)|没有|未经|计划|准备|将要|下一步|待(?:测|核|验证)|假设|例如|示例|预期|目标是|如果|此前|曾经|之前|\b(?:not|never|unverified|plan to|will|example|if|previous|expected)\b/i
const operation=/(?:已(?:经)?|成功)(?:成功)?(生成|修改|写入|创建|读回|读取|更新)(?:了)?(?:文件)?\s*[:：]?\s*(\x60[^\x60]+\x60(?:\s*(?:和|及|与|、)\s*\x60[^\x60]+\x60)*)/gi
const versionClaim=/\x60?([^\s\x60，,：:]*package\.json)\x60?\s*(?:的)?\s*(?:当前)?(?:版本号?|version)\s*(?:为|是|=|:|：|is)?\s*[v\x60"']*([0-9]+(?:\.[0-9]+){1,3}(?:[-+][\w.+-]+)?)/i
const passing=/通过(?!率)|成功(?!率)|全绿|\b(?:passed|passing|passes|succeeded)\b/i
const testWord=/测试|用例|\b(?:tests?|unittest|pytest|vitest|jest)\b/i
const nonTestMetric=/\b(?:rss|memory|ram|cpu|latency|throughput|coverage)\b|内存|峰值|耗时|用时|速度|延迟|吞吐|有效唯一|重复|坏行|空行|样本|数据|占比|比例|覆盖率|同比|环比|降低|下降|提升|增长|减少|节省|压缩|更快|更慢/i
const passRateContext=/通过率|合格率|pass\s*rate|passing\s*rate/i
const amount=/(?:全部|所有|共)?\s*(\d+)\s*(?:个|项|条|组|tests?\b)?\s*(?:unittest|pytest|vitest|jest|测试|用例)?(?:[、和及与][^，。；;\n]{0,16})?\s*(?:已|全部|均|全数|全)?\s*(?:通过|passed\b|全绿)|(?:通过了?|passed)\s*[:：]?\s*(\d+)\s*(?:项|个|条|tests?\b|用例)/i

export function extractClaims(text) {
  const result=[]
  for (const line of text.replace(/\x60\x60\x60[\s\S]*?\x60\x60\x60/g,'').split(/[。；;\n!！]|[.]\s+/)) {
    if (!line || /^\s*>/.test(line) || /[？?]/.test(line)) continue
    for (const part of line.split(/[，,](?=\s*(?:但|且|已|还|同时|另|[a-z]|全部|未|没有|尚未|并|测试|通过率))/i)) {
      if (qualified.test(part)) continue
      const seq=part.match(/(?:^|[^\w])E(\d+)\b/)?.[1]
      const ref=seq==null?undefined:Number(seq)
      const v=versionClaim.exec(part)
      for (const file of part.matchAll(operation)) {
        for (const path of file[2].matchAll(/\x60([^\x60]+)\x60/g)) {
          result.push({kind:file[1].startsWith('读')?'read':'write',path:path[1],ref})
          if (result.length>24) return [{kind:'overflow'}]
        }
      }
      if (v) result.push({kind:'version',path:v[1],version:v[2],ref})
      const runners=mentionedRunners(part)
      const rawPct=part.match(/(\d+(?:\.\d+)?)\s*[%％]\s*(?:通过|passed)?/i)
      const isPassRatePct=!!rawPct && !nonTestMetric.test(part) && (passRateContext.test(part) || /\d+(?:\.\d+)?\s*[%％]\s*(?:通过|passed)/i.test(part))
      const hasTestTopic=runners.length>0 || testWord.test(part) || passRateContext.test(part)
      if (!/^(?:请|可|建议|可以)?通过\s*(?:运行|执行|使用|调用|测试|pytest|npm|node)/i.test(part.trim()) &&
          (passing.test(part) || isPassRatePct) && hasTestTopic) {
        const ratio=part.match(/(\d+)\s*\/\s*(\d+)/)
        const m=part.match(amount)
        const count=ratio?Number(ratio[1]):m?Number(m[1]??m[2]):undefined
        const total=ratio?Number(ratio[2]):undefined
        const percent=isPassRatePct?Number(rawPct[1]):undefined
        const full=/全量|全套|所有|全部|全绿|\ball\b/i.test(part)
        for (const runner of runners.length ? runners : [undefined]) result.push({kind:'suite',runner,count,total,percent,full,ref})
      }
      if (result.length>24) return [{kind:'overflow'}]
    }
  }
  if (result.some(a=>a.path?.length>240 || a.count!=null && !Number.isSafeInteger(a.count) ||
      a.ref!=null && !Number.isSafeInteger(a.ref))) return [{kind:'overflow'}]
  return result
}

// Four-state claim evaluation: verified | contradicted | unverified | unexecuted.
export function evaluateFactClaim(c, a) {
  if (!a) return { status:'unverified', reason:'', metric:null }
  if (a.kind==='overflow') return { status:'unverified', reason:'待核事实过多，请只保留关键结论，逐项列出出处。', metric:'overflow' }
  if (a.kind==='suite') {
    const rows=(c.facts?.suites ?? []).filter(r=>a.runner ? r.runner===a.runner : invocation(r.runner).test)
    const row=rows.at(-1)
    const label=a.runner ?? '测试'
    if (!row?.passed) return { status:'unexecuted', reason:label+' 缺少当前通过记录。请更正为未确认，或在授权内核验。', metric:'test_pass' }
    const source=row.runner+' E'+row.seq
    if (a.ref!=null && a.ref!==row.seq) return { status:'contradicted', reason:'引用不符：'+source+'，请更正事件编号。', metric:'test_ref', expected:a.ref, observed:row.seq }
    if (a.full && (!row.full || (!a.runner && rows.some(r=>!r.full || !r.passed)))) return { status:'contradicted', reason:source+' 只验证了指定范围，不要报告全量通过。', metric:'test_full' }
    if (a.total!=null && row.total!==a.total) return { status:'contradicted', reason:source+' 不能证明该测试总数。请提供可核对的结果。', metric:'test_total', expected:a.total, observed:row.total }
    if (a.full && ((a.total!=null && a.count!==a.total) || (row.total!=null && row.count!==row.total))) return { status:'contradicted', reason:source+' 通过数不足总数，不能声称全部通过。', metric:'test_full', expected:a.total??row.total, observed:a.count??row.count }
    if (a.percent!=null && (row.count==null || row.total==null || Math.abs(row.count/row.total*100-a.percent)>.051)) return { status:'contradicted', reason:source+' 不能证明该通过率。请提供可核对的通过数和总数。', metric:'test_pass_rate', expected:a.percent, observed:row.total ? row.count/row.total*100 : null }
    if (a.count!=null && (row.count!==a.count || (!a.runner && rows.length!==1))) {
      return { status:'contradicted', reason:source+(row.count!=null && (a.runner || rows.length===1) ? ' 记录为 '+row.count+' 项通过。' : ' 不能证明该数量。')+'请更正数字或省略数量。', metric:'test_count', expected:a.count, observed:row.count }
    }
    return { status:'verified', reason:'', metric:'test_pass' }
  }
  const path=localPath(c,a.path)
  const row=path && c.facts?.files.find(r=>r.path===path)
  const seq=a.kind==='write'?row?.write:row?.read
  const label=a.kind==='version'?'版本':a.kind==='read'?'读取':'写入'
  if (seq==null) return { status:'unverified', reason:label+'声明缺少对应文件的当前记录，请更正或查验原文件。', metric:a.kind }
  if (a.ref!=null && a.ref!==seq) return { status:'contradicted', reason:label+'出处不符，请核对 E'+seq+'。', metric:a.kind, expected:a.ref, observed:seq }
  if (a.kind==='version' && a.version!==row.version) return { status:'contradicted', reason:'版本不符：E'+seq+(row.version?' 读到 '+row.version:' 没有完整版本')+'。请更新报告。', metric:'version', expected:a.version, observed:row.version }
  return { status:'verified', reason:'', metric:a.kind }
}

export function factDebt(c,claims) {
  const includeObligations=claims===undefined
  for (const obligation of includeObligations ? (c.obligations ?? []) : []) {
    if (obligation.needsReverify) continue
    const debt=factDebt(c,[obligation.claim])
    return obligation.path+'：未解决交付冲突：'+(debt || '测试结果已更新，请完整读回报告确认。')
  }
  if (claims===undefined) {
    for (const row of c.facts?.files ?? []) {
      if (!row.reportClaims?.length) continue
      const debt=factDebt(c,row.reportClaims)
      if (debt) return row.path+'：'+debt
    }
    claims=c.claims
  }
  for (const a of claims ?? []) {
    const res=evaluateFactClaim(c,a)
    if (res.status!=='verified') return res.reason
  }
  return ''
}

export function factSummary(c) {
  return (c.facts?.suites ?? []).filter(r=>r.passed).slice(-5).map(r=>
    r.runner+' E'+r.seq+(r.full?'':'（限定参数）')+(r.count==null?'':' '+r.count+' passed'))
}

export function validateProjection(c,cursor,revision,lastUser) {
  const event=n=>Number.isSafeInteger(n) && n>lastUser && n<cursor
  const optional=n=>n==null || event(n)
  const runner=r=>typeof r==='string' && invocation(r)?.runner===r
  const count=n=>n==null || Number.isSafeInteger(n) && n>=0
  const file=p=>typeof p==='string' && localPath(c,p)===p
  const records=(rows,max,valid)=>Array.isArray(rows) && rows.length<=max && rows.every(r=>r && valid(r))
  if (c.facts!==undefined) {
    if (c.facts?.revision!==revision ||
        !records(c.facts.files,limit,r=>file(r.path) && optional(r.write) && optional(r.read) &&
          (r.reportClaims==null || r.read!=null) &&
          [r.reportClaims,r.fragments].every(claims=>claims==null || records(claims,24,a=>a.kind==='overflow' ||
            (a.kind==='suite' && count(a.ref) && count(a.count) && count(a.total) && (a.percent==null || Number.isFinite(a.percent) && a.percent>=0 && a.percent<=100) && (a.runner==null || runner(a.runner)) && typeof a.full==='boolean'))) &&
          (r.write!=null || r.read!=null) && (r.write==null || r.read==null || r.write<r.read) &&
          (r.version==null || (r.read!=null && basename(r.path)==='package.json' && versionPattern.test(r.version)))) ||
        !records(c.facts.suites,32,r=>runner(r.runner) && event(r.seq) && typeof r.passed==='boolean' &&
          typeof r.full==='boolean' && count(r.count) && count(r.total) && r.generation===inputEpoch(c))) throw Error('invalid checkpoint: facts')
  }
  if (c.obligations!==undefined && !records(c.obligations,10000,r=>file(r.path) && Number.isSafeInteger(r.seq) && r.seq>=0 && r.seq<cursor && r.claim && (r.claim.kind==='overflow' || r.claim.kind==='suite' && (r.claim.runner==null || runner(r.claim.runner)) && count(r.claim.count) && count(r.claim.total) && (r.claim.percent==null || Number.isFinite(r.claim.percent) && r.claim.percent>=0 && r.claim.percent<=100) && typeof r.claim.full==='boolean'))) throw Error('invalid checkpoint: obligations')
  if (c.modules!==undefined && !records(c.modules,96,r=>file(r.path) && event(r.seq) &&
      Array.isArray(r.refs) && r.refs.length<=16 && r.refs.every(file) && typeof r.checked==='boolean' &&
      (r.affected==null || count(r.affected) && r.affected<=c.generation))) throw Error('invalid checkpoint: links')
  if (c.claims!==undefined && (!event(c.claimSeq) || !records(c.claims,24,a=>a.kind==='overflow' ||
      (count(a.ref) && (a.kind==='suite' ? (a.runner==null || runner(a.runner)) && count(a.count) && count(a.total) && (a.percent==null || Number.isFinite(a.percent) && a.percent>=0 && a.percent<=100) && typeof a.full==='boolean' :
        ['read','write','version'].includes(a.kind) && typeof a.path==='string' && a.path.length<=240 &&
        (a.kind!=='version' || versionPattern.test(a.version))))))) throw Error('invalid checkpoint: report claims')
}

// A fresh reviewer may cite its own absolute-path file reads. Keep these
// separate from executor events: a reviewer observation cannot prove a write
// or a test run, and E-numbers always refer to the parent session.
export function reviewDebt(c,verdict,outcome) {
  const claims=extractClaims([verdict.summary,...verdict.evidence].join('\n'))
  for (const a of claims) {
    const conflict=factDebt(c,[a])
    if (!conflict) continue
    if (!c.cwd || a.ref!=null || !['read','version'].includes(a.kind)) return conflict
    const path=localPath(c,a.path)
    const read=outcome.observations.findLast(o=>path && typeof o.path==='string' && isAbsolute(o.path) &&
      /^(read|read_file)$/.test(o.name) && localPath(c,o.path)===path && verdict.coverage.some(row=>row.seq===o.seq))
    if (!read || (a.kind==='version' && manifestVersion(read.text)!==a.version)) return conflict
  }
  return ''
}
