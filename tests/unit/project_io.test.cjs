"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
require("../../web/lib/project-io.ts");
const {pack,unpack,zip}=globalThis.PlateProject;
const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64");
function sample(){return {index:0,group:3,primary:true,excluded:false,saved:true,edited:true,frame:"test",file:new File([png],"测量.png",{type:"image/png",lastModified:789}),
  snapshot:{auto:{outer:[[[0,0],[1,2]]],inner:[],sizeMm:[3,4]},segments:{outer:[],inner:[{points:[[1,2],[2,3]],closed:false}]},crop:null,theta:0,active:[],activeLayer:"inner",layers:{inner:true}},
  H:[[1,0,0],[0,1,0],[0,0,1]],imgW:1,imgH:1,settings:{mode:"measured:137.5",manual:false,focal:"600",thickness:"0.20"},
  sheets:[[[0,0],[210,0],[210,297],[0,297]]],res:{ok:true,markers:[{id:5,corners_px:[[1,2],[3,4],[5,6],[7,8]]}]},fusion:{cos:0,sin:1,tx:2,ty:4}};}
test("含原片、手绘、保存状态、分组和融合变换的往返；不带预览及 DOM",async()=>{
  const row=sample(),meta={target:2,plans:[row.fusion]};
  const bytes=await pack([{...row,original:"data:...",result:"data:...",dom:()=>{}},{...row,index:1,primary:false}],meta);
  const {rows,meta:decoded}=await unpack(bytes);assert.deepEqual(decoded,meta);assert.equal(rows.length,2);
  const {file,...state}=rows[0],{file:source,...expected}=row;assert.deepEqual(state,expected);
  assert.equal(file.name,source.name);assert.equal(file.lastModified,789);assert.deepEqual(Buffer.from(await file.arrayBuffer()),png);
});
test("拒绝截断、损坏和尾部附加字节",async()=>{
  const b=await pack([sample()]);const a=new Uint8Array(await b.arrayBuffer());
  for(const i of [0,8,12,19,a.length-1]){const bad=a.slice();bad[i]^=1;await assert.rejects(unpack(new Blob([bad])));}
  await assert.rejects(unpack(b.slice(0,-1)));await assert.rejects(unpack(new Blob([b,"x"])));
});
test("拒绝几何无效、重复主图/序号、危险键、伪装图片与过深清单",async()=>{
  const r=sample();for(const bad of [{H:[[1,0,0],[0,0,0],[0,0,1]]},{fusion:{cos:0,sin:0,tx:2,ty:4}},{settings:{mode:"measured:0"}},{file:new File(["html"],"x.png")},{imgW:33000}])await assert.rejects(pack([{...r,...bad}]));
  await assert.rejects(pack([r,{...r,index:1}]));await assert.rejects(pack([r,{...r,group:4}]));
  await assert.rejects(pack([r],JSON.parse('{"__proto__":{}}')));
  let tree={};for(let i=0;i<40;i++)tree={child:tree};await assert.rejects(pack([r],tree));
  r.snapshot.auto.outer[0][1][0]=NaN;await assert.rejects(pack([r]));
});
test("ZIP 路径及重名保护",async()=>{
  for(const name of ["../evil.png","/absolute","C:/local","a\\..\\z","con.txt","a//b"])await assert.rejects(zip([{name,data:""}]));
  await assert.rejects(zip([{name:"a.txt",data:""},{name:"A.txt",data:""}]));
});
test("ZIP UTF-8 名称、CRC32、内容、目录偏移及条目数量",async()=>{
  const data=await zip([{name:"组一/测量.dxf",data:"123456789"},{name:"二.png",data:new Blob([png])}]);
  const b=Buffer.from(await data.arrayBuffer()), end=b.length-22, cd=b.readUInt32LE(end+16);
  assert.equal(b.readUInt32LE(end),0x06054b50);assert.equal(b.readUInt16LE(end+10),2);assert.equal(cd+b.readUInt32LE(end+12),end);
  assert.equal(b.readUInt32LE(14),0xcbf43926);let p=cd;
  for(const [name,body] of [["组一/测量.dxf",Buffer.from("123456789")],["二.png",png]]){
    assert.equal(b.readUInt32LE(p),0x02014b50);assert.equal(b.readUInt16LE(p+8),2048);
    const n=b.readUInt16LE(p+28),o=b.readUInt32LE(p+42);assert.equal(b.subarray(p+46,p+46+n).toString(),name);
    assert.equal(b.readUInt32LE(o),0x04034b50);assert.equal(b.readUInt16LE(o+8),0);assert.equal(b.readUInt32LE(o+14),b.readUInt32LE(p+16));
    assert.deepEqual(b.subarray(o+30+n,o+30+n+body.length),body);p+=46+n;
  }assert.equal(p,end);
});

test("逐纸记录按照片隔离，拒绝重复编号、越界和外部变换",async()=>{
 const draft={version:1,format:"A4",applied:false,sheets:[{role:"BR",xMm:151,yMm:235},{role:"TL",xMm:150,yMm:232.65}]};
 const doc=await unpack(await pack([{...sample(),sheetDraft:draft},{...sample(),index:1,group:4}]));assert.deepEqual(doc.rows[0].sheetDraft,draft);assert.equal(doc.rows[1].sheetDraft,undefined);
 for(const patch of [{version:2},{applied:true},{format:"A5"},{H:[]},{sheets:[draft.sheets[0],draft.sheets[0]]},...[{xMm:0},{role:"XX"},{yMm:110},{yMm:1001},{matrix:[]}].map(v=>({sheets:[draft.sheets[0],{...draft.sheets[1],...v}]}))])await assert.rejects(pack([{...sample(),sheetDraft:{...draft,...patch}}]),/逐纸/);
});
test("校正副本只存重算输入，拒绝非法端点、半径及未知版本",async()=>{
 const sheetDraft={version:1,applied:false,format:"A4",sheets:["TL","BR"].map(role=>({role,xMm:150,yMm:235}))};const line={a:[1,2],b:[90,3],radii:[1,2],mm:44};const lines=[line,{...line,b:[1,70]}];const sheetCopy={version:1,width:100,height:80,lines};const row={...sample(),imgW:100,imgH:80,sheetDraft,sheetCopy};assert.deepEqual((await unpack(await pack([row]))).rows[0].sheetCopy,sheetCopy);
 for(const patch of [{version:2},{matrix:[]},{width:99},{lines:[line]},...[{a:[-1,0]},{b:[100,0]},{b:[2,2]},{radii:[0,1]},{mm:-1},{extra:true}].map(p=>({lines:[line,{...line,...p}]}))])await assert.rejects(pack([{...row,sheetCopy:{...sheetCopy,...patch}}]),/副本/);
});
test("副本隔离独立于可删除的纸距；普通项目不自动隔离",async()=>{
 const rows=[sample(),{...sample(),index:1,group:4,isolatedCopy:true}];const doc=await unpack(await pack(rows));assert.equal(doc.rows[0].isolatedCopy,undefined);assert.equal(doc.rows[1].isolatedCopy,true);for(const v of [false,1,"true",{}])await assert.rejects(pack([{...sample(),isolatedCopy:v}]),/隔离/);
});
test("正式校正坐标版本随项目往返，拒绝无源或伪造版本",async()=>{
 const sheetDraft={version:1,applied:false,format:"A4",sheets:["TL","BR"].map(role=>({role,xMm:150,yMm:235}))};
 const line={a:[1,2],b:[90,3],radii:[1,2],mm:44},sheetCopy={version:1,width:100,height:80,lines:[line,{...line,b:[1,70]}]};
 const coordVersion={version:1,kind:"sheet-measured",id:"0123456789abcdef"};
 const row={...sample(),imgW:100,imgH:80,sheetDraft,sheetCopy,coordVersion};
 assert.deepEqual((await unpack(await pack([row]))).rows[0].coordVersion,coordVersion);
 for(const patch of [{version:2},{kind:"other"},{id:"BAD"},{id:"123"},{extra:1}])
   await assert.rejects(pack([{...row,coordVersion:{...coordVersion,...patch}}]),/坐标版本/);
 await assert.rejects(pack([{...row,coordVersion,sheetCopy:undefined}]),/坐标版本/);
 await assert.rejects(pack([{...row,coordVersion,sheetDraft:undefined}]),/坐标版本/);
});
