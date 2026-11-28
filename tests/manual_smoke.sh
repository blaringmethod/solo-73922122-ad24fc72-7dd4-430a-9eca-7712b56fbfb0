#!/usr/bin/env bash
# 双窗口手工演练：馆员 A / 馆员 B 各持一份旧页面，验证退回规则与游客播放锁定。
# 用法：tests/manual_smoke.sh [馆员端口] [游客端口]
set -u
L="http://127.0.0.1:${1:-8201}"
V="http://127.0.0.1:${2:-8202}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

py() { /tmp/venv/bin/python "$@"; }
versions() { # $1=position  $2=html-file
  py -c '
import re, sys
pos, path = sys.argv[1], sys.argv[2]
html = open(path, encoding="utf-8").read()
card = re.search(rf"data-position=\"{pos}\".*?</article>", html, re.S).group(0)
tv = re.search(r"name=\"text_version\" value=\"(\d+)\"", card).group(1)
m = re.search(r"name=\"audio_version\" value=\"(\d+)\"", card)
print(tv, m.group(1) if m else "0")
' "$1" "$2"
}
expect() { # $1=描述  $2=预期子串  $3=文件
  if grep -q -- "$2" "$3"; then echo "  [PASS] $1"; else echo "  [FAIL] $1 (找不到: $2)"; cat "$3"; fi
}

echo "== 0. 健康检查 =="
curl -sf "$L/healthz" && echo " <- 馆员" && curl -sf "$V/healthz" && echo " <- 游客"

echo "== 1. 两个窗口同时打开馆员页（各自拿到 v1 表单） =="
curl -s "$L/librarian" -o "$TMP/winA.html"
curl -s "$L/librarian" -o "$TMP/winB.html"
read -r TV1 AV1 < <(versions 1 "$TMP/winA.html")
echo "  第1句初始版本：词 v$TV1 / 录音 v$AV1"

echo "== 2. 窗口 A 改第 1 句词 =="
curl -sL -c "$TMP/a.jar" -b "$TMP/a.jar" \
  -F "text_version=$TV1" \
  -F "text=这件青花梅瓶烧制于明代永乐年间，高三十八厘米。" \
  "$L/librarian/sentences/1/text" -o "$TMP/r1.html"
expect "改词成功并提示补录" "需要补录后重新确认" "$TMP/r1.html"
curl -s "$L/librarian" -o "$TMP/winA2.html"
read -r TV2 AV2 < <(versions 1 "$TMP/winA2.html")
[ "$TV2" = "$((TV1+1))" ] && [ "$AV2" = "$AV1" ] \
  && echo "  [PASS] 词版本 v$TV1->v$TV2，录音版本保持 v$AV2" \
  || echo "  [FAIL] 版本号异常：$TV1/$AV1 -> $TV2/$AV2"

echo "== 3. 窗口 B 用旧表单（词 v$TV1）上传录音 → 必须退回 =="
/tmp/venv/bin/python -m tools.make_test_mp3 330 "$TMP/take-b.mp3" >/dev/null
curl -sL -c "$TMP/b.jar" -b "$TMP/b.jar" \
  -F "text_version=$TV1" \
  -F "audio=@$TMP/take-b.mp3;type=audio/mpeg" \
  "$L/librarian/sentences/1/audio" -o "$TMP/r2.html"
expect "旧窗口录音被退回" "本次录音已退回" "$TMP/r2.html"
curl -s "$L/librarian" -o "$TMP/after.html"
read -r _ AVCHK < <(versions 1 "$TMP/after.html")
[ "$AVCHK" = "$AV1" ] && echo "  [PASS] 退回后录音版本未增长（仍 v$AVCHK）" \
  || echo "  [FAIL] 退回后录音版本被改动：v$AVCHK"

echo "== 4. 窗口 A 按最新稿补录 → 成功，状态待试听确认 =="
curl -sL -c "$TMP/a.jar" -b "$TMP/a.jar" \
  -F "text_version=$TV2" \
  -F "audio=@$TMP/take-b.mp3;type=audio/mpeg" \
  "$L/librarian/sentences/1/audio" -o "$TMP/r3.html"
expect "新录音保存成功" "请试听后确认" "$TMP/r3.html"
curl -s "$L/librarian" -o "$TMP/winA3.html"
read -r TV3 AV3 < <(versions 1 "$TMP/winA3.html")

echo "== 5. 窗口 A 试听期间，另一窗口又换录音；窗口 A 拿旧录音版本确认 → 退回 =="
/tmp/venv/bin/python -m tools.make_test_mp3 880 "$TMP/take-c.mp3" >/dev/null
curl -s -F "text_version=$TV3" \
  -F "audio=@$TMP/take-c.mp3;type=audio/mpeg" \
  "$L/librarian/sentences/1/audio" -o /dev/null
curl -sL -c "$TMP/a.jar" -b "$TMP/a.jar" \
  -F "text_version=$TV3" -F "audio_version=$AV3" \
  "$L/librarian/sentences/1/confirm" -o "$TMP/r4.html"
expect "过期试听的确认被退回" "本次确认已退回" "$TMP/r4.html"
curl -s "$L/librarian" -o "$TMP/winA4.html"
read -r TV4 AV4 < <(versions 1 "$TMP/winA4.html")
curl -sL -F "text_version=$TV4" -F "audio_version=$AV4" \
  "$L/librarian/sentences/1/confirm" -o "$TMP/r5.html"
expect "重新试听最新录音后确认成功" "已按现稿确认" "$TMP/r5.html"

echo "== 6. 三句齐确认，整版上架 v2 =="
curl -sL -c "$TMP/a.jar" -b "$TMP/a.jar" -d "" "$L/librarian/publish" -o "$TMP/r6.html"
expect "整版上架成功" "已整版上架" "$TMP/r6.html"
curl -s "$V/visitor/start" -o "$TMP/start1.json"
py -c '
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
assert d["publication_id"] == 2, d
assert "三十八厘米" in d["items"][0]["text"], d["items"][0]["text"]
print("  [PASS] 游客从头播放取到 v2，且第1句为新稿")
' "$TMP/start1.json"

echo "== 7. 游客播放 v2 途中上架 v3，锁定播放列表不受影响 =="
# 改第 2 句 -> 补录 -> 确认 -> 上架
curl -s "$L/librarian" -o "$TMP/pre3.html"
read -r T2 A2 < <(versions 2 "$TMP/pre3.html")
curl -s -F "text_version=$T2" \
  -F "text=瓶身以苏麻离青料绘缠枝莲纹，发色浓艳，铁锈斑天成。" \
  "$L/librarian/sentences/2/text" -o /dev/null
curl -s "$L/librarian" -o "$TMP/mid3.html"
read -r T2B _ < <(versions 2 "$TMP/mid3.html")
/tmp/venv/bin/python -m tools.make_test_mp3 700 "$TMP/s2.mp3" >/dev/null
curl -s -F "text_version=$T2B" -F "audio=@$TMP/s2.mp3;type=audio/mpeg" \
  "$L/librarian/sentences/2/audio" -o /dev/null
curl -s "$L/librarian" -o "$TMP/mid3b.html"
read -r T2C A2B < <(versions 2 "$TMP/mid3b.html")
curl -s -F "text_version=$T2C" -F "audio_version=$A2B" \
  "$L/librarian/sentences/2/confirm" -o /dev/null
curl -sL -d "" "$L/librarian/publish" -o "$TMP/r7.html"
expect "v3 上架成功" '当前上架版：第 <strong>3</strong> 版' "$TMP/r7.html"
# 手中仍是 v2 的播放列表
py -c '
import json, sys, urllib.request
d = json.load(open(sys.argv[1], encoding="utf-8"))
base = sys.argv[2]
assert all("/visitor/audio/2/" in it["audio_url"] for it in d["items"])
for it in d["items"]:
    with urllib.request.urlopen(base + it["audio_url"]) as r:
        body = r.read()
        assert r.status == 200 and len(body) > 0
print("  [PASS] 播放中锁定 v2：三条旧版音轨全部仍可播")
' "$TMP/start1.json" "$V"
curl -s "$V/visitor/start" -o "$TMP/start2.json"
py -c '
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
assert d["publication_id"] == 3, d
assert "铁锈斑天成" in d["items"][1]["text"]
print("  [PASS] 再次从头播放取到 v3，第2句为新稿")
' "$TMP/start2.json"

echo "== 8. 边界：2MB 限制 / 非 MP3 =="
head -c 2100000 /dev/zero | cat <(printf '\xff\xfb\x90\x00') - > "$TMP/big.mp3"
code=$(curl -s -o "$TMP/r8.html" -w '%{http_code}' \
  -F "text_version=$TV4" -F "audio=@$TMP/big.mp3;type=audio/mpeg" \
  "$L/librarian/sentences/1/audio")
[ "$code" = "413" ] && echo "  [PASS] 超 2MB 返回 413" || echo "  [FAIL] 超限返回 $code"
printf 'not an mp3' > "$TMP/fake.mp3"
curl -sL -c "$TMP/a.jar" -b "$TMP/a.jar" \
  -F "text_version=$TV4" -F "audio=@$TMP/fake.mp3;type=audio/mpeg" \
  "$L/librarian/sentences/1/audio" -o "$TMP/r9.html"
expect "伪装 MP3 被内容校验拒绝" "不是有效的 MP3" "$TMP/r9.html"

echo
echo "演练完成。"
