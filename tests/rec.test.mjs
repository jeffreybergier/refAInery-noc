import test from 'node:test';
import assert from 'node:assert/strict';
import { listenForWebListeners } from '../source/web.js';
import { createPatStore } from '../source/pats.js';

// @relation(RF-SWT-REC-004, scope=line, role=Test)
test('REC only through the normal HELM boundary; explicit reading receipts',async t=>{
  const pat=`rfn_${'e'.repeat(64)}`;
  const pats=createPatStore(()=>[pat]); await pats.refresh(); t.after(pats.close);
  const id='a'.repeat(64), operationId='op-00000001', calls=[];
  const cursor='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee:1';
  let online=true,bad=false,malformed=false;
  const hub={callModule(role,method,p){
    calls.push([role,method,p]);
    if (!online) return {status:503};
    if (method==='rec.read') return {result:{...p,accepted:!bad,cursor:malformed?'broken':cursor}};
    if (method==='rec.bodies') return {result:{bodies:[{ref:malformed?'0'.repeat(64):id,body:'story'}]}};
    return {result:{snapshot:true,reset:false,cursor,rows:malformed?[{type:'item',id,read:'no'}]:[],more:false}};
  }};
  const web=await listenForWebListeners({port:0,localPort:0,pats,hub}); t.after(web.close);
  const origin=`http://127.0.0.1:${web.local.port}`, local=origin+'/api/rec/', remote=`http://127.0.0.1:${web.web.port}/api/rec/`;
  const headers={origin,'content-type':'application/json','x-refainery-request':'rec-read'};
  const write=(data,extra={})=>fetch(local+'read',{method:'POST',headers:{...headers,...extra},body:JSON.stringify(data)});
  const op={operationId,id,read:true};
  assert.equal((await fetch(remote+'sync')).status,401);
  assert.equal((await write(op,{origin:'https://other.example'})).status,403);
  assert.equal((await write(op,{'x-refainery-request':''})).status,403);
  assert.equal((await write({...op,read:'true'})).status,400);
  assert.equal((await fetch(local+'media?id='+id+'&asset=bad')).status,400);
  assert.equal(calls.length,0);
  assert.equal((await fetch(remote+'sync',{headers:{authorization:'Bearer '+pat}})).status,200);
  assert.equal((await fetch(local+'bodies?refs='+id)).status,200);
  assert.deepEqual(calls.at(-1),['rec','rec.bodies',{refs:[id]}]);
  assert.equal((await write(op)).status,200); assert.deepEqual(calls.at(-1),['rec','rec.read',op]);
  malformed=true;
  assert.equal((await write(op)).status,502);
  assert.equal((await fetch(local+'sync')).status,502);
  assert.equal((await fetch(local+'bodies?refs='+id)).status,502);
  malformed=false;bad=true;assert.equal((await write(op)).status,502);
  online=false;assert.equal((await fetch(local+'sync')).status,503);
  hub.moduleConfigured=()=>false;
  assert.equal((await fetch(local+'sync')).status,404);
  assert.equal((await fetch(local+'receipt?operationId='+operationId)).status,503);
  assert.equal((await write(op)).status,503);
  hub.moduleConfigured=()=>true;
  hub.callModule=()=>({status:404});
  assert.equal((await fetch(local+'receipt?operationId='+operationId)).status,404);
  assert.equal((await write(op)).status,409);
});
