// 游客端「跟团收听」：每 500ms 轮询团体快照，交给共享同步引擎对齐。
// 关键保障：
//   - 中途加入：第一次拿到快照即从团体当前进度（或暂停位置）接入；
//   - 缓冲/短时断网：本地音频卡顿不影响他人，恢复后下一轮 reconcile 追齐；
//   - 切句时旧句即使此刻才 canplay，也会因 token 过期被拒绝接管播放；
//   - 连续 4s 拿不到新快照视为掉线：停在最后位置并提示，恢复后自动追齐。
(function () {
  'use strict';
  var url = window.VISITOR_GROUP_URL;
  if (!url) { return; }

  var joinBtn = document.getElementById('join-btn');
  var leaveBtn = document.getElementById('leave-btn');
  var badge = document.getElementById('join-badge');
  var statusEl = document.getElementById('group-status');
  var audio = document.getElementById('group-audio');
  if (!joinBtn || !audio) { return; }

  var POLL_MS = 500;
  var WATCHDOG_MS = 1000; // 独立于轮询：请求挂起时也能按时重评掉线状态
  var joined = false;
  var pollTimer = null;
  var watchdogTimer = null;
  var lastSnapshot = null;
  var hadGroup = false;   // 跟团后是否曾经收到过团体（区分“未开讲”与“已结束”）

  var syncer = window.GroupSync.createSyncer(
    audio,
    function () { /* 真实 <audio> 自行加载 */ },
    render
  );

  audio.addEventListener('canplay', function () {
    // 仅最新一次换源的就绪事件可以接管播放；旧句晚到的 canplay 直接丢弃。
    syncer.markReady(syncer.loadToken());
  });
  audio.addEventListener('ended', syncer.handleEnded);
  audio.addEventListener('waiting', function () {
    statusEl.textContent = '本端缓冲中……恢复后自动追到团体当前进度。';
  });
  audio.addEventListener('error', function () {
    statusEl.textContent = '录音加载失败，将在下次轮询自动重试。';
  });

  function render() {
    if (!joined) {
      badge.textContent = '未跟团';
      statusEl.textContent = '尚未跟团。';
      return;
    }
    var snap = lastSnapshot;
    if (!snap) {
      badge.textContent = hadGroup ? '团体已结束' : '等待开讲';
      statusEl.textContent = hadGroup
        ? '本团已结束，感谢收听。'
        : '馆员还没有开讲，本页会自动等待。';
      return;
    }
    if (syncer.isStale()) {
      badge.textContent = '连接中断';
      statusEl.textContent = '与团体连接中断，停在最后进度；网络恢复后自动追齐。';
      return;
    }
    var stateText = { playing: '播放中', paused: '已暂停', ended: '已结束' }[snap.state] || snap.state;
    badge.textContent = '第 ' + snap.publication_id + ' 版 · 第 ' + snap.position + ' 句 · ' + stateText;
    var progress = syncer.groupPosition().toFixed(1);
    statusEl.textContent = '跟团收听第 ' + snap.publication_id + ' 版 · 第 ' +
      snap.position + ' 句（' + stateText + '，团体进度约 ' + progress + ' 秒，v' +
      snap.version + '）。';
  }

  function poll() {
    fetch(url, { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!joined) { return; }
        var snap = data.session;
        if (!snap) {
          // 团体尚未开始或已结束。
          if (lastSnapshot) {
            audio.pause();
          }
          lastSnapshot = null;
          syncer.reconcile(null);
          render();
          return;
        }
        hadGroup = true;
        lastSnapshot = snap;
        syncer.reconcile(snap);
        render();
      })
      .catch(function () {
        // 短时断网：保留最后快照，界面提示掉线；恢复后下一次轮询追齐。
        if (joined) { render(); }
      });
  }

  function start() {
    joined = true;
    joinBtn.disabled = true;
    leaveBtn.disabled = false;
    poll();
    pollTimer = window.setInterval(poll, POLL_MS);
    // 看门狗：即使轮询请求挂起（断网），也能在超时后把界面切到掉线提示。
    watchdogTimer = window.setInterval(render, WATCHDOG_MS);
  }

  function stop() {
    joined = false;
    if (pollTimer) { window.clearInterval(pollTimer); pollTimer = null; }
    if (watchdogTimer) { window.clearInterval(watchdogTimer); watchdogTimer = null; }
    lastSnapshot = null;
    hadGroup = false;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    joinBtn.disabled = false;
    leaveBtn.disabled = true;
    render();
  }

  joinBtn.addEventListener('click', start);
  leaveBtn.addEventListener('click', stop);
  render();
})();
