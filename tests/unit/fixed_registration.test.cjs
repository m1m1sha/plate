const test=require("node:test"), assert=require("node:assert/strict");
require("../../web/lib/fixed-registration.ts");
const {compare}=globalThis.PlateRegistration;
const edges=p=>p.map((a,i)=>[a,p[(i+1)%p.length]]);
function photo(slots=[0],angle=0,dx=0,dy=0){
  const c=Math.cos(angle),s=Math.sin(angle),move=([x,y])=>[c*x-s*y+dx,s*x+c*y+dy];
  const points=[[0,0],[1000,0],[1000,400],[400,300],[0,400]].map(move);
  const sheets=slots.map(i=>[[0,0],[210,0],[210,297],[0,297]].map(([x,y])=>move([x+i*500,y])));
  const poses=slots.map((v,i)=>({role_code:["TL","TR","BL","BR","C"][v],role:["TopLeft","TopRight","BottomLeft","BottomRight","Center"][v],markers_used:[0,1,2,3].map(k=>4*v+k),translation_mm:sheets[i][0].slice(),rotation_rad:angle}));
  return {sheets,res:{ok:true,paper:{format:"A4"},multitarget:{sheets:poses,paper_format:"A4"},markers:poses.flatMap(s=>s.markers_used.map(id=>({id})))},
    auto:{outer:edges(points),inner:[[[240,160],[530,170]],[[100,200],[220,220]]].map(e=>e.map(move))}};
}
test("有序毫米四角按角色匹配，恢复 other 到 reference 的无尺度变换",()=>{
  const a=photo([0,3,4]), b=photo([4,0],.71,82,-91);
  b.auto.outer=edges(b.auto.outer.map(e=>e[0]).reverse());b.auto.outer.push(b.auto.outer.shift());
  b.auto.inner.reverse().forEach(e=>e.reverse());const copy=structuredClone(b);
  const r=compare(a,b);assert.equal(r.ok,true,r.reason);assert.deepEqual(r.sharedRoles,["TL","C"]);
  assert(r.maxMm<1e-8&&r.sheetRmsMm<1e-8);assert.equal(r.transform.scale,1);
  assert(Math.abs(r.transform.rotationRad+.71)<1e-9);assert.deepEqual(b,copy);
});
test("单纸共用不等于同一实物，需外框且不能宣称身份",()=>{
  const a=photo(),b=photo();const r=compare(a,b);assert(r.ok&&!r.identityConfirmed);assert.match(r.reason,/单纸/);
  b.auto.outer=[];assert(!compare(a,b).ok);assert(!compare(a,photo([2])).ok);
});
test("纸张与角色错误、歧义、ID复用或失配不能放行",()=>{
  for(const f of [b=>b.res.paper.format="A3",b=>b.res.paper.ambiguous=true,b=>b.res.multitarget.sheets[0].role_code="BR",
    b=>b.res.multitarget.sheets[0].rotation_ambiguous=true,b=>b.res.multitarget.sheets[0].markers_used=[0],
    b=>b.res.multitarget.sheets[0].markers_used=[0,0],b=>b.res.markers.pop(),b=>b.sheets[0].reverse(),
    b=>b.sheets[0][0][1]=NaN,b=>b.res.selfcal={mismatch_suspected:true},b=>b.res.mismatch_assessment={block_mm_output:true}]){
    const b=photo();f(b);assert(!compare(photo(),b).ok,String(f));
  }
  assert(!compare(photo(),photo([0,0])).ok);assert(!compare(null,null).ok);
});
test("多纸相对漂移不静默取平均",()=>{
  const a=photo([0,3]),b=photo([0,3]);b.sheets[1].forEach(p=>p[0]+=8);b.res.multitarget.sheets[1].translation_mm[0]+=8;
  const r=compare(a,b);assert(!r.ok);assert(Math.abs(r.sheetMaxMm-4)<1e-8);
});
test("图纸偏移及尺寸漂移不因重估几何而被吸收",()=>{
  const a=photo(),b=photo();b.auto.outer=edges(b.auto.outer.map(([p])=>[p[0]*1.01,p[1]]));
  const r=compare(a,b);assert(!r.ok);assert.equal(r.outerMaxMm,10);assert.equal(r.transform.scale,1);
  b.auto.outer=edges(a.auto.outer.map(([p])=>[p[0]+1,p[1]]));assert(compare(a,b).ok);
});
test("内线冲突、重复、缺失及断环复核",()=>{
  const a=photo(),b=photo();b.auto.inner[0][1][0]+=3;assert.equal(compare(a,b).innerMaxMm,3);assert(!compare(a,b).ok);
  b.auto.inner[0]=b.auto.inner[1];assert(!compare(a,b).ok);b.auto.inner=[];assert(!compare(a,b).ok);
  a.auto.inner=[];assert(compare(a,b).ok);b.auto.outer[0][0]=[1,2];assert(!compare(a,b).ok);
});