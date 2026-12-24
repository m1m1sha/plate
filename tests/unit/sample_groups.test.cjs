"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
require("../../web/lib/sample-groups.ts");
const {create,fingerprint,similar,candidates,byEstimate}=globalThis.PlateSampleGroups;
const poly=[[0,0],[400,0],[450,80],[180,175],[0,125]];
function fp(p=poly,inner=[]){
  return fingerprint({auto:{outer:p.map((a,i)=>[a,p[(i+1)%p.length]]),inner},segments:{outer:[],inner:[]}});
}
test("rotated, translated, reversed and cyclic outlines",()=>{
  const q=poly.map(([x,y])=>[10-y,x+41]).reverse();
  assert(similar(fp(),fp(q.slice(1).concat(q.slice(0,1)))));
  assert(!similar(fp(),fp(poly.map(([x,y])=>[1.1*x,y]))));
  assert(!similar(fp(),fp([[0,0],[400,0],[450,80],[150,170],[0,125]])));
});
test("ambiguous, incomplete and inconsistent geometry is not a candidate",()=>{
  assert.equal(fp(poly.slice(0,4)),null);
  assert.equal(fp([...[...poly].slice(0,4),[NaN,125]]),null);
  assert.equal(fingerprint({auto:{outer:[[[0,0],[1,0]],[[1,0],[1,1]],[[1,1],[0,2]]]},segments:{outer:[]}}),null);
  assert(!similar(fp(poly,[[[0,0],[25,25]]]),fp(poly,[[[350,10],[375,35]]])));
});
test("suggestions never group automatically, excluded rows are ignored",()=>{
  const g=create(), rows=[0,1,2].map(index=>g.assign({index,res:{},fp:fp()}));
  g.normalize(rows);assert.deepEqual(candidates(rows[0],rows),[1,2]);
  assert.deepEqual(rows.map(r=>r.group),[1,2,3]);
  g.change(rows,new Set([1]),"exclude");assert.deepEqual(candidates(rows[0],rows),[2]);
  g.change(rows,new Set([0,2]),"create");assert.deepEqual(candidates(rows[0],rows),[]);
});
test("merge whole groups, append to existing group, split and recover primary without losing edits",()=>{
  const g=create(),rows=[0,1,2,3].map(index=>g.assign({index,res:{},snapshot:{size:index}}));
  const apply=(op,...ids)=>g.change(rows,new Set(ids),op);
  const main=()=>rows.filter(r=>r.primary).map(r=>r.index);
  apply("create",0,1);apply("create",2,3);apply("primary",1);
  assert.deepEqual(main(),[1,2]);apply("merge",0,3);assert.deepEqual(main(),[1]);
  rows.push(g.assign({index:4,res:{}},rows[0].group));g.normalize(rows);assert.deepEqual(main(),[1]);
  apply("exclude",1);assert.deepEqual(main(),[0]);apply("primary",1);assert.deepEqual(main(),[0]);
  apply("exclude",1);apply("primary",1);apply("split",1,3);assert.deepEqual(main(),[0,1,3]);
  assert.equal(rows[1].snapshot.size,1);assert.equal(rows[0].group,rows[4].group);
  rows[0].res=null;g.normalize(rows);assert.deepEqual(main(),[1,2,3]);
});
test("estimates descend; zero is known, null and failed sort last",()=>{
  const items=[null,1,3,0,3,undefined].map((estimate,index)=>({index,assessment:estimate===undefined?null:{estimate}}));
  assert.deepEqual(items.sort(byEstimate).map(r=>r.index),[2,4,1,3,0,5]);
});