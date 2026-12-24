const test=require("node:test"), assert=require("node:assert/strict");
require("../../web/lib/print-scale.ts");
const calibrate=globalThis.PlatePrintScale.calibrate;
const single=format=>({paper:{format},multitarget:{sheets:[{}]}});
function sheet([l,t,r,b],clip=false){
  return ({minX,minY,maxX,maxY})=>{
    const w=maxX-minX,h=maxY-minY,gray=new Uint8Array(w*h).fill(41),valid=new Uint8Array(w*h).fill(1);
    for(let y=0;y<h;y++){
      if(y+minY>=t&&y+minY<b)gray.fill(201,y*w+l-minX,y*w+r-minX);
      if(clip)valid.fill(0,y*w,y*w+l-minX+6);
    }
    return {w,h,gray,valid,origin:[minX,minY],mmPerPx:1};
  };
}
for(const [fmt,w,h] of [["A3",297,420],["A4",210,297]]){
  test(fmt+" 标准版面不能仅凭纸边判定绝对大小",()=>{
    const result=calibrate(single(fmt),"auto",sheet([0,0,w,h]));
    assert.equal(result.classification,"nominal");assert.equal(result.factor,1);
    assert.match(result.note,/实测/);
  });
  test(fmt+" 版心缩印需要外部纸型才能校准",()=>{
    const image=sheet([-20,-28,w+20,h+28]);
    const guess=calibrate(single(fmt),"auto",image);
    assert.equal(guess.classification,"reduced");assert.equal(guess.factor,1);assert(guess.approximate);
    const known=calibrate(single(fmt),"auto",image,fmt);
    assert(Math.abs(known.factor-w/(w+40))<.01);assert(known.approximate);
  });
  test(fmt+" 纸张裁切、偏心、无对比时不擅自改尺度",()=>{
    for(const raster of [sheet([0,0,w,h],true),sheet([-25,0,w,h]),()=>null,()=>({gray:new Uint8Array(10),w:2,h:5})]){
      const r=calibrate(single(fmt),"auto",raster);
      assert.equal(r.classification,"ambiguous");assert.equal(r.factor,1);assert(r.approximate);
    }
  });
}
test("四张历史纸边剖面：A4 先验只适用特定版心，并可显式覆盖",()=>{
  for(const box of [[12,25,283,397],[14,27,281,394],[14,27,281,394],[13,26,282,395]]){
    const image=sheet(box), r=calibrate(single("A3"),"auto",image);
    assert.equal(r.classification,"legacy-a4");assert(r.factor>.77&&r.factor<.82);assert(r.approximate);
    assert.match(r.note,/先验/);assert.equal(calibrate(single("A3"),"native",image).factor,1);
    assert(calibrate(single("A3"),"auto",image,"A3").factor>1);
  }
});
test("歧义与多纸不使用单纸先验，A3 排布仅在显式指定 A4 时按对应纸型缩放",()=>{
  const r=single("A3"), image=sheet([0,0,297,420]);
  assert(Math.abs(calibrate(r,"auto",image,"A4").factor-1/Math.SQRT2)<.01);
  r.paper.ambiguous=true;assert.equal(calibrate(r,"auto",image).classification,"ambiguous");
  r.paper.ambiguous=false;r.multitarget.sheets.push({});
  assert.equal(calibrate(r,"auto",()=>{throw Error("不可分析多纸");}).classification,"multi");
});