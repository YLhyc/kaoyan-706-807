#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
冲刺大题轨 · 苏一肖四「极简骨架 + 完整整句」双层听背版构建脚本
====================================================================
数据源：
  D:\AAA考研\政治复习助手\outputs\知识框架\双轨背诵接入交接包_苏一肖四导图版_全5科40问.md

核心特性：
1. 完整解析 5 科（Sprint-Q34 至 Sprint-Q38）× 8 卡 = 40 张卡、123 个清爽分组、211 条完整考场采分原句；
2. 零删改原句，无损将 {{关键词}} 转换为本项目既有的 Cloze 挖空标记，并自动提炼每条的「极简骨架层」（skeleton_html）与「完整整句层」（sentence_html）；
3. 听觉轨（TTS 语音）全部使用完整顺口的考场原句（严禁硬念碎片词），通过 qwen-audio-3.1-tts-flash + longanlang_v3.1 分段合成，并复用 tts_cache/sprint_suyi 已有缓存，在卡片标题(0.55s)、分组主干(0.35s/0.45s)、句间(0.40s)与卡间(0.90s)注入真实静音气口；
4. 仅替换 data/kaoyan_data_pol.js 中的 sprint5pages 字段，绝对不改动 chapters47 / xutao16 / tuijie11。
"""

from __future__ import annotations

import argparse
import concurrent.futures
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
from typing import Any

import dashscope
from dashscope.audio.tts_v2 import AudioFormat, ResultCallback, SpeechSynthesizer

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

# ---------------------------------------------------------------------------
# 路径与常量配置
# ---------------------------------------------------------------------------
PROJECT_ROOT = Path(__file__).resolve().parent.parent
HANDOFF_MD = Path(r"D:\AAA考研\政治复习助手\outputs\知识框架\双轨背诵接入交接包_苏一肖四导图版_全5科40问.md")
POL_DATA_JS = PROJECT_ROOT / "data" / "kaoyan_data_pol.js"
SOURCE_JSON_OUT = PROJECT_ROOT / "data" / "sprint_5pages_source.json"
AUDIO_OUT_DIR = PROJECT_ROOT / "audio_sprint"
SEG_CACHE_DIR = PROJECT_ROOT / "tts_cache" / "sprint_dual_v1"
LEGACY_SUYI_CACHE_DIR = PROJECT_ROOT / "tts_cache" / "sprint_suyi"

MODEL_NAME = "qwen-audio-3.1-tts-flash"
VOICE_NAME = "longanlang_v3.1"
SAMPLE_RATE = 48000

# 真实静音停顿配置（秒）—— 彻底消除连续流式播报的急促感
SILENCE_AFTER_TITLE = 0.55
SILENCE_BEFORE_NEXT_GROUP = 0.45
SILENCE_AFTER_GROUP = 0.35
SILENCE_BETWEEN_ITEMS = 0.40
SILENCE_BETWEEN_CARDS = 0.90

MODULE_META: dict[str, dict[str, Any]] = {
    "Sprint-Q34": {
        "id": "pol_sp_q34",
        "day": 1,
        "question_num": 34,
        "subject": "马原",
        "title": "第 34 题 · 苏一肖四马原速背",
        "subtitle": "极简骨架 + 完整整句 · 优先滚熟套一/二",
        "audio": "audio_sprint/sp_q34.mp3",
    },
    "Sprint-Q35": {
        "id": "pol_sp_q35",
        "day": 2,
        "question_num": 35,
        "subject": "新思想",
        "title": "第 35 题 · 苏一肖四新思想速背",
        "subtitle": "极简骨架 + 完整整句 · 优先滚熟套一/二",
        "audio": "audio_sprint/sp_q35.mp3",
    },
    "Sprint-Q36": {
        "id": "pol_sp_q36",
        "day": 3,
        "question_num": 36,
        "subject": "史纲",
        "title": "第 36 题 · 苏一肖四史纲速背",
        "subtitle": "极简骨架 + 完整整句 · 优先滚熟套一/二",
        "audio": "audio_sprint/sp_q36.mp3",
    },
    "Sprint-Q37": {
        "id": "pol_sp_q37",
        "day": 4,
        "question_num": 37,
        "subject": "思法",
        "title": "第 37 题 · 苏一肖四思法速背",
        "subtitle": "极简骨架 + 完整整句 · 优先滚熟套一/二",
        "audio": "audio_sprint/sp_q37.mp3",
    },
    "Sprint-Q38": {
        "id": "pol_sp_q38",
        "day": 5,
        "question_num": 38,
        "subject": "当代",
        "title": "第 38 题 · 苏一肖四当代速背",
        "subtitle": "极简骨架 + 完整整句 · 优先滚熟套一/二",
        "audio": "audio_sprint/sp_q38.mp3",
    },
}

POLITICS_HOT_FIX: list[dict[str, str]] = [
    {"word": "马原", "pronunciation": "ma3 yuan2"},
    {"word": "史纲", "pronunciation": "shi3 gang1"},
    {"word": "思法", "pronunciation": "si1 fa3"},
    {"word": "肖四", "pronunciation": "xiao1 si4"},
    {"word": "新质生产力", "pronunciation": "xin1 zhi4 sheng1 chan3 li4"},
    {"word": "中国式现代化", "pronunciation": "zhong1 guo2 shi4 xian4 dai4 hua4"},
    {"word": "两个结合", "pronunciation": "liang3 ge4 jie2 he2"},
    {"word": "自我革命", "pronunciation": "zi4 wo3 ge2 ming4"},
    {"word": "共同富裕", "pronunciation": "gong4 tong2 fu4 yu4"},
    {"word": "人类命运共同体", "pronunciation": "ren2 lei4 ming4 yun4 gong4 tong2 ti3"},
    {"word": "全过程人民民主", "pronunciation": "quan2 guo4 cheng2 ren2 min2 min2 zhu3"},
    {"word": "守正创新", "pronunciation": "shou3 zheng4 chuang4 xin1"},
    {"word": "长征", "pronunciation": "chang2 zheng1"},
    {"word": "重塑", "pronunciation": "chong2 su4"},
    {"word": "作为", "pronunciation": "zuo4 wei2"},
    {"word": "单边主义", "pronunciation": "dan1 bian1 zhu3 yi4"},
]

CN_NUM_MAP = {"1": "一", "2": "二", "3": "三", "4": "四", "5": "五", "6": "六", "7": "七", "8": "八", "9": "九"}


# ---------------------------------------------------------------------------
# 文本与 Cloze / 骨架处理
# ---------------------------------------------------------------------------
def _ghost_hint(text: str) -> str:
    clean = re.sub(r"\s+", "", text)
    if not clean:
        return "···"
    if len(clean) <= 2:
        return clean[0] + "·"
    return clean[0] + "···"


def convert_cloze_to_html(raw: str) -> str:
    """将 {{关键词}} 无损转换为项目既有 Cloze 挖空 HTML。"""
    parts: list[str] = []
    pos = 0
    for m in re.finditer(r"\{\{([^{}]+)\}\}", raw):
        if m.start() > pos:
            parts.append(html_lib.escape(raw[pos : m.start()]))
        kw = m.group(1)
        esc_kw = html_lib.escape(kw, quote=True)
        ghost = html_lib.escape(_ghost_hint(kw), quote=True)
        parts.append(
            f'<strong class="xt-keyword cloze" data-cloze="{esc_kw}" data-ghost="{ghost}">{html_lib.escape(kw)}</strong>'
        )
        pos = m.end()
    if pos < len(raw):
        parts.append(html_lib.escape(raw[pos:]))
    return "".join(parts)


def strip_cloze(raw: str) -> str:
    return re.sub(r"\{\{([^{}]+)\}\}", r"\1", raw)


def build_skeleton_from_raw(raw_sentence: str) -> tuple[str, str]:
    """
    从完整考场原句中提炼「极简骨架层」：
    - 若句中包含 {{关键词}}：将其抽取为清爽的红字骨架链（用 <span class="sp-d-sep">·</span> 连接），
      既一眼看清核心采分点，又完整支持单点红字显隐与全局自测挖空；
    - 若句中无 {{关键词}}：直接返回该句的精简文本。
    """
    kws = [m.group(1).strip() for m in re.finditer(r"\{\{([^{}]+)\}\}", raw_sentence) if m.group(1).strip()]
    if not kws:
        plain = strip_cloze(raw_sentence).strip()
        return html_lib.escape(plain), plain

    html_chunks: list[str] = []
    for kw in kws:
        esc_kw = html_lib.escape(kw, quote=True)
        ghost = html_lib.escape(_ghost_hint(kw), quote=True)
        html_chunks.append(
            f'<strong class="xt-keyword cloze sp-d-skel-kw" data-cloze="{esc_kw}" data-ghost="{ghost}">{html_lib.escape(kw)}</strong>'
        )
    sep = '<span class="sp-d-sep" aria-hidden="true">·</span>'
    return sep.join(html_chunks), " · ".join(kws)


def clean_title_for_tts(title: str) -> str:
    t = title.strip()
    t = re.sub(r"问([1-9])", lambda m: f"问{CN_NUM_MAP[m.group(1)]}", t)
    t = re.sub(r"\s*·\s*", "，", t)
    t = re.sub(r"\s*/\s*", "，", t)
    t = re.sub(r"[（(]([^）)]+)[）)]", r"\1", t)
    t = re.sub(r"[“”`]", "", t)
    t = re.sub(r"[，,]{2,}", "，", t).strip("，。、 ")
    return f"{t}。"


def clean_group_for_tts(group_title_raw: str) -> str:
    t = group_title_raw.strip()
    t = re.sub(r"\s*·\s*", "，", t)
    t = re.sub(r"\s*/\s*", "，", t)
    t = re.sub(r"→", "，", t)
    t = re.sub(r"[（(]([^）)]+)[）)]", r"\1", t)
    t = re.sub(r"[“”`【】]", "", t)
    t = re.sub(r"[，,]{2,}", "，", t).strip("，。、 ")
    return t


def clean_sentence_for_tts(raw_sentence: str) -> str:
    """
    保留完整考场原句的自然流畅语流，仅清除 Markdown/括号视觉符号，不添加额外顿挫。
    """
    t = strip_cloze(raw_sentence).strip()
    t = re.sub(r"^[①②③④⑤⑥⑦⑧⑨⑩]\s*", "", t)
    t = re.sub(r"【([^】]+)】", r"\1", t)
    t = re.sub(r"^[（(](.+)[）)]$", r"\1", t)
    t = re.sub(r"\s*→\s*", "，", t)
    t = re.sub(r"[“”`]", "", t)
    t = re.sub(r"\s+", "", t)
    if t and t[-1] not in "。！？":
        t += "。"
    return t


# ---------------------------------------------------------------------------
# 解析双轨交接包（全 5 科 40 问完整原句版）
# ---------------------------------------------------------------------------
def parse_handoff_markdown(md_path: Path) -> list[dict[str, Any]]:
    text = md_path.read_text(encoding="utf-8")
    lines = text.splitlines()

    modules: list[dict[str, Any]] = []
    cur_mod: dict[str, Any] | None = None
    cur_card: dict[str, Any] | None = None
    cur_group: dict[str, Any] | None = None

    mod_re = re.compile(r"^###\s+模块[一二三四五]：`?(Sprint-Q\d+)`?")
    card_re = re.compile(r"^####\s+`(Q\d+-S\d+-\d+)`\s+(.+?)\s+`\[([^\]]+)\]`\s*$")
    group_re = re.compile(r"^#####\s+▎\s+(.+?)\s*$")
    tag_item_re = re.compile(r"^\*\*\[([^\]]+)\]\*\*\s*(.+)$")

    for raw_line in lines:
        line = raw_line.strip()
        if not line:
            continue

        m_mod = mod_re.match(line)
        if m_mod:
            mod_id = m_mod.group(1)
            meta = MODULE_META[mod_id]
            cur_mod = {
                "id": meta["id"],
                "module_id": mod_id,
                "day": meta["day"],
                "question_num": meta["question_num"],
                "subject": meta["subject"],
                "title": meta["title"],
                "subtitle": meta["subtitle"],
                "cadence": "优先滚熟套一/二，再过套三/四",
                "iron_rule": "默认呈现极简核心骨架，点击任意条展开完整考场原句；开启听背自动播报完整顺口原句并同步展开对照。",
                "audio": meta["audio"],
                "points": [],
            }
            modules.append(cur_mod)
            cur_card = None
            cur_group = None
            continue

        m_card = card_re.match(line)
        if m_card and cur_mod is not None:
            code = m_card.group(1)
            title = m_card.group(2).strip()
            priority = m_card.group(3).strip()
            cid = "pol_sp_" + code.lower().replace("-", "_")
            cur_card = {
                "id": cid,
                "code": code,
                "num": len(cur_mod["points"]) + 1,
                "title": title,
                "priority": priority,
                "question": "",
                "approach": "",
                "groups": [],
            }
            cur_mod["points"].append(cur_card)
            cur_group = None
            continue

        if cur_card is None:
            continue

        if line.startswith("- **原题设问**："):
            cur_card["question"] = line.split("：", 1)[1].strip()
            continue
        if line.startswith("- **解题思路**："):
            cur_card["approach"] = line.split("：", 1)[1].strip()
            continue

        m_grp = group_re.match(line)
        if m_grp:
            raw_gtitle = m_grp.group(1).strip()
            g_idx = len(cur_card["groups"])
            # 去掉开头的“一、”“二、”便于展示干净序号，同时保留 raw 供语音播报
            display_title = re.sub(r"^[一二三四五六七八九十]+、\s*", "", raw_gtitle).strip() or raw_gtitle
            cur_group = {
                "id": f"{cur_card['id']}_g{g_idx}",
                "idx": g_idx + 1,
                "title_raw": raw_gtitle,
                "title": display_title,
                "items": [],
            }
            cur_card["groups"].append(cur_group)
            continue

        if line.startswith("- ") and cur_group is not None:
            body = line[2:].strip()
            tag = ""
            m_tag = tag_item_re.match(body)
            if m_tag:
                tag = m_tag.group(1).strip()
                body = m_tag.group(2).strip()

            i_idx = len(cur_group["items"])
            item_id = f"{cur_group['id']}_i{i_idx}"
            skel_html, skel_plain = build_skeleton_from_raw(body)
            sent_html = convert_cloze_to_html(body)
            sent_plain = strip_cloze(body)
            is_note = bool(re.match(r"^[（(]导图", sent_plain))

            cur_group["items"].append({
                "id": item_id,
                "tag": tag,
                "skeleton_html": skel_html,
                "skeleton_plain": skel_plain,
                "sentence_raw": body,
                "sentence_html": sent_html,
                "sentence_plain": sent_plain,
                "is_note": is_note,
            })

    assert len(modules) == 5, f"Expected 5 modules, got {len(modules)}"
    total_cards = sum(len(m["points"]) for m in modules)
    assert total_cards == 40, f"Expected 40 cards, got {total_cards}"
    return modules


# ---------------------------------------------------------------------------
# 分段 TTS 合成与缓存复用
# ---------------------------------------------------------------------------
class SegCollector(ResultCallback):
    def __init__(self) -> None:
        self.audio = bytearray()
        self.err: str | None = None
        self.done = threading.Event()

    def on_data(self, data: bytes) -> None:
        self.audio.extend(data)

    def on_error(self, message: str) -> None:
        self.err = str(message)
        self.done.set()

    def on_complete(self) -> None:
        self.done.set()

    def on_close(self) -> None:
        self.done.set()


def build_legacy_cache_index() -> dict[str, tuple[Path, float]]:
    """索引 tts_cache/sprint_suyi 下已有的同模型同音色 WAV，免去重复请求。"""
    index: dict[str, tuple[Path, float]] = {}
    if not LEGACY_SUYI_CACHE_DIR.exists():
        return index
    for meta_p in LEGACY_SUYI_CACHE_DIR.glob("*.json"):
        wav_p = meta_p.with_suffix(".wav")
        if not wav_p.exists() or wav_p.stat().st_size < 1000:
            continue
        try:
            meta = json.loads(meta_p.read_text(encoding="utf-8"))
        except Exception:
            continue
        if meta.get("model") != MODEL_NAME or meta.get("voice") != VOICE_NAME:
            continue
        txt = str(meta.get("tts_text") or "").strip()
        dur = float(meta.get("duration_sec") or 0.0)
        if txt and dur > 0.1 and txt not in index:
            index[txt] = (wav_p, dur)
    return index


def get_wav_duration(wav_path: Path) -> float:
    with wave.open(str(wav_path), "rb") as wf:
        return wf.getnframes() / float(wf.getframerate())


def synthesize_segment(
    seg_id: str,
    tts_text: str,
    legacy_index: dict[str, tuple[Path, float]],
    force: bool = False,
) -> tuple[Path, float, bool]:
    """
    合成单条音频片段并返回 (wav_path, duration_sec, from_cache)。
    """
    SEG_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256(f"{MODEL_NAME}|{VOICE_NAME}|dual_v1|{tts_text}".encode("utf-8")).hexdigest()[:14]
    wav_path = SEG_CACHE_DIR / f"{seg_id}_{digest}.wav"

    if not force and wav_path.exists() and wav_path.stat().st_size > 1000:
        return wav_path, get_wav_duration(wav_path), True

    if not force and tts_text in legacy_index:
        old_wav, old_dur = legacy_index[tts_text]
        if old_wav.exists() and old_wav.stat().st_size > 1000:
            return old_wav, old_dur, True

    api_key = os.environ.get("DASHSCOPE_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("DASHSCOPE_API_KEY 环境变量未设置，无法合成语音！")
    dashscope.api_key = api_key

    last_err: Exception | None = None
    for attempt in range(1, 6):
        try:
            cb = SegCollector()
            syn = SpeechSynthesizer(
                model=MODEL_NAME,
                voice=VOICE_NAME,
                format=AudioFormat.MP3_48000HZ_MONO_256KBPS,
                callback=cb,
                hot_fix=POLITICS_HOT_FIX,
            )
            syn.streaming_call(tts_text)
            syn.streaming_complete()
            if not cb.done.wait(timeout=60):
                raise RuntimeError(f"Timeout synthesizing {seg_id}")
            if cb.err:
                raise RuntimeError(f"DashScope error on {seg_id}: {cb.err}")
            if len(cb.audio) < 800:
                raise RuntimeError(f"Tiny audio ({len(cb.audio)} bytes) on {seg_id}")

            with tempfile.TemporaryDirectory(prefix="sp_dual_") as tmpd:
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
            return wav_path, get_wav_duration(wav_path), False
        except Exception as ex:
            last_err = ex
            time.sleep(1.5 * attempt)

    raise RuntimeError(f"Failed to synthesize {seg_id} ({tts_text[:20]}): {last_err}")


def make_silence_pcm(seconds: float) -> bytes:
    n_frames = int(round(seconds * SAMPLE_RATE))
    return b"\x00\x00" * n_frames


def read_wav_pcm(wav_path: Path) -> bytes:
    with wave.open(str(wav_path), "rb") as wf:
        if wf.getnchannels() == 1 and wf.getframerate() == SAMPLE_RATE and wf.getsampwidth() == 2:
            return wf.readframes(wf.getnframes())
    proc = subprocess.run(
        [
            "ffmpeg", "-y", "-i", str(wav_path),
            "-f", "s16le", "-acodec", "pcm_s16le", "-ac", "1", "-ar", str(SAMPLE_RATE),
            "pipe:1",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        check=True,
    )
    return proc.stdout


def stitch_module_audio(
    mod: dict[str, Any],
    seg_results: dict[str, tuple[Path, float]],
) -> float:
    """
    将单个模块的 8 张卡按精确静音气口拼接为单条 WAV 并编码为 96k MP3，
    同时回填每张卡、每个分组、每条完整句子的精确 [start, end] 时间戳。
    """
    AUDIO_OUT_DIR.mkdir(parents=True, exist_ok=True)
    pcm_chunks: list[bytes] = []
    cursor = 0.0

    def append_silence(sec: float) -> None:
        nonlocal cursor
        if sec <= 0:
            return
        pcm_chunks.append(make_silence_pcm(sec))
        cursor += sec

    def append_seg(seg_id: str) -> tuple[float, float]:
        nonlocal cursor
        wav_p, _ = seg_results[seg_id]
        raw_pcm = read_wav_pcm(wav_p)
        exact_dur = (len(raw_pcm) // 2) / float(SAMPLE_RATE)
        st = round(cursor, 3)
        pcm_chunks.append(raw_pcm)
        cursor += exact_dur
        ed = round(cursor, 3)
        return st, ed

    for c_idx, card in enumerate(mod["points"]):
        if c_idx > 0:
            append_silence(SILENCE_BETWEEN_CARDS)

        card_start = round(cursor, 3)
        lead_st, lead_ed = append_seg(f"{card['id']}_lead")
        card["lead_start"] = lead_st
        card["lead_end"] = lead_ed
        append_silence(SILENCE_AFTER_TITLE)

        for g_idx, grp in enumerate(card["groups"]):
            if g_idx > 0:
                append_silence(SILENCE_BEFORE_NEXT_GROUP)
            g_st, g_ed = append_seg(grp["id"])
            grp["start"] = g_st
            grp["end"] = g_ed
            append_silence(SILENCE_AFTER_GROUP)

            for i_idx, item in enumerate(grp["items"]):
                if i_idx > 0:
                    append_silence(SILENCE_BETWEEN_ITEMS)
                i_st, i_ed = append_seg(item["id"])
                item["start"] = i_st
                item["end"] = i_ed

        card["anlang_start"] = card_start
        card["anlang_end"] = round(cursor, 3)

    mp3_out = PROJECT_ROOT / mod["audio"]
    with tempfile.TemporaryDirectory(prefix="sp_stitch_") as tmpd:
        tmp_wav = Path(tmpd) / f"{mod['id']}.wav"
        with wave.open(str(tmp_wav), "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(SAMPLE_RATE)
            wf.writeframes(b"".join(pcm_chunks))

        subprocess.run(
            [
                "ffmpeg", "-y", "-i", str(tmp_wav),
                "-c:a", "libmp3lame", "-b:a", "96k", "-ar", str(SAMPLE_RATE), "-ac", "1",
                str(mp3_out),
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            check=True,
        )

    return round(cursor, 2)


# ---------------------------------------------------------------------------
# 写回 data/kaoyan_data_pol.js（严禁触碰 chapters47 / xutao16 / tuijie11）
# ---------------------------------------------------------------------------
def merge_into_pol_data_js(modules: list[dict[str, Any]]) -> None:
    raw = POL_DATA_JS.read_text(encoding="utf-8")
    prefix = "window.KAOYAN_POL_DATA = "
    idx = raw.find(prefix)
    assert idx >= 0, "Cannot find window.KAOYAN_POL_DATA in kaoyan_data_pol.js"
    body = raw[idx + len(prefix) :].strip()
    if body.endswith(";"):
        body = body[:-1]
    pol_obj = json.loads(body)

    # 校验原有三轨零受损
    assert len(pol_obj.get("chapters47", [])) == 47, "chapters47 count mismatch"
    assert len(pol_obj.get("xutao16", [])) == 26, "xutao16 day count mismatch"
    assert len(pol_obj.get("tuijie11", [])) > 0, "tuijie11 missing"

    pol_obj["sprint5pages"] = modules

    out_text = (
        prefix
        + json.dumps(pol_obj, ensure_ascii=False, separators=(",", ":"))
        + ";\n"
    )
    POL_DATA_JS.write_text(out_text, encoding="utf-8")
    SOURCE_JSON_OUT.write_text(json.dumps(modules, ensure_ascii=False, indent=2), encoding="utf-8")


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------
def main() -> None:
    parser = argparse.ArgumentParser(description="Build Su Yi Xiao4 Dual-Layer Sprint Track")
    parser.add_argument("--workers", type=int, default=4, help="Parallel TTS synthesis workers")
    parser.add_argument("--force", action="store_true", help="Force re-synthesize all TTS segments")
    args = parser.parse_args()

    print(f"[1/4] Parsing handoff markdown: {HANDOFF_MD}")
    modules = parse_handoff_markdown(HANDOFF_MD)
    total_groups = sum(len(c["groups"]) for m in modules for c in m["points"])
    total_items = sum(len(g["items"]) for m in modules for c in m["points"] for g in c["groups"])
    print(f"      Parsed 5 modules, 40 cards, {total_groups} groups, {total_items} fluent items.")

    # 收集全部待合成语音片段
    tasks: list[tuple[str, str]] = []
    for mod in modules:
        for card in mod["points"]:
            tasks.append((f"{card['id']}_lead", clean_title_for_tts(card["title"])))
            for grp in card["groups"]:
                tasks.append((grp["id"], clean_group_for_tts(grp["title_raw"])))
                for item in grp["items"]:
                    tasks.append((item["id"], clean_sentence_for_tts(item["sentence_raw"])))

    print(f"[2/4] Preparing {len(tasks)} TTS segments (reusing legacy cache where exact match)...")
    legacy_index = build_legacy_cache_index()
    print(f"      Indexed {len(legacy_index)} cached WAVs from tts_cache/sprint_suyi.")

    seg_results: dict[str, tuple[Path, float]] = {}
    cached_hits = 0
    fresh_calls = 0

    def _run_one(item_tuple: tuple[str, str]) -> tuple[str, Path, float, bool]:
        sid, txt = item_tuple
        wp, dur, hit = synthesize_segment(sid, txt, legacy_index, force=args.force)
        return sid, wp, dur, hit

    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.workers)) as ex:
        futs = [ex.submit(_run_one, t) for t in tasks]
        for done_i, fut in enumerate(concurrent.futures.as_completed(futs), 1):
            sid, wp, dur, hit = fut.result()
            seg_results[sid] = (wp, dur)
            if hit:
                cached_hits += 1
            else:
                fresh_calls += 1
            if done_i % 50 == 0 or done_i == len(tasks):
                print(f"      Progress: {done_i}/{len(tasks)} (cache={cached_hits}, fresh={fresh_calls})")

    print("[3/4] Stitching module MP3s with natural silence gaps...")
    for mod in modules:
        dur = stitch_module_audio(mod, seg_results)
        print(f"      {mod['module_id']} -> {mod['audio']} ({dur:.2f}s)")

    # 清理不需要落盘的临时字段 sentence_raw（保留 sentence_html / sentence_plain / skeleton_html / skeleton_plain）
    for mod in modules:
        for card in mod["points"]:
            for grp in card["groups"]:
                for item in grp["items"]:
                    item.pop("sentence_raw", None)

    print("[4/4] Merging sprint5pages into data/kaoyan_data_pol.js (preserving Day 1-26 & other tracks)...")
    merge_into_pol_data_js(modules)
    size_mb = POL_DATA_JS.stat().st_size / (1024 * 1024)
    print(f"DONE! data/kaoyan_data_pol.js updated ({size_mb:.2f} MB).")


if __name__ == "__main__":
    main()
