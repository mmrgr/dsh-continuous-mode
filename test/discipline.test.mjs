import test from 'node:test'
import assert from 'node:assert/strict'
import { newController } from '../controller.js'
import { taskRules, policyDenial } from '../governor.js'
import {
  periodicTail, observeStream, dropStream, liveSignal, resetDiscipline, beginDecision,
  observeResult, settleDecision, disciplineStatus, disciplinePause, efficiencyHint
} from '../discipline.js'

function fresh(mode='active') {
  const c=newController('/example')
  resetDiscipline(c,mode)
  return c
}
const repeated='私密推理样本。'.repeat(230)
const changing=Array.from({length:700},(_,i)=>'检查第'+i+'行。').join('')
function step(c,rows=[],opts={}) {
  const calls=rows.map(([path,,name='read'],i)=>({id:String(i),name,type:'tool-call',arguments:typeof path==='string'?{path}:path}))
  const content=opts.text ? [{type:'text',text:opts.text},...calls] : calls
  beginDecision(c,{message:{content},interrupted:opts.interrupted,stream:opts.stream,usage:opts.usage},!opts.human)
  for (const [i,call] of [...calls.entries()].reverse()) {
    const [,text='constant',,meta]=rows[i]
    if (text!==null) observeResult(c,call,{valid:true,text,...meta},text)
  }
  settleDecision(c,{automatic:true,calls:new Map(),human:opts.human},opts.rules??{},opts.complete)
  return disciplineStatus(c)
}
test('exact periodic reasoning: boundaries, changing numbers, ordinary output and disjoint blocks',()=>{
  const token=n=>Array.from({length:n},(_,i)=>String.fromCharCode(0x410+i)).join('')
  assert.equal(periodicTail('x'.repeat(1023)),false)
  assert.equal(periodicTail('x'.repeat(1024)),true)
  assert.equal(periodicTail('prefix'+token(512).repeat(3)),true)
  assert.equal(periodicTail(token(513).repeat(4)),false)
  assert.equal(periodicTail(changing),false)
  const c=fresh()
  for (const stream of [
    [{type:'reasoning-chunks',index:0,texts:[changing]}],
    [{type:'text-delta',text:repeated},{type:'tool-call-delta',text:repeated}],
    [0,1].map(index=>({type:'reasoning-delta',index,text:'a'.repeat(700)}))
  ]) assert.equal(step(c,[],{text:repeated,stream}).reason,null)
  const stream=[{type:'reasoning-chunks',index:0,texts:[repeated.slice(0,179),repeated.slice(179)]}]
  assert.equal(step(c,[],{stream}).reason,'reasoning-repeat')
  step(c,[],{stream,interrupted:true})
  step(c,[],{stream})
  assert.equal(disciplinePause(c),undefined)
  assert.equal(step(c,[],{stream}).loops,2)
  assert.equal(disciplinePause(c),'reasoning-loop')
  assert.ok(!JSON.stringify(c).includes('私密'))
  for (let i=0;i<4;i++) assert.equal(step(c,[],{stream,text:'这是交付的正文。'}).reason,null)
  for (let i=0;i<4;i++) assert.equal(step(c,[],{usage:{reasoningTokens:4096}}).reason,'reasoning-long')
  assert.equal(disciplinePause(c),undefined)
})
test('live alerts are attempt-local, order-sensitive, and never commit decisions',()=>{
  const rec={}
  const send=(attemptId,type,index,text)=>observeStream(rec,{attemptId,type,index,chunk:{type:'reasoning-delta',index:0,text}})
  send('a','start');send('a','chunk',0,repeated)
  assert.equal(liveSignal(rec),'reasoning-repeat')
  send('b','start');send('a','chunk',1,repeated)
  send('b','chunk',1,repeated)
  assert.equal(liveSignal(rec),null)
  send('c','start');send('c','chunk',0,repeated);send('c','end',1)
  assert.equal(liveSignal(rec),null)
  send('d','start');send('d','chunk',0,changing.repeat(5))
  assert.equal(liveSignal(rec),'reasoning-long')
  dropStream(rec)
  assert.equal(liveSignal(rec),null)
  assert.deepEqual(rec,{})
})
test('batch identity survives key ordering, result order and request permutations; stale slots stay addressable',()=>{
  const c=fresh()
  for (let i=0;i<5;i++) {
    const a=[i%2?{offset:2,path:'a'}:{path:'a',offset:2}]
    const rows=[a,['b'],['vary'+i]]
    step(c,i%2?rows.reverse():rows)
  }
  assert.deepEqual(disciplineStatus(c).slots,[1,2])
  assert.match(efficiencyHint(c),/第1、2项/)
  assert.equal(disciplinePause(c),undefined)
  const same=[[{path:'a',offset:2}],['b']]
  for (let i=1;i<=5;i++) {
    step(c,same.reverse())
    assert.equal(disciplinePause(c),i<5?undefined:'read-loop')
  }
  resetDiscipline(c)
  assert.equal(disciplinePause(c),undefined)
  assert.doesNotMatch(JSON.stringify(c),/constant/)
})
test('unsafe comparisons, attempted refresh, partial settlement and meaningful progress break the streak',()=>{
  for (const [rows,opts] of [
    [[['a',null]]],[[['a','results','read',{valid:false}]]],[[['a','output capped']]],
    [[['a','x'.repeat(17000)]]],[[['a','constant ']]],[[['a','x','write']]],[[['a','x','pwsh']]],
    [[[{n:Infinity}]]],[[['a'],['b',null]]],[[['a']],{human:true}],[[['a']],{rules:{refresh:true}}],
    [[['a']],{complete:false}],[[['a']],{interrupted:true}]
  ]) {
    const c=fresh()
    for (let i=0;i<4;i++) step(c,[['a']])
    step(c,rows,opts)
    step(c,[['a']])
    assert.equal(disciplinePause(c),undefined)
  }
  const c=fresh()
  for (let i=0;i<4;i++) step(c,[['a']])
  c.milestones++
  assert.equal(step(c,[['a']]).reason,null)
})
test('volatile lookups, duplicate slots, wide batches and alternating cycles are advisory',()=>{
  for (const [rows,reason] of [
    [[['a','x','web_search']],'partial-batch'],[[['a'],['a']],'duplicate-batch']
  ]) {
    const c=fresh()
    for (let i=0;i<8;i++) step(c,rows)
    assert.equal(disciplineStatus(c).reason,reason)
    assert.equal(disciplinePause(c),undefined)
  }
  const c=fresh()
  assert.equal(step(c,Array.from({length:7},(_,i)=>['r'+i])).reason,'wide-batch')
  for (let i=0;i<6;i++) step(c,[['z'+(i%2)]])
  assert.equal(disciplineStatus(c).reason,'read-cycle')
  assert.equal(disciplinePause(c),undefined)
})
test('off, shadow and assist have distinct effects without automatic pauses',()=>{
  for (const mode of ['off','shadow','assist','invalid']) {
    const c=fresh(mode)
    for (let i=0;i<7;i++) step(c,[['a']])
    assert.equal(!!disciplineStatus(c).reason,['shadow','assist'].includes(mode))
    assert.equal(!!efficiencyHint(c),mode==='assist')
    assert.equal(disciplinePause(c),undefined)
  }
})
test('narrow self-contained text scope: stop silent excursions, not file/verification work or quotes',()=>{
  const state=text=>({requests:[{text,clauses:[],seq:0}]})
  const rules=taskRules(state('请润色以下文字：今天的天气很好。'))
  assert.equal(rules.simpleText,true)
  const c=fresh()
  for(let i=1;i<=3;i++) {
    assert.equal(step(c,[['vary'+i]],{rules}).reason,'unneeded-tools')
    assert.equal(disciplinePause(c),i===3?'tool-drift':undefined)
  }
  for (const task of ['请翻译文件：a.txt','翻译并查证：术语','项目要求：翻译以下内容','请润色：保存到文件']) {
    assert.equal(taskRules(state(task)).simpleText,false)
  }
  assert.equal(policyDenial(state('请翻译：\n不要调用工具。'),{name:'read'}),undefined)
  assert.match(policyDenial(state('请不要调用任何工具，只改写正文。'),{name:'read'}),/continuous:scope/)
})
