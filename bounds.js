// Conservative extraction of explicitly stated numeric requirements.
// This module only proposes a useful counterexample; it never gates a task.

const NUMBER = String.raw`(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)`
const OPERATOR = String.raw`(?:不得超过|不允许超过|不超过|至多|最多|上限(?:为)?|不低于|不得少于|不少于|至少|最少|下限(?:为)?|小于|低于|少于|大于|高于|>=|<=|≥|≤)`
const UNIT = String.raw`(?:个并发会话|个并发连接|个测试用例|个连接|个请求|个文件|个用户|个会话|个重试|并发会话|并发连接|测试用例|请求|会话|用户|连接|重试|文件|字符|字节|行|列|页|项|条|轮|回|次|个|人|GB|MB|KB|tokens?|Token|积分|元|美元|秒|分钟|小时|天|周|个月|年)`
const BRIDGE = String.raw`(?:\s*(?:必须|须|应|可|能够|支持|处理|允许|限制|接受|设置|达到|保持|每秒|每分钟|每|per\s+second)){0,4}`
const pattern = new RegExp(String.raw`(?<op>${OPERATOR})${BRIDGE}\s*(?<percent>百分之\s*)?(?<number>${NUMBER})(?<scale>\s*(?:万|亿))?(?<percentSuffix>\s*(?:%|％|百分比))?(?:(?<unit>\s*${UNIT})(?![\p{N}_,.])|(?![\p{L}\p{N}_,.]))`, 'giu')

const DISCRETE_UNITS = new Set([
  '个并发会话', '个并发连接', '个测试用例', '个连接', '个请求', '个文件', '个用户', '个会话', '个重试', '并发会话', '并发连接', '测试用例',
  '请求', '会话', '用户', '连接', '重试', '文件', '行', '列', '页', '项', '条', '轮', '回', '次', '个', '人',
])

const multiplier = scale => scale === '万' ? 1e4 : scale === '亿' ? 1e8 : 1

function requestClauses(request) {
  if (Array.isArray(request?.clauses)) {
    return request.clauses
      .filter(row => row && row.supersededBy == null && Number.isInteger(row.start) && Number.isInteger(row.end))
      .map(row => ({ id: row.id, text: String(request.text ?? '').slice(row.start, row.end), seq: request.seq }))
  }
  const text = typeof request?.text === 'string' ? request.text : ''
  return text ? [{ id: request?.seq == null ? 'user' : `U${request.seq}`, text, seq: request?.seq }] : []
}

function activeSources(requests, objective) {
  if (Array.isArray(requests) && requests.length) return requests.flatMap(requestClauses)
  const text = String(objective ?? '')
  return text ? [{ id: 'objective', text, seq: undefined }] : []
}

function scopeOf(text, match) {
  const unit = match.groups.unit?.trim() ?? ''
  const prefix = text.slice(Math.max(0, match.index - 56), match.index)
  const suffix = text.slice(match.index + match[0].length, match.index + match[0].length + 56)
  const near = prefix + match[0] + suffix
  const negative = /(?:不要|并非|禁止|取消|不需要|不必|无需|不用|无须|不要求|未要求|并不要求|not\s+required|does\s+not\s+need|doesn't\s+need)\s*[^。；;！？\n]{0,16}$/iu.test(prefix)
  if (negative) return 'negated'
  if (/约|大约|左右|上下|大致|估算|预计|量级|approximately|roughly|about|around|\b~\b/iu.test(near)) return 'uncertain'
  if (/百分之|%|％|百分比/.test(match[0])) return 'ratio'
  if (/秒|分钟|小时|天|周|个月|年|耗时|时长|延迟|预算|费用|成本|\bcost\b|\blatency\b|\bduration\b/iu.test(near)) return 'time-or-cost'
  if (/每秒|每分钟|\/秒|\/s\b|per\s+(?:second|minute)/iu.test(near)) return 'rate'
  if (/样本|抽样|测试数据|数据集|数据规模|实验|基准|评测|benchmark|dataset|sample|simulation|mock\s+data/iu.test(near)) return 'experiment-or-sample'
  const product = /产品|系统|插件|功能|程序|应用|服务|接口|\bAPI\b|\bsoftware\b|\bplatform\b|\bserver\b|\bclient\b|支持|处理|允许|限制|接受|保留|并发|存储|最多可|最少可|必须|应当|须|每批|批量|\bbatches?\b|\beach batch\b|\bper batch\b|must\s+(?:support|handle|accept|allow)|supports?|handles?|accepts?/iu.test(near)
  if (!DISCRETE_UNITS.has(unit)) return 'ambiguous-unit'
  return product ? 'product' : 'ambiguous-scope'
}

/**
 * Extract only active, explicitly written numeric bounds.
 * Rows preserve the source clause, user request id and original unit/scope.
 */
export function boundsOf(requests, objective = '') {
  const rows = []
  for (const source of activeSources(requests, objective)) {
    for (const match of source.text.matchAll(pattern)) {
      const rawNumber = match.groups.number.replaceAll(',', '')
      const factor = multiplier(match.groups.scale?.trim())
      const numeric = Number(rawNumber) * factor
      const percent = !!(match.groups.percent || match.groups.percentSuffix)
      const operator = match.groups.op
      const sense = /^(?:至少|最少|不少于|不得少于|不低于|下限(?:为)?|≥|>=)$/.test(operator) ? 'at-least'
        : /^(?:至多|最多|不得超过|不允许超过|不超过|上限(?:为)?|≤|<=)$/.test(operator) ? 'at-most'
        : /^(?:小于|低于|少于)$/.test(operator) ? 'less-than' : 'greater-than'
      const unit = match.groups.unit?.trim() ?? ''
      const scope = scopeOf(source.text, match)
      const integral = Number.isSafeInteger(numeric) && numeric<Number.MAX_SAFE_INTEGER &&
        (numeric>0 || !['at-least','less-than'].includes(sense))
      rows.push({
        id: source.id,
        seq: source.seq,
        source: source.text,
        quote: match[0].trim(),
        operator,
        sense,
        value: numeric,
        unit,
        scale: match.groups.scale?.trim() || '',
        percent,
        scope,
        eligible: !percent && integral && DISCRETE_UNITS.has(unit) && scope === 'product',
      })
    }
  }
  return rows
}

function boundaryValues(bound) {
  const { value, sense } = bound
  if (sense === 'at-least') return [value - 1, value]
  if (sense === 'at-most') return [value, value + 1]
  if (sense === 'less-than') return [value - 1, value]
  return [value, value + 1]
}

/** Return a bounded, advisory probe for up to three unambiguous product bounds. */
export function boundaryHint(requests, objective = '') {
  if (requests?.some(r=>r.unresolved)) return ''
  const eligible = boundsOf(requests, objective).filter(bound => bound.eligible).slice(0, 3)
  if (!eligible.length) return ''
  const probes = eligible.map(bound => {
    const [inside, outside] = boundaryValues(bound)
    const unit = bound.unit ? ` ${bound.unit}` : ''
    return `${bound.id}“${bound.quote}”检查 ${inside} 和 ${outside}${unit}`
  })
  return '反例：只核对明确的产品离散边界；' + probes.join('；') + '，确认实际行为。'
}
