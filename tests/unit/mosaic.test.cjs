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
    getImageData(){return {data:canvas.data.slice()};},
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
test("逐纸预览保留共点、闭合路径和控制点，反投影不改原件",()=>{
  const h=[[2,.1,40],[.02,3,80],[.0001,.0002,1]],k=h.map(([x,y,z])=>[x/1.02,y/.99,z]);
  const p=[140,250],q=[80,30],r=[0,0],drawing={auto:{outer:[[p,q],[q,r]],inner:[[p,r]]},segments:{outer:[{closed:true,points:[p,q,r]}],inner:[{points:[q,p]}]}};
  const original=structuredClone(drawing);const mapped=PlateMosaic.projectDrawing(drawing,h,k,[p,q]);assert.deepEqual(drawing,original);assert.equal(mapped.controls[0],mapped.segments.outer[0].points[0]);assert.equal(mapped.auto.inner[0][0],mapped.controls[0]);assert.equal(mapped.segments.outer[0].closed,true);assert.notEqual(mapped.controls[0],p);assert(mapped.maxError<1e-8);
  assert(Math.hypot(mapped.controls[0][0]-142.8,mapped.controls[0][1]-247.5)<1e-8);const back=PlateMosaic.projectDrawing(mapped,k,h,mapped.controls);assert(Math.hypot(back.controls[0][0]-140,back.controls[0][1]-250)<1e-8);
});
test("退化投影、非有限坐标和跨极点线段拒绝预览",()=>{
  const id=[[1,0,0],[0,1,0],[0,0,1]],draw={auto:{outer:[[[0,0],[100,0]]],inner:[]}};
  assert.throws(()=>PlateMosaic.projectDrawing(draw,id,[[1,0,0],[0,1,0],[.02,0,1]]),/边界/);
  assert.throws(()=>PlateMosaic.projectDrawing(draw,id,[[0,0,0],[0,0,0],[0,0,0]]),/退化/);
  assert.throws(()=>PlateMosaic.projectDrawing(draw,id,id,[[NaN,1]]));
});
test("逐图排除旋转纸张，有实拍补图才允许覆盖",async()=>{
 const a={...row(0,255),primary:true,sheets:[[[8,2],[14,8],[8,14],[2,8]]]},b={...row(1,63),sheets:[[[16,3],[20,3],[20,12],[16,12]]]};
 const solo=await render([a],{},{maskSheets:true});assert.equal(pixel(solo,8,8,3),0);assert.equal(pixel(solo,19,8),255);
 const mixed=await render([a,b],{transforms:{1:shift(0)}},{maskSheets:true});assert.equal(pixel(mixed,8,8),63);assert.equal(pixel(mixed,18,8),255);assert.equal(pixel(mixed,8,8,3),255);
 const both=await render([a,{...b,sheets:a.sheets}],{transforms:{1:shift(0)}},{maskSheets:true});assert.equal(pixel(both,8,8,3),0);
 await assert.rejects(render([row(0)],{},{maskSheets:true}),/缺少逐图/);await assert.rejects(render([{...a,sheets:[[[0,0],[3,3],[0,3],[3,0]]]}],{},{maskSheets:true}),/交叉/);
});
test("零畸变与普通遮罩逐像素一致，异常投影不得伪造覆盖",async()=>{
 const a={...row(0,90,96,80),sheets:[[[8,10],[72,8],[75,65],[7,60]]]},cam={fx:96,fy:80,cx:48,cy:40},opts={maskSheets:true};
 const plain=await render([a],{},opts),zero=await render([{...a,cam,dist:{}}],{},opts);assert.deepEqual(zero.canvas.data,plain.canvas.data);assert.deepEqual(zero.paperCoverage,plain.paperCoverage);
 await assert.rejects(render([{...a,cam,dist:{k1:.2},sheets:[[[10,10],[900,10],[900,60],[10,60]]]}],{},opts),/畸变|曲边/);assert.equal(active,0);
});
test("高清网格向上取整后仍守住像素上限，小图不放大",()=>{
  for(const [w,h] of [[6000,4000],[4000,6000],[6000,6000],[7000,2800],[24,16]]){const grid=PlateMosaic.outputGrid([{...row(0),imgW:w,imgH:h}],{},{maxSide:4096});assert(grid.width*grid.height<=8000000);assert(grid.width<=4096&&grid.height<=4096);assert(grid.mmPerPx>=1);assert(grid.bounds.maxX>=w-1e-8&&grid.bounds.maxY>=h-1e-8);if(w===24)assert.equal(grid.width,w)}
});
test("全局毫米网格允许 7200 万像素规划，限制总量及图块数量",()=>{
 const rows=[0,1,2].map(index=>({...row(index),imgW:4800,imgH:6000,H:[[4,0,0],[0,4,0],[0,0,1]],primary:index===0}));const solution={transforms:{1:shift(900),2:shift(1800)}};const grid=PlateMosaic.tileGrid(rows,solution);assert.deepEqual([grid.width,grid.height,grid.mmPerPx,grid.count],[12000,6000,.25,18]);assert.throws(()=>PlateMosaic.tileGrid(rows,solution,{tileSize:128}),/过多/);const large=PlateMosaic.tileGrid(rows,{transforms:{1:shift(1000,1200),2:shift(2000,2400)}});assert(large.width*large.height<=96000000);
});
test("分块整图逐字节相同，跨块连通、旋转、负原点及遮挡",async()=>{
 const rows=[0,1,2].map(i=>({...row(i,i*75,218,193),primary:i===0,sheets:[[[60,25],[180,28],[175,145],[55,155]]]}));const angle=.046;const solution={transforms:{1:shift(-143.67),2:{tx:150.32,ty:-20.41,cos:Math.cos(angle),sin:Math.sin(angle)}}};const opts={maskSheets:true,tileSize:128,minMmPerPx:1.135};const whole=await render(rows,solution,opts);const {width,height}=whole.canvas,arr=new Uint8ClampedArray(width*height*4),tiles=[];const r=await PlateMosaic.renderTiles(rows,solution,opts,async({canvas,x,y})=>{tiles.push(canvas);for(let j=0;j<canvas.height;j++)arr.set(canvas.data.subarray(j*canvas.width*4,(j+1)*canvas.width*4),4*((y+j)*width+x))});assert.deepEqual(r.grid.bounds,whole.bounds);assert.deepEqual(arr,whole.canvas.data);assert.deepEqual(r.paperCoverage,whole.paperCoverage);assert(tiles.every(c=>!c.width&&!c.height));assert.equal(tiles.length,r.count);
});
test("分块中途取消或回调失败释放临时画布，断开的视野拒绝交付",async()=>{
 const a={...row(0,41,309,199),primary:true},ctrl=new AbortController();let last,calls=0;const opts={tileSize:128};await assert.rejects(PlateMosaic.renderTiles([a],{},{...opts,signal:ctrl.signal},async({canvas})=>{calls++;last=canvas;ctrl.abort()}),/取消/);assert.equal(calls,1);assert.equal(last.width,0);await assert.rejects(PlateMosaic.renderTiles([a],{},opts,async({canvas})=>{last=canvas;throw Error("sink")}),/sink/);assert.equal(last.height,0);await assert.rejects(PlateMosaic.renderTiles([a,row(1)],{transforms:{1:shift(450)}},opts,async()=>{}),/不连通/);assert.equal(active,0);
});
test("内线需要同一来源双侧支持，互补遮挡可以接力，单侧亮度阶跃和长缺失拒绝",async()=>{
 const a={...row(0,210,200,80),primary:true,sheets:[[[20,1],[75,1],[75,77],[20,77]]]},b={...row(1,165,200,80),sheets:[[[125,1],[175,1],[175,77],[125,77]]]};
 for(const r of [a,b])for(let y=0;y<80;y++)for(let x=0;x<200;x++){const off=(200*y+x)*4;if(y===39||y===40||y>=60)r.file.data.fill(35,off,off+3)}
 const edges=[[[5,40],[195,40]],[[5,60],[195,60]],[[5,18],[195,18]]];assert.deepEqual(await PlateMosaic.checkInk([a,b],{transforms:{1:shift(0)}},edges,1),[true,false,false]);assert.deepEqual(await PlateMosaic.checkInk([a],{},edges,1),[false,false,false]);assert.equal(active,0);
});
test("亮暗两张均匀原片因遮罩切换出现的暗带没有原片依据",async()=>{
 const a={...row(0,240,160,100),primary:true,sheets:[[[10,48],[150,48],[150,52],[10,52]]]},b={...row(1,40,160,100),sheets:[]},solution={transforms:{1:shift(0)}};
 const composite=await render([a,b],solution,{maskSheets:true});assert(pixel(composite,80,43)-pixel(composite,80,50)>60);assert(pixel(composite,80,57)-pixel(composite,80,50)>60);assert.deepEqual(await PlateMosaic.checkInk([a,b],solution,[[[15,50],[145,50]]],1),[false]);
});
test("固定机位未使用的补图区域不能为主图内线作证",async()=>{
 const main={...row(0,180,120,64),primary:true,sheets:[]},donor={...row(1,180,120,64),sheets:[]};for(let x=0;x<120;x++)for(const y of [31,32])donor.file.data.fill(15,(y*120+x)*4,(y*120+x)*4+3);
 const rows=[main,donor],pose={transforms:{1:shift(0)}},grid=PlateMosaic.outputGrid(rows,pose),mask=new Uint8Array(120*64);const check=()=>PlateMosaic.checkInk(rows,pose,[[[5,32],[115,32]]],1,undefined,{mask,grid,donor:1});assert.deepEqual(await check(),[false]);mask.fill(1);assert.deepEqual(await check(),[true]);mask.fill(0,32*120,33*120);assert.deepEqual(await check(),[false]);
});
test("校正坐标事务保留原状态并拒绝画幅极点",()=>{
 const H=[[1,0,0],[0,1,0],[0,0,1]],T=[[2,0,0],[0,3,0],[0,0,1]],state={auto:{outer:[[[2,3],[8,9]]],inner:[]},sheets:[[[2,3],[8,3],[8,9],[2,9]]],viewCenter:[6,9]};
 const tx=PlateMosaic.projectTransaction(state,H,T,{width:100,height:90});assert.deepEqual(tx.after.viewCenter,[3,3]);assert.deepEqual(tx.after.imageHull[2],[50,30]);assert.deepEqual(tx.after.auto.outer[0],[[1,1],[4,3]]);assert.deepEqual(tx.before.auto,state.auto);assert.notEqual(tx.before.auto,state.auto);
 assert.throws(()=>PlateMosaic.projectTransaction(state,H,[[1,0,0],[0,1,0],[.02,0,1]],{width:100,height:90}),/投影/);
});
test("坐标版本指纹由标称投影和核对输入唯一决定",()=>{
 const H=[[1,0,0],[0,1,0],[0,0,1]],input={width:100,height:80,draft:{format:"A4"},lines:[{mm:44}]};
 const id=PlateMosaic.coordId(H,input);
 assert.match(id,/^[0-9a-f]{16}$/);
 assert.equal(id,PlateMosaic.coordId(structuredClone(H),structuredClone(input)));
 assert.notEqual(id,PlateMosaic.coordId([[1,0,2],[0,1,0],[0,0,1]],input));
 assert.notEqual(id,PlateMosaic.coordId(H,{...input,lines:[{mm:44.1}]}));
});
