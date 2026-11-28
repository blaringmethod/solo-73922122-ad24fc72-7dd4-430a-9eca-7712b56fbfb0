# 展品导览换稿系统

一件展品、三句解说的导览换稿 Web 应用。Flask + SQLite，馆员端改稿/换录音/
试听确认/整版上架，游客端从头播放并锁定当时的上架版。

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

## 目录结构

```
app/
  app.py            # Flask 应用与全部路由（APP_ROLE 区分馆员/游客）
  db.py             # SQLite schema、连接、状态判断
  templates/        # 馆员页、游客页、错误页
  static/           # 样式与试听确认脚本
tools/
  seed.py           # 初始化展品、三句原稿/录音、第 1 个上架版
  make_test_mp3.py  # 生成测试用合法 MP3（提示音）
tests/
  e2e.py            # 39 项端到端断言（双角色 in-process 服务）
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
python -m tests.e2e                 # 39 项端到端断言
tests/manual_smoke.sh 8201 8202     # 对两个运行中的服务做双窗口演练
```

## 并发与一致性说明

- 每个写请求开启 `BEGIN IMMEDIATE`，SQLite 同一时刻只允许一个写者，
  配合表单里的版本号做 CAS：过期窗口的提交会被明确拒绝并提示刷新。
- 上架是一次事务：写入新版快照 → 旧激活版置 0 → 新版置 1，
  失败时整体回滚，原版保持激活。
- 游客音频 URL 只能访问该上架版快照登记过的文件，阻断路径遍历与越权。
