// Session-local detector. Only numeric counts and fixed labels leave this module.
// No observer edits stream frames, synthesizes a result or starts a new turn.
import { textFromContent } from './contract.js'

const windows=new WeakMap()
const attempts=new WeakMap()
const modes=['off','shadow','assist','active']
export function modeFor(value) {
  return value==null ? 'active' : modes.includes(value) ? value : 'off'
}
function fresh(mode) {
  return {mode,history:[],reason:null,slots:[],streak:0,pressure:0,loops:0,excursions:0,alerts:0}
}
export function resetDiscipline(c,mode) {
  windows.set(c,fresh(modeFor(mode ?? windows.get(c)?.mode)))
}

export function ensureDiscipline(c,mode) {
  if (windows.get(c)?.mode!==modeFor(mode)) resetDiscipline(c,mode)
}
export function observeRoute(c,{provider,model}={}) {
  const d=windows.get(c)
  if (!d || d.mode==='off' || !provider || !model) return
  if (d.route && (d.route.provider!==provider || d.route.model!==model)) resetDiscipline(c)
  windows.get(c).route={provider,model}
}
export function disciplineStatus(c) {
  const d=windows.get(c)
  if (!d) return {mode:'off'}
  const {mode,reason,slots,streak,pressure,loops,excursions,alerts}=d
  return {mode,reason,slots:[...slots],streak,pressure,loops,excursions,alerts,
    level:!reason?null:d.stop || streak>=5?'review':'warn'}
}
export function disciplinePause(c) {
  const d=windows.get(c)
  return d?.mode==='active' ? d.stop : undefined
}

// A repeated suffix is verified character for character. The prefix function
// on the reversed suffix finds periods without quadratic scans of the stream.
export function periodicTail(text) {
  if (text.length<1024) return false
  const n=Math.min(text.length,1536)
  const end=text.length-1
  const prefix=new Uint16Array(n)
  for(let i=1;i<n;i++) {
    let k=prefix[i-1]
    const ch=text.charCodeAt(end-i)
    while(k && ch!==text.charCodeAt(end-k)) k=prefix[k-1]
    if (ch===text.charCodeAt(end-k)) k++
    prefix[i]=k
    const period=i+1-k
    if (i>=1023 && period<=512 && 3*period<=i+1) return true
  }
  return false
}

function feed(a,index,text) {
  if (typeof text!=='string' || !text || a.loop) return
  if (a.block!==index) {
    if (a.since && periodicTail(a.tail)) {a.loop=true;return}
    a.block=index;a.tail='';a.since=0
  }
  a.chars+=text.length
  // Check large provider chunks in windows too. Keep only the latest suffix.
  for (let start=0;start<text.length && !a.loop;) {
    const take=Math.min(256-a.since,text.length-start)
    a.tail=(a.tail+text.slice(start,start+take)).slice(-1536)
    a.since+=take
    start+=take
    if (a.since===256) {
      a.since=0
      a.loop=periodicTail(a.tail)
    }
  }
}
function scanner() {return {chars:0,tail:'',since:0,loop:false}}
export function dropStream(rec) {attempts.delete(rec)}
export function liveSignal(rec) {
  const a=attempts.get(rec)
  return a?.loop?'reasoning-repeat':a?.chars>=16384?'reasoning-long':null
}
export function observeStream(rec,frame) {
  if (frame.type==='start') {
    attempts.set(rec,{...scanner(),id:frame.attemptId,next:0})
    return
  }
  const a=attempts.get(rec)
  if (!a || a.id!==frame.attemptId) return
  if (frame.type!=='chunk' || frame.index!==a.next++) return dropStream(rec)
  const chunk=frame.chunk
  if (chunk?.type==='reasoning-delta') feed(a,chunk.index,chunk.text)
}

// Detect semantic backtracking / hesitation churn in reasoning text without
// retaining any private text (counts & fixed anchors only).
const BACKTRACK_ANCHOR = /等等|不对|再确认|其实也可以|还是再看|重新检查|wait\b|actually\b|let me double[- ]?check|hold on\b/gi
export function semanticChurn(text) {
  if (typeof text !== 'string' || text.length < 12000) return false
  const matches = text.match(BACKTRACK_ANCHOR)
  if (!matches || matches.length < 8) return false
  // 64-char sliding shingle repetition ratio on the latest 8192 chars.
  const sample = text.slice(-8192)
  const stride = 64
  const seen = new Set()
  let total = 0, dup = 0
  for (let i = 0; i + 64 <= sample.length; i += stride) {
    total++
    const shingle = sample.slice(i, i + 64)
    if (seen.has(shingle)) dup++
    else seen.add(shingle)
  }
  return total >= 20 && dup / total > 0.45
}

// Durable settlement is the sole source of control decisions. A failed,
// missing or retried live attempt cannot trip the next request's gate.
function reasoningChars(data) {
  const a=scanner()
  let fullText=''
  if (Array.isArray(data.stream)) for (const block of data.stream) {
    if (block?.type==='reasoning-chunks' && Array.isArray(block.texts)) {
      for (const text of block.texts) { feed(a,block.index,text); if(fullText.length<32768) fullText+=text; if (a.loop) break }
    } else if (block?.type==='reasoning-delta') { feed(a,block.index,block.text); if(fullText.length<32768 && typeof block.text==='string') fullText+=block.text }
    if (a.loop) break
  }
  return { chars: a.chars, loop: a.loop || periodicTail(a.tail), churn: !a.loop && semanticChurn(fullText) }
}

function reasoning(data) {
  const r=reasoningChars(data)
  if (r.loop) return 'reasoning-repeat'
  if (r.churn) return 'reasoning-churn'
  if (r.chars>=16384 || data.usage?.reasoningTokens>=4096) return 'reasoning-long'
}

// Detect high-thought, low-yield steps even when provider reports reasoningTokens=0
// (e.g. WorkBuddy DeepSeek-V4.1-Flash E37: 28,217 outputTokens for 3 short pwsh probes).
function costlyOverhead(data, calls, b) {
  const outTokens = Number(data?.usage?.outputTokens) || 0
  if (outTokens < 8192) return false
  if (!calls.length) return b.visible < 600
  const allLightweight = calls.every(x => /^(?:todo_write|get_goal|update_goal|read|read_file|grep|glob|pwsh|bash|web_fetch|web_search|search|wait_agent|list_agents|subagent)$/.test(x.name))
  if (!allLightweight) return false
  const payloadChars = calls.reduce((n, x) => {
    const raw = typeof x.arguments === 'string' ? x.arguments : JSON.stringify(x.arguments ?? {})
    return n + raw.length
  }, 0)
  return payloadChars < 800
}

function canonical(value,depth=0) {
  if (depth>8) throw Error('deep input')
  if (value===null || typeof value==='boolean' || typeof value==='string' ||
      (typeof value==='number' && Number.isFinite(value) && (!Number.isInteger(value)||Number.isSafeInteger(value)))) return JSON.stringify(value)
  if (Array.isArray(value)) return '['+Array.from(value,v=>canonical(v,depth+1)).join(',')+']'
  if (typeof value!=='object' || ![null,Object.prototype].includes(Object.getPrototypeOf(value))) throw Error('unknown input')
  return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k],depth+1)).join(',')+'}'
}
const stable=/^(read|read_file|grep|glob)$/
const volatile=/^(web_search|web_fetch|search|browser_search)$/
const truncated=/output capped|line truncated|showing lines .+use offset|truncated (?:output|to)|结果已截断/i
function keyOf(call) {
  if (typeof call.arguments==='string' && call.arguments.length>2048) return
  const args=typeof call.arguments==='string'?JSON.parse(call.arguments):call.arguments
  if (!args || Array.isArray(args) || typeof args!=='object' || !Object.keys(args).length) return
  // Preserve serialized arguments verbatim: parsing duplicate JSON keys
  // or unusual numeric literals must never turn different strings into a hit.
  const key=call.name+':'+(typeof call.arguments==='string'?'raw:'+call.arguments:canonical(args))
  if (key.length<=2048) return key
}

export function autonomous(turn) {
  return !!(turn.continuing || (turn.automatic && !turn.human))
}

export function beginDecision(c,data,automatic) {
  if (data.message?.source) observeRoute(c,data.message.source)
  const d=windows.get(c)
  if (!d || d.mode==='off') return
  const content=data.message?.content
  const calls=Array.isArray(content)?content.filter(b=>b?.type==='tool-call'):[]
  const batch=d.batch={before:c.milestones,size:calls.length,slots:new Map(),visible:textFromContent(content).length,invalid:!automatic || !!data.interrupted,thoughtValid:!!automatic && !data.interrupted,lookupValid:false}
  if (batch.invalid) return
  batch.thought=reasoning(data)
  batch.overhead=costlyOverhead(data, calls, batch)
  if (!calls.length) { batch.lookupValid=true; return }
  if (calls.every(x=>x.name==='todo_write'||x.name==='get_goal')) {
    batch.admin=true
    batch.lookupValid=true
    return
  }
  batch.lookup=calls.every(x=>stable.test(x.name)||volatile.test(x.name))
  if (!batch.lookup || calls.length>64) { batch.invalid=true; batch.lookupValid=false; return }
  batch.lookupValid=true
  batch.transient=calls.some(x=>volatile.test(x.name))
  for (const [i,call] of calls.entries()) {
    let key
    try {key=keyOf(call)} catch { /* unknown input is a barrier */ }
    if (!key || !call.id || batch.slots.has(call.id)) {batch.invalid=true;return}
    batch.slots.set(call.id,{key,index:i+1})
  }
}
export function observeResult(c,call,obs,raw=obs.text) {
  const b=windows.get(c)?.batch
  if (!b || b.invalid) return
  if (b.admin) { if (obs.failed || obs.pending) b.invalid=true; return }
  const slot=b.slots.get(call.id)
  if (!slot || slot.text!=null || !obs.valid || obs.pending || obs.image || obs.text.length>16384 ||
      !obs.text || truncated.test(obs.text)) {b.invalid=true;return}
  // The shared observation trims whitespace; equality for pausing must not.
  if (typeof raw==='string') slot.text='s'+raw
  else if (Array.isArray(raw) && raw.every(x=>x?.type==='text' && typeof x.text==='string')) {
    slot.text=JSON.stringify(raw.map(x=>x.text))
  } else b.invalid=true
  if (slot.text?.length>16385) b.invalid=true
}

function matches(a,b) {
  return a?.length===b.length && b.every((item,i)=>a[i].key===item.key && a[i].text===item.text)
}

function compareBatch(d,b) {
  const slots=[...b.slots.values()]
  const unique=new Set(slots.map(r=>r.key)).size===slots.length
  const prior=d.history.at(-1)
  if (unique) slots.sort((a,b)=>a.key<b.key?-1:a.key>b.key?1:0)
  const byKey=new Map(prior?.map(s=>[s.key,s]))
  const comparable=unique && byKey.size===prior?.length
  for (const s of slots) {
    const last=comparable && byKey.get(s.key)
    s.streak=last && last.text===s.text ? last.streak+1 : 1
  }
  // A disappearing request is progress in narrowing the batch, not a fifth
  // identical batch. Retain per-key advice but restart the hard threshold.
  d.identical=unique && !b.transient && matches(prior,slots) ? d.identical+1 : 1
  d.history.push(slots)
  d.units=(d.units ?? 0)+slots.reduce((n,s)=>n+s.key.length+s.text.length,0)
  while (d.history.length>24 || d.units>262144) {
    for(const s of d.history.shift()) d.units-=s.key.length+s.text.length
  }
  const repeated=slots.filter(s=>s.streak>=3)
  if (repeated.length) {
    d.streak=Math.min(...repeated.map(s=>s.streak))
    d.slots=unique?repeated.map(r=>r.index).sort((a,b)=>a-b):[]
    const all=unique && repeated.length===slots.length && !b.transient
    d.reason=all?'unchanged-batch':'partial-batch'
    if (all && d.identical>=5) d.stop='read-loop'
  } else if (!unique) d.reason='duplicate-batch'
  else {
    const h=d.history
    for (let w=2;w<=8 && 3*w<=h.length;w++) {
      if (h.slice(-2*w).every((row,i)=>matches(h.at(i-3*w),row))) {
        d.reason='read-cycle'
        break
      }
    }
  }
  if (!d.reason && slots.length>6) d.reason='wide-batch'
}

export function settleDecision(c,turn,rules,complete=true) {
  const d=windows.get(c)
  if (!d || d.mode==='off') return
  const b=d.batch
  delete d.batch
  d.reason=null; d.slots=[]; d.streak=0; delete d.stop
  const valid=complete && autonomous(turn) && b && !b.invalid && b.lookupValid !== false && !turn.calls.size &&
    [...b.slots.values()].every(s=>s.text!=null)
  const thoughtOk=complete && autonomous(turn) && b && b.thoughtValid !== false && !turn.calls.size
  const progress=c.milestones>(turn.continuing ? b?.before : c.window.best)
  const comparable=valid && !progress && !rules.refresh && b.lookup && b.size>0
  if (comparable) compareBatch(d,b)
  else {d.history=[];d.units=0;d.identical=0}
  const idle=thoughtOk && !progress && (!b.size || b.admin) && (!b.visible || c.semantic?.kind==='planning')
  d.loops=idle && b.thought==='reasoning-repeat' ? d.loops+1 : 0
  if (d.loops>=2) d.stop='reasoning-loop'
  const excursion=comparable && rules.simpleText && !b.visible && !c.dirty?.size && !c.failedSuites?.size
  d.excursions=excursion ? d.excursions+1 : 0
  if (d.excursions>=3) d.stop='tool-drift'
  const overheadHit=thoughtOk && b?.overhead && !progress
  if (thoughtOk && !progress) {
    if (b.thought==='reasoning-repeat' && (idle || b.size)) d.reason??=b.thought
    if (b.thought==='reasoning-churn') d.reason??='reasoning-churn'
    if (b.admin && b.thought==='reasoning-long') d.reason='costly-planning'
    if (b.thought==='reasoning-long' && (idle || d.reason || rules.simpleText)) d.reason??=b.thought
    if (excursion) d.reason='unneeded-tools'
  }
  if (overheadHit) d.reason??='costly-overhead'
  if (d.reason) d.alerts++
  const low=(thoughtOk && !progress && (d.reason==='unneeded-tools' || d.reason==='costly-planning' || d.reason==='reasoning-long' ||
    d.reason==='reasoning-repeat' || d.reason==='reasoning-churn' || d.reason==='unchanged-batch' || (rules.simpleText && !b.size && c.semantic?.kind==='planning'))) || overheadHit
  d.pressure=low ? d.pressure+1 : 0
}

export function efficiencyHint(c,rules={}) {
  const d=windows.get(c)
  if (!d || !['assist','active'].includes(d.mode)) return ''
  if (rules.noTools) return '' // the scope ticket already states this restriction
  if (!d.reason) return rules.simpleText ? '原文已提供，直接交付正文，无需检索。' : ''
  const positions=d.slots.length?'第'+d.slots.slice(0,6).join('、')+'项':'有重复项'
  switch(d.reason) {
    case 'costly-planning': return '上一步长推理只更新了任务状态。别再展开计划，直接产出当前项或验证一个具体缺口。'
    case 'costly-overhead': return '上一步思考开销高但工具载荷极短。直接执行最小必要动作，避免长篇预演。'
    case 'reasoning-churn': return '思考出现反复折返与近似重复。立即收敛到一个可检验动作，不再犹疑。'
    case 'reasoning-repeat': return '推理出现精确循环。停止复述，只给一个可检验结论或下一动作。'
    case 'reasoning-long': return '本步推理偏长。只处理一个缺口，能直接回答就交付。'
    case 'unneeded-tools': return '这是给定文本任务。直接交付正文，不扩展检索。'
    case 'wide-batch': return '本批读取偏多。保留必要检查，下一步优先最能区分结论的来源。'
    case 'duplicate-batch': return '同批出现相同读取。下一步合并重复请求，保留互补来源。'
    case 'read-cycle': return '读取序列已循环三次。利用现有证据验证差异，不原样重跑。'
    case 'partial-batch': return '上一批'+positions+'连续未变。只追踪变化或缺证项，保留必要核验。'
    default: return '整批读取连续未变。停止重读，转向缺口验证或提交复核。'
  }
}
