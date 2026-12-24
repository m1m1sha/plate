const test=require("node:test"),assert=require("node:assert/strict");
require("../../web/lib/edge-quality.ts");
const {measure,recommend}=PlateEdges;
const identity={cos:1,sin:0,tx:0,ty:0};
function row(index){
  const points=[[20,20],[140,20],[140,100],[20,100]];
  return {index,group:1,primary:!index,sheets:[],snapshot:{auto:{outer:points.map((p,i)=>[p,points[(i+1)%4]])},segments:{outer:[]}}};
}
function scene(blur,k=1,hole=false){
  const w=160/k,h=120/k,data=new Uint8ClampedArray(w*h*4);
  for(let j=0;j<h;j++)for(let i=0;i<w;i++){
    const x=(i+.5)*k,y=(j+.5)*k,d=Math.min(x-20,140-x,y-20,100-y);
    const t=blur?Math.min(1,Math.max(0,.5+d/blur)):Number(d>=0);
    const g=30+180*t;data.set([g,g,g,hole&&x<100?0:255],(j*w+i)*4);
  }
  return {canvas:{width:w,height:h,getContext:()=>({getImageData:()=>({data})})},bounds:{minX:0,minY:0},mmPerPx:k};
}
function picks(a,b,transform=identity,tolerance=2,source=scene(0)){
  return recommend([a,b],{0:measure(scene(8),a),1:measure(source,b)},{1:transform},{tolerance});
}
test("清晰补拍优于模糊主图，保持图形不变",()=>{
  const a=row(0),b=row(1),before=structuredClone([a,b]);const list=picks(a,b);
  assert.equal(list.length,4);assert.deepEqual([a,b],before);
  for(const p of list){assert.equal(p.edge,p.sourceEdge);assert(p.after.sharpness>p.before.sharpness);assert(p.gain>10);assert(p.reason.includes("支撑"));}
  assert.equal(picks(a,b,identity,2,scene(8)).length,0);
});
test("按正射图物理采样校正清晰度，不将低分辨率误判为改善",()=>{
  const a=row(0),fine=measure(scene(8,.5),a),normal=measure(scene(8),a);
  assert(Math.abs(fine.edges[0].transitionMm-normal.edges[0].transitionMm)<.3);
  assert.equal(picks(a,row(1),identity,2,scene(8,2)).length,0);
});
test("剔除纸张遮挡、透明区和外框不对应",()=>{
  const a=row(0),b=row(1);b.sheets=[[[30,10],[100,10],[100,30],[30,30]]];
  assert(measure(scene(0),b).edges[0].occlusion>.5);assert(!picks(a,b).some(o=>o.edge===0));
  assert(!picks(a,b,identity,2,scene(0,1,true)).some(o=>o.edge===3));
  assert.equal(picks(a,b,{...identity,tx:5,ty:5}).length,0);
});
test("主图锁定、排除、跨组、修改和过期证据均不推荐",()=>{
  for(const change of [(a,b)=>a.snapshot.auto.modified=true,(a,b)=>a.snapshot.segments.outer.push({}),(a,b)=>b.excluded=true,(a,b)=>b.group=3,(a,b)=>b.snapshot.auto.modified=true]){
    const a=row(0),b=row(1);change(a,b);assert.deepEqual(picks(a,b),[]);
  }
  const a=row(0),b=row(1),m=[measure(scene(8),a),measure(scene(0),b)];
  b.snapshot.auto.outer[0][0][0]+=.05;assert(!recommend([a,b],m,{1:identity},{}).some(o=>o.edge===0));
});
test("刚性旋转、容差、部分覆盖和多义匹配",()=>{
  const a=row(0),b=row(1);b.snapshot.auto.outer=[[[140,20],[140,100]]];
  const t={cos:0,sin:1,tx:160,ty:-119.5};
  assert.equal(picks(a,b,t)[0].edge,0);assert.deepEqual(picks(a,b,t,.4),[]);
  b.snapshot.auto.outer.push(b.snapshot.auto.outer[0]);assert.deepEqual(picks(a,b,t),[]);
});