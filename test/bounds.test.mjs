import test from 'node:test'
import assert from 'node:assert/strict'
import { boundsOf, boundaryHint } from '../bounds.js'

const clause = (text, id = 'U7.1', supersededBy = undefined) => ({
  seq: 7,
  text,
  clauses: [{ id, start: 0, end: text.length, supersededBy }],
})

test('extracts an explicit product minimum and preserves its provenance', () => {
  const request = clause('插件必须支持至少 10 个并发会话。')
  const [bound] = boundsOf([request])
  assert.equal(bound.id, 'U7.1')
  assert.equal(bound.seq, 7)
  assert.equal(bound.source, request.text)
  assert.equal(bound.quote, '至少 10 个并发会话')
  assert.equal(bound.operator, '至少')
  assert.equal(bound.value, 10)
  assert.equal(bound.unit, '个并发会话')
  assert.equal(bound.scope, 'product')
  assert.equal(bound.eligible, true)
  assert.match(boundaryHint([request]), /9 和 10 个并发会话/)
})

test('extracts multiple explicit bounds and thousands, 万 and 亿 scales', () => {
  const request = clause('服务至少支持 1,000 个请求，最多 2 万个请求；产品下限为 1.2 亿行。')
  const rows = boundsOf([request])
  assert.deepEqual(rows.map(row => row.value), [1000, 20000, 120000000])
  assert.deepEqual(rows.map(row => row.scope), ['product', 'product', 'product'])
  assert.equal(rows.every(row => row.eligible), true)
  const hint = boundaryHint([request])
  assert.match(hint, /999 和 1000 个请求/)
  assert.match(hint, /2 万个请求/)
  assert.match(hint, /1\.2 亿行/)
})

test('uses inclusive and strict comparison direction for the suggested adjacent values', () => {
  const request = clause('系统不允许超过 5 个重试；程序至少 3 次重试；服务只处理大于 2 个文件。')
  const rows = boundsOf([request])
  assert.deepEqual(rows.map(row => row.value), [5, 3, 2])
  assert.match(boundaryHint([request]), /5 和 6 个重试/)
  assert.match(boundaryHint([request]), /2 和 3 次/)
  assert.match(boundaryHint([request]), /2 和 3 个文件/)
})

test('does not probe sample, benchmark, experimental, time/cost, percentage, or rate bounds', () => {
  const texts = [
    '基准测试至少 10 万行输入。',
    '评测使用至少 100 个样本。',
    '实验设置上限为 20 个测试用例。',
    '系统响应时间不超过 2 秒。',
    '产品容量至少 10%。',
    '服务每秒至少处理 100 个请求。',
  ]
  for (const text of texts) {
    const rows = boundsOf([clause(text)])
    assert.equal(rows.length, 1, text)
    assert.equal(rows[0].eligible, false, text)
  }
  assert.equal(boundaryHint(texts.map(text => clause(text))).startsWith('反例：'), false)
})

test('requires an explicit discrete unit and a product scope', () => {
  const cases = [
    ['至少 10', 'ambiguous-unit'],
    ['至少 10 个', 'ambiguous-scope'],
    ['至少 10.5 个连接', 'ambiguous-scope'],
    ['产品至少 10.5 个连接', 'product'],
  ]
  for (const [text, expectedScope] of cases) {
    const rows = boundsOf([clause(text)])
    assert.equal(rows[0].scope, expectedScope, text)
    assert.equal(rows[0].eligible, false, text)
  }
})

test('negative or approximate language cannot create an automatic boundary suggestion', () => {
  for (const text of [
    '产品不需要至少 10 个连接。',
    '系统大约至少 10 个会话。',
    '服务目标是至少 10 个请求左右。',
  ]) {
    const [row] = boundsOf([clause(text)])
    assert.ok(row)
    assert.equal(row.eligible, false, text)
  }
})

test('ignores superseded clauses and only falls back to objective when requests are absent', () => {
  const old = clause('产品至少 4 个连接。', 'U3.1', 8)
  const current = clause('产品最多 6 个连接。', 'U8.1')
  assert.deepEqual(boundsOf([old, current]).map(row => row.id), ['U8.1'])
  assert.deepEqual(boundsOf([old], '产品至少 10 个连接。'), [])
  assert.equal(boundsOf([], '产品至少 10 个连接。')[0].id, 'objective')
  assert.match(boundaryHint([], '产品至少 10 个连接。'), /9 和 10 个连接/)
})

test('keeps the established per-batch bound hint compact and handles a Chinese noun after 条', () => {
  const request = clause('每批至多 42 条记录。')
  const [bound] = boundsOf([request])
  assert.equal(bound.quote, '至多 42 条')
  assert.equal(bound.unit, '条')
  assert.equal(bound.scope, 'product')
  assert.match(boundaryHint([request]), /42 和 43 条/)
  assert.doesNotMatch(boundaryHint([request]), /42 条 和 43 条/)
})

test('3.6: never split benchmark units into a product threshold or infer from an ambiguous correction',()=>{
  for(const [text,value] of [['用可复现实验检验至少10万行，记录实测而非估计。',100000],['样本须 ≥0.5 万行',5000]]) {
    const request=clause(text)
    assert.equal(boundsOf([request])[0].value,value)
    assert.equal(boundaryHint([request],'产品每批最多 10 条'),'')
  }
  assert.equal(boundaryHint([{...clause('每批最多 10 条'),unresolved:true}]),'')
})
