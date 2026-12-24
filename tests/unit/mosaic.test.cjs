"use strict";
const test=require("node:test"), assert=require("node:assert/strict");
require("../../web/lib/mosaic.ts");
const {render}=globalThis.PlateMosaic;
let active=0,closed=0;
// 只模拟浏览器解码与像素缓冲；投影和混合来自真实渲染器。
globalThis.createImageBitmap=async file=>{
  assert.equal(active,0);active++;
  return {...file, close(){active--;closed++;}};
};
globalThis.document={createElement(){
  const canvas={getContext(){return {
    drawImage(b){canvas.data=b.data;},
    getImageData(){return {data:canvas.data};},
    createImageData(w,h){return {data:new Uint8ClampedArray(4*w*h)};},
    putImageData(image){canvas.data=image.data;}
  };}};return canvas;
}};
function row(index,color=30,width=24,height=16){
  const data=Uint8ClampedArray.from({length:4*width*height},(_,i)=>i%4===3?255:color);
  return {index,imgW:width,imgH:height,file:{data,width,height},H:[[1,0,0],[0,1,0],[0,0,1]]};
}
const shift=(tx,ty=0)=>({cos:1,sin:0,tx,ty});
const pixel=(m,x,y,c=0)=>m.canvas.data[4*(x+y*m.canvas.width)+c];
test("单图像素中心、放缩与排除",async()=>{
  const a=row(0);a.file.data[0]=99;
  const s=await render([a,{...row(1),excluded:true}],{});
  assert.deepEqual(s.bounds,{minX:0,minY:0,maxX:24,maxY:16});
  assert.deepEqual(s.canvas.data,a.file.data);assert.equal(s.seams.length,1);
  const m=await render([a],{},{maxSide:12});assert.equal(m.canvas.width,12);assert.equal(m.mmPerPx,2);
  assert.equal(pixel(m,0,0),47);
});
test("平移后重叠区按距图边羽化，光度差不作几何误差",async()=>{
  const m=await render([row(1,100),{...row(0,20),primary:true}],{transforms:{1:shift(12)}});
  assert.equal(m.canvas.width,36);assert.equal(pixel(m,2,4),20);assert.equal(pixel(m,32,4),100);
  assert.equal(pixel(m,16,8),60);assert(pixel(m,12,8)<pixel(m,23,8));
  assert.equal(m.seams[1].source,1);assert.equal(m.seams[1].overlapRatio,.5);
  assert.equal(m.seams[1].meanAbsDiff,80);assert.equal(m.seams[1].overlapPixels,192);
});
test("旋转和平面单应方向正确，负坐标可用",async()=>{
  const a=row(0);a.H=[[2,0,2],[0,2,4],[0,0,1]];a.file.data[0]=222;
  const s=await render([a],{transforms:{0:{cos:0,sin:1,tx:0,ty:0}}});
  assert.deepEqual(s.bounds,{minX:-6,minY:-1,maxX:2,maxY:11});assert.equal(pixel(s,15,0),222);
});
test("拒绝断开、透明重叠；接受最后一张补齐的链",async()=>{
  const transforms={0:shift(0),1:shift(28),2:shift(14)};
  await assert.rejects(render([row(0),row(1)],{transforms}),/无重叠/);
  const m=await render([row(0),row(1),row(2)],{transforms});assert.equal(m.canvas.width,52);
  const b=row(2);for(let i=0;i<b.file.data.length;i+=4)if(i/4%24<10)b.file.data[i+3]=0;
  await assert.rejects(render([row(0),b],{transforms}),/无重叠/);
});
test("极点、无效尺度、尺寸失配及取消均不遗留解码资源",async()=>{
  const a=row(0);a.H[2][0]=.05;await assert.rejects(render([a],{}),/极点/);
  await assert.rejects(render([row(0)],{transforms:{0:{...shift(0),cos:2}}}),/刚性/);
  const before=closed;await assert.rejects(render([{...row(0),imgW:22}],{}),/尺寸/);
  assert.equal(active,0);assert.equal(closed,before+1);
  await assert.rejects(render([row(0)],{},{signal:AbortSignal.abort()}),/取消/);
});
test("零畸变保持像素，径向畸变改变实际覆盖",async()=>{
  const a=row(0,50,64,64);a.cam={fx:64,fy:64,cx:32,cy:32};a.dist={};
  const raw=await render([a],{});assert.deepEqual(raw.canvas.data,a.file.data);
  a.dist={k1:.2,k2:.01,p1:.002,p2:-.002};const corrected=await render([a],{});
  assert(corrected.bounds.minX>0);assert.equal(pixel(corrected,0,0,3),0);assert.equal(pixel(corrected,32,32),50);
});
test("失败解和跨组照片不允许合成",async()=>{
  await assert.rejects(render([row(0)],{ok:false}),/配准未通过/);
  await assert.rejects(render([{...row(0),group:1},{...row(1),group:2}],{}),/同组/);
});