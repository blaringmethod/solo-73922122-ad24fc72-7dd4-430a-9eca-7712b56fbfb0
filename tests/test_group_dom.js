// DOM 级测试：在 jsdom 中真实加载页面脚本 group_common.js +
// librarian_group.js / visitor_group.js，HTMLAudioElement 用事件桩替代
// （jsdom 不实现媒体解码），fetch 接到真实运行的双角色服务。
// 覆盖单元测试碰不到的部分：DOM 装配、事件监听、轮询循环、按钮启停、
// canplay 乱序到达时的 token 对账与掉线提示。
//
// 前置：馆员服务 $LIB（默认 8401）、游客服务 $VIS（8402）已启动。
// 运行：node tests/test_group_dom.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('/tmp/node_modules/jsdom');

const LIB = process.env.LIB || 'http://127.0.0.1:8401';
const VIS = process.env.VIS || 'http://127.0.0.1:8402';
const STATIC = path.join(__dirname, '..', 'app', 'static');
let passed = 0; let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log('  [PASS] ' + name); }
  else { failed += 1; console.log('  [FAIL] ' + name + ' ' + (detail || '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 带事件能力的音频桩：设置 src 后异步派发 canplay（模拟加载完成），
// 支持延迟与乱序，用于验证旧句晚到不能接管播放。
function makeAudioStub(win, loadDelayMs, elementId) {
  const listeners = {};
  const el = win.document.createElement('div');
  el.id = elementId;
  el.paused = true;
  el.currentTime = 0;
  el.src = null;
  el.readyState = 0;
  el.play = function () { this.paused = false; return Promise.resolve(); };
  el.pause = function () { this.paused = true; };
  el.load = function () { this.readyState = 0; };
  el.addEventListener = function (ev, fn) {
    (listeners[ev] = listeners[ev] || []).push(fn);
  };
  el.removeAttribute = function (n) { if (n === 'src') { this.src = null; } };
  el._fire = function (ev) {
    (listeners[ev] || []).forEach((fn) => fn({ type: ev }));
  };
  let seq = 0;
  Object.defineProperty(el, 'src', {
    configurable: true,
    get() { return el._src; },
    set(v) {
      el._src = v;
      if (!v) { return; }
      const my = ++seq;
      const delay = typeof loadDelayMs === 'function' ? loadDelayMs() : (loadDelayMs || 30);
      setTimeout(() => {
        // 若期间又换了源（seq 已增大），本次 canplay 是“旧句晚到”，照样派发，
        // 由生产代码的 token 机制拒绝它。
        el.readyState = 3;
        el._fire('canplay');
      }, delay);
    }
  });
  return el;
}

function makeWindow(html, baseUrl) {
  const dom = new JSDOM(html, { url: baseUrl, runScripts: 'outside-only' });
  const win = dom.window;
  // 让页面里的相对 URL 走真实 Node fetch，并拼上对应服务的源。
  win.fetch = (u, opts) => globalThis.fetch(new URL(u, baseUrl).href, opts);
  return win;
}
function load(win, file) {
  win.eval(fs.readFileSync(path.join(STATIC, file), 'utf8'));
}
async function api(p, body) {
  const r = await fetch(LIB + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  });
  return { status: r.status, json: await r.json() };
}

const visitorHtml = `<!doctype html><html><body>
  <span id="join-badge"></span><button id="join-btn"></button>
  <button id="leave-btn"></button><p id="group-status"></p>
  <audio id="group-audio"></audio></body></html>`;
const librarianHtml = `<!doctype html><html><body>
  <span id="group-badge"></span><p id="group-status"></p>
  <button id="group-start-btn"></button><button id="group-pause-btn"></button>
  <button id="group-resume-btn"></button><button id="group-switch-btn"></button>
  <button id="group-end-btn"></button>
  <select id="group-start-position"></select><select id="group-switch-position"></select>
  <audio id="group-audio"></audio></body></html>`;

(async () => {
  // 清场
  const g0 = await (await fetch(LIB + '/librarian/group')).json();
  if (g0.session) { await api('/librarian/group/end'); }

  console.log('== 馆员页脚本：开讲/暂停/继续/切句/结束 的真实 DOM 行为 ==');
  const libWin = makeWindow(librarianHtml, LIB + '/librarian');
  libWin.GROUP_CONFIG = {
    urls: {
      get: '/librarian/group', start: '/librarian/group/start',
      pause: '/librarian/group/pause', resume: '/librarian/group/resume',
      switch: '/librarian/group/switch', tick: '/librarian/group/tick',
      end: '/librarian/group/end'
    },
    pubItems: [{ position: 1, text: 'a' }, { position: 2, text: 'b' }]
  };
  const libAudio = makeAudioStub(libWin, 30, 'group-audio');
  libWin.document.getElementById('group-audio').replaceWith(libAudio);
  load(libWin, 'group_common.js');
  load(libWin, 'librarian_group.js');
  await sleep(200); // 等初始 refresh

  libWin.document.getElementById('group-start-position').innerHTML =
    '<option value="1">1</option><option value="2">2</option>';
  libWin.document.getElementById('group-start-btn').click();
  await sleep(300);
  const badge = () => libWin.document.getElementById('group-badge').textContent;
  // 以服务端快照里的实际音轨 URL 为准（不写死种子文件名）。
  const playlist = (await (await fetch(LIB + '/librarian/group')).json()).session.items;
  const urlFor = (pos) => playlist.find((it) => it.position === pos).audio_url;
  check('开讲后徽章显示播放中且锁定句子', badge().includes('第 1 句') && badge().includes('播放中'), badge());
  check('馆员音频桩已换源并开始播放',
    libAudio._src === urlFor(1) && libAudio.paused === false,
    JSON.stringify({ src: libAudio._src, paused: libAudio.paused }));
  check('暂停按钮可用、开讲按钮已禁用',
    libWin.document.getElementById('group-pause-btn').disabled === false
    && libWin.document.getElementById('group-start-btn').disabled === true);

  libWin.document.getElementById('group-pause-btn').click();
  await sleep(300);
  check('点暂停后徽章显示已暂停、音频桩暂停',
    badge().includes('已暂停') && libAudio.paused === true, badge());

  libWin.document.getElementById('group-resume-btn').click();
  await sleep(300);
  check('点继续后恢复播放', badge().includes('播放中') && libAudio.paused === false, badge());

  // 切句下拉由 render() 按播放列表填充
  const swSel = libWin.document.getElementById('group-switch-position');
  check('切句下拉列出同版其它句子（不含当前句）',
    swSel.options.length === 2
    && Array.from(swSel.options).every((o) => o.value !== '1'),
    String(swSel.options.length));
  swSel.value = '2';
  libWin.document.getElementById('group-switch-btn').click();
  await sleep(300);
  check('切句后徽章为第 2 句、音频换源且从头播',
    badge().includes('第 2 句') && libAudio._src === urlFor(2),
    badge() + ' ' + libAudio._src);

  console.log('== 游客页脚本：两个 jsdom 窗口跟团，含旧句晚到对账 ==');
  function visitorWindow(delayFn) {
    const win = makeWindow(visitorHtml, VIS + '/visitor');
    win.VISITOR_GROUP_URL = '/visitor/group';
    const audio = makeAudioStub(win, delayFn, 'group-audio');
    win.document.getElementById('group-audio').replaceWith(audio);
    load(win, 'group_common.js');
    load(win, 'visitor_group.js');
    return { win, audio };
  }
  const v1 = visitorWindow(30);
  const v2 = visitorWindow(() => 600); // 窗口 2 加载慢，制造晚到的 canplay
  v1.win.document.getElementById('join-btn').click();
  v2.win.document.getElementById('join-btn').click();
  await sleep(900);
  const jb = (w) => w.document.getElementById('join-badge').textContent;
  check('游客窗口 1 跟到第 2 句并播放',
    jb(v1.win).includes('第 2 句') && v1.audio.paused === false, jb(v1.win));
  check('游客窗口 2（慢加载）同样跟到第 2 句，旧句 canplay 未抢回播放',
    jb(v2.win).includes('第 2 句') && v2.audio.paused === false
    && v2.audio._src === urlFor(2),
    jb(v2.win) + ' src=' + v2.audio._src);
  check('两窗口音频源一致（同一句录音）',
    v1.audio._src === v2.audio._src, v1.audio._src + ' vs ' + v2.audio._src);

  console.log('== 暂停期间第三个窗口加入：停在暂停位置 ==');
  await api('/librarian/group/pause');
  await sleep(900);
  const v3 = visitorWindow(30);
  v3.win.document.getElementById('join-btn').click();
  await sleep(700);
  check('窗口 1/2 已暂停', v1.audio.paused && v2.audio.paused);
  check('新加入窗口 3 保持暂停、徽章为已暂停',
    v3.audio.paused === true && jb(v3.win).includes('已暂停'), jb(v3.win));

  console.log('== 切句（缓冲场景）：慢窗口的旧句 canplay 被 token 拒绝 ==');
  const sw = await api('/librarian/group/switch', { position: 1 });
  check('服务端切回第 1 句、从头播', sw.json.position === 1 && sw.json.base_pos === 0);
  await sleep(1200); // 超过慢窗口 600ms 的加载延迟，覆盖乱序 canplay
  check('三个窗口全部换到第 1 句且在播放',
    [v1, v2, v3].every((v) => jb(v.win).includes('第 1 句') && !v.audio.paused),
    [jb(v1.win), jb(v2.win), jb(v3.win)].join(' | '));
  check('慢窗口 2 当前源是第 1 句录音（未被旧句接管）',
    v2.audio._src === urlFor(1), v2.audio._src);

  console.log('== 结束本团：游客 DOM 提示结束并停住 ==');
  await api('/librarian/group/end');
  await sleep(1100);
  check('三窗口全部暂停', [v1, v2, v3].every((v) => v.audio.paused === true));
  check('游客状态提示本团已结束',
    v1.win.document.getElementById('group-status').textContent.includes('本团已结束'));
  libWin.document.getElementById('group-end-btn').click();
  await sleep(300);
  check('馆员端结束后徽章回到未开讲',
    libWin.document.getElementById('group-badge').textContent === '未开讲');

  console.log('== 掉线提示：fetch 持续挂起（不返回新快照）时显示连接中断 ==');
  // 新开一团让窗口 1 重新拿到快照，再用永不 resolve 的请求模拟断网：
  // 旧快照保留，4 秒后 syncer 判 stale。
  await api('/librarian/group/start', { position: 1 });
  await sleep(1200);
  check('窗口 1 已重新跟到新团体', jb(v1.win).includes('第 1 句'), jb(v1.win));
  v1.win.fetch = () => new Promise(() => {});
  await sleep(5600); // STALE_AFTER_MS=4000 + 看门狗周期 1000 + 调度余量
  check('连续断网后徽章提示连接中断',
    jb(v1.win).includes('连接中断'), jb(v1.win));
  await api('/librarian/group/end');

  console.log('\n结果：' + passed + ' 通过，' + failed + ' 失败');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
