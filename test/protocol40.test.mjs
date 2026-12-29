import test from 'node:test'
import assert from 'node:assert/strict'
import { join, relative } from 'node:path'
import { checkVerdict } from '../review-protocol.js'

const cwd='C:/project'
const file=join(cwd,'src','main.js')
const path=relative(cwd,file)
const plan=(targets=[ path ])=>({
  cwd, targets, index:0, requireInspection:true,
  pages:[[{id:'G',text:'deliver the change'},...targets.map((_,i)=>({id:'P'+(i+1),text:'changed artifact'}))]],
})
const result=(checks,observations)=>({ok:true,observations,text:JSON.stringify({
  verdict:'pass',summary:'Inspected the required source.',issues:[],evidence:['Observed target output.'],checks,
})})
const read=(text,range={start:1,end:1,eof:true})=>({seq:7,name:'read',path:file,text,range})

test('V4 rejects native presentation wrappers and bare line numbers as file-content proof',()=>{
  for(const quote of ['<type>file</type>','<content>','1:','1: <type>file</type>',
    '(Showing lines 1-1 of 30. Use offset=2 to continue.)','(End of file - total 1 lines)']) {
    assert.throws(()=>checkVerdict(result({G:'real payload',P1:quote},[read(`1: real payload\n\n${quote}`)]),plan()),/P1/,quote)
  }
  const accepted=checkVerdict(result({G:'real payload',P1:'1: real payload'},[read('1: real payload')]),plan())
  assert.deepEqual(accepted.coverage[1].lines,[1,1])
})

test('V4 empty-file and image anchors only satisfy the exact artifact row',()=>{
  const empty=read('(End of file - total 0 lines)',{start:1,end:0,eof:true})
  const independent={seq:6,name:'web_fetch',text:'independent evidence text'}
  assert.throws(()=>checkVerdict(result({G:'@empty',P1:'@empty'},[empty,independent]),plan()),/G/)
  assert.equal(checkVerdict(result({G:'independent evidence text',P1:'@empty'},[empty,independent]),plan()).coverage[1].anchor,'empty')
  const image={seq:8,name:'read_image',path:file,text:'',image:true}
  assert.throws(()=>checkVerdict(result({G:'@image',P1:'@image'},[image,independent]),plan()),/G/)
  assert.equal(checkVerdict(result({G:'independent evidence text',P1:'@image'},[image,independent]),plan()).coverage[1].tool,'read_image')
  const ordinary={...image,name:'read'}
  assert.throws(()=>checkVerdict(result({G:'change',P1:'@image'},[ordinary]),plan()),/P1/)
})

test('V4 rejects an envelope quote for a global requirement even when the same read is real',()=>{
  assert.throws(()=>checkVerdict(result({G:'<type>file</type>',P1:'1: real payload'},[
    read('<path>C:/project/src/main.js</path>\n<type>file</type>\n<content>\n1: real payload\n</content>'),
  ]),plan()),/G/)
})

test('integration requires independent files or a recognized successful check',()=>{
  const other=join(cwd,'lib','other.js')
  const p={...plan([path,relative(cwd,other)]),index:1,pages:[[],[{id:'I',text:'integration'}]]}
  const a=read('1: real payload'), b={...read('1: other module'),path:other}
  const check=obs=>checkVerdict(result({I:'real payload'},obs),p)
  assert.throws(()=>check([a,a]),/unmatched/)
  assert.throws(()=>check([a,{...b,text:'<content>'}]),/unmatched/)
  assert.equal(check([a,b]).coverage[0].id,'I')
  const cmd={name:'pwsh',seq:18,text:'14 passed'}
  assert.throws(()=>checkVerdict(result({I:'14 passed'},[cmd]),p),/unmatched/)
  assert.equal(checkVerdict(result({I:'14 passed'},[{...cmd,integration:true}]),p).coverage[0].id,'I')
})
