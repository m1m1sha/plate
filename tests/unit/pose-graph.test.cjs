const test=require("node:test"), assert=require("node:assert/strict");
require("../../web/lib/pose-graph.ts");
const {solve}=globalThis.PlateGraph;
const rows=[{index:9},{index:4,primary:true},{index:7}];
const coords=[[-100,-50],[-100,50],[100,-50],[100,50]];
const rotate=([x,y],t)=>[x*Math.cos(t)-y*Math.sin(t),x*Math.sin(t)+y*Math.cos(t)];
const link=(a,b,x=0,t=0)=>({a,b,method:"features",pairs:coords.map(p=>[p,rotate(p,t).map((v,k)=>v+(k?0:x))])});
const close=(a,b,eps=1e-7)=>assert(Math.abs(a-b)<eps,`${a} ≠ ${b}`);
function reject(...args){const r=solve(...args);assert.equal(r.ok,false);assert(r.reason);assert(!r.transforms);}
test("链式连接、反向边和非零主图编号恢复局部到主图变换",()=>{
  const links=[link(9,7,300,.4),link(4,7,200,-.2)], before=structuredClone(links);
  const r=solve(rows,links);assert(r.ok,r.reason);assert.deepEqual(links,before);
  assert.deepEqual(r.transforms[4],{cos:1,sin:0,tx:0,ty:0});
  const t=r.transforms[9];close(t.cos,Math.cos(.6));close(t.sin,Math.sin(.6));
  close(t.tx,100*Math.cos(.2));close(t.ty,100*Math.sin(.2));close(r.maxMm,0);
  assert(r.warnings.some(w=>w.includes("闭环")));assert.equal(r.limitMm,1);
});
test("冗余闭环中分摊平移偏差，严格用户目标拒绝",()=>{
  const links=[link(4,7),link(7,9),link(9,4,1.5)];
  const r=solve(rows,links);assert(r.ok,r.reason);close(r.transforms[7].tx,.5);close(r.transforms[9].tx,1);
  for(const s of r.seams){close(s.maxMm,.5);close(s.rmsMm,.5);assert.equal(s.count,4);assert.equal(s.method,"features");}
  reject(rows,links,{tolerance:.49});reject(rows,[...links.slice(0,2),link(9,4,5)],{tolerance:50});
});
test("旋转闭环全局调整，不能放缩",()=>{
  const r=solve(rows,[link(4,7),link(7,9),link(9,4,0,.018)]);assert(r.ok,r.reason);
  for(const t of Object.values(r.transforms))close(Math.hypot(t.cos,t.sin),1);
  close(r.transforms[7].sin,Math.sin(.006));close(r.transforms[9].sin,Math.sin(.012));
  const bad=link(4,7);bad.pairs.forEach(p=>p[1][0]*=1.1);reject(rows,[bad,link(7,9)]);
});
test("单个坏点即使整体 RMS 很低仍被拒绝",()=>{
  const bad=link(4,7);for(let i=0;i<100;i++)bad.pairs.push([[i,75],[i,75]]);
  bad.pairs[0][1][1]+=2;reject(rows,[bad,link(7,9)]);
});
test("拒绝断图、退化、失配和非法拓扑，人工两点给出冗余提示",()=>{
  const a=link(4,7),b=link(7,9);
  for(const bad of [[],[a],[a,link(9,9)],[a,link(9,42)],[a,{...b,pairs:b.pairs.slice(0,2)}],[a,{...b,pairs:[b.pairs[0],...b.pairs]}],
    [a,{...b,pairs:[0,1,2].map(i=>[[i,1],[i,1]])}],[a,{...b,pairs:[[[1,2],[2,NaN]]]}]])reject(rows,bad);
  reject(rows,[a,b],{tolerance:0});reject(rows.map(r=>({...r,primary:false})),[a,b]);
  reject(rows.map(r=>({...r,group:r.index})),[a,b]);reject(rows.map(r=>({...r,res:{mismatch_assessment:{block_mm_output:true}}})),[a,b]);
  const r=solve(rows,[a,{...b,pairs:b.pairs.slice(0,2),method:"manual"}]);assert(r.ok);assert(r.warnings.some(w=>w.includes("两对")));
});