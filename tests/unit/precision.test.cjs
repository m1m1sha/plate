const assert=require("node:assert/strict");
require("../../web/lib/precision.ts");
const P=globalThis.PlatePrecision;
const one=n=>({accuracy:{single_sheet:true,estimated_max_err_mm:n}});
assert.equal(P.target,2);
for(const v of [0,-1,Infinity,NaN,0.001,1.234,10001,null])assert.equal(P.set(v),false);
for(const [n,l] of [[1.6,"none"],[1.61,"none"],[1.9999,"none"],[2,"medium"],[2.001,"high"],[null,"unknown"],[NaN,"unknown"],[0,"unknown"]])assert.equal(P.assess(one(n)).level,l);
assert.equal(P.assess({accuracy:{single_sheet:false,estimated_max_err_mm:1}}).estimate,null);
const photo=one(3);assert(P.assess(photo).over);assert(P.set(5));assert.equal(P.assess(photo).level,"none");
assert.equal(P.assess(photo,false).level,"high");
for(const cause of [{selfcal:{rms_px:.3}},{mismatch_assessment:{block_mm_output:true}},{selfcal:{mismatch_suspected:true}}]){
 const r=P.assess({...photo,...cause});assert.equal(r.level,"high");assert.equal(r.estimate,null);
}
assert.equal(P.assess({...one(1),selfcal_error:"missing"}).level,"none");
assert.equal(P.headline(9.69),"预计最大误差＜10 mm");
assert.equal(P.headline(10),"预计最大误差≤10 mm");
assert.equal(P.headline(null),"最大误差暂无法评估");
const scaled=P.assess({...one(2),printScale:{approximate:true,factor:.8,bounds:[14,27,281,394]}},true,{auto:{sizeMm:[1600,450]}});
assert.equal(scaled.estimate,null);assert(scaled.spread>40&&scaled.spread<50);
// 原始模型只在名义尺度可用于阈值判断。不同标定策略的诊断参考不能标绿。
const sized={auto:{sizeMm:[1600,450]}};
assert.equal(scaled.reference,1.6);assert(scaled.scaleDelta>20);assert.equal(scaled.level,"high");
assert.equal(P.assess({...one(4),printScale:{factor:.75,mode:"measured:147.75"}},true,sized).reference,3);
assert.equal(P.assess({...one(4),printScale:{factor:.75,mode:"measured:147.75"}},true,sized).estimate,null);
for(const extra of [{paper:{ambiguous:true}},{mismatch_assessment:{block_mm_output:true}},{selfcal:{mismatch_suspected:true}},{printScale:{factor:1,approximate:true,classification:"ambiguous"}}]){
 const m=P.assess({...one(2),...extra},true,sized);assert.equal(m.reference,null);assert.equal(m.estimate,null);assert.notEqual(m.level,"none");
}
assert.equal(P.assess({...one(2),printScale:{factor:.8}},false,sized).reference,null);
assert(P.set(100));const relaxed=P.assess({...one(2),printScale:{factor:.8}},true,sized);
assert.equal(relaxed.level,"unknown");assert.equal(relaxed.reference,1.6);assert.equal(relaxed.over,false);
console.log("precision gates OK");