const test = require("node:test"),
  assert = require("node:assert/strict"),
  vm = require("node:vm");
const { createRequire } = require("node:module"),
  path = require("node:path");
const web = path.resolve(__dirname, "../../web"),
  { build } = createRequire(path.join(web, "package.json"))("esbuild");
async function harness(module, idle = false, active = false, doc = undefined) {
  const out = await build({
    entryPoints: [path.join(web, "lib", module + ".ts")],
    define: {
      __PLATE_IDLE_PIXELS__: idle ? "4" : "0",
      __PLATE_IDLE_MS__: "20",
      __PLATE_ACTIVE_CLOCK__: String(active),
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "browser",
    plugins: [
      {
        name: "controlled-workers",
        setup(b) {
          b.onResolve({ filter: /worker&inline$/ }, () => ({
            path: "mock",
            namespace: "test",
          }));
          b.onLoad({ filter: /.*/, namespace: "test" }, () => ({
            contents: "export default Worker",
          }));
        },
      },
    ],
  });
  const workers = [],
    timers = new Map();
  let id = 0;
  class Worker {
    constructor() {
      workers.push(this);
    }
    postMessage(m, transfer) {
      this.message = structuredClone(m, { transfer });
    }
    terminate() {
      this.dead = true;
    }
    fail() {
      this.onerror({ preventDefault() {}, message: "fault" });
    }
  }
  const env = {
    module: { exports: {} },
    Worker,
    structuredClone,
    performance,
    WebAssembly,
    DOMException,
    ArrayBuffer,
    Uint8ClampedArray,
    setTimeout(fn, ms) {
      fn.delay = ms;
      timers.set(++id, fn);
      return id;
    },
    clearTimeout(k) {
      timers.delete(k);
    },
  };
  if (doc) env.document = doc;
  env.window = env;
  vm.runInNewContext(out.outputFiles[0].text, env);
  return { api: env.module.exports, workers, timers, env };
}
function view() {
  let reads = 0;
  return {
    canvas: {
      width: 64,
      height: 64,
      getContext() {
        return {
          getImageData() {
            reads++;
            return { data: new Uint8ClampedArray(16384) };
          },
        };
      },
    },
    bounds: { minX: 0, minY: 0 },
    mmPerPx: 1,
    reads: () => reads,
  };
}
test("特征线程忙时预取消不得读取画布，在途取消不降级", async () => {
  const { api, workers, timers } = await harness("feature-tasks"),
    m = view(),
    a = new AbortController();
  const work = api.describeAsync(m, {}, a.signal);
  assert.equal(workers.length, 1);
  try {
    await assert.rejects(api.describeAsync(m, {}, AbortSignal.abort()), {
      name: "AbortError",
    });
    assert.equal(m.reads(), 1);
  } finally {
    a.abort();
    await assert.rejects(work, { name: "AbortError" });
  }
  assert.equal(timers.size, 0);
  assert.equal(api.featureStats().unavailable, false);
  assert.equal(workers[0].dead, true);
});
test("特征超时可重试，成功复位；连续两次失败后不再创建线程", async () => {
  const { api, workers, timers } = await harness("feature-tasks"),
    m = view();
  const call = () => api.describeAsync(m, {});
  const a = call();
  [...timers.values()][0]();
  await a;
  assert.equal(api.featureStats().failures, 1);
  assert.match(api.featureStats().reason, /超时/);
  const b = call();
  workers[1].onmessage({ data: { type: "describe", value: { points: [] } } });
  await b;
  assert.equal(api.featureStats().failures, 0);
  for (let i = 0; i < 2; i++) {
    const job = call();
    workers.at(-1).fail();
    await job;
  }
  assert.equal(api.featureStats().unavailable, true);
  const count = workers.length;
  await call();
  assert.equal(workers.length, count);
  assert.equal(timers.size, 0);
  const reads = m.reads();
  await assert.rejects(api.describeAsync(m, {}, AbortSignal.abort()), {
    name: "AbortError",
  });
  assert.equal(m.reads(), reads);
});
test("并发扫描一次故障只计一次；迟到回调不停止新线程", async () => {
  const { api, workers, timers } = await harness("scan");
  await api.initScan(
    async () => {},
    Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0),
  );
  const call = () =>
    api.scanFrame(
      new Uint8ClampedArray(4),
      1,
      1,
      null,
      () => "local",
      () => new Uint8ClampedArray(4),
    );
  const jobs = [call(), call()];
  const stale = [...timers.values()][0];
  workers[0].fail();
  const c = call();
  stale();
  workers[0].fail();
  assert.deepEqual(
    (await Promise.all(jobs)).map((x) => x.json),
    ["local", "local"],
  );
  assert.equal(api.scanStats().failures, 1);
  assert.equal(api.scanStats().pending, 1);
  const w = workers[1];
  w.onmessage({ data: { ...w.message, ok: true, json: "worker" } });
  assert.equal((await c).json, "worker");
  assert.equal(api.scanStats().failures, 0);
  for (let i = 0; i < 2; i++) {
    const job = call();
    [...timers.values()][0]();
    assert.equal((await job).json, "local");
  }
  assert.equal(api.scanStats().unavailable, true);
  assert.equal(timers.size, 0);
  assert.equal(api.scanStats().pending, 0);
});
test("轮廓替换不消耗重试；超时终止并清掉计时器", async () => {
  const { api, workers, timers } = await harness("template-tasks");
  const call = () =>
    api.extractTemplate({ rgba: new Uint8ClampedArray(4) }, false);
  const a = call(),
    b = call();
  assert.equal(await a, undefined);
  assert.equal(api.templateStats().cancelled, 1);
  assert.equal(api.templateStats().failures, 0);
  [...timers.values()][0]();
  await b;
  const c = call();
  workers.at(-1).onmessageerror();
  await c;
  assert.equal(api.templateStats().unavailable, true);
  assert.equal(api.templateStats().pending, false);
  assert.equal(timers.size, 0);
  assert(workers.every((w) => w.dead));
});
test("只取消对应扫描，最后一项取消才终止共享线程，不能同步回退", async () => {
  const { api, workers, timers } = await harness("scan");
  await api.initScan(
    async () => {},
    Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0),
  );
  const call = (ctrl) =>
    api.scanFrame(
      new Uint8ClampedArray(4),
      1,
      1,
      null,
      () => assert.fail("unexpected sync"),
      () => assert.fail("unexpected restore"),
      ctrl.signal,
    );
  const a = new AbortController(),
    b = new AbortController(),
    first = call(a),
    w = workers[0],
    old = w.message,
    second = call(b);
  a.abort();
  await assert.rejects(first, { name: "AbortError" });
  assert(!w.dead);
  w.onmessage({ data: { ...old, ok: true, json: "stale" } });
  assert.equal(api.scanStats().pending, 1);
  w.onmessage({ data: { ...w.message, ok: true, json: "valid" } });
  assert.equal((await second).json, "valid");
  const last = call(b);
  b.abort();
  await assert.rejects(last, { name: "AbortError" });
  assert(w.dead);
  assert.equal(api.scanStats().cancelled, 2);
  assert.equal(api.scanStats().failures, 0);
  assert.equal(api.scanStats().fallbacks, 0);
  assert.equal(timers.size, 0);
});
test("轮廓结束后清除回调，复用线程并忽略旧响应", async () => {
  const { api, workers, timers } = await harness("template-tasks");
  const run = () =>
    api.extractTemplate({ rgba: new Uint8ClampedArray(4) }, false);
  const first = run(),
    w = workers[0],
    old = w.onmessage;
  old({ data: { id: w.message.id, packet: { result: null }, raster: 0 } });
  await first;
  assert.equal(w.onmessage, null);
  assert.equal(w.onerror, null);
  assert.equal(w.onmessageerror, null);
  assert.equal(timers.size, 0);
  const second = run();
  old({ data: { id: 1, packet: { result: null }, raster: 0 } });
  assert(api.templateStats().pending);
  assert.equal(workers.length, 1);
  api.cancelTemplate();
  await second;
  assert.equal(w.onmessage, null);
  assert.equal(timers.size, 0);
});
test("模板模块仅首次发送；换模块、取消均重建线程", async () => {
  const { api, workers } = await harness("template-tasks");
  const mod = () =>
    new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
  const a = mod(),
    b = mod();
  const start = (m) =>
    api.extractTemplate({ rgba: new Uint8ClampedArray(4) }, false, false, m);
  function complete() {
    const w = workers.at(-1);
    w.onmessage({
      data: {
        id: w.message.id,
        peakRoute: "peaks",
        packet: { result: null },
        raster: 0,
      },
    });
  }
  const first = start(a);
  assert(workers[0].message.module);
  complete();
  await first;
  const second = start(a);
  assert(!workers[0].message.module);
  complete();
  await second;
  const third = start(b);
  assert(workers[0].dead);
  assert(workers[1].message.module);
  api.cancelTemplate();
  await third;
  const last = start(b);
  assert(workers[2].message.module);
  complete();
  await last;
  assert.equal(api.templateStats().peakRoute, "peaks");
});
test("克隆失败仅在像素未脱离时重发一次", async () => {
  for (const detach of [false, true]) {
    const { api, env, workers } = await harness("template-tasks");
    let count = 0;
    const send = env.Worker.prototype.postMessage;
    env.Worker.prototype.postMessage = function (m, t) {
      count++;
      if (m.module) {
        if (detach) structuredClone(m, { transfer: t });
        throw new DOMException("module", "DataCloneError");
      }
      return send.call(this, m, t);
    };
    const job = api.extractTemplate(
      { rgba: new Uint8ClampedArray(4) },
      false,
      false,
      new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)),
    );
    if (!detach) {
      const w = workers[0];
      assert.equal(w.message.module, undefined);
      w.onmessage({
        data: {
          id: w.message.id,
          peakRoute: "ts",
          packet: { result: null },
          raster: 0,
        },
      });
    }
    await job;
    assert.equal(count, detach ? 1 : 2);
    assert.equal(api.templateStats().fallbacks, Number(detach));
  }
});
async function idleFixture() {
  const { api, workers, timers } = await harness("scan", true);
  const init = () =>
    api.initScan(async () => {}, Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
  await init();
  const call = (n = 4, signal) =>
    api.scanFrame(
      new Uint8ClampedArray(n * 4),
      n,
      1,
      null,
      () => "local",
      () => new Uint8ClampedArray(n * 4),
      signal,
    );
  const answer = (w = workers.at(-1), msg = w.message) =>
    w.onmessage({ data: { ...msg, ok: true, json: "ok" } });
  const complete = async (n = 4) => {
    const p = call(n);
    answer();
    assert.equal((await p).json, "ok");
  };
  const clock = () => {
    const pair = [...timers.entries()].find(([, fn]) => fn.delay === 20);
    assert(pair);
    return () => {
      timers.delete(pair[0]);
      pair[1]();
    };
  };
  return { api, workers, timers, init, call, answer, complete, clock };
}
test("空闲候选：门槛下不计时，达到后小图续期，过期回调不能提前回收", async () => {
  const { complete, workers, timers, clock, api } = await idleFixture();
  await complete(3);
  assert.equal(timers.size, 0);
  await complete();
  const stale = clock();
  await complete(1);
  stale();
  assert(!workers[0].dead);
  const fire = clock();
  fire();
  fire();
  assert(workers[0].dead);
  await complete(1);
  assert(workers[1].message.module);
  assert.equal(timers.size, 0);
  assert.equal(api.scanStats().failures + api.scanStats().cancelled, 0);
});
test("空闲候选：批次嵌套跨越线程重建，重复结束不提前放行", async () => {
  const { api, workers, complete, timers, clock, init } = await idleFixture();
  await complete();
  const late = clock(),
    a = api.policy.hold(),
    b = api.policy.hold();
  late();
  await init();
  for (let i = 0; i < 12; i++) await complete();
  a();
  a();
  assert.equal(workers.length, 2);
  assert.equal(timers.size, 0);
  b();
  clock()();
  assert(workers[1].dead);
});
test("空闲候选：并发乱序和部分取消不得销毁在途任务", async () => {
  const { call, workers, answer, timers, clock, api } = await idleFixture();
  const abort = new AbortController(),
    a = call(1, abort.signal),
    b = call();
  answer();
  await b;
  assert.equal(api.policy.status().active, 1);
  assert.equal(timers.size, 1);
  abort.abort();
  await assert.rejects(a, { name: "AbortError" });
  assert.equal(timers.size, 0);
  assert(workers[0].dead);
  const c = call(),
    msg = workers[1].message,
    d = call(1);
  answer();
  await d;
  answer(workers[1], msg);
  await c;
  clock()();
  assert(workers[1].dead);
});
test("空闲候选：重建故障只计一次，回退、迟到响应和后续复位", async () => {
  const { call, workers, complete, clock, api } = await idleFixture();
  await complete();
  const expired = clock();
  expired();
  const p = call();
  workers[1].fail();
  assert.equal((await p).json, "local");
  assert.equal(api.scanStats().failures, 1);
  await complete();
  expired();
  workers[1].fail();
  assert.equal(api.scanStats().failures, 0);
  assert.equal(api.scanStats().fallbacks, 1);
  assert(!workers[2].dead);
  clock()();
});
test("空闲候选：真实像素边界、无效参数与已失效的完成事件", async () => {
  const { api, timers } = await harness("scan-idle");
  const live = {},
    out = [];
  for (const t of [0, -1, NaN, Infinity, 2147483648])
    assert.throws(() => api.scanIdlePolicy(1, t, () => {}));
  const p = api.scanIdlePolicy(12000000, 30000, (w) => out.push(w));
  p.start(live, 3300, 2400)(true);
  assert(!p.status().armed);
  const old = p.start(live, 4400, 3200);
  p.drop(live);
  const next = p.start(live, 4000, 3000);
  old(true);
  assert.equal(p.status().active, 1);
  next(true);
  next(true);
  assert.equal(timers.size, 1);
  const fn = [...timers.values()][0];
  assert.equal(fn.delay, 30000);
  fn();
  assert.deepEqual(out, [live]);
});
test("空闲候选：大图在途取消但仍有小图时不误杀；失败不提升门槛", async () => {
  const { api, workers, call, answer, timers } = await idleFixture();
  const ac = new AbortController(),
    large = call(4, ac.signal),
    small = call(1);
  ac.abort();
  await assert.rejects(large, { name: "AbortError" });
  assert(!workers[0].dead);
  assert.equal(api.policy.status().active, 1);
  answer();
  await small;
  assert.equal(api.policy.status().high, false);
  assert.equal(timers.size, 0);
});
test("空闲候选：旧代超时到达新请求期间不触发回收", async () => {
  const { call, answer, api, workers, complete, clock } = await idleFixture();
  await complete();
  const old = clock();
  const active = call(1);
  old();
  assert.equal(api.scanStats().pending, 1);
  assert(!workers[0].dead);
  answer();
  await active;
  clock()();
  assert(workers[0].dead);
});
test("空闲起点取最后一个保活与最后一个任务中较晚者", async () => {
  for (const holdLast of [false, true]) {
    const { api, env, timers } = await harness("scan-idle");
    let now = 0;
    env.performance = { now: () => now };
    const policy = api.scanIdlePolicy(1, 30000, () => {}),
      w = {},
      a = policy.hold(),
      b = policy.hold(),
      finish = policy.start(w, 2, 2);
    now = 100;
    a();
    a();
    assert.equal(policy.status().lastUnheld, null);
    now = 500;
    holdLast ? finish(true) : b();
    assert.equal(policy.status().armedAt, null);
    now = 2500;
    holdLast ? b() : finish(true);
    assert.equal(policy.status().lastUnheld, holdLast ? 2500 : 500);
    assert.equal(policy.status().armedAt, 2500);
    assert.equal(timers.size, 1);
    assert.equal([...timers.values()][0].delay, 30000);
  }
});
test("同刻边界：先获取保活则复用，先回收则新建且旧回调无效", async () => {
  for (const first of [true, false]) {
    const { api, clock, workers, complete, call, answer } = await idleFixture();
    await complete();
    const due = clock();
    if (first) due();
    const done = api.policy.hold();
    const p = call(1);
    due();
    assert.equal(workers.length, first ? 2 : 1);
    assert(!workers.at(-1).dead);
    answer();
    assert.equal((await p).json, "ok");
    done();
    assert.equal(api.policy.status().armed, !first);
    assert.equal(api.scanStats().failures + api.scanStats().cancelled, 0);
  }
});
test("扫描截止基线：连续两次已算完但迟到，重试耗尽后下一张退回本地", async () => {
  const { api, workers, call, timers } = await idleFixture();
  for (let i = 1; i <= 2; i++) {
    const work = call(),
      w = workers.at(-1),
      deliver = w.onmessage,
      event = { data: { ...w.message, ok: true, json: "late" } };
    const entry = [...timers].find(([, f]) => f.delay === 60000);
    assert(entry);
    timers.delete(entry[0]);
    entry[1]();
    assert.equal((await work).json, "local");
    const prior = api.scanStats();
    deliver(event);
    assert.deepEqual(api.scanStats(), prior);
    assert.equal(prior.failures, i);
    assert.equal(prior.fallbacks, i);
    assert.equal(prior.pending, 0);
    assert.equal(prior.cancelled, 0);
    assert(!api.policy.status().armed);
  }
  assert(api.scanStats().unavailable);
  assert.equal((await call()).json, "local");
  assert.equal(workers.length, 2);
  assert.equal(api.scanStats().fallbacks, 3);
  assert.equal(timers.size, 0);
});
async function clockFixture() {
  const { api, env, timers } = await harness("scan-deadline");
  let now = 0;
  env.performance = { now: () => now };
  const events = new EventTarget();
  return {
    schedule: api.scanDeadlines(events),
    timers,
    advance: (n) => (now += n),
    signal: (type) => events.dispatchEvent(new Event(type)),
    first: () => [...timers.values()][0],
  };
}
test("扫描预算：多次冻结只补剩余，旧代和重复事件均无效", async () => {
  const { schedule, advance, first, signal, timers } = await clockFixture();
  let hits = 0;
  const end = schedule(() => hits++, 60000),
    old = first();
  advance(10000);
  signal("freeze");
  advance(70000);
  signal("freeze");
  old();
  assert.equal(timers.size, 0);
  signal("resume");
  signal("resume");
  assert.equal(first().delay, 50000);
  advance(49900);
  signal("freeze");
  advance(61500);
  signal("resume");
  assert.equal(first().delay, 100);
  old();
  advance(99);
  first()();
  assert.equal(hits, 0);
  assert.equal(first().delay, 1);
  advance(1);
  const fn = first();
  fn();
  fn();
  end();
  assert.equal(hits, 1);
  assert.equal(timers.size, 0);
});
test("扫描预算：并发与冻结期新建、取消互不干扰，隐藏不暂停", async () => {
  const { schedule, advance, signal, timers, first } = await clockFixture();
  const out = [];
  schedule(() => out.push(1), 60);
  advance(25);
  const abort = schedule(() => out.push(2), 60);
  signal("freeze");
  abort();
  abort();
  schedule(() => out.push(3), 60);
  advance(30000);
  signal("resume");
  assert.deepEqual(
    [...timers.values()].map((x) => x.delay),
    [35, 60],
  );
  signal("visibilitychange");
  advance(35);
  first()();
  advance(25);
  first()();
  assert.deepEqual(out, [1, 3]);
  assert.equal(timers.size, 0);
});
test("扫描预算：冻结时已到期不重新赠送时间，恢复前成功可撤销", async () => {
  const { schedule, advance, signal, first, timers } = await clockFixture();
  let n = 0;
  const done = schedule(() => n++, 20);
  schedule(() => n++, 20);
  advance(20);
  signal("freeze");
  done();
  advance(60000);
  signal("resume");
  assert.equal(first().delay, 0);
  first()();
  assert.equal(n, 1);
  assert.equal(timers.size, 0);
});
for (const template of [true, false])
  test(`${template ? "模板" : "特征"}原时钟：冻结事件未撤销定时器，超时先到只回退一次`, async () => {
    const { api, env, workers, timers } = await harness(
      template ? "template-tasks" : "feature-tasks",
    );
    env.document = new EventTarget();
    const start = () =>
      template
        ? api.extractTemplate({ rgba: new Uint8ClampedArray(4) }, false)
        : api.describeAsync(view(), {});
    const stats = () => (template ? api.templateStats() : api.featureStats());
    const job = start();
    const w = workers[0],
      late = w.onmessage;
    const [id, timeout] = [...timers][0];
    assert.equal(timeout.delay, template ? 60000 : 30000);
    env.document.dispatchEvent(new Event("freeze"));
    assert.equal(timers.get(id), timeout);
    env.document.dispatchEvent(new Event("resume"));
    timeout();
    await job;
    assert.equal(stats().failures, 1);
    assert.equal(stats().fallbacks, 1);
    assert(w.dead);
    const second = start();
    const answer = (worker) => ({
      data: template
        ? { id: worker.message.id, packet: {}, raster: 0, peakRoute: "ts" }
        : { type: "describe", value: { points: [] } },
    });
    late(answer(w));
    assert.equal(stats().completed, 0);
    workers[1].onmessage(answer(workers[1]));
    await second;
    assert.equal(stats().completed, 1);
    assert.equal(stats().failures, 0);
    assert.equal(stats().fallbacks, 1);
    assert.equal(timers.size, 0);
  });
test("共享时钟：三组预算交错，冻结中撤销中间任务不影响前后两项", async () => {
  const { schedule, advance, signal, timers } = await clockFixture();
  const fired = [];
  schedule(() => fired.push("scan"), 60000);
  advance(5000);
  const cancel = schedule(() => fired.push("template"), 60000);
  advance(5000);
  schedule(() => fired.push("feature"), 30000);
  advance(2000);
  const stale = [...timers.values()];
  signal("freeze");
  assert.equal(timers.size, 0);
  cancel();
  cancel();
  advance(90000);
  signal("resume");
  for (const old of stale) old();
  assert.deepEqual(
    [...timers.values()].map((f) => f.delay),
    [48000, 28000],
  );
  advance(28000);
  [...timers.values()][1]();
  assert.deepEqual(fired, ["feature"]);
  advance(20000);
  [...timers.values()][0]();
  assert.deepEqual(fired, ["feature", "scan"]);
  assert.equal(timers.size, 0);
});
test("共享时钟：千轮取消、到期与重复事件后不增监听，不复活任务", async () => {
  const { api, env, timers } = await harness("scan-deadline");
  const { getEventListeners } = require("node:events");
  let now = 0,
    hits = 0;
  env.performance = { now: () => now };
  const doc = new EventTarget(),
    schedule = api.scanDeadlines(doc),
    event = (t) => doc.dispatchEvent(new Event(t));
  for (let i = 0; i < 1000; i++) {
    const cancel = schedule(() => hits++, 30);
    const fn = [...timers.values()][0];
    if (i % 2) {
      event("freeze");
      cancel();
      event("resume");
      fn();
    } else {
      now += 30;
      fn();
      cancel();
      fn();
    }
    assert.equal(timers.size, 0);
  }
  event("freeze");
  event("resume");
  assert.equal(hits, 500);
  assert.equal(timers.size, 0);
  for (const t of ["freeze", "resume"])
    assert.equal(getEventListeners(doc, t).length, 1);
});

test("四种配置：活动预算和空闲回收独立控制，非 DOM 环境安全降级", async () => {
  for (const idle of [false, true])
    for (const active of [false, true])
      for (const dom of [false, true]) {
        const doc = dom ? new EventTarget() : undefined;
        const { api, workers, timers } = await harness(
          "scan",
          idle,
          active,
          doc,
        );
        assert.equal(!!api.policy, idle);
        await api.initScan(
          async () => {},
          Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0),
        );
        const job = api.scanFrame(
          new Uint8ClampedArray(16),
          2,
          2,
          null,
          () => "fallback",
          () => new Uint8ClampedArray(16),
        );
        doc?.dispatchEvent(new Event("freeze"));
        assert.equal(timers.size, active && dom ? 0 : 1);
        doc?.dispatchEvent(new Event("resume"));
        assert.equal(timers.size, 1);
        const w = workers[0];
        w.onmessage({ data: { ...w.message, ok: true, json: "ready" } });
        assert.equal((await job).json, "ready");
        assert.equal(timers.size, Number(idle));
        if (idle) api.policy.drop(w);
        assert.equal(timers.size, 0);
        assert.equal(api.scanStats().fallbacks, 0);
      }
});
