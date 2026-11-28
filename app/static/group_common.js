// 团体播放的共享同步引擎（无 DOM 依赖，馆员端与游客端共用，也可在 Node 下单测）。
//
// 服务端是团体状态的唯一权威：每个会话快照包含
//   state: 'playing' | 'paused' | 'ended'
//   position, base_pos, started_at, server_time, version
// playing 时的团体进度 = base_pos + (now - started_at)，
// 其中 now 用本地时钟并按 server_time 做时钟偏移校正。
//
// 游客端 reconcile() 决定三件事：
//   1. 换源（position 变化）：加载新句并让旧加载结果失效，旧句即使这时才
//      canplay 也不能重新接管播放（loadToken 机制）；
//   2. 播放/暂停状态对齐；
//   3. 进度对齐：偏差超过阈值才 seek，避免频繁抖动。
(function (root) {
  'use strict';

  var SEEK_THRESHOLD = 0.35;   // 与团体进度差超过该秒数才校准
  var STALE_AFTER_MS = 4000;   // 超过该时长拿不到新快照则判定掉线
  var TICK_INTERVAL_MS = 1000; // 馆员心跳间隔

  function Clock() {
    this.offset = 0; // 本地时钟相对服务端的偏移：serverTime = localNow + offset
  }
  Clock.prototype.now = function () { return Date.now() / 1000 + this.offset; };
  Clock.prototype.adjust = function (serverTime) {
    this.offset = serverTime - Date.now() / 1000;
  };

  // 按服务端时间线换算团体当前进度。
  function groupPosition(snap, clock) {
    if (!snap) return 0;
    if (snap.state === 'playing') {
      return Math.max(0, snap.base_pos + (clock.now() - snap.started_at));
    }
    return snap.base_pos;
  }

  function isStale(snap, clock, receivedAt) {
    // 用本地墙钟距“上次收到快照”的时长判断，不受时钟偏移校正影响。
    if (!snap || receivedAt === null) { return true; }
    return (Date.now() - receivedAt) > STALE_AFTER_MS;
  }

  // audio: 类 HTMLAudioElement（真实 <audio> 或测试桩）
  // loadSrc(url, token): 触发换源，完成后须以同一 token 回调 markReady
  // onChange: 可选项，状态机变化时的回调，便于 UI 刷新
  function createSyncer(audio, loadSrc, onChange) {
    var clock = new Clock();
    var loadToken = 0;          // 每次换源 +1；过期回调直接丢弃
    var currentUrl = null;      // 当前已要求加载的 URL
    var currentPosition = null; // 当前已要求加载的句子
    var lastVersion = 0;
    var lastSnap = null;
    var receivedAt = null;      // 最近一次收到快照的本地墙钟（ms）
    var listeners = { stall: [], stop: [] };

    function emit(name) {
      listeners[name].forEach(function (fn) { try { fn(); } catch (_) {} });
      if (onChange) { try { onChange(); } catch (_) {} }
    }

    function itemUrl(snap, position) {
      for (var i = 0; i < snap.items.length; i++) {
        if (snap.items[i].position === position) {
          return snap.items[i].audio_url;
        }
      }
      return null;
    }

    // 换源：旧 token 的 canplay/play 回调全部失效，杜绝旧句重新接管播放。
    function switchSource(snap) {
      var url = itemUrl(snap, snap.position);
      loadToken += 1;
      currentUrl = url;
      currentPosition = snap.position;
      audio.pause();
      audio.removeAttribute('src');
      audio.src = url;
      audio.load();
      loadSrc(url, loadToken);
    }

    function drive(snap) {
      var target = groupPosition(snap, clock);
      if (snap.state === 'playing') {
        if (audio.paused) {
          // 暂停期间加入：先定位到团体暂停位置再播。
          if (Math.abs(audio.currentTime - target) > SEEK_THRESHOLD) {
            audio.currentTime = target;
          }
          var p = audio.play();
          if (p && typeof p.catch === 'function') { p.catch(function () {}); }
        } else if (Math.abs(audio.currentTime - target) > SEEK_THRESHOLD) {
          audio.currentTime = target; // 缓冲/漂移后追到团体当前进度
        }
      } else {
        // paused / ended：停在团体位置，绝不自行续播。
        if (!audio.paused) { audio.pause(); }
        if (Math.abs(audio.currentTime - target) > SEEK_THRESHOLD) {
          audio.currentTime = target;
        }
      }
    }

    function reconcile(snap) {
      if (!snap) {
        if (lastSnap) { audio.pause(); emit('stop'); }
        lastSnap = null;
        receivedAt = null;
        return;
      }
      clock.adjust(snap.server_time);
      receivedAt = Date.now();
      var urlChanged =
        currentPosition !== snap.position ||
        (currentUrl !== null && itemUrl(snap, snap.position) !== currentUrl);
      if (currentPosition === null || urlChanged) {
        switchSource(snap); // 新句加载期间 token 已作废旧句
        lastVersion = snap.version;
        lastSnap = snap;
        return; // 等 markReady 后再 drive
      }
      lastVersion = snap.version;
      lastSnap = snap;
      drive(snap);
    }

    // 音频元数据/可播放就绪回调：仅当 token 仍最新时才接管播放。
    function markReady(token) {
      if (token !== loadToken || !lastSnap) { return false; }
      drive(lastSnap);
      return true;
    }

    // 本地音频自然播完：游客不自动连播，等馆员下一步操作。
    function handleEnded() {
      if (lastSnap && lastSnap.state === 'playing') {
        // 可能是团体也刚播完、快照尚未刷新；保持暂停，下一轮 reconcile 对齐。
        audio.pause();
      }
    }

    // 等待缓冲（stall）时通知 UI；恢复后由下一轮 reconcile 追进度。
    function handleWaiting() { emit('stall'); }

    return {
      clock: clock,
      reconcile: reconcile,
      markReady: markReady,
      handleEnded: handleEnded,
      handleWaiting: handleWaiting,
      groupPosition: function () {
        return lastSnap ? groupPosition(lastSnap, clock) : 0;
      },
      currentPosition: function () { return currentPosition; },
      currentUrl: function () { return currentUrl; },
      isStale: function () { return isStale(lastSnap, clock, receivedAt); },
      snapshot: function () { return lastSnap; },
      on: function (name, fn) {
        if (listeners[name]) { listeners[name].push(fn); }
        return this;
      },
      // 测试辅助
      _loadToken: function () { return loadToken; },
      loadToken: function () { return loadToken; },
      _drive: drive,
      _groupPosition: groupPosition,
      _SEEK_THRESHOLD: SEEK_THRESHOLD,
      _TICK_INTERVAL_MS: TICK_INTERVAL_MS,
      _STALE_AFTER_MS: STALE_AFTER_MS
    };
  }

  var api = {
    Clock: Clock,
    createSyncer: createSyncer,
    groupPosition: groupPosition,
    isStale: isStale,
    SEEK_THRESHOLD: SEEK_THRESHOLD,
    STALE_AFTER_MS: STALE_AFTER_MS,
    TICK_INTERVAL_MS: TICK_INTERVAL_MS
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.GroupSync = api;
})(typeof window !== 'undefined' ? window : this);
