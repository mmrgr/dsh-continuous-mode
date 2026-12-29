// Keep the source separate from bounded projections;
// filtering a reminder never deletes an obligation from independent review.
export function textFromContent(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content.filter(b => b?.type === 'text' && typeof b.text === 'string')
    .map(b => b.text).join('\n').trim()
}

export function clip(text, cap) {
  const value = String(text ?? '').trim()
  if (value.length <= cap) return value
  const tail = Math.floor(cap / 3)
  return value.slice(0, cap - tail - 3).replace(/[\uD800-\uDBFF]$/, '') +
    '[…]' + value.slice(-tail).replace(/^[\uDC00-\uDFFF]/, '')
}

export function isHumanMessageEvent(event) {
  if (event?.type !== 'user/message' || event.surfaceOp?.op) return false
  const source = event.data?.source ?? event.data?.message?.source
  return source?.kind === 'user'
}

export function userRequest(event) {
  if (!isHumanMessageEvent(event)) return ''
  const text = textFromContent(event.data.content) || textFromContent(event.data.message?.content)
  return /^(?:继续(?:吧|工作|执行)?|continue|go on|proceed)[。.!！\s]*$/iu.test(text) ? '' : text
}

export function startOfWork(events, goalId) {
  let end = events.findLastIndex(e => e.type === 'goal/change' &&
    e.data.operation === 'create' && e.data.goal?.id === goalId)
  if (end < 0) end = events.length
  let start = events[end]?.seq ?? events.at(-1)?.seq + 1
  // A planning conversation can span several human messages before create.
  for (let i = end - 1; i >= 0; i--) {
    const event = events[i]
    if (event.type === 'goal/change' && ['complete','remove','blocked','create'].includes(event.data.operation)) break
    if (userRequest(event)) {
      start = event.seq
      if (/^(?:新任务[：:]|另一个任务[：:]|new task:)/i.test(userRequest(event))) break
    }
  }
  return Number.isSafeInteger(start) ? start : 0
}

// Lexical salience is used only to allocate hot-context space. It has no
// authority to infer permission, cancel a rule, or declare an item satisfied.
function clauses(text, seq) {
  const result = []
  for (const m of text.matchAll(/[^。；;！？\n]+/gu)) {
    const quote = m[0].trim()
    if (!quote) continue
    const start = m.index + m[0].indexOf(quote)
    const hard = /禁止|不(?:要|能|得|可|许|加|准|超过|允许)|严禁|只(?:能|允许|可|读|处理)|必须|务必|保留|兼容|至少|至多|上限|下限|仅限|\b(?:must|never|no|only|without|preserve|do not|at most|at least)\b/iu.test(quote)
    const kind = hard ? 'constraint' : /验收|测试|验证|应返回|\btest\b/i.test(quote) ? 'acceptance' : 'request'
    result.push({ id: 'U'+seq+'.'+(result.length+1), start, end:start+quote.length, kind })
  }
  return result
}

export function indexRequest(state, event, text) {
  const seq = event.seq
  const item = { seq, text, revision: state.requests.length + 1, clauses: clauses(text, seq) }
  // Only an explicit, addressable replacement retires a source, not a keyword match.
  const correction = text.match(/^(?:替换|更正|撤销|replace|withdraw)\s*U(\d+)(?:\.(\d+))?\s*[:：]/i)
  if (correction) {
    const prior = state.requests.find(r => r.seq === Number(correction[1]))
    const selected = prior?.clauses.filter(c => !c.supersededBy && (!correction[2] || c.id === 'U'+prior.seq+'.'+correction[2])) ?? []
    if (selected.length) {
      item.supersedes = selected.map(c => c.id)
      for (const c of selected) c.supersededBy = seq
    } else item.unresolved = true
  } else {
    // Recognize explicit natural-language lifting of prior readOnly/offline/skipTests bans.
    const lifts = [
      { lift: /(?:现在|改为|已)?(?:允许|可以)(?:修改|编辑|写入|改文件)/i, ban: /只读|不要改动文件|不要编辑|禁止.{0,4}(?:写入|修改)|read[- ]only/i },
      { lift: /(?:现在|改为|已)?(?:允许|可以)(?:联网|访问网络|在线)/i, ban: /(?:禁止|不可|不许|不能|不要|不得|不允许)(?:直接)?(?:联网|访问网络)|no network|offline/i },
      { lift: /(?:现在|改为|已)?(?:允许|可以)(?:运行|执行|跑)(?:相关|单元|全部)?测试/i, ban: /(?:暂时别|先别|别|不必|不用|无需|不要|禁止|不得|不能)(?:执行|运行|跑).{0,6}测试|do not run (?:the )?tests/i },
    ]
    const lifted = []
    for (const { lift, ban } of lifts) {
      if (!lift.test(text)) continue
      for (const prior of state.requests) {
        for (const c of prior.clauses) {
          if (c.supersededBy != null) continue
          const quote = prior.text.slice(c.start, c.end)
          if (!ban.test(quote)) continue
          // If one clause mixes two unrelated bans (e.g. "先只读调查，禁止联网"),
          // never wipe the unrelated ban when lifting just one of them.
          const hasOtherBan = lifts.some(other => other.ban !== ban && other.ban.test(quote))
          if (hasOtherBan) {
            // Split the clause into comma-separated sub-clauses and only keep the other bans.
            const kept = quote.split(/([，,])/).reduce((acc, part) => {
              if (/^[，,]$/.test(part)) return acc
              if (ban.test(part) && !lifts.some(o => o.ban !== ban && o.ban.test(part))) return acc
              acc.push(part)
              return acc
            }, [])
            if (kept.length) {
              const newStart = prior.text.length
              prior.text += '；' + kept.join('，')
              prior.clauses.push({ id: c.id + '.k', start: newStart + 1, end: prior.text.length, kind: c.kind })
            }
          }
          c.supersededBy = seq
          lifted.push(c.id)
        }
      }
    }
    if (lifted.length) item.supersedes = lifted
  }
  state.requests.push(item)
  state.brief = undefined
}

export function activeText(item) {
  if (!item.clauses.some(c => c.supersededBy != null)) return item.text
  return item.clauses.filter(c => c.supersededBy == null).map(c => item.text.slice(c.start, c.end)).join('；')
}

export function requestBrief(state, review = false) {
  if (review) return contractSources(state).map(item => item.id + ' ' + item.text).join('\n')
  if (state.brief !== undefined) return state.brief
  const items = state.requests.filter(i => activeText(i))
  if (!items.length) return ''
  // Never omit a clause when all sources fit; a partial source otherwise
  // hides ordinary instructions next to a salient constraint.
  const full = []
  let cost = 0
  for (const item of items) {
    const line = 'U'+item.seq+' '+activeText(item)
    if ((cost += line.length+1) > 860) break
    full.push(line)
  }
  if (full.length === items.length) return state.brief = full.join('\n')
  const selected = new Map()
  let space = 860, omitted = false
  function put(item, value) {
    const last = selected.get(item.seq) ?? ''
    if (!value || last.includes(value)) return
    const line = last ? '；' + value : 'U' + item.seq + ' ' + value
    if (line.length + 1 > space) { omitted = true; return }
    space -= line.length + 1
    selected.set(item.seq, last + line)
  }
  for (const item of new Set([items.at(-1),items[0]])) {
    const text = activeText(item)
    if (text.length > 1024) {
      // Prefer complete boundary sentences to arbitrary chunks of background.
      const head = text.slice(0,56).match(/^[^。！？\n]+[。！？\n]/u)?.[0] ?? text.slice(0,56).replace(/[\uD800-\uDBFF]$/, '')
      const tail = text.slice(-44).match(/[。！？\n]([^。！？\n]+[。！？]?)$/u)?.[1] ?? text.slice(-32).replace(/^[\uDC00-\uDFFF]/, '')
      put(item,head.trimEnd()+'[…]' + tail)
    } else put(item,clip(text,164))
    if (text.length > 164) omitted = true
  }
  for (const item of [...items].reverse()) {
    for (const c of item.clauses) {
      if (c.supersededBy != null || c.kind === 'request') continue
      const quote = item.text.slice(c.start,c.end)
      if (quote.length <= 220) put(item, quote)
      else {
        omitted = true
        let through = -1
        for (const m of quote.matchAll(/禁止|不得|必须|不能|不许|不要|不加|只允许|保留|兼容|不超过|至少|至多|must |never |do not |preserve /gi)) {
          if (m.index < through) continue
          const start = Math.max(0,m.index-12)
          const fragment = quote.slice(start,m.index+84).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g,'')
          put(item,'[…]'+fragment+(start+fragment.length < quote.length ? '[…]' : ''))
          through = m.index+60
          if (space < 20) break
        }
      }
    }
  }
  for (const item of [...items].reverse()) if (!selected.has(item.seq)) put(item, activeText(item))
  for (const item of items) {
    if (selected.has(item.seq) && !selected.get(item.seq).includes(activeText(item))) omitted = true
  }
  const lines = [...selected].sort(([a],[b]) => a-b).map(([,text]) => text)
  if (omitted || selected.size < items.length) {
    const missing = items.filter(i => !selected.has(i.seq)).slice(0,6).map(i=>'U'+i.seq)
    lines.push((missing.length ? '省略'+missing.join(',')+'；' : '')+'截句不授权，原文查 session_event_read(seq)。')
  }
  return state.brief = lines.join('\n')
}

function contractSources(state) {
  return state.requests.map(item => ({ id:'U'+item.seq, text:activeText(item) })).filter(i => i.text)
}

// Pack one small review at a time. The newest user constraints come first so a
// later correction is visible before an older, potentially superseded request.
export function reviewPages(state, objective, repairs = '', targets = [], skip = new Set()) {
  const sources = [{ id: 'G', text: objective }, ...contractSources(state).reverse()]
  if (repairs) sources.splice(1, 0, { id: 'R', text: repairs })
  const failures = [...state.control.failedSuites.values()].map(({ seq, runner }) => ({
    id: 'F' + seq, text: runner + ' check failed; no later successful rerun of this invocation was observed. Verify the impact independently. If unresolved, do not pass.',
  }))
  sources.splice(repairs ? 2 : 1, 0, ...failures)
  const pages = []
  let page = [], chars = 0
  for (const { id, text } of sources) {
    if (skip.has(id)) continue
    const parts = text.match(/[\s\S]{1,4800}/gu) ?? []
    for (const [index, part] of parts.entries()) {
      if (page.length && (page.length >= 8 || chars + part.length > 6200)) {
        pages.push(page)
        page = []
        chars = 0
      }
      page.push({ id: parts.length > 1 ? id + '.' + (index + 1) : id, text: part })
      chars += part.length
    }
  }
  // Use spare capacity in the final contract page without ever replacing a
  // user row. Each path still has its own proof obligation. A single path
  // stays anchored to page one as in 3.0.
  const special=targets.length===1 && (/\.(?:jpe?g|png|gif|webp|bmp|avif)$/i.test(targets[0]) ||
    [...(state.control.versions?.values() ?? [])].some(v=>v.stamp?.split(':')[2]==='0'))
  if (targets.length > 1 || special) {
    let paths = 0
    for (const [i,path] of targets.entries()) {
      if (skip.has('P'+(i+1))) continue
      if (page.length >= 8 || paths >= 6 || chars+path.length > 6200) {
        pages.push(page)
        page = []
        chars = paths = 0
      }
      page.push({id:'P'+(i+1),text:path})
      paths++
      chars+=path.length
    }
  }
  if (page.length) pages.push(page)
  // For large projects the last reviewer must examine integration, not
  // extrapolate it from the final file page.
  if ((targets.length>1 && pages.length>12) || (targets.length>6 && state.rules?.graph?.nodes.some(n=>n.needs.length))) {
    const modules=[...new Set(targets.map(path=>path.split(/[\\/]/)[0]))]
    pages.push([{id:'I',text:'Verify end-to-end integration against the original goal. Inspect interfaces across groups and a concrete behavior or regression check. File existence alone is insufficient. Groups: '+clip(JSON.stringify(modules),900)}])
  }
  return pages
}

// Parse explicit user time budgets (e.g. "约30min", "30分钟", "1小时", "不要延后超过5min").
export function parseTimeBudgetMinutes(text) {
  if (typeof text !== 'string' || !text.trim()) return null
  let budgetMinutes = null
  const hrMatch = /(?:约|总共|一共|共|限|within|in)?\s*(\d+(?:\.\d+)?)\s*(?:个)?(?:小时|(?:hr|hrs|hours?)\b)/i.exec(text)
  const minMatch = /(?:约|总共|一共|共|限|有|within)?\s*(\d+(?:\.\d+)?)\s*(?:分钟|(?:min|mins|minutes?)\b)/i.exec(text)
  if (hrMatch) {
    const h = Number(hrMatch[1])
    if (Number.isFinite(h) && h > 0 && h <= 24) budgetMinutes = Math.round(h * 60)
  } else if (minMatch) {
    const m = Number(minMatch[1])
    if (Number.isFinite(m) && m >= 5 && m <= 1440) budgetMinutes = Math.round(m)
  }
  if (!budgetMinutes) return null
  let graceMinutes = null
  const graceMatch = /(?:不要延后(?:太久)?(?:超过)?|最多延后|延后不超过|grace(?:\s+of)?)\s*(?:[（(]\s*)?(?:超过)?\s*(\d+)\s*(?:分钟|(?:min|mins|minutes?)\b)/i.exec(text)
  if (graceMatch) {
    const g = Number(graceMatch[1])
    if (Number.isFinite(g) && g >= 1 && g <= 60) graceMinutes = g
  }
  return { budgetMinutes, graceMinutes }
}
