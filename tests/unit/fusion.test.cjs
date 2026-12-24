const test=require("node:test"),assert=require("node:assert/strict");
require("../../web/lib/fusion.ts");
const {solve}=globalThis.PlateFusion;
const ring=p=>p.map((a,i)=>[a,p[(i+1)%p.length]]);
const anchors={1:[[[10,20],[0,0]],[[110,20],[100,0]],[[10,120],[0,100]]]};
function view(index,x=0,y=0,angle=0,shift=0){
  const c=Math.cos(angle),s=Math.sin(angle),p=([u,v])=>[x+c*u-s*v,y+s*u+c*v];
  const quad=[[0,0],[210,0],[210,297],[0,297]].map(p);
  const sheets=[{role_code:"TL",rotation_rad:angle,translation_mm:[x,y],markers_used:[0,1,2,3]}];
  const outer=ring([[0,shift],[600,shift],[600,400],[0,400]].map(p));
  const inner=[[[50,70+shift],[150,70+shift]],[[400,100],[500,100]]].map(e=>e.map(p));
  return {index,group:1,primary:index===0,excluded:false,res:{ok:true,paper:{format:"A4"},multitarget:{sheets}},sheets:[quad],snapshot:{auto:{outer,inner},segments:{outer:[],inner:[]}}};
}
test("固定靶旋转、闭环重排、反向内线、鲁棒联合，不修改输入",()=>{
  const a=view(0),b=view(1,20,30,.52,.9),c=view(2,0,0,0,.02);
  b.snapshot.auto.outer=ring(b.snapshot.auto.outer.map(e=>e[0]).reverse());
  b.snapshot.auto.inner.reverse().forEach(e=>e.reverse());
  const before=structuredClone([a,b,c]),r=solve([a,b,c]);
  assert(r.ok,r.reason);assert.deepEqual([a,b,c],before);
  assert(Math.abs(r.transforms[1].sin+Math.sin(.52))<1e-8);
  assert(r.auto.outer[0][0][1]>0&&r.auto.outer[0][0][1]<.2);
  assert(r.auto.inner[0][0][1]>70&&r.auto.inner[0][0][1]<70.2);
  assert.equal(r.seams.length,2);assert(r.seams.every(s=>s.maxMm>=s.rmsMm&&s.rmsMm>0));
});
test("误差反向跨视图冲突、容差下调、角色冲突均拒绝",()=>{
  const a=view(0),b=view(1,0,0,0,.8),c=view(2,0,0,0,-.8);
  assert(!solve([a,b,c]).ok);assert(!solve([a,b],{tolerance:.5}).ok);
  b.res.multitarget.sheets[0].role_code="TR";assert(!solve([a,b]).ok);
});
test("局部无完整外框的人工配准及局部内线",()=>{
  const a=view(0),b=view(1,10,20);b.sheets=[];b.snapshot.auto.outer=[];
  b.snapshot.auto.inner=[[[90,90],[150,90]]];
  const r=solve([a,b],{anchors});assert(r.ok,r.reason);assert.equal(r.seams[0].matchedInner,1);
  assert(Math.abs(r.transforms[1].tx+10)<1e-8);assert.deepEqual(r.auto.sizeMm,[600,400]);
  b.snapshot.auto.inner=[];assert(solve([a,b],{anchors}).ok);
  for(const bad of [anchors[1].slice(0,1),[anchors[1][0],anchors[1][0]],[...anchors[1],[[30,50],[500,60]]]])assert(!solve([a,b],{anchors:{1:bad}}).ok);
});
test("两条相邻局部边替换后重求交，与替换顺序无关",()=>{
  const a=view(0),b=view(1);b.snapshot.auto.inner=[];
  b.snapshot.auto.outer=[[[80,.3],[420,.3]],[[600.2,290],[600.2,50]]];
  const replacements=[0,1].map(edge=>({edge,source:1,sourceEdge:edge}));
  const r=solve([a,b],{replacements});assert(r.ok,r.reason);
  assert.deepEqual(r.auto,solve([a,b],{replacements:replacements.slice().reverse()}).auto);
  const [x,y]=r.auto.outer[0][1];assert(Math.abs(x-600.2)<1e-7&&Math.abs(y-.3)<1e-7);
  assert.deepEqual(r.auto.outer[1][0],[x,y]);assert(!solve([a,b],{replacements:[replacements[0],replacements[0]]}).ok);
  b.snapshot.auto.outer[0]=[[80,.5],[90,-.4]];assert(!solve([a,b],{replacements}).ok);
});
test("主图人工层保留，自动修订锁定，排除图片不参与",()=>{
  const a=view(0),b=view(1,0,0,0,.4),c=view(2);c.excluded=true;
  a.snapshot.auto.modified=true;a.snapshot.segments.inner.push({points:[[5,6],[7,8]],closed:false});
  const r=solve([a,b,c]);assert(r.ok,r.reason);assert.deepEqual(r.auto.outer,a.snapshot.auto.outer);
  assert.deepEqual(r.segments,a.snapshot.segments);assert(!r.transforms[2]);
  assert(!solve([a,c]).ok);b.group=2;assert(!solve([a,b]).ok);
});
test("错误尺度、失配与无效内线不通过",()=>{
  const a=view(0),b=view(1);b.res.printScale={approximate:true,factor:.8};assert(!solve([a,b]).ok);
  delete b.res.printScale;b.snapshot.auto.inner[0][1][0]+=10;assert(!solve([a,b]).ok);
  b.res.mismatch_assessment={block_mm_output:true};assert(!solve([a,b],{anchors}).ok);
  assert(!solve([a,a]).ok);assert(!solve([a,view(1)],{tolerance:0}).ok);
});
test("联合结果保留主图中共享的角点与内线端点",()=>{
  const a=view(0),b=view(1,0,0,0,.3);
  a.snapshot.auto.inner=[[[0,0],[100,70]],[[100,70],[400,70]]];
  b.snapshot.auto.inner=[[[0,.05],[100,70.1]],[[100,70.2],[400,70]]];
  const r=solve([a,b]);assert(r.ok,r.reason);
  assert.deepEqual(r.auto.outer[0][0],r.auto.inner[0][0]);
  assert.deepEqual(r.auto.inner[0][1],r.auto.inner[1][0]);
});