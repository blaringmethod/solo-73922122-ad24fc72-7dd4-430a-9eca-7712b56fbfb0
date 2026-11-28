#!/usr/bin/env bash
# 团体播放三场景实演（对运行中的双角色服务发真实 HTTP 请求）：
#   A. 中途加入   B. 暂停/继续   C. 缓冲时切句
# 用法：tests/group_demo.sh [馆员端口] [游客端口]
set -u
L="http://127.0.0.1:${1:-8501}"
V="http://127.0.0.1:${2:-8502}"
PY=/tmp/venv/bin/python

grouppos() { # 从 stdin 的 /visitor/group JSON 算出团体当前进度并打印摘要
  $PY -c "import json,sys; d=json.load(sys.stdin); s=d['session']; st=d['server_time']; gp=s['base_pos'] if s['state']!='playing' else s['base_pos']+st-s['started_at']; url=[i['audio_url'] for i in s['items'] if i['position']==s['position']][0]; print('  第%d句 state=%s 进度%.2fs 音轨%s v%d' % (s['position'], s['state'], gp, url, s['version']))"
}

echo "########## 场景 A：开讲后游客中途加入，从团体当前进度接入 ##########"
curl -s -X POST "$L/librarian/group/end" -H 'Content-Type: application/json' -d '{}' >/dev/null 2>&1
curl -s -X POST "$L/librarian/group/start" -H 'Content-Type: application/json' -d '{"position":1}' \
  | $PY -c "import json,sys; d=json.load(sys.stdin); print('  开讲 -> 第%d句 state=%s v%d 锁定版%d' % (d['position'], d['state'], d['version'], d['publication_id']))"
echo "（团体播放 1.5 秒后游客才加入）"; sleep 1.5
curl -s "$V/visitor/group" | sed 's/^/  游客中途加入：/' >/dev/null
curl -s "$V/visitor/group" | grouppos

echo
echo "########## 场景 B：暂停/继续，暂停期间加入停在暂停位置 ##########"
curl -s -X POST "$L/librarian/group/pause" -H 'Content-Type: application/json' -d '{}' \
  | $PY -c "import json,sys; d=json.load(sys.stdin); print('  暂停 -> state=%s 冻结位置%.2fs v%d' % (d['state'], d['base_pos'], d['version']))"
sleep 1.2
echo "（暂停 1.2 秒后新游客查询，进度必须不变）"
curl -s "$V/visitor/group" | grouppos
curl -s -X POST "$L/librarian/group/resume" -H 'Content-Type: application/json' -d '{}' \
  | $PY -c "import json,sys; d=json.load(sys.stdin); print('  继续 -> state=%s 从%.2fs接续' % (d['state'], d['base_pos']))"

echo
echo "########## 场景 C：缓冲时切到同版另一句，新句从头播、旧句不接管 ##########"
echo "（模拟某游客正在缓冲第1句，馆员此刻切到第3句）"
curl -s -X POST "$L/librarian/group/switch" -H 'Content-Type: application/json' -d '{"position":3}' \
  | $PY -c "import json,sys; d=json.load(sys.stdin); print('  切句 -> 第%d句 state=%s base_pos=%.1f v%d' % (d['position'], d['state'], d['base_pos'], d['version']))"
curl -s "$V/visitor/group" | grouppos
echo "  （前端换源 loadToken+1，旧句晚到的 canplay 被拒绝，见 test_group_sync.js）"
curl -s -X POST "$L/librarian/group/end" -H 'Content-Type: application/json' -d '{}' >/dev/null
echo
echo "演示完成。多窗口收敛/缓冲追齐/旧句失效的自动化验证："
echo "  node tests/test_group_sync.js"
echo "  LIB=$L VIS=$V node tests/test_group_integration.js"
