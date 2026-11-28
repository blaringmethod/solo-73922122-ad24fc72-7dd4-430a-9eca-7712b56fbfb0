# 展品导览换稿系统

一件展品、三句解说的导览换稿 Web 应用。Flask + SQLite，馆员端改稿/换录音/
试听确认/整版上架，游客端从头播放并锁定当时的上架版；另支持馆员带团的
**团体播放**：多名游客用各自手机同步收听同一句解说。

## 业务规则与实现对照

| 规则 | 实现方式 |
| --- | --- |
| 改词要补录 | 改词使 `text_version +1`，句子确认状态清零；旧录音保留但标记「改词后待补录」，须重新上传匹配新稿的录音 |
| 上传录音时该句词已改过 → 退回录音 | 上传表单携带渲染时的 `text_version`，服务端在写事务内比对，不一致则拒绝写入，`audio_version` 不增长 |
| 换录音要重新试听确认 | 新录音使 `audio_version +1` 并清零确认；页面端必须完整听完（`ended` 事件）确认按钮才可点，服务端再做版本校验 |
| 确认时试听的录音已被换掉 → 退回确认 | 确认表单携带 `text_version` + `audio_version`，任一与当前值不符即拒绝（写事务内 CAS 校验） |
| 三句都按现稿确认后才可整版上架 | 上架前检查三句确认版本均等于当前词/录音版本，不满足则拒绝且不改动现有上架版（保留原版） |
| 游客从头播放取当时上架版，途中换版照原版听完 | 上架以快照表 `publication_item` 固化每版的词与录音文件名；点「从头播放」时返回当时激活版的播放列表，前端锁定该版 URL，连播三句；重新从头播放才取新版 |
| MP3 ≤ 2 MB | Flask `MAX_CONTENT_LENGTH = 2MB`，超限返回 413；另校验 `.mp3` 后缀与 MP3 帧/ID3 魔数 |

录音文件以 UUID 命名、永不覆盖：已上架版快照引用的旧文件在游客播放期间
始终可访问。

## 团体播放（馆员带团、游客手机同步收听）

馆员页新增「团体播放」控制台，游客页新增「跟团收听」。服务端（两容器共享
的 SQLite）保存唯一团体会话，是播放状态的唯一权威；馆员端推送状态，游客端
每 500ms 轮询并按服务端时间线对齐。

| 规则 | 实现方式 |
| --- | --- |
| 同一时间只带一个团 | `group_session` 表至多一行 `is_active=1`；开讲接口在 `BEGIN IMMEDIATE` 事务内检查，已有团体则返回 409，必须先「结束本团」 |
| 开讲从当前上架版选一句，锁定该版 | 开讲时把当时激活版 `publication_id` 写入团体记录，播放列表取该版不可变快照；团体进行中再上架不影响本团，新团才锁新版 |
| 可暂停、继续 | 暂停按服务端时钟把时间线进度冻结到 `base_pos`；继续以新 `started_at` 接续原位置；状态机非法跳转返回 409 |
| 切到同版另一句，从句首播，播完等馆员操作 | 切句只允许选锁定版内的句子，新句 `base_pos=0` 重新计时、版本号 +1；音频 `ended` 后前后端都不自动连播 |
| 游客点「跟团收听」从团体当前进度接入 | 首次轮询拿到快照即按 `base_pos +(now-started_at)` 定位；暂停期间加入则拿到固定 `base_pos`，停在暂停位置不自行播放 |
| 有人缓冲或短时断网，其他人照常听 | 同步是无状态轮询，单个游客卡顿不影响服务端时间线与他人；恢复后下一轮 reconcile 偏差超 0.35s 即 seek 追到团体当前进度；连续 4s 无快照才提示掉线 |
| 旧句晚加载好不能重新接管播放 | 每次换源 `loadToken +1`，音频 `canplay` 回调带 token 对账，过期 token 直接丢弃（`group_common.js`） |
| 时钟不一致 | 客户端用响应里的 `server_time` 估算本地时钟偏移，再换算团体进度 |
| 局域网内两窗口跟到同一句（3s 内、进度差 ≤1s） | 500ms 轮询 + 小文件本地加载，集成测试实测两个模拟游客窗口进度差普遍 ≤0.2s；阈值与算法见 `app/static/group_common.js` |

团体接口均为 JSON（`/librarian/group/*`、`/visitor/group`），沿用角色隔离：
馆员服务只开放馆员接口，游客服务只开放游客接口，互访返回 404。团体音轨
复用游客音频路由，只能访问锁定版快照登记过的文件。

## 目录结构

```
app/
  app.py            # Flask 应用与全部路由（APP_ROLE 区分馆员/游客）
  db.py             # SQLite schema、连接、状态判断、团体会话访问
  templates/        # 馆员页（含团体控制台）、游客页（含跟团收听）、错误页
  static/
    librarian.js        # 试听确认脚本
    group_common.js     # 团体同步引擎（无 DOM 依赖，馆员/游客共用，可 Node 单测）
    librarian_group.js  # 馆员团体控制台（开讲/暂停/继续/切句/结束 + 心跳）
    visitor_group.js    # 游客跟团轮询与掉线提示
tools/
  seed.py           # 初始化展品、三句原稿/录音、第 1 个上架版
  make_test_mp3.py  # 生成测试用合法 MP3（提示音）
tests/
  e2e.py                    # 68 项端到端断言（双角色 in-process 服务，含团体全流程）
  test_group_sync.js        # 同步引擎 12 项 Node 单测（收敛、暂停接入、旧句失效等）
  test_group_integration.js # 22 项双游客窗口集成测试（真实服务 + 真实前端引擎）
  manual_smoke.sh   # 双窗口 curl 手工演练脚本
docker/entrypoint.sh
Dockerfile
docker-compose.yml
```

## 用 Docker Compose 启动

```bash
docker compose up --build
```

- 馆员页：http://localhost:8000/librarian
- 游客页：http://localhost:8001/visitor
- 两个容器共享命名卷 `guide_data`（SQLite 库 + 录音目录）；
  馆员容器先启动并完成 seed，健康检查通过后游客容器才启动。
- 首次启动自动 seed：展品「青花缠枝莲纹梅瓶」三句原稿 + 三段提示音 MP3 +
  第 1 版上架。重复启动不会重复初始化。

## 本地（无 Docker）运行

```bash
python -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
python -m tools.seed
# 馆员窗口
APP_ROLE=librarian python -m gunicorn --bind 127.0.0.1:8201 "app.app:create_app()"
# 另开一个终端，游客窗口
APP_ROLE=visitor  python -m gunicorn --bind 127.0.0.1:8202 "app.app:create_app()"
```

## 测试

```bash
python -m tests.e2e                  # 68 项端到端断言（含团体播放场景 8）
node tests/test_group_sync.js        # 同步引擎 Node 单测（12 项）
# 集成/DOM 测试需先在 8501/8502 起好双角色服务（见“本地运行”）：
LIB=http://127.0.0.1:8501 VIS=http://127.0.0.1:8502 \
  node tests/test_group_integration.js   # 两个游客窗口全流程（22 项）
LIB=http://127.0.0.1:8501 VIS=http://127.0.0.1:8502 \
  node tests/test_group_dom.js           # jsdom 真实页面脚本（20 项）
tests/group_demo.sh 8501 8502       # 三场景 curl 实演（中途加入/暂停继续/缓冲切句）
tests/manual_smoke.sh 8201 8202     # 对两个运行中的服务做双窗口演练
```

### 手工演示团体播放（Docker Compose）

1. `docker compose up --build`，浏览器开馆员页 `http://localhost:8000/librarian`，
   两个游客窗口开 `http://localhost:8001/visitor`。
2. 馆员在「团体播放」选区选第 1 句 → **开讲**；游客 A 点**跟团收听**，
   验证从当前进度接入。
3. 播放 1～2 秒后游客 B 再点**跟团收听**，验证**中途加入**且两人进度差 ≤1 秒。
4. 馆员点**暂停**：两游客停在同一位置；暂停中再开第三个游客窗口跟团，
   验证其停在暂停位置；馆员点**继续**，三人恢复并收敛。
5. 馆员用「切到同版另一句」选第 2 句 → **切句**：三窗口同时换到第 2 句、
   从头播；可在游客 DevTools 把网络限速到 Slow 3G 验证**缓冲时切句**：
   卡顿窗口恢复后自动追齐，旧句即使晚加载好也不会抢回播放。
6. 馆员点**结束本团**，游客窗口提示团体结束并停住。

## 并发与一致性说明

- 每个写请求开启 `BEGIN IMMEDIATE`，SQLite 同一时刻只允许一个写者，
  配合表单里的版本号做 CAS：过期窗口的提交会被明确拒绝并提示刷新。
- 上架是一次事务：写入新版快照 → 旧激活版置 0 → 新版置 1，
  失败时整体回滚，原版保持激活。
- 游客音频 URL 只能访问该上架版快照登记过的文件，阻断路径遍历与越权。
- 团体会话的所有状态迁移（开讲/暂停/继续/切句/心跳）都在 `BEGIN IMMEDIATE`
  事务内完成，天然保证「同一时间只有一个团」且状态迁移串行化；非法迁移
  （暂停态再暂停、无团体时暂停等）返回 409，前端据返回快照重新对齐。
- 团体进度以服务端时间线为准：馆员心跳只做 rebase，明显回拉（>0.5s）拒绝，
  避免缓冲/seek 把全团往回拖；游客端只读不写，单个游客的网络问题不会
  影响团体与其他游客。
