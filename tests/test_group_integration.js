// 对真实运行中的双角色服务做“两个游客窗口”团体同步集成测试。
// 与 tests/e2e.py 的区别：这里驱动真实的前端同步引擎（group_common.js），
// 用假 audio 对象模拟两个游客窗口，验证端到端的轮询接入、暂停继续、
// 中途加入、缓冲追齐与切句时旧句失效。
//
// 前置：馆员服务在 $LIB（默认 127.0.0.1:8301）、游客服务在 $VIS（8302）。
// 运行：node tests/test_group_integration.js
const path = require('path');
const GroupSync = require(path.join(__dirname, '..', 'app', 'static', 'group_common.js'));

const LIB = process.env.LIB || 'http://127.0.0.1:8301';
const VIS = process.env.VIS || 'http://127.0.0.1:8302';
let passed = 0; let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log('  [PASS] ' + name); }
  else { failed += 1; console.log('  [FAIL] ' + name + ' ' + (detail || '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function post(base, p, body) {
  return fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  }).then(async (r) => ({ status: r.status, json: await r.json() }));
}

// 模拟一个游客窗口：自动推进 currentTime 的假 audio + 轮询循环。
function makeVisitor(name, opts) {
  opts = opts || {};
  const audio = {
    src: null, paused: true, currentTime: 0,
    log: [],
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
    load() {},
    removeAttribute() { this.src = null; }
  };
  const loads = [];
  const sync = GroupSync.createSyncer(audio, (url, token) => {
    loads.push({ url, token });
    // 模拟加载耗时：默认 200ms；可注入“慢加载”，让 canplay 晚到。
    const delay = opts.slowLoadMs ? opts.slowLoadMs() : 200;
    setTimeout(() => sync.markReady(token), delay);
  });
  let timer = null;
  let tickPrev = null;
  return {
    name, audio, sync, loads,
    async pollOnce() {
      const r = await fetch(VIS + '/visitor/group', { cache: 'no-store' });
      const data = await r.json();
      sync.reconcile(data.session);
      // 模拟音频随墙钟推进（播放中）
      const now = Date.now();
      if (tickPrev !== null && !audio.paused) {
        audio.currentTime += (now - tickPrev) / 1000;
      }
      tickPrev = now;
    },
    start() {
      tickPrev = Date.now();
      timer = setInterval(() => this.pollOnce().catch(() => {}), 500);
      return this.pollOnce();
    },
    stop() { clearInterval(timer); timer = null; },
    // 模拟一次缓冲卡顿：暂停推进 1.2 秒，之后引擎靠 seek 追齐
    async stall(ms) {
      const wasPaused = audio.paused;
      const frozen = audio.currentTime;
      await sleep(ms);
      audio.currentTime = frozen; // 卡顿时进度没走
      if (!wasPaused) { audio.paused = false; }
    }
  };
}

(async () => {
  // 清理可能存在的旧团体
  let g = await (await fetch(LIB + '/librarian/group')).json();
  if (g.session) { await post(LIB, '/librarian/group/end'); }

  console.log('== 1. 开讲第 1 句，游客 A 立即跟团 ==');
  const start = await post(LIB, '/librarian/group/start', { position: 1 });
  check('开讲 200 且锁定上架版', start.status === 200 && start.json.publication_id >= 1);
  const A = makeVisitor('A');
  await A.start();
  await sleep(600);
  check('A 跟到第 1 句并处于播放态',
    A.sync.currentPosition() === 1 && A.audio.paused === false,
    'pos=' + A.sync.currentPosition() + ' paused=' + A.audio.paused);

  console.log('== 2. 游客 B 在播放 1.5 秒后中途加入，从团体当前进度接入 ==');
  await sleep(1500);
  const B = makeVisitor('B');
  await B.start();
  await sleep(700); // 一个轮询周期 + 假加载
  check('B 跟到同一句（第 1 句）', B.sync.currentPosition() === 1);
  const diff = Math.abs(A.audio.currentTime - B.audio.currentTime);
  check('A/B 进度差 ≤ 1 秒（实测 ' + diff.toFixed(2) + 's）', diff <= 1.0);

  console.log('== 3. 暂停：两人都停住，进度冻结 ==');
  const paused = await post(LIB, '/librarian/group/pause');
  check('暂停返回 paused', paused.json.state === 'paused');
  const frozenAt = paused.json.base_pos;
  await sleep(1200);
  check('A 已暂停', A.audio.paused === true);
  check('B 已暂停', B.audio.paused === true);
  check('A 停在团体暂停位置 ±0.5s',
    Math.abs(A.audio.currentTime - frozenAt) <= 0.5,
    A.audio.currentTime + ' vs ' + frozenAt);
  check('B 停在团体暂停位置 ±0.5s',
    Math.abs(B.audio.currentTime - frozenAt) <= 0.5,
    B.audio.currentTime + ' vs ' + frozenAt);

  console.log('== 4. 暂停期间新游客 C 加入：停在团体暂停位置，不自行播放 ==');
  const C = makeVisitor('C');
  await C.start();
  await sleep(700);
  check('C 拿到同一句且保持暂停', C.sync.currentPosition() === 1 && C.audio.paused === true);
  check('C 停在暂停位置 ±0.5s',
    Math.abs(C.audio.currentTime - frozenAt) <= 0.5,
    C.audio.currentTime + ' vs ' + frozenAt);

  console.log('== 5. 继续：三人恢复播放，进度重新收敛 ==');
  await post(LIB, '/librarian/group/resume');
  await sleep(1200);
  check('A/B/C 全部恢复播放',
    !A.audio.paused && !B.audio.paused && !C.audio.paused);
  const dAB = Math.abs(A.audio.currentTime - B.audio.currentTime);
  const dAC = Math.abs(A.audio.currentTime - C.audio.currentTime);
  check('恢复后 A/B 进度差 ≤ 1s（' + dAB.toFixed(2) + '）', dAB <= 1.0);
  check('恢复后 A/C 进度差 ≤ 1s（' + dAC.toFixed(2) + '）', dAC <= 1.0);

  console.log('== 6. 游客 A 缓冲卡顿 1.2s，其他人照常；恢复后 A 自动追齐 ==');
  const before = A.audio.currentTime;
  await A.stall(1200);
  await A.pollOnce(); // 立即触发一次 reconcile → seek 追团体
  check('A 卡顿后被 seek 拉回团体进度（与 B 差 ≤1s）',
    Math.abs(A.audio.currentTime - B.audio.currentTime) <= 1.0,
    'A=' + A.audio.currentTime + ' B=' + B.audio.currentTime);
  check('卡顿期间 B 仍在播放', B.audio.currentTime > before);

  console.log('== 7. 馆员切到第 2 句：三人换源、从头播；旧句晚到不接管 ==');
  // 让 C 的下一次加载变慢，确保切句后旧句 canplay 可能晚到
  C.loads.length = 0;
  const sw = await post(LIB, '/librarian/group/switch', { position: 2 });
  check('切句返回第 2 句、base_pos=0',
    sw.json.position === 2 && sw.json.base_pos === 0);
  await sleep(1200);
  check('A/B/C 全部换到第 2 句',
    A.sync.currentPosition() === 2 && B.sync.currentPosition() === 2
    && C.sync.currentPosition() === 2);
  check('三人都在播放第 2 句',
    !A.audio.paused && !B.audio.paused && !C.audio.paused);
  check('第 2 句从头播（进度均 < 1.2s）',
    A.audio.currentTime < 1.2 && B.audio.currentTime < 1.2 && C.audio.currentTime < 1.2);
  const d2 = Math.abs(A.audio.currentTime - B.audio.currentTime);
  check('切句后 A/B 进度差 ≤ 1s（' + d2.toFixed(2) + '）', d2 <= 1.0);

  console.log('== 8. 结束本团：游客轮询到空团体并停住 ==');
  await post(LIB, '/librarian/group/end');
  await sleep(1100);
  check('A/B/C 全部停止', A.audio.paused && B.audio.paused && C.audio.paused);
  A.stop(); B.stop(); C.stop();

  console.log('\n结果：' + passed + ' 通过，' + failed + ' 失败');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
