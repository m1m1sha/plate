const test=require("node:test"), assert=require("node:assert/strict");
require("../../web/lib/line-edit.ts");require("../../web/lib/target-generator.ts");
const {plan,apply}=PlateLineEdit;
const h=x=>({edge:[[0,0],[10,0]],point:[x,0]});
const v=x=>({edge:[[x,-5],[x,5]],point:[x,-4]});
test("定长延长、延至边界和交接不修改输入",()=>{
  const a=h(9);assert.deepEqual(plan("extend",a,null,2).edges[0][1],[12,0]);
  assert.deepEqual(plan("reach",v(12),a).edges[1][1],[12,0]);
  assert.deepEqual(plan("meet",a,v(12)).edges,[[[0,0],[12,0]],[[12,0],[12,5]]]);assert.equal(a.edge[1][0],10);
});
test("按交点两侧修剪，拒绝翻转、共线及退化",()=>{
  assert.deepEqual(plan("trim",v(8),h(7)).edges[1],[[8,0],[10,0]]);
  assert.deepEqual(plan("trim",v(8),h(9)).edges[1],[[0,0],[8,0]]);
  for(const result of [plan("meet",v(2),v(4)),plan("meet",h(1),v(20)),plan("trim",v(12),h(2)),plan("extend",h(4),null,-1),plan("meet",h(3),h(8)),plan("meet",h(9),v(20000))])assert.equal(result.ok,false);
});
test("折线修剪不拖动相邻段",()=>{
  const pts=[[0,0],[10,0],[10,12]],list=[{points:pts,closed:false}];
  apply([{path:{list,index:0,n:2,pts,closed:false},i:0,edge:pts.slice(0,2)}],[[[0,0],[8,0]]]);
  assert.deepEqual(list.map(x=>x.points),[[[0,0],[8,0]],[[10,0],[10,12]]]);
});
for(const [fmt,w,h] of [["A3",297,420],["A4",210,297]])test(fmt+" 矢量输出页数、物理尺寸、xref",()=>{
  assert(PlateTargets.svg(fmt).includes(`width="${w}mm" height="${h}mm"`));
  for(const multi of [false,true]){
    const pdf=PlateTargets.pdf(fmt,multi),n=multi?4:1;
    assert.equal(pdf.split("/Type /Page ").length,n+1);
    assert.equal(pdf.split(`/MediaBox [0 0 ${(w*72/25.4).toFixed(5)} ${(h*72/25.4).toFixed(5)}]`).length,n+1);
    const x=Number(pdf.split("startxref\n")[1].split("\n")[0]),rows=pdf.slice(x).split("\n");assert.equal(rows[0],"xref");
    for(let i=1;i<Number(rows[1].split(" ")[1]);i++)assert(pdf.slice(Number(rows[i+2].slice(0,10))).startsWith(i+" 0 obj"));
  }
});