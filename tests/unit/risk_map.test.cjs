// node --test scripts/eval/risk_map.test.cjs
const test=require("node:test"),assert=require("node:assert/strict");
global.window={};
require("../../web/lib/risk-map.ts");
const {draw,describe}=window.PlateRiskMap;
const ring=[[0,0],[500,0],[500,100],[100,100],[100,400],[0,400]];
const wb=()=>({H:[[2,0,0],[0,1,0],[0,0,1]],hull:[[0,0],[100,0],[100,100],[0,100]],
  auto:{outer:ring.map((p,i)=>[p,ring[(i+1)%ring.length]])}});
function context(){
  let path=[];
  return {clips:[],colors:new Set(),save(){this.saved=true},restore(){this.saved=false},
    beginPath(){path=[]},moveTo(x,y){path.push([x,y])},lineTo(x,y){path.push([x,y])},
    closePath(){},clip(){this.clips.push(path)},fill(){this.colors.add(this.fillStyle)}};
}
test("凹形模板精确裁剪并保持裁剪视图与旋转",()=>{
  const c=context(), w=wb(), rotate=([x,y])=>[-y,x];
  w.cropOnly=true;w.crop=[10,10,60,60];draw(c,w,rotate);
  assert.deepEqual(c.clips[0],ring.map(rotate));assert.equal(c.clips.length,2);
  assert.equal(c.saved,false);assert.equal(c.colors.size,3);
  assert.match(describe(w,[200,200]),/模板外/);assert.match(describe(w,[100,200]),/外推/);
});
test("外推距离与弱向采样不声称误差；补拍优先级",()=>{
  const w=wb();assert.match(describe(w,[50,50]),/覆盖内.*1[.]00 px[/]mm/);
  assert.match(describe(w,[350,50]),/外推距离约 250 mm/);
  assert.match(describe(w,null),/优先补拍模板右/);assert.doesNotMatch(describe(w,null),/±|达标|误差/);
  w.H[2][0]=.004;assert.match(describe(w,[350,50]),/低于标靶参考/);
  w.imgW=20;assert.match(describe(w,[350,50]),/原图之外/);
});
test("开环、退化标靶及异常投影均不误报正常",()=>{
  const w=wb();w.auto.outer.pop();assert.match(describe(w),/闭合/);
  w.segments={outer:[{closed:true,points:ring}]};assert.match(describe(w),/补拍/);
  w.H[2][2]=0;assert.match(describe(w),/无法计算/);w.hull=[];assert.match(describe(w),/覆盖未知/);
});
test("比对或导出时完全不接触画布",()=>{
  for(const mode of ["compare","exporting"])draw(null,{...wb(),[mode]:true},null);
});