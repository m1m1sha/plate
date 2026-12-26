const { observationCache } = require("../../web/lib/observation-cache.ts"),
  assert = require("node:assert/strict"),
  test = require("node:test");
test("跨文件按访问顺序淘汰；同名不同文件不共享", () => {
  const c = observationCache(100, 2),
    a = {},
    b = {},
    d = {};
  c.put(a, "x", 1, 30);
  c.put(b, "x", 2, 30);
  assert.equal(c.get(a, "x"), 1);
  c.put(d, "x", 3, 30);
  assert.equal(c.get(b, "x"), undefined);
  assert.equal(c.stats().evictions, 1);
  c.drop(a);
  assert.equal(c.stats().estimatedBytes, 30);
  c.clear();
  assert.equal(c.stats().entries, 0);
  assert.equal(c.get(d, "x"), undefined);
});
test("每图两项且覆盖不重复计费，过大项不挤掉其他原片", () => {
  const c = observationCache(100),
    a = {},
    b = {};
  for (const k of ["a", "b", "c"]) c.put(a, k, k, 20);
  assert.equal(c.get(a, "a"), undefined);
  c.put(a, "c", 9, 25);
  assert.equal(c.stats().estimatedBytes, 45);
  c.put(b, "z", 1, 101);
  assert.equal(c.stats().skipped, 1);
  assert.equal(c.get(a, "c"), 9);
  c.put(b, "y", 3, 90);
  assert.equal(c.stats().estimatedBytes, 90);
  assert.equal(c.stats().entries, 1);
});
test("500 张照片缓存总量有界，关闭和清空幂等", () => {
  const c = observationCache();
  for (let i = 0; i < 500; i++) {
    c.put({}, "a", i, 220000);
    assert(c.stats().estimatedBytes <= c.stats().budget);
    assert(c.stats().entries <= 48);
  }
  assert(c.stats().evictions > 450);
  c.clear();
  c.clear();
  assert.equal(c.stats().estimatedBytes, 0);
});
