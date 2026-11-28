"""End-to-end checks for the guide-swap application.

Spins up two in-process Flask apps sharing one data directory, mimicking
the two Docker Compose containers: a librarian role app and a visitor
role app.  Run with the project's Python environment:

    python -m tests.e2e
"""

from __future__ import annotations

import io
import os
import shutil
import sys
import tempfile
import time

import requests
from werkzeug.serving import make_server

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app.app import Config, create_app  # noqa: E402
from tools import seed as seed_module  # noqa: E402

PASS = 0
FAIL = 0


def check(name: str, condition: bool, detail: str = "") -> None:
    global PASS, FAIL
    if condition:
        PASS += 1
        print(f"  [PASS] {name}")
    else:
        FAIL += 1
        print(f"  [FAIL] {name} {detail}")


class Server:
    def __init__(self, app, port: int):
        self.srv = make_server("127.0.0.1", port, app, threaded=True)
        self.thread = __import__("threading").Thread(target=self.srv.serve_forever)
        self.thread.daemon = True

    def start(self):
        self.thread.start()

    def stop(self):
        self.srv.shutdown()
        self.thread.join(timeout=5)


def fake_mp3(freq: float = 440.0, seconds: float = 0.8) -> bytes:
    import math
    import struct
    import lameenc

    total = int(24000 * seconds)
    pcm = b"".join(
        struct.pack(
            "<h",
            int(0.25 * 32767 * math.sin(2 * math.pi * freq * i / 24000)),
        )
        for i in range(total)
    )
    enc = lameenc.Encoder()
    enc.set_bit_rate(64)
    enc.set_in_sample_rate(24000)
    enc.set_channels(1)
    enc.set_quality(2)
    return enc.encode(pcm) + enc.flush()


def parse_versions(html: str, position: int) -> tuple[int, int]:
    import re

    card = re.search(
        rf'data-position="{position}".*?</article>', html, re.S
    ).group(0)
    tv = int(re.search(r'name="text_version" value="(\d+)"', card).group(1))
    av_match = re.search(r'name="audio_version" value="(\d+)"', card)
    return tv, (int(av_match.group(1)) if av_match else 0)


def main() -> int:
    workdir = tempfile.mkdtemp(prefix="guide-e2e-")
    db_path = os.path.join(workdir, "guide.db")
    audio_dir = os.path.join(workdir, "audio")
    try:
        seed_module.seed(db_path, audio_dir)
        check("seed 生成数据库与 3 个种子 MP3",
              len(os.listdir(audio_dir)) == 3,
              str(os.listdir(audio_dir)))

        lib_app = create_app(Config(db_path, audio_dir, "librarian"))
        vis_app = create_app(Config(db_path, audio_dir, "visitor"))
        lib = Server(lib_app, 8101)
        vis = Server(vis_app, 8102)
        lib.start()
        vis.start()
        L = "http://127.0.0.1:8101"
        V = "http://127.0.0.1:8102"

        print("\n== 角色隔离 ==")
        check("馆员服务不开放游客页 (404)",
              requests.get(f"{L}/visitor", allow_redirects=False).status_code == 404)
        check("游客服务不开放馆员页 (404)",
              requests.get(f"{V}/librarian", allow_redirects=False).status_code == 404)
        check("健康检查通过",
              requests.get(f"{L}/healthz").json()["status"] == "ok")

        print("\n== 初始状态：v1 已上架，三句均确认 ==")
        html = requests.get(f"{L}/librarian").text
        check("馆员页显示三句「已按现稿确认」",
              html.count("badge badge-已按现稿确认") == 3,
              f"count={html.count('badge badge-已按现稿确认')}")
        data = requests.get(f"{V}/visitor/start").json()
        check("游客端取到第 1 版、3 条音轨",
              data["publication_id"] == 1 and len(data["items"]) == 3,
              str(data)[:120])
        first_url = data["items"][0]["audio_url"]
        audio_resp = requests.get(V + first_url)
        check("游客可下载上架版录音",
              audio_resp.status_code == 200 and len(audio_resp.content) > 0)

        print("\n== 场景 1：改词后必须补录，未补齐时上架被拒、保留原版 ==")
        tv1, av1 = parse_versions(html, 1)
        r = requests.post(
            f"{L}/librarian/sentences/1/text",
            data={"text_version": tv1,
                  "text": "这件青花梅瓶烧制于明代永乐年间，高三十八厘米。"},
            allow_redirects=False,
        )
        check("改词提交 302 回工作台", r.status_code == 302)
        html = requests.get(f"{L}/librarian").text
        check("第 1 句状态变为「改词后待补录」", "改词后待补录" in html)
        tv2, av2 = parse_versions(html, 1)
        check("改词后 text_version +1，audio_version 不变",
              tv2 == tv1 + 1 and av2 == av1)
        r = requests.post(f"{L}/librarian/publish", allow_redirects=True)
        check("未补齐时上架被拒并保留 v1",
              "上架被拒" in r.text and '第 <strong>1</strong> 版' in r.text)
        check("游客端仍只取到 v1",
              requests.get(f"{V}/visitor/start").json()["publication_id"] == 1)

        print("\n== 场景 2：窗口 A 改词后，窗口 B 的旧表单上传录音被退回 ==")
        mp3 = fake_mp3(330)
        r = requests.post(
            f"{L}/librarian/sentences/1/audio",
            data={"text_version": tv1},  # 窗口 B 手里是改词前的旧版本号
            files={"audio": ("take.mp3", io.BytesIO(mp3), "audio/mpeg")},
            allow_redirects=True,
        )
        check("旧版本号上传录音被退回", "本次录音已退回" in r.text)
        html = requests.get(f"{L}/librarian").text
        _, av_stale = parse_versions(html, 1)
        check("退回后 audio_version 未增长", av_stale == av1)

        r = requests.post(
            f"{L}/librarian/sentences/1/audio",
            data={"text_version": tv2},  # 按最新稿重新录
            files={"audio": ("take2.mp3", io.BytesIO(mp3), "audio/mpeg")},
            allow_redirects=True,
        )
        check("按最新稿上传成功并提示试听", "请试听后确认" in r.text)
        html = requests.get(f"{L}/librarian").text
        tv3, av3 = parse_versions(html, 1)
        check("新录音 audio_version +1，状态「待试听确认」",
              av3 == av1 + 1 and "已上传，待试听确认" in html)

        print("\n== 场景 3：试听后确认；确认期间录音被换掉则确认退回 ==")
        # 另一窗口在确认前又换了一版录音
        r = requests.post(
            f"{L}/librarian/sentences/1/audio",
            data={"text_version": tv3},
            files={"audio": ("take3.mp3", io.BytesIO(fake_mp3(880)), "audio/mpeg")},
            allow_redirects=True,
        )
        check("第二版录音上传成功", "请试听后确认" in r.text)
        r = requests.post(
            f"{L}/librarian/sentences/1/confirm",
            data={"text_version": tv3, "audio_version": av3},  # 旧试听版本
            allow_redirects=True,
        )
        check("针对已被换掉的录音做确认 → 退回", "本次确认已退回" in r.text)
        html = requests.get(f"{L}/librarian").text
        tv4, av4 = parse_versions(html, 1)
        check("退回后仍为「待试听确认」", "已上传，待试听确认" in html)

        r = requests.post(
            f"{L}/librarian/sentences/1/confirm",
            data={"text_version": tv4, "audio_version": av4},
            allow_redirects=True,
        )
        check("按最新录音重新确认成功", "已按现稿确认" in r.text)

        print("\n== 场景 4：确认后又改词，确认立即失效 ==")
        r = requests.post(
            f"{L}/librarian/sentences/1/text",
            data={"text_version": tv4,
                  "text": "这件青花梅瓶烧制于明代永乐年间，高四十厘米。"},
            allow_redirects=True,
        )
        check("再改词后回到「改词后待补录」", "改词后待补录" in r.text)
        r = requests.post(f"{L}/librarian/publish", allow_redirects=True)
        check("再次上架仍被拒、保留 v1", "上架被拒" in r.text)
        # 补录并确认，恢复三句全确认
        html = requests.get(f"{L}/librarian").text
        tv5, _ = parse_versions(html, 1)
        requests.post(
            f"{L}/librarian/sentences/1/audio",
            data={"text_version": tv5},
            files={"audio": ("take4.mp3", io.BytesIO(fake_mp3(220)), "audio/mpeg")},
        )
        html = requests.get(f"{L}/librarian").text
        tv6, av6 = parse_versions(html, 1)
        r = requests.post(
            f"{L}/librarian/sentences/1/confirm",
            data={"text_version": tv6, "audio_version": av6},
            allow_redirects=True,
        )
        check("补录+确认后第 1 句恢复确认状态", "已按现稿确认" in r.text)

        print("\n== 场景 5：整版上架生成 v2，快照不可变 ==")
        r = requests.post(f"{L}/librarian/publish", allow_redirects=True)
        check("三句齐确认后上架成功", "第 2 版" in r.text and "已整版上架" in r.text)
        data2 = requests.get(f"{V}/visitor/start").json()
        check("游客端开始取到 v2", data2["publication_id"] == 2)
        check("v2 第 1 句是最新稿", "四十厘米" in data2["items"][0]["text"])
        old_v1 = requests.get(
            V + f"/visitor/audio/1/{seed_module_seedfile(1)}"
        )
        check("v1 快照录音仍可正常访问（文件未被覆盖）",
              old_v1.status_code == 200)
        check("越权/路径遍历访问被拒 (404)",
              requests.get(V + "/visitor/audio/2/..%2f..%2fguide.db").status_code == 404)

        print("\n== 场景 6：播放中换版，本次播放照原版听完 ==")
        pinned = requests.get(f"{V}/visitor/start").json()
        check("游客播放锁定 v2", pinned["publication_id"] == 2)
        # 馆员再出 v3：改第 2 句 → 补录 → 确认 → 上架
        html = requests.get(f"{L}/librarian").text
        t2, a2 = parse_versions(html, 2)
        requests.post(f"{L}/librarian/sentences/2/text",
                      data={"text_version": t2,
                            "text": "瓶身以苏麻离青料绘缠枝莲纹，发色浓艳，铁锈斑天成。"})
        html = requests.get(f"{L}/librarian").text
        t2b, _ = parse_versions(html, 2)
        requests.post(
            f"{L}/librarian/sentences/2/audio",
            data={"text_version": t2b},
            files={"audio": ("s2new.mp3", io.BytesIO(fake_mp3(700)), "audio/mpeg")},
        )
        html = requests.get(f"{L}/librarian").text
        t2c, a2b = parse_versions(html, 2)
        requests.post(f"{L}/librarian/sentences/2/confirm",
                      data={"text_version": t2c, "audio_version": a2b})
        r = requests.post(f"{L}/librarian/publish", allow_redirects=True)
        check("v3 上架成功", "第 3 版" in r.text)
        # 已锁定 v2 的播放列表不受影响：三条 URL 仍指向 v2 快照
        check("播放中锁定的仍是 v2 音轨",
              all(f"/visitor/audio/2/" in it["audio_url"] for it in pinned["items"]))
        for it in pinned["items"]:
            resp = requests.get(V + it["audio_url"])
            check(f"锁定播放列表音轨可播：第{it['position']}句",
                  resp.status_code == 200 and len(resp.content) > 0)
        # 重新从头播放才取新版
        restarted = requests.get(f"{V}/visitor/start").json()
        check("重新从头播放取到 v3", restarted["publication_id"] == 3)
        check("v3 第 2 句是新稿", "铁锈斑天成" in restarted["items"][1]["text"])

        print("\n== 场景 7：上传限制 ==")
        big = b"\xff\xfb\x90\x00" + b"\x00" * (2 * 1024 * 1024)
        r = requests.post(
            f"{L}/librarian/sentences/1/audio",
            data={"text_version": tv6},
            files={"audio": ("big.mp3", io.BytesIO(big), "audio/mpeg")},
        )
        check("超过 2 MB 的录音被拒 (413)", r.status_code == 413)
        r = requests.post(
            f"{L}/librarian/sentences/1/audio",
            data={"text_version": tv6},
            files={"audio": ("note.txt", io.BytesIO(b"hello"), "text/plain")},
            allow_redirects=True,
        )
        check("非 .mp3 后缀被拒", "只接受 .mp3" in r.text)
        r = requests.post(
            f"{L}/librarian/sentences/1/audio",
            data={"text_version": tv6},
            files={"audio": ("fake.mp3", io.BytesIO(b"this is not audio"), "audio/mpeg")},
            allow_redirects=True,
        )
        check("后缀为 .mp3 但内容不是 MP3 被拒", "不是有效的 MP3" in r.text)

        print("\n== 场景 8：团体播放全流程 ==")
        # 当前激活版为 v3；团体接口有角色隔离。
        check("游客不能开讲 (404)",
              requests.post(f"{V}/librarian/group/start", json={"position": 1}
                            ).status_code == 404)
        check("馆员不能访问游客团体接口 (404)",
              requests.get(f"{L}/visitor/group").status_code == 404)
        check("开讲前游客查不到团体",
              requests.get(f"{V}/visitor/group").json()["session"] is None)

        r = requests.post(f"{L}/librarian/group/start", json={"position": 1})
        check("开讲成功返回团体快照", r.status_code == 200)
        g = r.json()
        check("团体锁定当前激活版 v3", g["publication_id"] == 3, str(g["publication_id"]))
        check("团体从第 1 句、playing、版本 1 开始",
              g["position"] == 1 and g["state"] == "playing" and g["version"] == 1)
        check("团体播放列表含 3 句且走 v3 快照路由",
              len(g["items"]) == 3
              and all("/visitor/audio/3/" in it["audio_url"] for it in g["items"]))

        r2 = requests.post(f"{L}/librarian/group/start", json={"position": 2})
        check("同一时间只能带一个团：重复开讲 409", r2.status_code == 409)
        check("非法句子开讲/切句 400",
              requests.post(f"{L}/librarian/group/switch",
                            json={"position": 99}).status_code == 400)

        # 游客轮询：从团体当前进度接入
        vg = requests.get(f"{V}/visitor/group").json()["session"]
        check("游客拿到同一团体（同 id、同句、同版本）",
              vg["session_id"] == g["session_id"] and vg["position"] == 1
              and vg["version"] == 1)
        for it in vg["items"]:
            resp = requests.get(V + it["audio_url"])
            check(f"团体音轨可下载：第{it['position']}句",
                  resp.status_code == 200 and len(resp.content) > 0)

        # 心跳 rebase：馆员本端播放 0.8s
        time.sleep(0.3)
        t = requests.post(f"{L}/librarian/group/tick", json={"current_time": 0.8})
        check("播放中心跳 200 并以馆员位置重定基准",
              t.status_code == 200 and abs(t.json()["base_pos"] - 0.8) < 0.05)

        # 暂停：进度冻结，暂停期间加入的游客停在同一位置
        p = requests.post(f"{L}/librarian/group/pause", json={}).json()
        check("暂停后 state=paused 且版本号 +1",
              p["state"] == "paused" and p["version"] == g["version"] + 2)
        frozen = p["base_pos"]
        check("暂停位置合理（0.8s 附近）", 0.7 <= frozen <= 1.6, str(frozen))
        time.sleep(0.8)
        vg2 = requests.get(f"{V}/visitor/group").json()["session"]
        check("暂停期间团体进度不前进",
              vg2["state"] == "paused" and abs(vg2["base_pos"] - frozen) < 1e-6)
        check("暂停态心跳被拒 409",
              requests.post(f"{L}/librarian/group/tick",
                            json={"current_time": 2.0}).status_code == 409)
        check("暂停态重复暂停 409",
              requests.post(f"{L}/librarian/group/pause", json={}).status_code == 409)

        # 继续：从冻结位置恢复
        rs = requests.post(f"{L}/librarian/group/resume", json={}).json()
        check("继续后恢复 playing 且基准位置不变",
              rs["state"] == "playing" and abs(rs["base_pos"] - frozen) < 1e-6)
        check("播放态重复继续 409",
              requests.post(f"{L}/librarian/group/resume", json={}).status_code == 409)

        # 切句：同版另一句从头播，版本号 +1
        sw = requests.post(f"{L}/librarian/group/switch",
                           json={"position": 3}).json()
        check("切到第 3 句后从头播（base_pos=0）",
              sw["position"] == 3 and sw["state"] == "playing"
              and sw["base_pos"] == 0.0 and sw["publication_id"] == 3)
        vg3 = requests.get(f"{V}/visitor/group").json()["session"]
        check("游客轮询同步到第 3 句与新版本",
              vg3["position"] == 3 and vg3["version"] == sw["version"])

        # 团体期间再上架 v4：本团仍锁定 v3
        html = requests.get(f"{L}/librarian").text
        t3, a3 = parse_versions(html, 3)
        requests.post(f"{L}/librarian/sentences/3/text",
                      data={"text_version": t3,
                            "text": "梅瓶原用于储酒，后来成为厅堂常见的陈设瓷。"})
        html = requests.get(f"{L}/librarian").text
        t3b, _ = parse_versions(html, 3)
        requests.post(
            f"{L}/librarian/sentences/3/audio",
            data={"text_version": t3b},
            files={"audio": ("s3new.mp3", io.BytesIO(fake_mp3(500)), "audio/mpeg")},
        )
        html = requests.get(f"{L}/librarian").text
        t3c, a3b = parse_versions(html, 3)
        requests.post(f"{L}/librarian/sentences/3/confirm",
                      data={"text_version": t3c, "audio_version": a3b})
        r = requests.post(f"{L}/librarian/publish", allow_redirects=True)
        check("团体进行中可上架 v4", "第 4 版" in r.text)
        vg4 = requests.get(f"{V}/visitor/group").json()["session"]
        check("在讲团体不受换版影响，仍锁定 v3",
              vg4["publication_id"] == 3
              and all("/visitor/audio/3/" in it["audio_url"] for it in vg4["items"]))
        check("新开团才会锁 v4（先结束旧团）",
              requests.post(f"{L}/librarian/group/end", json={}).status_code == 200)
        g2 = requests.post(f"{L}/librarian/group/start",
                           json={"position": 2}).json()
        check("新团体锁定最新上架版 v4", g2["publication_id"] == 4)
        check("结束后游客查不到团体",
              requests.post(f"{L}/librarian/group/end", json={}).status_code == 200
              and requests.get(f"{V}/visitor/group").json()["session"] is None)
        check("无团体时暂停 404",
              requests.post(f"{L}/librarian/group/pause",
                            json={}).status_code == 404)

        lib.stop()
        vis.stop()
    finally:
        shutil.rmtree(workdir, ignore_errors=True)

    print(f"\n结果：{PASS} 通过，{FAIL} 失败")
    return 1 if FAIL else 0


def seed_module_seedfile(position: int) -> str:
    return f"seed-v1-s{position}.mp3"


if __name__ == "__main__":
    raise SystemExit(main())
