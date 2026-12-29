import test from 'node:test'
import assert from 'node:assert/strict'
import {extractClaims, factDebt, remember, validateProjection} from '../facts.js'
import {resetDerived} from '../memory.js'

function setup(){
 const c={cwd:process.cwd(),generation:0,inputGeneration:0,testGeneration:0,testSeq:3,artifacts:new Set(),modules:[],facts:{revision:0,files:[],suites:[{runner:'pytest',seq:3,generation:0,full:true,passed:true,count:42,total:45}]}}
 const event=(seq)=>({seq,data:{message:{isError:false}}})
 const read=(name,seq,text)=>remember(c,{name:'read',arguments:{file_path:name}},event(seq),{kind:'lookup',valid:true,wholeRead:true,args:{file_path:name},text},0)
 const write=(name,seq)=>{c.artifacts.add(name);remember(c,{name:'write',arguments:{path:name}},event(seq),{kind:'write',valid:true,paths:[name],args:{path:name}},0)}
 return {c,event,read,write}
}

test('captures denominators and pass percentages; excludes historical results',()=>{
 const {c}=setup()
 for(const [text,valid] of [
  ['pytest 42/45 项测试全部通过。',false],
  ['pytest 42/45 项测试通过。',true],
  ['pytest 42/99 项测试全部通过。',false],
  ['pytest 42/45 项测试通过，测试通过率93.3%。',true],
  ['pytest 42/45 项测试全部通过，测试通过率100%。',false],
  ['测试结果：通过率100%。',false],
  ['pytest 99 passed (previously 42 passed)',false],
 ]) {
  const claims=extractClaims(text)
  const debt=claims.length?factDebt(c,claims):'missing claim'
  assert.equal(!debt,valid,text+' -> '+debt)
 }
})

test('discovery output cannot replace a successful test result',()=>{
 const {c,event}=setup()
 remember(c,{name:'pwsh',arguments:{command:'pytest --collect-only'}},event(9),{
  kind:'shell',valid:true,checked:true,outcome:'probe',suite:{runner:'pytest',args:'--collect-only',test:true},args:{},text:'42 tests collected'
 },0)
 assert.equal(c.facts.suites.length,1)
 assert.equal(c.facts.suites[0].seq,3)
 assert.equal(factDebt(c,extractClaims('pytest 42 passed')), '')
})

test('a report contradiction survives 96 later reads and user-derived fact cache resets',()=>{
 const {c,write,read}=setup()
 write('DELIVERY.md',8)
 read('DELIVERY.md',9,'1: pytest 42/99 项测试全部通过。')
 assert.match(factDebt(c),/delivery\.md.*不能证明该测试总数/)
 for(let i=0;i<110;i++)read('src/f'+i+'.py',10+i,'1: content')
 assert.equal(c.facts.files.length,96)
 assert.equal(c.facts.files.some(x=>x.path==='delivery.md'),true, 'open report evidence survives read-history pressure')
 assert.match(factDebt(c),/未解决交付冲突/)
 resetDerived(c)
 assert.match(factDebt(c),/不能证明该测试总数/)
 resetDerived(c)
 assert.match(factDebt(c),/未解决交付冲突/)
 c.facts={revision:0,files:[],suites:[{runner:'pytest',seq:3,generation:0,full:true,passed:true,count:42,total:45}]}
 // A complete later read with a corrected, evidence-compatible statement settles it.
 read('DELIVERY.md',200,'1: pytest 42/45 项测试通过。')
 assert.equal(factDebt(c),'')
 assert.equal(c.obligations.length,0)
})

test('an explicit retraction can clear a stale report conflict after complete readback',()=>{
 const {c,write,read}=setup()
 write('REPORT.md',10)
 read('REPORT.md',11,'1: pytest 99 passed')
 assert.ok(factDebt(c))
 // The factual claim was removed rather than reworded; the full read is the proof.
 write('REPORT.md',12)
 read('REPORT.md',13,'1: Tests are still running.')
 assert.equal(factDebt(c),'')
})

test('persistent obligations validate across a later human revision sequence',()=>{
 const {c,write,read}=setup()
 write('DELIVERY.md',8);read('DELIVERY.md',9,'pytest 99 passed')
 const checkpoint={...c,facts:{...c.facts,revision:1}}
 checkpoint.facts.suites=[]
 checkpoint.facts.files=[]
 assert.doesNotThrow(()=>validateProjection(checkpoint,20,1,15))
})
