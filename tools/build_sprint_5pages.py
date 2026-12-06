#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
tools/build_sprint_5pages.py

将《双轨背诵接入交接包_27政治大题5页底座.md》无损解析为结构化数据源 data/sprint_5pages_source.json，
使用阿里云通义语音大模型播音腔 (qwen-audio-3.1-tts-flash + longanlang_v3.1) 逐卡缓存合成 44.1kHz/96kbps 音频，
并安全增量合入 data/kaoyan_data_pol.js 的 window.KAOYAN_POL_DATA.sprint5pages（绝对不动 chapters47 / xutao16 / tuijie11）。

后续 12.9 追加小谭《肖四速背版》Q35-HOT-* / Q36-HOT-* 时，只需向 data/sprint_5pages_source.json 的
Sprint-Q35 / Sprint-Q36 points 数组追加卡片（或使用 --append-md <file.md>），重新运行本脚本即可：
- 未变更卡片直接命中 tts_cache/sprint_cards/ 缓存，0 重复合成；
- 仅重拼变更模块的 audio_sprint/sp_qXX.mp3 并刷新 data/kaoyan_data_pol.js。
"""

import argparse
import hashlib
import html as html_lib
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
import wave
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")

import dashscope
from dashscope.audio.tts_v2 import AudioFormat, ResultCallback, SpeechSynthesizer
from dashscope.audio.tts_v2.speech_synthesizer import HotFix

REPO_DIR = Path(__file__).resolve().parent.parent
DEFAULT_HANDOFF_MD = Path(r"D:\AAA考研\政治复习助手\outputs\知识框架\双轨背诵接入交接包_27政治大题5页底座.md")
SOURCE_JSON = REPO_DIR / "data" / "sprint_5pages_source.json"
POL_JS_PATH = REPO_DIR / "data" / "kaoyan_data_pol.js"
AUDIO_OUT_DIR = REPO_DIR / "audio_sprint"
CARD_CACHE_DIR = REPO_DIR / "tts_cache" / "sprint_cards"

MODEL_NAME = "qwen-audio-3.1-tts-flash"
VOICE_NAME = "longanlang_v3.1"
SAMPLE_RATE = 44100
INTER_CARD_GAP_SEC = 0.60
LEAD_PAD_SEC = 0.08
TAIL_PAD_SEC = 0.25

IRON_RULE_DEFAULT = "答题三铁律：①首句带题干限定词 ②并列词按分均分段落 ③每段规范语料揉进材料词"

MODULE_META_DEFAULTS = {
    "Sprint-Q34": {
        "day": 1,
        "question_num": 34,
        "subject": "马原",
        "cadence": "首背 12.6，之后每 3 天快扫 1 轮",
        "audio": "audio_sprint/sp_q34.mp3",
    },
    "Sprint-Q35": {
        "day": 2,
        "question_num": 35,
        "subject": "新思想",
        "cadence": "12.9 后叠加小谭 35 题热点",
        "audio": "audio_sprint/sp_q35.mp3",
    },
    "Sprint-Q36": {
        "day": 3,
        "question_num": 36,
        "subject": "史纲",
        "cadence": "首背 12.7；12.9 后叠加小谭 36 题热点",
        "audio": "audio_sprint/sp_q36.mp3",
    },
    "Sprint-Q37": {
        "day": 4,
        "question_num": 37,
        "subject": "思修",
        "cadence": "首背 12.7，之后每 3 天快扫 1 轮",
        "audio": "audio_sprint/sp_q37.mp3",
    },
    "Sprint-Q38": {
        "day": 5,
        "question_num": 38,
        "subject": "当代",
        "cadence": "首背 12.8，之后每 3 天快扫 1 轮",
        "audio": "audio_sprint/sp_q38.mp3",
    },
}

POLITICS_HOT_FIX = HotFix(pronunciation=[
    {"着眼点": "zhuo2 yan3 dian3"},
    {"着力点": "zhuo2 li4 dian3"},
    {"供给侧": "gong1 ji3 ce4"},
    {"一五期间": "yi1 wu3 qi1 jian1"},
    {"以苏为鉴": "yi3 su1 wei2 jian4"},
    {"统摄作用": "tong3 she4 zuo4 yong4"},
    {"更重要": "geng4 zhong4 yao4"},
    {"调动": "diao4 dong4"},
    {"长征": "chang2 zheng1"},
    {"盛衰": "sheng4 shuai1"},
    {"行径": "xing2 jing4"},
    {"和而不同": "he2 er2 bu4 tong2"},
    {"唯物史观": "wei2 wu4 shi3 guan1"},
    {"重磅": "zhong4 bang4"},
    {"重塑": "chong2 su4"},
    {"重复": "chong2 fu4"},
    {"一重": "yi1 chong2"},
])


class CardCollector(ResultCallback):
    def __init__(self):
        self.audio = bytearray()
        self.sents = []
        self.err = None
        self.done = threading.Event()

    def on_data(self, data: bytes):
        self.audio.extend(data)

    def on_complete(self):
        self.done.set()

    def on_error(self, message):
        self.err = str(message)
        self.done.set()

    def on_event(self, message):
        try:
            msg = json.loads(message)
            out = msg.get("payload", {}).get("output", {})
            if out.get("type") == "sentence-end":
                self.sents.append(out.get("sentence", {}))
        except Exception:
            pass


def make_ghost_hint(keyword: str) -> str:
    clean = keyword.strip().lstrip("“《([【（\"'")
    if not clean:
        return "···"
    is_en = bool(re.match(r"^[A-Za-z]", clean))
    prefix = clean[:2] if (is_en and len(re.sub(r"\s+", "", clean)) >= 8) else clean[0]
    return f"{prefix}···"


def convert_cloze_to_html(raw_text: str) -> str:
    """将 {{关键词}} 无损转换为本项目的 <strong class="xt-keyword cloze" ...> 格式，并校验纯文本 100% 一致。"""
    pattern = re.compile(r"\{\{(.+?)\}\}")
    out_parts = []
    pos = 0
    for m in pattern.finditer(raw_text):
        if m.start() > pos:
            out_parts.append(html_lib.escape(raw_text[pos:m.start()], quote=False))
        kw = m.group(1)
        kw_escaped = html_lib.escape(kw, quote=True)
        ghost_escaped = html_lib.escape(make_ghost_hint(kw), quote=True)
        out_parts.append(
            f'<strong class="xt-keyword cloze" data-cloze="{kw_escaped}" data-ghost="{ghost_escaped}">'
            f"{html_lib.escape(kw, quote=False)}</strong>"
        )
        pos = m.end()
    if pos < len(raw_text):
        out_parts.append(html_lib.escape(raw_text[pos:], quote=False))

    result_html = "".join(out_parts)
    expected_plain = pattern.sub(r"\1", raw_text)
    actual_plain = html_lib.unescape(re.sub(r"<[^>]+>", "", result_html))
    if actual_plain != expected_plain:
        raise ValueError(f"Cloze round-trip mismatch:\n  expected: {expected_plain}\n  actual:   {actual_plain}")
    return result_html


def normalize_spoken_fragment(text: str, is_title: bool = False) -> str:
    """仅用于 TTS 朗读脚本的符号规整（绝不修改界面展示文本）。"""
    t = re.sub(r"\{\{(.+?)\}\}", r"\1", text).strip()
    t = re.sub(r"\*\*([^*]+)\*\*", r"\1", t)
    t = t.replace("`", "")

    if is_title:
        t = t.replace("③④", "三、四")
        t = re.sub(r"图([一二三四五]+)([①②③④])", lambda m: f"图{m.group(1)}之{'一二三四'['①②③④'.index(m.group(2))]}", t)
        t = t.replace("①", "一").replace("②", "二").replace("③", "三").replace("④", "四")
        t = t.replace("块 1 ·", "模块一，").replace("块 2 ·", "模块二，").replace("块 3 ·", "模块三，").replace("块 4 ·", "模块四，")
        t = re.sub(r"附\s*·\s*", "附录，", t)
        t = re.sub(r"图([一二三四五]+)\s*·\s*", r"图\1，", t)
        t = re.sub(r"时期([一二三四])\s*·\s*", r"时期\1，", t)
        t = re.sub(r"(\d{4})\s*插件([一二三四、\d]+)\s*·\s*", r"\1插件\2，", t)
        t = t.replace("&", "与").replace("/", "、").replace("·", "，")
        t = re.sub(r"(\d{4})–(\d{4})", r"\1至\2年", t)
        t = re.sub(r"[（(]([^）)]+)[）)]", r"，\1", t)
        t = re.sub(r"[“”]", "", t)
        t = re.sub(r"\s+", " ", t)
        t = re.sub(r"，\s+", "，", t)
        t = re.sub(r"[，,]{2,}", "，", t).strip("，。 ")
        return t

    # 正文口语符号规整（保留全部官方规范用词一字不改）
    t = t.replace("①", "第一，").replace("②", "第二，").replace("③", "第三，").replace("④", "第四，")
    t = re.sub(r"(\d{4})–(\d{4})", r"\1至\2年", t)
    t = re.sub(r"\s*/\s*", "、", t)
    t = t.replace("—", "、")
    t = re.sub(r"[“”]", "", t)
    t = re.sub(r"[，,]{2,}", "，", t)
    return t


def build_card_tts_text(card: dict) -> str:
    code = card.get("code", "")
    num = card.get("num", 1)
    title_spoken = normalize_spoken_fragment(card.get("title", ""), is_title=True)
    if "HOT" in code:
        m_hot = re.search(r"HOT-(\d+)", code)
        hot_idx = int(m_hot.group(1)) if m_hot else num
        lead = f"热点补充第{hot_idx}卡，{title_spoken}。"
    else:
        lead = f"第{num}卡，{title_spoken}。"

    seg_lines = [lead]
    for seg in card.get("segments", []):
        spoken = normalize_spoken_fragment(seg.get("raw_text", ""), is_title=False)
        if spoken:
            if not spoken.endswith(("。", "！", "？")):
                spoken += "。"
            seg_lines.append(spoken)
    return "\n".join(seg_lines)


def parse_cards_from_section(section_text: str, module_id: str) -> list[dict]:
    card_pat = re.compile(
        r"^####\s+`([A-Z0-9-]+)`\s+(.+?)\s+`\[(.+?)\]`\s*$([\s\S]*?)(?=^####\s+`|^###\s+模块|\Z)",
        re.M,
    )
    q_num = int(module_id.split("Q")[-1])
    cards = []
    for idx, m in enumerate(card_pat.finditer(section_text), 1):
        code = m.group(1).strip()
        title = m.group(2).strip()
        priority = m.group(3).strip()
        body = m.group(4).strip()

        triggers = ""
        segments = []
        for raw_line in body.splitlines():
            line = raw_line.strip()
            if not line or line.startswith(">") or line == "---":
                continue
            trig_m = re.match(r"^-\s+\*\*审题触发词\*\*[：:]\s*(.+)$", line)
            if trig_m:
                triggers = trig_m.group(1).strip()
                continue
            seg_m = re.match(r"^-\s+\*\*(【[^】]+】)\*\*[：:]\s*(.+)$", line)
            if seg_m:
                seg_label = seg_m.group(1).strip()
                seg_raw = seg_m.group(2).strip()
                segments.append({
                    "label": seg_label,
                    "raw_text": seg_raw,
                })
                continue
            raise ValueError(f"Unrecognized line inside card {code}: {line}")

        if not triggers:
            raise ValueError(f"Missing 审题触发词 in card {code}")
        if not segments:
            raise ValueError(f"Missing body segments in card {code}")

        slug = code.lower().replace("-", "_")
        cards.append({
            "id": f"pol_sp_{slug}",
            "code": code,
            "num": idx,
            "title": title,
            "priority": priority,
            "triggers": triggers,
            "segments": segments,
        })
    return cards


def parse_handoff_markdown(md_path: Path) -> list[dict]:
    md = md_path.read_text(encoding="utf-8").replace("\r\n", "\n")

    iron_m = re.search(r"`(答题三铁律：[^`]+)`", md)
    iron_rule = iron_m.group(1).strip() if iron_m else IRON_RULE_DEFAULT

    mod_pat = re.compile(
        r"^###\s+模块[一二三四五]+：`?(Sprint-Q\d{2})`?\s+(.+?)\s*$([\s\S]*?)(?=^###\s+模块|\Z)",
        re.M,
    )
    modules = []
    for m in mod_pat.finditer(md):
        mod_id = m.group(1).strip()
        raw_mod_title = m.group(2).strip()
        # 去掉末尾括号如（17 卡）/（3 卡 + 预留热点位）
        clean_title = re.sub(r"[（(][^）)]*[）)]\s*$", "", raw_mod_title).strip()
        sec_body = m.group(3)

        meta = MODULE_META_DEFAULTS[mod_id]

        # 提取模块顶部说明（> **模块答题公式**：...）与底部预留接口（> **[预留增量接口]**：...）
        module_notes = []
        reserved_hot_note = ""
        for qm in re.finditer(r"^>\s*\*\*([^*]+)\*\*[：:]\s*(.+)$", sec_body, re.M):
            k = qm.group(1).strip()
            v = qm.group(2).strip()
            if "预留增量接口" in k:
                reserved_hot_note = v
            else:
                module_notes.append({"label": k, "text": v})

        cards = parse_cards_from_section(sec_body, mod_id)
        modules.append({
            "id": f"pol_sp_q{meta['question_num']}",
            "module_id": mod_id,
            "day": meta["day"],
            "question_num": meta["question_num"],
            "subject": meta["subject"],
            "title": clean_title,
            "subtitle": meta["cadence"],
            "cadence": meta["cadence"],
            "iron_rule": iron_rule,
            "module_notes": module_notes,
            "reserved_hot_note": reserved_hot_note,
            "audio": meta["audio"],
            "points": cards,
        })

    expected_order = ["Sprint-Q34", "Sprint-Q35", "Sprint-Q36", "Sprint-Q37", "Sprint-Q38"]
    got_order = [x["module_id"] for x in modules]
    if got_order != expected_order:
        raise RuntimeError(f"Module order mismatch: expected {expected_order}, got {got_order}")
    total_cards = sum(len(x["points"]) for x in modules)
    if total_cards != 41:
        raise RuntimeError(f"Expected 41 cards in handoff doc, got {total_cards}")
    return modules


def append_hot_cards_from_md(modules: list[dict], hot_md_path: Path) -> list[dict]:
    """从外部增量 Markdown 文件平滑追加 Q35-HOT-* 到 Sprint-Q35 与 Q36-HOT-* 到 Sprint-Q36。"""
    md = hot_md_path.read_text(encoding="utf-8").replace("\r\n", "\n")
    card_pat = re.compile(
        r"^####\s+`(Q(?:35|36)-HOT-\d+)`\s+(.+?)\s+`\[(.+?)\]`\s*$([\s\S]*?)(?=^####\s+`|^###\s+|\Z)",
        re.M,
    )
    by_mod = {"Sprint-Q35": [], "Sprint-Q36": []}
    for m in card_pat.finditer(md):
        code = m.group(1).strip()
        target_mod = "Sprint-Q35" if code.startswith("Q35-") else "Sprint-Q36"
        parsed = parse_cards_from_section(m.group(0), target_mod)
        by_mod[target_mod].extend(parsed)

    for mod in modules:
        new_cards = by_mod.get(mod["module_id"], [])
        if not new_cards:
            continue
        existing_codes = {c["code"]: idx for idx, c in enumerate(mod["points"])}
        for nc in new_cards:
            if nc["code"] in existing_codes:
                idx = existing_codes[nc["code"]]
                nc["num"] = idx + 1
                mod["points"][idx] = nc
            else:
                nc["num"] = len(mod["points"]) + 1
                mod["points"].append(nc)
        print(f"  + {mod['module_id']}: appended/updated {len(new_cards)} HOT card(s), total={len(mod['points'])}")
    return modules


def synthesize_card_to_cache(card: dict, tts_text: str, force: bool = False) -> tuple[Path, float]:
    CARD_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256(f"{MODEL_NAME}|{VOICE_NAME}|{tts_text}".encode("utf-8")).hexdigest()[:12]
    base = f"{card['code']}_{digest}"
    wav_path = CARD_CACHE_DIR / f"{base}.wav"
    meta_path = CARD_CACHE_DIR / f"{base}.json"

    if not force and wav_path.exists() and meta_path.exists() and wav_path.stat().st_size > 2000:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        return wav_path, float(meta["duration_sec"])

    api_key = os.environ.get("DASHSCOPE_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("DASHSCOPE_API_KEY 环境变量未设置，无法调用阿里云播音腔合成！")
    dashscope.api_key = api_key

    last_err = None
    for attempt in range(1, 4):
        try:
            cb = CardCollector()
            syn = SpeechSynthesizer(
                model=MODEL_NAME,
                voice=VOICE_NAME,
                format=AudioFormat.MP3_48000HZ_MONO_256KBPS,
                callback=cb,
                hot_fix=POLITICS_HOT_FIX,
                additional_params={"word_timestamp_enabled": True},
            )
            lines = [ln.strip() for ln in tts_text.splitlines() if ln.strip()]
            for ln in lines:
                syn.streaming_call(ln)
            syn.streaming_complete()
            if not cb.done.wait(timeout=90):
                raise RuntimeError(f"Timeout synthesizing {card['code']}")
            if cb.err:
                raise RuntimeError(f"DashScope error on {card['code']}: {cb.err}")
            if len(cb.audio) < 2000:
                raise RuntimeError(f"Tiny audio ({len(cb.audio)} bytes) on {card['code']}")

            with tempfile.TemporaryDirectory(prefix="sp_card_") as tmpd:
                tmp_mp3 = Path(tmpd) / "raw.mp3"
                tmp_mp3.write_bytes(bytes(cb.audio))
                subprocess.run(
                    [
                        "ffmpeg", "-y", "-i", str(tmp_mp3),
                        "-ac", "1", "-ar", str(SAMPLE_RATE), "-sample_fmt", "s16",
                        str(wav_path),
                    ],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.PIPE,
                    check=True,
                )

            with wave.open(str(wav_path), "rb") as wf:
                dur_sec = wf.getnframes() / float(wf.getframerate())

            meta_path.write_text(
                json.dumps(
                    {
                        "code": card["code"],
                        "tts_text": tts_text,
                        "duration_sec": round(dur_sec, 4),
                        "model": MODEL_NAME,
                        "voice": VOICE_NAME,
                    },
                    ensure_ascii=False,
                    indent=2,
                ),
                encoding="utf-8",
            )
            return wav_path, dur_sec
        except Exception as ex:
            last_err = ex
            time.sleep(1.0 * attempt)

    raise RuntimeError(f"Failed to synthesize {card['code']} after 3 attempts: {last_err}")


def stitch_module_audio(mod: dict, card_wavs: list[tuple[Path, float]], out_mp3: Path) -> tuple[float, list[tuple[float, float]]]:
    """将模块内所有卡片 WAV 无损拼接为单一 44.1kHz/96kbps MP3，返回 (总时长, [(start, end), ...])。"""
    out_mp3.parent.mkdir(parents=True, exist_ok=True)
    lead_frames = int(round(LEAD_PAD_SEC * SAMPLE_RATE))
    gap_frames = int(round(INTER_CARD_GAP_SEC * SAMPLE_RATE))
    tail_frames = int(round(TAIL_PAD_SEC * SAMPLE_RATE))

    pcm_chunks = [b"\x00\x00" * lead_frames]
    cursor_sec = lead_frames / float(SAMPLE_RATE)
    spans = []

    for idx, (wpath, _dur) in enumerate(card_wavs):
        with wave.open(str(wpath), "rb") as wf:
            assert wf.getnchannels() == 1 and wf.getframerate() == SAMPLE_RATE and wf.getsampwidth() == 2
            frames = wf.getnframes()
            pcm = wf.readframes(frames)
        dur = frames / float(SAMPLE_RATE)
        start_s = round(cursor_sec, 2)
        end_s = round(cursor_sec + dur, 2)
        spans.append((start_s, end_s))
        pcm_chunks.append(pcm)
        cursor_sec += dur
        if idx < len(card_wavs) - 1:
            pcm_chunks.append(b"\x00\x00" * gap_frames)
            cursor_sec += gap_frames / float(SAMPLE_RATE)

    pcm_chunks.append(b"\x00\x00" * tail_frames)

    with tempfile.TemporaryDirectory(prefix="sp_mod_") as tmpd:
        stitched_wav = Path(tmpd) / "stitched.wav"
        tmp_mp3 = out_mp3.with_suffix(".tmp.mp3")
        with wave.open(str(stitched_wav), "wb") as wf_out:
            wf_out.setnchannels(1)
            wf_out.setsampwidth(2)
            wf_out.setframerate(SAMPLE_RATE)
            wf_out.writeframes(b"".join(pcm_chunks))

        subprocess.run(
            [
                "ffmpeg", "-y", "-i", str(stitched_wav),
                "-ac", "1", "-ar", str(SAMPLE_RATE), "-c:a", "libmp3lame", "-b:a", "96k",
                str(tmp_mp3),
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            check=True,
        )
        tmp_mp3.replace(out_mp3)

    probe_out = subprocess.check_output(
        [
            "ffprobe", "-v", "error", "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1", str(out_mp3),
        ],
        text=True,
    )
    total_dur = float(probe_out.strip())
    return total_dur, spans


def load_pol_js_via_node() -> dict:
    js = (
        "const fs=require('fs'), vm=require('vm');"
        "const ctx={window:{}};"
        f"vm.runInNewContext(fs.readFileSync({json.dumps(str(POL_JS_PATH))}, 'utf8'), ctx);"
        "process.stdout.write(JSON.stringify(ctx.window.KAOYAN_POL_DATA));"
    )
    raw = subprocess.check_output(["node", "-e", js], text=True, encoding="utf-8")
    return json.loads(raw)


def main():
    parser = argparse.ArgumentParser(description="Build Sprint-Q34..Q38 (5-page base) data & broadcast audio")
    parser.add_argument("--handoff", type=Path, default=DEFAULT_HANDOFF_MD, help="Path to handoff markdown")
    parser.add_argument("--append-md", type=Path, default=None, help="Optional HOT cards markdown to append to Q35/Q36")
    parser.add_argument("--from-source", action="store_true", help="Read existing data/sprint_5pages_source.json instead of reparsing handoff md")
    parser.add_argument("--dry-run", action="store_true", help="Parse & validate CloZe/TTS text without calling TTS API or writing data/kaoyan_data_pol.js")
    parser.add_argument("--force-tts", action="store_true", help="Ignore card WAV cache and re-synthesize")
    args = parser.parse_args()

    if args.from_source and SOURCE_JSON.exists():
        modules = json.loads(SOURCE_JSON.read_text(encoding="utf-8"))
        print(f"Loaded {len(modules)} modules from {SOURCE_JSON}")
    else:
        modules = parse_handoff_markdown(args.handoff)
        print(f"Parsed {len(modules)} modules ({sum(len(m['points']) for m in modules)} cards) from {args.handoff}")

    if args.append_md:
        modules = append_hot_cards_from_md(modules, args.append_md)

    # Enrich cloze HTML & TTS text, and validate 100% verbatim text preservation
    for mod in modules:
        for idx, card in enumerate(mod["points"], 1):
            card["num"] = idx
            for seg in card["segments"]:
                seg["html"] = convert_cloze_to_html(seg["raw_text"])
            card["tts_text"] = build_card_tts_text(card)

    if args.dry_run:
        for mod in modules:
            print(f"\n=== {mod['module_id']}: {mod['title']} ({len(mod['points'])} cards) ===")
            for c in mod["points"]:
                print(f"  [{c['code']}] {c['title']} | {c['priority']}")
                print(f"    TTS: {c['tts_text'].replace(chr(10), ' / ')}")
        print("\n[DRY RUN] All Cloze round-trip checks & TTS script generation succeeded.")
        return

    # Persist clean source JSON (supporting future incremental appends)
    SOURCE_JSON.parent.mkdir(parents=True, exist_ok=True)
    SOURCE_JSON.write_text(json.dumps(modules, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Saved source definition -> {SOURCE_JSON}")

    # Synthesize & stitch each module
    sprint_out_modules = []
    for mod in modules:
        print(f"\n>>> Synthesizing {mod['module_id']} ({len(mod['points'])} cards) with {VOICE_NAME}...")
        card_wavs = []
        for c in mod["points"]:
            wpath, dur = synthesize_card_to_cache(c, c["tts_text"], force=args.force_tts)
            card_wavs.append((wpath, dur))
            print(f"  [OK] {c['code']} ({dur:.2f}s)")

        out_mp3 = REPO_DIR / mod["audio"]
        total_dur, spans = stitch_module_audio(mod, card_wavs, out_mp3)
        print(f"  -> Stitched {out_mp3.name}: {total_dur:.2f}s ({len(spans)} cards)")

        out_points = []
        for c, (st, en) in zip(mod["points"], spans):
            if not (0 <= st < en <= total_dur + 0.05):
                raise AssertionError(f"Invalid span in {c['code']}: {st}->{en} vs {total_dur}")
            out_points.append({
                "id": c["id"],
                "code": c["code"],
                "num": c["num"],
                "title": c["title"],
                "priority": c["priority"],
                "triggers": c["triggers"],
                "segments": [
                    {
                        "label": seg["label"],
                        "html": seg["html"],
                    }
                    for seg in c["segments"]
                ],
                "anlang_start": st,
                "anlang_end": en,
            })

        sprint_out_modules.append({
            "id": mod["id"],
            "module_id": mod["module_id"],
            "day": mod["day"],
            "question_num": mod["question_num"],
            "subject": mod["subject"],
            "title": mod["title"],
            "subtitle": mod["subtitle"],
            "cadence": mod["cadence"],
            "iron_rule": mod["iron_rule"],
            "module_notes": mod["module_notes"],
            "reserved_hot_note": mod["reserved_hot_note"],
            "duration_sec": int(round(total_dur)),
            "audio": mod["audio"],
            "points": out_points,
        })

    # Lossless merge into data/kaoyan_data_pol.js
    cur_pol = load_pol_js_via_node()
    before_47 = json.dumps(cur_pol["chapters47"], ensure_ascii=False)
    before_xt = json.dumps(cur_pol["xutao16"], ensure_ascii=False)
    before_tj = json.dumps(cur_pol["tuijie11"], ensure_ascii=False)

    next_pol = {
        "version": cur_pol.get("version", "3.0.4"),
        "chapters47": cur_pol["chapters47"],
        "xutao16": cur_pol["xutao16"],
        "tuijie11": cur_pol["tuijie11"],
        "sprint5pages": sprint_out_modules,
    }

    json_text = json.dumps(next_pol, ensure_ascii=False, indent=2).replace("\r\n", "\n")
    POL_JS_PATH.write_text(f"window.KAOYAN_POL_DATA = {json_text};\n", encoding="utf-8", newline="\n")

    # Verify zero mutation to existing data
    verify_pol = load_pol_js_via_node()
    assert json.dumps(verify_pol["chapters47"], ensure_ascii=False) == before_47, "chapters47 mutated!"
    assert json.dumps(verify_pol["xutao16"], ensure_ascii=False) == before_xt, "xutao16 mutated!"
    assert json.dumps(verify_pol["tuijie11"], ensure_ascii=False) == before_tj, "tuijie11 mutated!"

    size_mb = POL_JS_PATH.stat().st_size / (1024 * 1024)
    total_cards = sum(len(m["points"]) for m in verify_pol["sprint5pages"])
    print(f"\n✅ Merged {len(verify_pol['sprint5pages'])} modules ({total_cards} cards) into {POL_JS_PATH} ({size_mb:.2f} MB) with ZERO changes to chapters47/xutao16/tuijie11.")


if __name__ == "__main__":
    main()
