// 馆员端团体播放控制台。
// 馆员本端的 <audio> 是团体的“发声样本”：所有播放/暂停/切句都先打服务端
// 接口、再按返回的权威快照驱动本端音频；游客端通过轮询同一状态对齐。
(function () {
  'use strict';
  var cfg = window.GROUP_CONFIG;
  if (!cfg) { return; }

  var audio = document.getElementById('group-audio');
  var badge = document.getElementById('group-badge');
  var statusEl = document.getElementById('group-status');
  var startBtn = document.getElementById('group-start-btn');
  var pauseBtn = document.getElementById('group-pause-btn');
  var resumeBtn = document.getElementById('group-resume-btn');
  var switchBtn = document.getElementById('group-switch-btn');
  var endBtn = document.getElementById('group-end-btn');
  var startSel = document.getElementById('group-start-position');
  var switchSel = document.getElementById('group-switch-position');
  if (!audio || !startBtn) { return; }

  var syncer = window.GroupSync.createSyncer(
    audio,
    function () { /* 真实 <audio> 自行加载 URL，无需额外动作 */ },
    render
  );
  var session = null;        // 最新权威快照
  var tickTimer = null;
  var suppressTick = false;  // 暂停/切句等请求飞行期间停心跳，避免 409 抖动

  function itemUrl(position) {
    for (var i = 0; i < session.items.length; i++) {
      if (session.items[i].position === position) {
        return session.items[i].audio_url;
      }
    }
    return null;
  }

  function api(path, body) {
    suppressTick = true;
    return fetch(cfg.urls[path], {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    }).then(function (resp) {
      return resp.json().then(function (data) {
        if (!resp.ok) { throw new Error(data.error || ('HTTP ' + resp.status)); }
        return data;
      });
    }).finally(function () {
      window.setTimeout(function () { suppressTick = false; }, 300);
    });
  }

  function applySnapshot(snap) {
    session = snap;
    syncer.reconcile(snap);
    render();
  }

  function render() {
    if (!session) {
      badge.textContent = '未开讲';
      statusEl.textContent = '尚未开讲。';
      startBtn.disabled = false;
      pauseBtn.disabled = true;
      resumeBtn.disabled = true;
      switchBtn.disabled = true;
      endBtn.disabled = true;
      switchSel.innerHTML = '';
      stopTick();
      return;
    }
    var stateText = { playing: '播放中', paused: '已暂停', ended: '已结束' }[session.state] || session.state;
    badge.textContent = '第 ' + session.publication_id + ' 版 · 第 ' + session.position + ' 句 · ' + stateText;
    statusEl.textContent = '团体锁定第 ' + session.publication_id + ' 版，当前第 ' +
      session.position + ' 句，状态：' + stateText + '，版本号 v' + session.version + '。';

    startBtn.disabled = true;
    endBtn.disabled = false;
    pauseBtn.disabled = session.state !== 'playing';
    resumeBtn.disabled = session.state !== 'paused';
    switchBtn.disabled = false;

    // 切句下拉只列同版其它句子。
    var wanted = switchSel.value;
    switchSel.innerHTML = '';
    session.items.forEach(function (it) {
      if (it.position === session.position) { return; }
      var opt = document.createElement('option');
      opt.value = String(it.position);
      opt.textContent = '第 ' + it.position + ' 句';
      switchSel.appendChild(opt);
    });
    if (wanted) { switchSel.value = wanted; }

    if (session.state === 'playing') { startTick(); } else { stopTick(); }
  }

  function startTick() {
    stopTick();
    tickTimer = window.setInterval(function () {
      if (suppressTick || !session || session.state !== 'playing' || audio.paused) {
        return;
      }
      fetch(cfg.urls.tick, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ current_time: audio.currentTime })
      }).then(function (resp) {
        if (resp.status === 409) {
          // 团体状态已被其它操作改变：拉取最新快照对齐。
          return refresh();
        }
        return resp.json().then(function (snap) {
          if (resp.ok) { session = snap; }
        });
      }).catch(function () { /* 短时网络抖动：下一轮心跳/轮询补齐 */ });
    }, window.GroupSync.TICK_INTERVAL_MS);
  }

  function stopTick() {
    if (tickTimer) { window.clearInterval(tickTimer); tickTimer = null; }
  }

  function refresh() {
    return fetch(cfg.urls.get, { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (data.session) { applySnapshot(data.session); }
        else {
          session = null;
          audio.pause();
          render();
        }
      })
      .catch(function () {});
  }

  // 真实音频事件接到同步引擎：只有最新一次换源的 canplay 才能接管播放。
  audio.addEventListener('canplay', function () {
    syncer.markReady(syncer.loadToken());
  });
  audio.addEventListener('loadstart', function () { /* 渲染态由 render() 管理 */ });
  audio.addEventListener('ended', function () {
    // 馆员本端播完当前句：不自动连播，停住等馆员操作（切句/重开/结束）。
    syncer.handleEnded();
    statusEl.textContent = '第 ' + session.position + ' 句已播完，等待馆员操作。';
  });
  audio.addEventListener('waiting', function () {
    statusEl.textContent = '本端缓冲中……游客仍以服务端时间线为准。';
  });
  audio.addEventListener('playing', function () {
    if (session) { render(); }
  });

  startBtn.addEventListener('click', function () {
    api('start', { position: parseInt(startSel.value, 10) })
      .then(applySnapshot)
      .catch(function (e) { statusEl.textContent = '开讲失败：' + e.message; });
  });
  pauseBtn.addEventListener('click', function () {
    api('pause').then(applySnapshot)
      .catch(function (e) { statusEl.textContent = '暂停失败：' + e.message; });
  });
  resumeBtn.addEventListener('click', function () {
    api('resume').then(applySnapshot)
      .catch(function (e) { statusEl.textContent = '继续失败：' + e.message; });
  });
  switchBtn.addEventListener('click', function () {
    var position = parseInt(switchSel.value, 10);
    if (!position) { statusEl.textContent = '请先选择要切到的句子。'; return; }
    api('switch', { position: position }).then(applySnapshot)
      .catch(function (e) { statusEl.textContent = '切句失败：' + e.message; });
  });
  endBtn.addEventListener('click', function () {
    api('end').then(function () {
      session = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      render();
    }).catch(function (e) { statusEl.textContent = '结束失败：' + e.message; });
  });

  // 页面加载/刷新后恢复在讲团体的控制台状态。
  refresh();
  // 兜底轮询：多标签页或异常时也能跟上服务端最新状态。
  window.setInterval(refresh, 3000);
})();
