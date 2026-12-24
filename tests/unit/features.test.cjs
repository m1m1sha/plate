const test=require("node:test"),assert=require("node:assert/strict");
require("../../web/lib/features.ts");
const {extract,match}=globalThis.PlateFeatures;
function noise(x,y){let v=Math.imul(x,0x123abc)+Math.imul(y,0x73bcf);v=Math.imul(v^(v>>>12),0x73d255bf);return (v^(v>>>16))&255;}
function image(fn,width=300,height=210,mmPerPx=1,minX=0,minY=0){
  const data=new Uint8ClampedArray(width*height*4);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    const t=(y*width+x)*4,v=fn(x,y);data[t]=data[t+1]=data[t+2]=v;data[t+3]=v===null?0:255;
  }
  return {canvas:{width,height,getContext:()=>({getImageData:()=>({data})})},mmPerPx,bounds:{minX,minY}};
}
test("40% 重叠裁剪、不同原点及亮度，方向为 A 到 B 毫米",()=>{
  const a=extract(image(noise,300,210,.5,10,-5)),b=extract(image((x,y)=>noise(x+180,y)*.8+20,300,210,.5,-1,8));
  const r=match(a,b,{tolerance:.2});assert(r.ok,r.reason);assert(r.pairs.length>=8);
  for(const [[x,y],[u,v]] of r.pairs){assert.equal(x-u,101);assert.equal(v-y,13);}assert(r.maxMm<1e-6);
});
test("旋转 90 度",()=>{
  const r=match(extract(image(noise)),extract(image((x,y)=>noise(y,209-x),210,300)),{tolerance:.1});
  assert(r.ok,r.reason);assert.equal(r.transform.sin,1);assert.equal(r.transform.tx,210);
});
test("拒绝平坦、周期重复、无共视、非等距尺度",()=>{
  for(const fn of [()=>128,(x,y)=>((x>>3)^(y>>3))&1?20:220,(x,y)=>noise(x%21,y%27)]){
    const r=match(extract(image(fn)),extract(image(fn)),{tolerance:1});assert(!r.ok,r.reason);assert.deepEqual(r.pairs,[]);
  }
  const a=extract(image(noise));
  assert(!match(a,extract(image((x,y)=>noise(x+500,y)))).ok);
  assert(!match(a,extract(image(noise,300,210,1.2))).ok);
});
test("剔除标定纸、透明洞、模板外纹理，按毫米边界",()=>{
  const poly=[[80,20],[270,20],[270,190],[80,190]],outer=poly.map((p,i)=>[p,poly[(i+1)%4]]);
  const r=extract(image((x,y)=>x>190?null:noise(x,y)),{snapshot:{auto:{outer}},sheets:[[[80,20],[120,20],[120,190],[80,190]]]});
  assert(r.maskedBoard&&r.points.length>8);
  for(const {p:[x,y]} of r.points)assert(x>=133&&x<179&&y>=33&&y<178);
});
test("非直角旋转 23 度与双线性采样",()=>{
  const angle=23*Math.PI/180,c=Math.cos(angle),s=Math.sin(angle);
  const f=(x,y)=>noise(Math.floor(x/4),Math.floor(y/4));
  function spin(x,y){
    const u=c*(x-149.5)+s*(y-104.5)+149.5,v=-s*(x-149.5)+c*(y-104.5)+104.5;
    const i=Math.floor(u),j=Math.floor(v),a=u-i,b=v-j;
    return (1-b)*(f(i,j)*(1-a)+f(i+1,j)*a)+b*(f(i,j+1)*(1-a)+f(i+1,j+1)*a);
  }
  const r=match(extract(image(f)),extract(image(spin)),{tolerance:1.4});
  assert(r.ok,r.reason);assert(Math.abs(r.transform.sin-s)<.015);
});