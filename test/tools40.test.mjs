import test from 'node:test'
import assert from 'node:assert/strict'
import {newController,observation,recordAction,readRange,observeReadCoverage,patchOutcome} from '../controller.js'
import {patchOperations} from '../mutations.js'
import {inputEpoch} from '../checks.js'

function apply(input,text,{isError=false}={}) {
  const c=newController('/workspace')
  c.step=1
  const call={id:'p',name:'apply_patch',arguments:{input},batch:1}
  const event={seq:10,data:{message:{toolCallId:'p',isError,content:[{type:'text',text}]}}}
  const obs=observation(call,{data:{message:{isError,content:[{type:'text',text}]}}})
  recordAction(c,call,event,obs,[],true,{})
  return {c,obs}
}
const patch=`*** Begin Patch
*** Add File: a.py
+x=1
*** Update File: b.py
@@
-x=1
+x=2
*** Add File: c.py
+x=3
*** End Patch`

test('parses patch intent with a two-ended move',()=>{
 assert.deepEqual(patchOperations('*** Begin Patch\n*** Update File: old\n*** Move to: new\n@@\n-x\n+y\n*** End Patch'),[{kind:'update',path:'old',destination:'new'}])
})
test('stopped patches track only completed operations; failed and skipped files stay absent',()=>{
 const text='Patch stopped after 1 of 3 operations.\nCompleted:\nA a.py\nFailed:\n- operation 2 (update b.py, patch line 4): mismatch\nNot executed:\n- operation 3 (add c.py)'
 const {c}=apply(patch,text)
 assert.deepEqual([...c.artifacts].sort(),['a.py'])
 assert.deepEqual([...c.dirty.keys()].sort(),['a.py'])
 assert.equal(c.unknownWrite,false)
 assert.equal(c.errors,1)
 assert.equal(c.dirty.get('a.py').patchStatus,'partial')
})
test('partially completed move records source and destination when native output confirms both',()=>{
 const input='*** Begin Patch\n*** Update File: old.py\n*** Move to: new.py\n@@\n-x\n+y\n*** End Patch'
 const text='Patch stopped after 0 of 1 operations.\nFailed:\n- operation 1 (update old.py -> new.py, patch line 2): denied\n  destination new.py was written; source old.py remains'
 const {c}=apply(input,text)
 assert.deepEqual([...c.artifacts].sort(),['new.py'])
 assert.deepEqual([...c.changedAt.keys()],['new.py'])
 assert.equal(c.dirty.size,2)
 assert.equal(c.unknownWrite,false)
})
test('unparseable patch outcome is unknown and cannot invent artifact success',()=>{
 const {c}=apply(patch,'tool interrupted')
 assert.equal(c.unknownWrite,true)
 assert.deepEqual([...c.artifacts],[])
 assert.equal(c.dirty.size,3)
 assert.ok([...c.dirty.values()].every(x=>x.patchStatus==='unknown'))
})
test('successful patch needs native success list for every operation',()=>{
 const yes='Success. Updated the following files:\nA a.py\nM b.py\nA c.py'
 assert.equal(patchOutcome(patch,yes).known,true)
 assert.equal(patchOutcome(patch,'Success. Updated the following files:\nA a.py').known,false)
 const {c}=apply(patch,yes)
 assert.deepEqual([...c.artifacts].sort(),['a.py','b.py','c.py'])
 assert.equal(c.unknownWrite,false)
})
test('readRange preserves total and identifies full EOF versus partial',()=>{
 assert.deepEqual(readRange('read',{offset:1,limit:8},'1: a\n(Showing lines 1-1 of 42. Use offset=2 to continue.)'),{start:1,end:1,total:42,eof:false,full:false})
 assert.equal(readRange('read',{offset:9},'9: b\n(End of file - total 42 lines)').eof,true)
 assert.equal(readRange('read',{offset:1},'(End of file - total 0 lines)').full,true)
})
test('read coverage merges segments and reports the first gap and repeats',()=>{
 const c=newController('/workspace')
 const a=observeReadCoverage(c,'src/a.py',{start:1,end:8,total:30,eof:false})
 observeReadCoverage(c,'src/a.py',{start:1,end:8,total:30,eof:false})
 observeReadCoverage(c,'src/a.py',{start:20,end:30,total:30,eof:true})
 assert.equal(a.repeats,1)
 observeReadCoverage(c,'src/a.py',{start:2,end:4,total:30,eof:false})
 assert.equal(a.repeats,2)
 assert.equal(a.nextOffset,9)
 assert.deepEqual(a.ranges,[[1,8],[20,30]])
 observeReadCoverage(c,'src/a.py',{start:9,end:19,total:30,eof:false})
 assert.equal(a.nextOffset,31)
 assert.equal(a.complete,true)
 assert.doesNotThrow(()=>JSON.stringify(c.readCoverage))
})
test('completeSuiteEpoch requires positive full, unskipped and unfiltered evidence',()=>{
 function run(command,text,isError=false){
  const c=newController('/workspace');c.step=1
  const call={id:'s',name:'pwsh',arguments:{command},batch:1}
  const event={seq:20,data:{message:{toolCallId:'s',isError,content:[{type:'text',text}]}}}
  const obs=observation(call,{data:{message:{isError,content:[{type:'text',text}]}}})
  recordAction(c,call,event,obs,[],true,{})
  return c.completeSuiteEpoch
 }
 assert.equal(run('pytest','42 passed'),0)
 assert.equal(run('pytest','collected 45 items\n42 passed'),-1)
 assert.equal(run('npm test','Test Suites: 1 passed\nTests: 17 passed, 17 total'),0)
 assert.equal(run('npm test','Tests: 17 passed, 19 total'),-1)
 assert.equal(run('pytest -k one','1 passed, 41 deselected'),-1)
 assert.equal(run('pytest','1 passed, 9 skipped'),-1)
 assert.equal(run('pytest','42 passed',true),-1)
 assert.equal(run('pytest --collect-only','42 tests collected'),-1)
 assert.equal(inputEpoch(newController('/workspace')),0)
})

test('legacy read coverage, bounded cache, and zero skipped summaries',()=>{
 const c=newController('/workspace');delete c.readCoverage
 for(let i=0;i<140;i++) observeReadCoverage(c,'a'+i,{start:1,end:1,total:1,eof:true})
 assert.equal(Object.keys(c.readCoverage).length,128)
 const call={id:'s',name:'pwsh',arguments:{command:'node --test'},batch:1}
 const text='# tests 2\n# pass 2\n# fail 0\n# skipped 0\n# todo 0'
 const event={seq:20,data:{message:{toolCallId:'s',isError:false,content:text}}}
 const obs=observation(call,event);recordAction(c,call,event,obs,[],true,{})
 assert.equal(c.completeSuiteEpoch,0)
})

test('unittest discovery is complete only for an unfiltered successful run',()=>{
 function epoch(command,text) {
  const c=newController('/workspace');c.step=1
  const call={id:'s',name:'pwsh',arguments:{command},batch:1}
  const event={seq:20,data:{message:{toolCallId:'s',isError:false,content:text}}}
  recordAction(c,call,event,observation(call,event),[],true,{})
  return c.completeSuiteEpoch
 }
 assert.equal(epoch('python -m unittest discover','...\nRan 3 tests in 0.012s\n\nOK'),0)
 assert.equal(epoch('python -m unittest discover -s tests','...\nRan 3 tests in 0.012s\n\nOK'),-1)
 assert.equal(epoch('python -m unittest discover','... skipped\nRan 3 tests in 0.012s\n\nOK (skipped=1)'),-1)
})

test('DSH error-marked stopped patch still records completed operations',()=>{
 const text='Patch stopped after 1 of 3 operations.\nCompleted:\nA a.py\nFailed:\n- operation 2 (update b.py, patch line 4): mismatch\nNot executed:\n- operation 3 (add c.py)'
 const {c}=apply(patch,text,{isError:true})
 assert.deepEqual([...c.artifacts],['a.py'])
 assert.deepEqual([...c.dirty.keys()],['a.py'])
 assert.equal(c.errors,1)
})
