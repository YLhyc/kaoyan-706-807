#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
tools/build_sprint_5pages.py

将《双轨背诵接入交接包_苏一肖四导图版_全5科40问.md》无损解析为结构化数据源 data/sprint_5pages_source.json：
- 严格保留 Sprint-Q34 至 Sprint-Q38（每科 8 张卡，共 40 张卡）与全部【导图层级 → 完整原句】；
- 将 {{关键词}} 无损转换为 <strong class="xt-keyword cloze" ...> 挖空标记，原文一字不改；
- 听觉轨（qwen-audio-3.1-tts-flash + longanlang_v3.1）严格按苏一思维导图层级合成与精准拼接：
  ① 先读卡片标题 → 精确停顿 0.50s
  ② 逐分支播报：分支路径名（过滤【】、→ 转短停顿）→ 精确停顿 0.30s → 该分支完整原句（忽略 {{ }}）
  ③ 相邻分支之间精确停顿 0.50s，卡片之间停顿 0.80s
- 全部音频片段按 SHA256 缓存于 tts_cache/sprint_suyi/，借助词级 SequenceMatcher 对齐每条分句毫秒时间戳，
  无损合入 data/kaoyan_data_pol.js（严禁触碰 chapters47 / xutao16 / tuijie11）。
"""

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

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")

import dashscope
from dashscope.audio.tts_v2 import AudioFormat, ResultCallback, SpeechSynthesizer
from dashscope.audio.tts_v2.speech_synthesizer import HotFix

REPO_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_DIR / "tools"))
from batch_synth_micro_audio import _align_batch_words_to_clauses  # noqa: E402

DEFAULT_HANDOFF_MD = Path(r"D:\AAA考研\政治复习助手\outputs\知识框架\双轨背诵接入交接包_苏一肖四导图版_全5科40问.md")
SOURCE_JSON = REPO_DIR / "data" / "sprint_5pages_source.json"
POL_JS_PATH = REPO_DIR / "data" / "kaoyan_data_pol.js"
AUDIO_OUT_DIR = REPO_DIR / "audio_sprint"
CARD_CACHE_DIR = REPO_DIR / "tts_cache" / "sprint_suyi"

MODEL_NAME = "qwen-audio-3.1-tts-flash"
VOICE_NAME = "longanlang_v3.1"
SAMPLE_RATE = 44100

LEAD_PAD_SEC = 0.08
TITLE_AFTER_PAUSE_SEC = 0.50
BRANCH_LABEL_AFTER_PAUSE_SEC = 0.30
INTER_BRANCH_PAUSE_SEC = 0.50
INTER_CARD_GAP_SEC = 0.80
TAIL_PAD_SEC = 0.25

IRON_RULE_DEFAULT = "苏一《27肖四》导图听背法：先记导图层级树（【一级→二级】），再默核心红字采分点，闭眼磨耳朵同步复现全图骨架。"

MODULE_META_DEFAULTS = {
    "Sprint-Q34": {
        "day": 1,
        "question_num": 34,
        "subject": "马原",
        "cadence": "12.11–12.15 优先滚熟套一/二，12.16–12.18 补套三/四",
        "audio": "audio_sprint/sp_q34.mp3",
    },
    "Sprint-Q35": {
        "day": 2,
        "question_num": 35,
        "subject": "新思想",
        "cadence": "12.11–12.15 优先滚熟套一/二，12.16–12.18 补套三/四",
        "audio": "audio_sprint/sp_q35.mp3",
    },
    "Sprint-Q36": {
        "day": 3,
        "question_num": 36,
        "subject": "史纲",
        "cadence": "12.11–12.15 优先滚熟套一/二，12.16–12.18 补套三/四",
        "audio": "audio_sprint/sp_q36.mp3",
    },
    "Sprint-Q37": {
        "day": 4,
        "question_num": 37,
        "subject": "思法",
        "cadence": "12.11–12.15 优先滚熟套一/二，12.16–12.18 补套三/四",
        "audio": "audio_sprint/sp_q37.mp3",
    },
    "Sprint-Q38": {
        "day": 5,
        "question_num": 38,
        "subject": "当代",
        "cadence": "12.11–12.15 优先滚熟套一/二，12.16–12.18 补套三/四",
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
    {"五重意义": "wu3 chong2 yi4 yi4"},
    {"有啥作用": "you3 sha2 zuo4 yong4"},
    {"做了啥": "zuo4 le5 sha2"},
    {"干了啥": "gan4 le5 sha2"},
])


class ClipCollector(ResultCallback):
    def __init__(self):
        self.audio = bytearray()
        self.words: list[dict] = []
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
                sent = out.get("sentence", {})
                for w in (sent.get("words") or []):
                    if w.get("begin_time") is not None and w.get("end_time") is not None:
                        self.words.append({
                            "text": w.get("text", ""),
                            "begin_time": w["begin_time"],
                            "end_time": w["end_time"],
                        })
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


def _plain_char_len(s: str) -> int:
    t = re.sub(r"\{\{|\}\}", "", s)
    return len(re.sub(r"[\s，。！？；：、（）()“”\"\"《》]", "", t))


def split_branch_levels(label: str) -> list[str]:
    """将【一级 → 二级 → 三级】解析为层级数组，忽略括号内部箭头。"""
    s = label.strip()
    if s.startswith("【") and s.endswith("】"):
        s = s[1:-1].strip()
    parts = []
    buf = []
    paren = 0
    i = 0
    n = len(s)
    while i < n:
        ch = s[i]
        if ch in "（(":
            paren += 1
        elif ch in "）)" and paren > 0:
            paren -= 1
        if paren == 0 and ch == "→":
            item = "".join(buf).strip()
            if item:
                parts.append(item)
            buf = []
            i += 1
            continue
        buf.append(ch)
        i += 1
    tail = "".join(buf).strip()
    if tail:
        parts.append(tail)
    return parts if parts else [s]


def split_raw_cloze_to_clauses(raw_text: str) -> list[str]:
    """
    将带 {{...}} 标注的官方原句按“分点 / 完整句意”无损切分为背诵分句（防过度碎裂）：
    - 绝不在 {{...}}、括号（...）或双引号“...”内部切断，也绝不按顿号 `、` 切分并列项；
    - 一级按分点/句界（。！？；）切分；
    - 仅当单一分句纯字数 > 46 字时，才在逗号/冒号（，：）处按均衡句意适度切分（每段尽量 ≥ 15 字）；
    - 严格保证 "".join(clauses) == raw_text，零字符增删。
    """
    n = len(raw_text)
    in_cloze = False
    paren_depth = 0
    in_quote = False
    hard_breaks = []
    soft_breaks = []

    i = 0
    while i < n:
        if raw_text[i:i + 2] == "{{":
            in_cloze = True
            i += 2
            continue
        if raw_text[i:i + 2] == "}}":
            in_cloze = False
            i += 2
            continue
        ch = raw_text[i]
        if not in_cloze:
            if ch in "（(":
                paren_depth += 1
            elif ch in "）)" and paren_depth > 0:
                paren_depth -= 1
            elif ch == "“":
                in_quote = True
            elif ch == "”":
                in_quote = False
            elif paren_depth == 0 and not in_quote:
                if ch in "。！？；":
                    j = i + 1
                    while j < n and raw_text[j] in "”’）)》":
                        j += 1
                    hard_breaks.append(j)
                elif ch in "，：":
                    soft_breaks.append(i + 1)
        i += 1

    hard_bounds = [0]
    for b in hard_breaks:
        if b > hard_bounds[-1]:
            hard_bounds.append(b)
    if hard_bounds[-1] < n:
        hard_bounds.append(n)

    final_spans = []
    HARD_MAX_CHARS = 46
    MIN_CLAUSE_CHARS = 15

    for k in range(len(hard_bounds) - 1):
        s_idx, e_idx = hard_bounds[k], hard_bounds[k + 1]
        chunk_len = _plain_char_len(raw_text[s_idx:e_idx])
        if chunk_len <= HARD_MAX_CHARS:
            final_spans.append((s_idx, e_idx))
            continue

        local_softs = [b for b in soft_breaks if s_idx < b < e_idx]
        if not local_softs:
            final_spans.append((s_idx, e_idx))
            continue

        target_parts = max(2, (chunk_len + HARD_MAX_CHARS - 1) // HARD_MAX_CHARS)
        target_len = chunk_len / float(target_parts)
        pts = [s_idx] + local_softs + [e_idx]
        m = len(pts)
        dp: dict[tuple[int, int], tuple[float, int]] = {(0, 0): (0.0, -1)}
        for p_i in range(1, m):
            is_end = (p_i == m - 1)
            for parts_used in range(1, target_parts + 1):
                if is_end and parts_used != target_parts:
                    continue
                if not is_end and parts_used >= target_parts:
                    continue
                best_cost = None
                best_prev = -1
                for prev_i in range(0, p_i):
                    if (prev_i, parts_used - 1) not in dp:
                        continue
                    seg_len = _plain_char_len(raw_text[pts[prev_i]:pts[p_i]])
                    if seg_len < MIN_CLAUSE_CHARS:
                        continue
                    bonus = 0.0
                    tail_punct = raw_text[pts[p_i] - 1:pts[p_i]]
                    next_head = raw_text[pts[p_i]:pts[p_i] + 4]
                    if tail_punct == "：":
                        bonus -= 80.0
                    if any(next_head.startswith(kw) for kw in ("从而", "进而", "因此", "否则", "同时")):
                        bonus -= 60.0
                    overflow_pen = ((seg_len - 48) ** 2) * 3.0 if seg_len > 48 else 0.0
                    cost = dp[(prev_i, parts_used - 1)][0] + (seg_len - target_len) ** 2 + overflow_pen + bonus
                    if best_cost is None or cost < best_cost:
                        best_cost = cost
                        best_prev = prev_i
                if best_cost is not None:
                    dp[(p_i, parts_used)] = (best_cost, best_prev)

        if (m - 1, target_parts) in dp:
            chosen = []
            cur_i, cur_p = m - 1, target_parts
            while cur_i > 0:
                prev_i = dp[(cur_i, cur_p)][1]
                chosen.append((pts[prev_i], pts[cur_i]))
                cur_i = prev_i
                cur_p -= 1
            chosen.reverse()
            final_spans.extend(chosen)
        else:
            best_sb = None
            best_score = None
            for sb in local_softs:
                l_len = _plain_char_len(raw_text[s_idx:sb])
                r_len = _plain_char_len(raw_text[sb:e_idx])
                if l_len >= MIN_CLAUSE_CHARS and r_len >= MIN_CLAUSE_CHARS:
                    score = abs(l_len - r_len)
                    if best_score is None or score < best_score:
                        best_score = score
                        best_sb = sb
            if best_sb is not None:
                final_spans.append((s_idx, best_sb))
                final_spans.append((best_sb, e_idx))
            else:
                final_spans.append((s_idx, e_idx))

    clauses = [raw_text[a:b] for a, b in final_spans if a < b]
    if "".join(clauses) != raw_text:
        raise ValueError(f"Clause split round-trip mismatch on: {raw_text}")
    return clauses


def normalize_title_spoken(title: str) -> str:
    """按要求播报标题：如“套一问一，持之以恒全面从严治党”。"""
    t = re.sub(r"\*\*([^*]+)\*\*", r"\1", title).strip()
    t = t.replace("问1", "问一").replace("问2", "问二").replace("问3", "问三").replace("问4", "问四")
    t = re.sub(r"\s*·\s*", "，", t)
    t = re.sub(r"\s*/\s*", "，", t)
    t = re.sub(r"[（(]([^）)]+)[）)]", r"\1", t)
    t = re.sub(r"[“”`]", "", t)
    t = re.sub(r"\s+", " ", t)
    t = re.sub(r"[，,]{2,}", "，", t).strip("，。、 ")
    return f"{t}。" if t else ""


def normalize_branch_label_spoken(label: str) -> str:
    """
    按导图层级朗读规则清理分支路径名（仅用于 TTS，绝不影响界面原文展示）：
    - 去掉全部 【】 符号；
    - 将 → 转为自然短停顿（，）；
    - 清理省略号 …… 与标点拼接，确保播音清晰连贯。
    """
    t = label.strip()
    if t.startswith("【") and t.endswith("】"):
        t = t[1:-1].strip()
    # 内嵌【总】【外部】等方括号转为自然逗号停顿
    t = re.sub(r"【([^】]+)】", r"，\1，", t)
    t = t.replace("【", "").replace("】", "")
    # 常见导图占位省略号语境规整
    t = re.sub(r"党建事关…+上一题", "党建事关什么，见上一题", t)
    t = re.sub(r"([了过])…+的", r"\1", t)
    t = re.sub(r"对…+(认识|研究|规律)", r"对相关\1", t)
    t = re.sub(r"…+", "，", t)
    # → / + - 等导图连词符号转为自然停顿
    t = re.sub(r"\s*→\s*", "，", t)
    t = re.sub(r"\s*/\s*", "，", t)
    t = re.sub(r"\s*\+\s*", "，", t)
    t = re.sub(r"\s*-\s*", "，", t)
    t = re.sub(r"[？?]", "，", t)
    t = t.replace("：", "，").replace(":", "，")
    t = t.replace("①", "，第一，").replace("②", "，第二，").replace("③", "，第三，").replace("④", "，第四，").replace("⑤", "，第五，")
    t = re.sub(r"[（(](\d+)[）)]", lambda m: f"，第{m.group(1)}，", t)
    t = re.sub(r"[（(]([^）)]+)[）)]", r"，\1，", t)
    t = re.sub(r"[“”\"'`]", "", t)
    t = t.replace("·", "，")
    t = re.sub(r"[，,、]{2,}", "，", t)
    t = re.sub(r"\s+", " ", t).strip("，。、 ")
    return f"{t}。" if t else ""


def normalize_spoken_fragment(text: str) -> str:
    """仅用于 TTS 朗读的完整原句规整（忽略 {{ }} 符号，绝不修改界面展示正文）。"""
    t = re.sub(r"\{\{(.+?)\}\}", r"\1", text).strip()
    t = re.sub(r"\*\*([^*]+)\*\*", r"\1", t)
    t = t.replace("`", "")
    t = t.replace("①", "第一，").replace("②", "第二，").replace("③", "第三，").replace("④", "第四，").replace("⑤", "第五，")
    t = re.sub(r"[（(](\d+)[）)]", lambda m: f"第{m.group(1)}，", t)
    # 导图无正文提示行去除方括号符号以便自然播报
    t = t.replace("【", "").replace("】", "")
    t = re.sub(r"(\d{4})–(\d{4})", r"\1至\2年", t)
    t = t.replace("2.0", "二点零")
    t = re.sub(r"\s*/\s*", "、", t)
    t = t.replace("—", "、")
    t = re.sub(r"[“”]", "", t)
    t = re.sub(r"[，,]{2,}", "，", t)
    return t


def parse_cards_from_section(section_text: str, module_id: str) -> list[dict]:
    card_pat = re.compile(
        r"^####\s+`([A-Z0-9-]+)`\s+(.+?)\s+`\[(.+?)\]`\s*$([\s\S]*?)(?=^####\s+`|^###\s+模块|\Z)",
        re.M,
    )
    cards = []
    for idx, m in enumerate(card_pat.finditer(section_text), 1):
        code = m.group(1).strip()
        title = m.group(2).strip()
        priority = m.group(3).strip()
        body = m.group(4).strip()

        question = ""
        approach = ""
        triggers = ""
        segments = []
        in_mindmap_list = False

        for raw_line in body.splitlines():
            line = raw_line.strip()
            if not line or line.startswith(">") or line == "---":
                continue
            q_m = re.match(r"^-\s+\*\*原题设问\*\*[：:]\s*(.+)$", line)
            if q_m:
                question = q_m.group(1).strip()
                continue
            a_m = re.match(r"^-\s+\*\*解题思路\*\*[：:]\s*(.+)$", line)
            if a_m:
                approach = a_m.group(1).strip()
                continue
            trig_m = re.match(r"^-\s+\*\*审题触发词\*\*[：:]\s*(.+)$", line)
            if trig_m:
                triggers = trig_m.group(1).strip()
                continue
            if re.match(r"^-\s+\*\*导图层级与原句\*\*[：:]\s*$", line):
                in_mindmap_list = True
                continue
            # 注意标签内部可能嵌套【外部】等方括号，必须匹配到 **：
            seg_m = re.match(r"^-\s+\*\*(.+?)\*\*[：:]\s*(.+)$", line)
            if seg_m:
                seg_label = seg_m.group(1).strip()
                seg_raw = seg_m.group(2).strip()
                levels = split_branch_levels(seg_label)
                segments.append({
                    "label": seg_label,
                    "levels": levels,
                    "depth": min(3, max(0, len(levels) - 1)),
                    "raw_text": seg_raw,
                })
                continue
            raise ValueError(f"Unrecognized line inside card {code}: {line}")

        if not question and not triggers:
            raise ValueError(f"Missing 原题设问 in card {code}")
        if not approach and not triggers:
            raise ValueError(f"Missing 解题思路 in card {code}")
        if not segments:
            raise ValueError(f"Missing 导图层级与原句 branches in card {code} (in_mindmap_list={in_mindmap_list})")

        slug = code.lower().replace("-", "_")
        cards.append({
            "id": f"pol_sp_{slug}",
            "code": code,
            "num": idx,
            "title": title,
            "priority": priority,
            "question": question,
            "approach": approach,
            "triggers": triggers or approach,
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
        clean_title = re.sub(r"[（(][^）)]*[）)]\s*$", "", raw_mod_title).strip()
        sec_body = m.group(3)

        meta = MODULE_META_DEFAULTS[mod_id]
        module_notes = []
        reserved_hot_note = ""
        for qm in re.finditer(r"^>\s*\*\*([^*]+)\*\*[：:]\s*(.+)$", sec_body, re.M):
            k = qm.group(1).strip()
            v = re.sub(r"\*\*([^*]+)\*\*", r"\1", qm.group(2).strip())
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
    if total_cards != 40:
        raise RuntimeError(f"Expected 40 cards in Su Yi handoff doc, got {total_cards}")
    return modules


def synthesize_clip_to_cache(
    tag: str,
    tts_text: str,
    need_words: bool = False,
    force: bool = False,
) -> tuple[Path, float, list[dict]]:
    """合成单个分级语音片段（标题 / 分支路径 / 分支正文）并缓存到 tts_cache/sprint_suyi/。"""
    CARD_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256(f"{MODEL_NAME}|{VOICE_NAME}|suyi_v1|{tts_text}".encode("utf-8")).hexdigest()[:14]
    base = f"{tag}_{digest}"
    wav_path = CARD_CACHE_DIR / f"{base}.wav"
    meta_path = CARD_CACHE_DIR / f"{base}.json"

    if not force and wav_path.exists() and meta_path.exists() and wav_path.stat().st_size > 1200:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        words = meta.get("words") or []
        if not need_words or len(words) > 0:
            return wav_path, float(meta["duration_sec"]), words

    api_key = os.environ.get("DASHSCOPE_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("DASHSCOPE_API_KEY 环境变量未设置，无法调用阿里云播音腔合成！")
    dashscope.api_key = api_key

    last_err = None
    for attempt in range(1, 4):
        try:
            cb = ClipCollector()
            syn = SpeechSynthesizer(
                model=MODEL_NAME,
                voice=VOICE_NAME,
                format=AudioFormat.MP3_48000HZ_MONO_256KBPS,
                callback=cb,
                hot_fix=POLITICS_HOT_FIX,
                additional_params={"word_timestamp_enabled": True},
            )
            syn.streaming_call(tts_text)
            syn.streaming_complete()
            if not cb.done.wait(timeout=45):
                raise RuntimeError(f"Timeout synthesizing clip {tag}")
            if cb.err:
                raise RuntimeError(f"DashScope error on {tag}: {cb.err}")
            if len(cb.audio) < 800:
                raise RuntimeError(f"Tiny audio ({len(cb.audio)} bytes) on {tag}")
            if need_words and not cb.words:
                raise RuntimeError(f"No word timestamps returned on {tag}")

            with tempfile.TemporaryDirectory(prefix="sp_clip_") as tmpd:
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
                        "tag": tag,
                        "tts_text": tts_text,
                        "duration_sec": round(dur_sec, 4),
                        "model": MODEL_NAME,
                        "voice": VOICE_NAME,
                        "words": cb.words,
                    },
                    ensure_ascii=False,
                    indent=2,
                ),
                encoding="utf-8",
            )
            return wav_path, dur_sec, cb.words
        except Exception as ex:
            last_err = ex
            time.sleep(1.0 * attempt)

    raise RuntimeError(f"Failed to synthesize {tag} after 3 attempts: {last_err}")


def _read_wav_pcm(wpath: Path) -> tuple[bytes, float]:
    with wave.open(str(wpath), "rb") as wf:
        assert wf.getnchannels() == 1 and wf.getframerate() == SAMPLE_RATE and wf.getsampwidth() == 2
        frames = wf.getnframes()
        pcm = wf.readframes(frames)
    return pcm, frames / float(SAMPLE_RATE)


def _silence_pcm(sec: float) -> tuple[bytes, float]:
    frames = int(round(sec * SAMPLE_RATE))
    return b"\x00\x00" * frames, frames / float(SAMPLE_RATE)


def stitch_module_audio(
    mod: dict,
    synth_results: dict[str, tuple[Path, float, list[dict]]],
    out_mp3: Path,
) -> tuple[float, list[dict]]:
    """
    严格按照苏一导图层级节奏拼接每张卡 WAV：
    [LEAD_PAD 0.08s] + 标题 → 0.50s → 分支1路径 → 0.30s → 分支1原句 → 0.50s → 分支2... → [卡片间隔 0.80s]
    返回 total_dur 与每个 card 的精确起止时间戳。
    """
    out_mp3.parent.mkdir(parents=True, exist_ok=True)
    lead_pcm, lead_sec = _silence_pcm(LEAD_PAD_SEC)
    title_gap_pcm, title_gap_sec = _silence_pcm(TITLE_AFTER_PAUSE_SEC)
    lbl_gap_pcm, lbl_gap_sec = _silence_pcm(BRANCH_LABEL_AFTER_PAUSE_SEC)
    br_gap_pcm, br_gap_sec = _silence_pcm(INTER_BRANCH_PAUSE_SEC)
    card_gap_pcm, card_gap_sec = _silence_pcm(INTER_CARD_GAP_SEC)
    tail_pcm, _ = _silence_pcm(TAIL_PAD_SEC)

    pcm_chunks = [lead_pcm]
    cursor = lead_sec
    card_timings = []

    for c_idx, card in enumerate(mod["points"]):
        # 1. 标题片段
        title_wpath, _, _ = synth_results[f"{card['id']}_title"]
        t_pcm, t_dur = _read_wav_pcm(title_wpath)
        lead_start = round(cursor, 3)
        lead_end = round(cursor + t_dur, 3)
        card_start = lead_start
        pcm_chunks.append(t_pcm)
        cursor += t_dur

        # 标题后停顿 0.50s
        pcm_chunks.append(title_gap_pcm)
        cursor += title_gap_sec

        # 2. 逐分支拼接（路径 → 0.30s → 正文 → 0.50s）
        branch_timings = []
        segs = card["segments"]
        for s_idx, seg in enumerate(segs):
            lbl_wpath, _, _ = synth_results[f"{card['id']}_b{s_idx}_lbl"]
            l_pcm, l_dur = _read_wav_pcm(lbl_wpath)
            lbl_start = round(cursor, 3)
            lbl_end = round(cursor + l_dur, 3)
            pcm_chunks.append(l_pcm)
            cursor += l_dur

            # 分支路径后停顿 0.30s
            pcm_chunks.append(lbl_gap_pcm)
            cursor += lbl_gap_sec

            # 分支完整原句 + 词级对齐分句时间戳
            ans_wpath, _, ans_words = synth_results[f"{card['id']}_b{s_idx}_ans"]
            a_pcm, a_dur = _read_wav_pcm(ans_wpath)
            clause_plans = [{"tts_text": normalize_spoken_fragment(rc)} for rc in seg["raw_clauses"]]
            local_spans = _align_batch_words_to_clauses(ans_words, clause_plans)
            assert len(local_spans) == len(clause_plans), f"{card['code']} branch {s_idx}: span mismatch"

            abs_clauses = []
            for ci, (l_st, l_en) in enumerate(local_spans):
                a_st = round(cursor + max(0.0, l_st), 3)
                a_en = round(cursor + min(a_dur, max(l_st + 0.08, l_en)), 3)
                if ci == 0 and a_st <= lbl_end:
                    a_st = round(lbl_end + 0.02, 3)
                    a_en = max(a_st + 0.08, a_en)
                if abs_clauses and a_st < abs_clauses[-1][1] + 0.005:
                    a_st = round(abs_clauses[-1][1] + 0.008, 3)
                    a_en = max(a_st + 0.08, a_en)
                abs_clauses.append((a_st, a_en))

            pcm_chunks.append(a_pcm)
            cursor += a_dur

            branch_timings.append({
                "label_start": lbl_start,
                "label_end": lbl_end,
                "clauses": abs_clauses,
            })

            if s_idx < len(segs) - 1:
                pcm_chunks.append(br_gap_pcm)
                cursor += br_gap_sec

        card_end = round(cursor, 3)
        card_timings.append({
            "lead_start": lead_start,
            "lead_end": lead_end,
            "anlang_start": card_start,
            "anlang_end": card_end,
            "branches": branch_timings,
        })

        if c_idx < len(mod["points"]) - 1:
            pcm_chunks.append(card_gap_pcm)
            cursor += card_gap_sec

    pcm_chunks.append(tail_pcm)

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
    return total_dur, card_timings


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
    parser = argparse.ArgumentParser(description="Build Sprint-Q34..Q38 (Su Yi Mindmap Edition) & hierarchical TTS audio")
    parser.add_argument("--handoff", type=Path, default=DEFAULT_HANDOFF_MD, help="Path to Su Yi handoff markdown")
    parser.add_argument("--only-module", action="append", default=[], help="Restrict update/synthesis to specific module_id(s)")
    parser.add_argument("--dry-run", action="store_true", help="Parse & inspect spoken tree scripts & clause splitting without calling TTS API")
    parser.add_argument("--force-tts", action="store_true", help="Ignore clip WAV cache and re-synthesize")
    parser.add_argument("--workers", type=int, default=3, help="Parallel DashScope synthesis workers")
    args = parser.parse_args()

    only_mods = {m.strip() for m in (args.only_module or []) if m.strip()}
    modules = parse_handoff_markdown(args.handoff)
    print(f"Parsed {len(modules)} modules ({sum(len(m['points']) for m in modules)} cards) from {args.handoff}")

    target_modules = [m for m in modules if not only_mods or m["module_id"] in only_mods]
    if only_mods and not target_modules:
        raise ValueError(f"--only-module {sorted(only_mods)} matched zero modules!")

    total_clauses = 0
    total_branches = 0
    for mod in target_modules:
        for idx, card in enumerate(mod["points"], 1):
            card["num"] = idx
            card["_title_spoken"] = normalize_title_spoken(card["title"])
            for seg in card["segments"]:
                total_branches += 1
                raw_clauses = split_raw_cloze_to_clauses(seg["raw_text"])
                seg["raw_clauses"] = raw_clauses
                seg["html"] = convert_cloze_to_html(seg["raw_text"])
                seg["clause_htmls"] = [convert_cloze_to_html(rc) for rc in raw_clauses]
                seg["_label_spoken"] = normalize_branch_label_spoken(seg["label"])
                seg["_answer_spoken"] = normalize_spoken_fragment(seg["raw_text"])
                total_clauses += len(raw_clauses)

    if args.dry_run:
        for mod in target_modules:
            mod_br = sum(len(c["segments"]) for c in mod["points"])
            mod_cl = sum(len(s["raw_clauses"]) for c in mod["points"] for s in c["segments"])
            print(f"\n=== {mod['module_id']}: {mod['title']} ({len(mod['points'])} cards, {mod_br} branches, {mod_cl} body clauses) ===")
            for c in mod["points"]:
                print(f"  [{c['code']}] {c['title']} | {c['priority']}")
                print(f"    TTS Title: {c['_title_spoken']}")
                for si, seg in enumerate(c["segments"], 1):
                    print(f"    Branch {si} (depth={seg['depth']}, levels={seg['levels']}):")
                    print(f"      TTS Label:  {seg['_label_spoken']}")
                    print(f"      TTS Answer: {seg['_answer_spoken']}")
                    for ci, rc in enumerate(seg["raw_clauses"], 1):
                        print(f"        Cl-{ci} ({_plain_char_len(rc)}字): {rc}")
        print(f"\n[DRY RUN] Verified {total_branches} branches & {total_clauses} body clauses across {sum(len(m['points']) for m in target_modules)} cards with 100% verbatim round-trip.")
        return

    # Save clean source JSON
    existing_source_by_id = {}
    if only_mods and SOURCE_JSON.exists():
        for em in json.loads(SOURCE_JSON.read_text(encoding="utf-8")):
            existing_source_by_id[em["module_id"]] = em

    clean_source = []
    for mod in modules:
        if only_mods and mod["module_id"] not in only_mods and mod["module_id"] in existing_source_by_id:
            clean_source.append(existing_source_by_id[mod["module_id"]])
            continue
        m_copy = dict(mod)
        m_copy["points"] = []
        for c in mod["points"]:
            c_copy = {k: v for k, v in c.items() if not k.startswith("_")}
            c_copy["segments"] = [
                {
                    "label": s["label"],
                    "levels": s["levels"],
                    "depth": s["depth"],
                    "raw_text": s["raw_text"],
                    "html": s["html"],
                }
                for s in c["segments"]
            ]
            m_copy["points"].append(c_copy)
        clean_source.append(m_copy)

    SOURCE_JSON.parent.mkdir(parents=True, exist_ok=True)
    SOURCE_JSON.write_text(json.dumps(clean_source, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Saved source definition -> {SOURCE_JSON}")

    # Collect all clip jobs (title + branch label + branch answer) for parallel synthesis
    jobs: list[tuple[str, str, bool]] = []
    for mod in target_modules:
        for card in mod["points"]:
            jobs.append((f"{card['id']}_title", card["_title_spoken"], False))
            for s_idx, seg in enumerate(card["segments"]):
                jobs.append((f"{card['id']}_b{s_idx}_lbl", seg["_label_spoken"], False))
                jobs.append((f"{card['id']}_b{s_idx}_ans", seg["_answer_spoken"], True))

    print(f"Synthesizing / checking cache for {len(jobs)} clips across {len(target_modules)} module(s) with {args.workers} workers...")
    synth_results: dict[str, tuple[Path, float, list[dict]]] = {}
    done_cnt = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        fut_to_key = {
            pool.submit(synthesize_clip_to_cache, key, txt, need_w, args.force_tts): key
            for key, txt, need_w in jobs
        }
        for fut in concurrent.futures.as_completed(fut_to_key):
            key = fut_to_key[fut]
            wpath, dur, words = fut.result()
            synth_results[key] = (wpath, dur, words)
            done_cnt += 1
            if done_cnt % 30 == 0 or done_cnt == len(jobs):
                print(f"  [{done_cnt}/{len(jobs)}] clips ready", flush=True)

    cur_pol = load_pol_js_via_node()
    existing_pol_sprint_by_id = {m["module_id"]: m for m in (cur_pol.get("sprint5pages") or [])}

    sprint_out_modules = []
    for mod in modules:
        if only_mods and mod["module_id"] not in only_mods:
            if mod["module_id"] not in existing_pol_sprint_by_id:
                raise RuntimeError(f"Missing existing module {mod['module_id']} in kaoyan_data_pol.js")
            sprint_out_modules.append(existing_pol_sprint_by_id[mod["module_id"]])
            continue

        out_mp3 = REPO_DIR / mod["audio"]
        total_dur, card_timings = stitch_module_audio(mod, synth_results, out_mp3)
        print(f"  -> Stitched {out_mp3.name}: {total_dur:.2f}s ({len(card_timings)} cards)", flush=True)

        out_points = []
        for c, timing in zip(mod["points"], card_timings):
            sent_serial = 0
            out_segments = []
            for s_idx, (seg, br_t) in enumerate(zip(c["segments"], timing["branches"])):
                clauses_out = []
                for c_idx, (st, en) in enumerate(br_t["clauses"]):
                    sent_serial += 1
                    cl_html = seg["clause_htmls"][c_idx]
                    cl_plain = re.sub(r"<[^>]+>", "", html_lib.unescape(cl_html))
                    clauses_out.append({
                        "id": f"{c['id']}_s{sent_serial}",
                        "html": cl_html,
                        "text": cl_plain,
                        "start": st,
                        "end": en,
                    })
                out_segments.append({
                    "label": seg["label"],
                    "levels": seg["levels"],
                    "depth": seg["depth"],
                    "label_start": br_t["label_start"],
                    "label_end": br_t["label_end"],
                    "html": seg["html"],
                    "clauses": clauses_out,
                })

            out_points.append({
                "id": c["id"],
                "code": c["code"],
                "num": c["num"],
                "title": c["title"],
                "priority": c["priority"],
                "question": c["question"],
                "approach": c["approach"],
                "triggers": c["triggers"],
                "lead_start": timing["lead_start"],
                "lead_end": timing["lead_end"],
                "segments": out_segments,
                "anlang_start": timing["anlang_start"],
                "anlang_end": timing["anlang_end"],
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

    verify_pol = load_pol_js_via_node()
    assert json.dumps(verify_pol["chapters47"], ensure_ascii=False) == before_47, "chapters47 mutated!"
    assert json.dumps(verify_pol["xutao16"], ensure_ascii=False) == before_xt, "xutao16 mutated!"
    assert json.dumps(verify_pol["tuijie11"], ensure_ascii=False) == before_tj, "tuijie11 mutated!"

    size_mb = POL_JS_PATH.stat().st_size / (1024 * 1024)
    total_cards = sum(len(m["points"]) for m in verify_pol["sprint5pages"])
    total_body_sents = sum(len(seg["clauses"]) for m in verify_pol["sprint5pages"] for p in m["points"] for seg in p["segments"])
    print(f"\n✅ Merged {len(verify_pol['sprint5pages'])} modules ({total_cards} cards, {total_body_sents} sentence clauses) into {POL_JS_PATH} ({size_mb:.2f} MB) with ZERO changes to chapters47/xutao16/tuijie11.")


if __name__ == "__main__":
    main()
