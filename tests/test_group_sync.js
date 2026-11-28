// 团体同步引擎的 Node 单测（无浏览器、无网络）。
// 用假的 audio 对象模拟 HTMLAudioElement，验证：
//   1. 两个游客窗口在当前录音可播后，3 秒内跟到同一句、进度差 ≤ 1 秒；
//   2. 中途加入从团体当前进度接入；暂停期间加入停在暂停位置；
//   3. 缓冲/断网恢复后追到团体当前进度；
//   4. 切句后旧句即使此刻才加载好，也不能重新接管播放；
//   5. 时钟偏移校正。
// 运行：node tests/test_group_sync.js
const assert = require('assert');
const path = require('path');
const GroupSync = require(path.join(__dirname, '..', 'app', 'static', 'group_common.js'));

let passed = 0;
function check(name, fn) {
  try { fn(); passed += 1; console.log('  [PASS] ' + name); }
  catch (e) { console.error('  [FAIL] ' + name + '\n    ' + e.message); process.exitCode = 1; }
}

// 可控时钟：默认与“服务端时间”一致，可注入偏移模拟客户端时钟偏差。
function makeFakeAudio() {
  return {
    src: null, paused: true, currentTime: 0, readyState: 0,
    playCalls: 0, pauseCalls: 0, seeks: [],
    play() { this.playCalls += 1; this.paused = false; return Promise.resolve(); },
    pause() { this.pauseCalls += 1; this.paused = true; },
    load() { this.readyState = 0; },
    removeAttribute() { this.src = null; },
    // 测试辅助
    _seek(t) { this.currentTime = t; this.seeks.push(t); }
  };
}

function makeSyncer(audio, loads) {
  return GroupSync.createSyncer(audio, function (url, token) {
    loads.push({ url, token, done: false });
  });
}

function snap(over) {
  return Object.assign({
    session_id: 1, publication_id: 1, position: 1, state: 'playing',
    base_pos: 0, started_at: 100.0, version: 1, server_time: 100.0,
    items: [
      { position: 1, audio_url: '/u1.mp3', text: 'a' },
      { position: 2, audio_url: '/u2.mp3', text: 'b' },
      { position: 3, audio_url: '/u3.mp3', text: 'c' }
    ]
  }, over);
}

console.log('== 基础：开讲后两个游客窗口跟到同一句，进度差 ≤ 1 秒 ==');
check('首次快照触发换源并记录 token', () => {
  const audio = makeFakeAudio(); const loads = [];
  const sync = makeSyncer(audio, loads);
  sync.reconcile(snap());
  assert.strictEqual(audio.src, '/u1.mp3');
  assert.strictEqual(loads.length, 1);
  assert.strictEqual(sync.loadToken(), 1);
  assert.strictEqual(sync.currentPosition(), 1);
});

check('canplay 后按团体进度开始播放（从当前进度接入而非 0）', () => {
  const audio = makeFakeAudio(); const loads = [];
  const sync = makeSyncer(audio, loads);
  // 团体已开讲 5 秒后游客才加入
  sync.reconcile(snap({ base_pos: 0, started_at: 95.0, server_time: 100.0 }));
  sync.markReady(loads[0].token);
  assert.strictEqual(audio.paused, false);
  assert.ok(Math.abs(audio.currentTime - 5.0) < 0.01, 'currentTime=' + audio.currentTime);
});

check('两个独立游客在 3 秒轮询窗口内收敛到同一句且进度差 ≤ 1 秒', () => {
  // 模拟局域网：游客 A 立即就绪，游客 B 网络慢 2.8 秒才 canplay。
  // 用手动步进的虚拟时钟，确定性地模拟音频随播放推进。
  let nowMs = 5_000_000;
  const realNow = Date.now;
  Date.now = () => nowMs;
  try {
    function makeClockAudio() {
      const a = makeFakeAudio();
      a.tick = function (dtMs) { if (!a.paused) { a.currentTime += dtMs / 1000; } };
      return a;
    }
    const aA = makeClockAudio(); const lA = [];
    const aB = makeClockAudio(); const lB = [];
    const sA = makeSyncer(aA, lA);
    const sB = makeSyncer(aB, lB);
    const t0 = 100.0;
    const first = snap({ started_at: t0, server_time: t0 });
    sA.reconcile(first); sB.reconcile(first);
    sA.markReady(lA[0].token); // A 立即可播
    assert.strictEqual(aA.paused, false);
    // 虚拟时间推进 2.8 秒（期间 A 持续播放），B 此刻才加载好
    const steps = 28; const dt = 100;
    for (let i = 0; i < steps; i++) { nowMs += dt; aA.tick(dt); }
    const later = snap({ started_at: t0, server_time: 102.8, version: 1 });
    sB.reconcile(later);
    sB.markReady(lB[0].token);
    assert.strictEqual(sA.currentPosition(), 1);
    assert.strictEqual(sB.currentPosition(), 1);
    assert.strictEqual(aB.paused, false);
    // B 接入即 seek 到团体当前进度 ≈2.8s；A 也在 ≈2.8s，差距远小于 1 秒
    assert.ok(Math.abs(aB.currentTime - 2.8) < 0.05, 'B at ' + aB.currentTime);
    assert.ok(Math.abs(aA.currentTime - 2.8) < 0.05, 'A at ' + aA.currentTime);
    assert.ok(Math.abs(aB.currentTime - aA.currentTime) <= 1.0);
  } finally { Date.now = realNow; }
});

console.log('== 暂停期间加入：停在团体暂停位置 ==');
check('paused 快照接入后保持暂停并定位到 base_pos', () => {
  const audio = makeFakeAudio(); const loads = [];
  const sync = makeSyncer(audio, loads);
  sync.reconcile(snap({
    state: 'paused', base_pos: 3.4, started_at: null, server_time: 110.0
  }));
  sync.markReady(loads[0].token);
  assert.strictEqual(audio.paused, true);
  assert.ok(Math.abs(audio.currentTime - 3.4) < 0.01);
  // 后续轮询仍是 paused：不会自行续播
  sync.reconcile(snap({
    state: 'paused', base_pos: 3.4, started_at: null,
    server_time: 113.0, version: 2
  }));
  assert.strictEqual(audio.paused, true);
  assert.ok(Math.abs(audio.currentTime - 3.4) < GroupSync.SEEK_THRESHOLD + 0.01);
});

check('继续后游客自动恢复播放并保持暂停位置基准', () => {
  const audio = makeFakeAudio(); const loads = [];
  const sync = makeSyncer(audio, loads);
  sync.reconcile(snap({ state: 'paused', base_pos: 3.4, started_at: null, server_time: 110.0 }));
  sync.markReady(loads[0].token);
  sync.reconcile(snap({
    state: 'playing', base_pos: 3.4, started_at: 112.0, server_time: 112.0, version: 3
  }));
  assert.strictEqual(audio.paused, false);
  assert.ok(Math.abs(audio.currentTime - 3.4) < 0.01);
});

console.log('== 缓冲/断网恢复：追到团体当前进度 ==');
check('本地落后超过阈值时 seek 追齐', () => {
  const audio = makeFakeAudio(); const loads = [];
  const sync = makeSyncer(audio, loads);
  sync.reconcile(snap({ started_at: 100.0, server_time: 100.0 }));
  sync.markReady(loads[0].token);
  // 游客卡在 1.0s（缓冲），团体已走到 4.0s
  audio.currentTime = 1.0;
  sync.reconcile(snap({ started_at: 100.0, server_time: 104.0 }));
  assert.ok(Math.abs(audio.currentTime - 4.0) < 0.01, 'seek to ' + audio.currentTime);
});

check('小漂移不 seek（防抖），持续轮询自然收敛', () => {
  const audio = makeFakeAudio(); const loads = [];
  const sync = makeSyncer(audio, loads);
  sync.reconcile(snap({ started_at: 100.0, server_time: 100.0 }));
  sync.markReady(loads[0].token);
  const before = audio.seeks.length;
  audio.currentTime = 1.1;
  sync.reconcile(snap({ started_at: 100.0, server_time: 101.2 })); // 差 0.1s
  assert.strictEqual(audio.seeks.length, before);
});

check('连续 4 秒无新快照判定掉线', () => {
  const audio = makeFakeAudio(); const loads = [];
  const sync = makeSyncer(audio, loads);
  let nowMs = 1_000_000;
  const realNow = Date.now;
  Date.now = () => nowMs;
  try {
    sync.reconcile(snap({ started_at: 100.0, server_time: 100.0 }));
    assert.strictEqual(sync.isStale(), false);
    nowMs += 4001; // 本地过了 4 秒却一直没收到新快照
    assert.strictEqual(sync.isStale(), true);
    // 重新收到快照即恢复
    sync.reconcile(snap({ started_at: 100.0, server_time: 104.1 }));
    assert.strictEqual(sync.isStale(), false);
  } finally { Date.now = realNow; }
});

console.log('== 切句：新句从头播，旧句晚到的 canplay 不能接管 ==');
check('切句使 token 作废，旧 token 的 markReady 被拒绝', () => {
  const audio = makeFakeAudio(); const loads = [];
  const sync = makeSyncer(audio, loads);
  sync.reconcile(snap({ position: 1, version: 1 }));
  const oldToken = loads[0].token;
  assert.strictEqual(sync.loadToken(), oldToken);
  // 馆员切到第 2 句：游客立即换源
  sync.reconcile(snap({ position: 2, state: 'playing', base_pos: 0,
    started_at: 105.0, server_time: 105.0, version: 2 }));
  assert.strictEqual(audio.src, '/u2.mp3');
  assert.strictEqual(sync.loadToken(), oldToken + 1);
  // 此时第 1 句的录音才缓冲好，晚到的 canplay 不得接管
  const accepted = sync.markReady(oldToken);
  assert.strictEqual(accepted, false);
  assert.strictEqual(audio.paused, true); // 旧句没有触发播放
  // 新句就绪后正常接管，且从头（≈0）播
  const ok = sync.markReady(sync.loadToken());
  assert.strictEqual(ok, true);
  assert.strictEqual(audio.paused, false);
  assert.ok(audio.currentTime < GroupSync.SEEK_THRESHOLD);
});

check('切句后即使旧 URL 的加载延迟完成，状态机仍驱动新句', () => {
  const audio = makeFakeAudio(); const loads = [];
  const sync = makeSyncer(audio, loads);
  sync.reconcile(snap({ position: 1, version: 1 }));
  sync.reconcile(snap({ position: 3, version: 2, base_pos: 0,
    started_at: 120.0, server_time: 120.0 }));
  // 旧句、新句的 canplay 乱序到达
  sync.markReady(loads[0].token); // 旧，拒绝
  const r = sync.markReady(loads[1].token); // 新，接受
  assert.strictEqual(r, true);
  assert.strictEqual(sync.currentPosition(), 3);
});

console.log('== 时钟偏移校正 ==');
check('客户端时钟比服务端慢 30 秒也能算出正确团体进度', () => {
  const audio = makeFakeAudio(); const loads = [];
  const sync = makeSyncer(audio, loads);
  // 服务端说 server_time=200，但本地 Date.now 对应 170（offset +30）
  const realNow = Date.now;
  Date.now = () => (170 - 0) * 1000; // 本地“现在”=170
  try {
    sync.reconcile(snap({ started_at: 198.0, server_time: 200.0 }));
    // 团体进度 = 0 + (校正后 now 200 - 198) = 2
    assert.ok(Math.abs(sync.groupPosition() - 2.0) < 0.05,
      'groupPosition=' + sync.groupPosition());
  } finally { Date.now = realNow; }
});

console.log('== 团体结束/退团 ==');
check('reconcile(null) 暂停音频', () => {
  const audio = makeFakeAudio(); const loads = [];
  const sync = makeSyncer(audio, loads);
  sync.reconcile(snap());
  sync.markReady(loads[0].token);
  assert.strictEqual(audio.paused, false);
  sync.reconcile(null);
  assert.strictEqual(audio.paused, true);
  assert.strictEqual(sync.snapshot(), null);
});

console.log('\n结果：' + passed + ' 项通过' + (process.exitCode ? '，存在失败' : ''));
