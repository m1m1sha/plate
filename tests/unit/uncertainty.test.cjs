const test=require("node:test"),assert=require("node:assert/strict");
require("../../web/lib/uncertainty.ts");
const {analyze}=globalThis.PlateUncertainty;
function project(count=4,rms_px=.2){
  const sheets=[[0,0],[2000,0],[0,500],[2000,500]].slice(0,count).map((translation_mm,i)=>({
    translation_mm,is_reference:i===0,rotation_rad:0,cyclic_shift:1,markers_used:[0,1,2,3].map(j=>4*i+j)
  }));
  return {ok:true,paper:{format:"A4"},multitarget:{sheets,rms_px,paper_format:"A4",plane_to_image:[[1,0,120],[0,1,180],[0,0,1]]}};
}
const outline=(w=2300,h=800)=>({auto:{outer:[[[0,0],[w,0]],[[w,0],[w,h]],[[w,h],[0,h]],[[0,h],[0,0]]]}});
test("多纸联合约束，与固定误差门限和像素残差不同",()=>{
  const q=analyze(project(),outline());
  assert(q.mm>Math.SQRT1_2&&q.mm<3);assert.match(q.label,/多靶.*参考/);assert.match(q.detail,/非最大误差/);
  assert(analyze(project(4,.8),outline()).mm>q.mm);
  assert(analyze(project(1),outline()).mm>q.mm);
  assert(analyze(project(),outline(4800)).mm>q.mm);
  const r=project(2);r.multitarget.sheets[1].rotation_rad=.4;assert(Number.isFinite(analyze(r,outline()).mm));
});
test("统一实测纸距因子只应用一次，含已变换的几何",()=>{
  const r=project(),m=analyze(r,outline()).mm;r.printScale={factor:.8};
  const g=outline(1840,640);
  assert(Math.abs(analyze(r,g).mm/m-.8)<1e-8);
  g.H=[[1.25,0,120],[0,1.25,180],[0,0,1]];assert(Math.abs(analyze(r,g).mm/m-.8)<1e-8);
  g.segments={inner:[{points:[[80,100],[4800,100]]}]};assert(analyze(r,g).mm>m);
});
test("真实角标字段、循环角序及剔除角标；噪声只取自参与解算的角点",()=>{
  const r=project(2),g=outline();
  r.markers=Array.from({length:8},(_,id)=>{
    const [x,y]=[[180,266],[30,266],[30,31],[180,31]][id%4];
    return {id,corners_px:[[-19,19],[-19,-19],[19,-19],[19,19]].map(([a,b])=>[x+a+120+(id>=4?2000:0),y+b+180])};
  });
  r.multitarget.excluded_markers=[7];r.multitarget.sheets[1].markers_used.pop();
  const q=analyze(r,g);assert.match(q.detail,/28 个角点/);assert.match(q.detail,/0.100 px/);
  r.markers[7].corners_px[0][0]+=6;assert.equal(analyze(r,g).mm,q.mm);
  r.markers[2].corners_px[0][0]+=6;assert(analyze(r,g).mm>q.mm);
});
test("自标定使用校正解，显式提示模型风险",()=>{
  const r=project(),g=outline();r.selfcal={solution:structuredClone(r.multitarget),model:"FullBrown",mismatch_suspected:true,
    camera:{fx:3000,fy:3000,cx:1400,cy:650},coefficients:{k1:-.02,k2:.005,p1:.0005,p2:.0005}};
  r.multitarget.sheets=[];const q=analyze(r,g);assert(q.mm>0);assert.match(q.detail,/3 项畸变/);assert.match(q.detail,/风险/);
});
test("无几何、退化单应和自由度不足不能出值",()=>{
  const r=project(1);assert.equal(analyze(r,{}),null);assert.equal(analyze(null,outline()),null);
  assert.equal(analyze(r,{...outline(),H:[[1,0,0],[1,0,0],[0,0,1]]}),null);
  r.multitarget.sheets[0].markers_used=[0];assert.equal(analyze(r,outline()),null);
});