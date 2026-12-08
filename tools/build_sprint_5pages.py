#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
tools/build_sprint_5pages.py

将《双轨背诵接入交接包_27政治大题5页底座.md》无损解析为结构化数据源 data/sprint_5pages_source.json，
按自然意群切分为 15~32 字句级微单元（100% 保留官方规范原句并转换 {{...}} Cloze 挖空），
使用阿里云通义语音大模型播音腔 (qwen-audio-3.1-tts-flash + longanlang_v3.1) 逐卡缓存合成 44.1kHz/96kbps 音频，
并借助词级 SequenceMatcher 对齐每一分句的毫秒级起止时间戳，安全合入 data/kaoyan_data_pol.js。

后续 12.9 追加小谭《肖四速背版》Q35-HOT-* / Q36-HOT-* 时，只需向 data/sprint_5pages_source.json 的
Sprint-Q35 / Sprint-Q36 points 数组追加卡片（或使用 --append-md <file.md>），重新运行本脚本即可：
- 未变更卡片直接命中 tts_cache/sprint_cards/ 缓存，0 重复合成；
- 仅重拼变更模块的 audio_sprint/sp_qXX.mp3 并刷新 data/kaoyan_data_pol.js。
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
        "cadence": "12.8–12.14 重点滚熟套一/二，补齐套三/四",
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
    {"五重意义": "wu3 chong2 yi4 yi4"},
])


class CardCollector(ResultCallback):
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


def split_raw_cloze_to_clauses(raw_text: str) -> list[str]:
    """
    将带 {{...}} 标注的官方原句按“分点 / 完整句意”无损切分为背诵分句（防过度碎裂）：
    - 绝不在 {{...}}、括号（...）或双引号“...”内部切断，也绝不按顿号 `、` 切分并列项；
    - 一级按分点/句界（。！？；）切分；
    - 仅当单一分句纯字数 > 42 字时，才在逗号/冒号（，：）处按均衡句意适度切分（每段尽量 ≥ 15 字，不拆成 8~10 字碎片）；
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

        # 按均衡意群数量 k_parts = ceil(chunk_len / 42) 寻找最平衡且满足最小字数的逗号切点
        target_parts = max(2, (chunk_len + HARD_MAX_CHARS - 1) // HARD_MAX_CHARS)
        target_len = chunk_len / float(target_parts)

        # 用动态规划在 [s_idx, *local_softs, e_idx] 中挑选 k_parts-1 个最优切分点
        pts = [s_idx] + local_softs + [e_idx]
        m = len(pts)
        # dp[(idx, parts_used)] = (cost, prev_idx)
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
                    seg_str = raw_text[pts[prev_i]:pts[p_i]]
                    seg_len = _plain_char_len(seg_str)
                    if seg_len < MIN_CLAUSE_CHARS:
                        continue
                    # 轻微奖励冒号及承接转折（从而/因此/必须/只有/一方面）后的切分，惩罚过长段落
                    bonus = 0.0
                    tail_punct = raw_text[pts[p_i] - 1:pts[p_i]]
                    next_head = raw_text[pts[p_i]:pts[p_i] + 4]
                    if tail_punct == "：":
                        bonus -= 80.0
                    if any(next_head.startswith(kw) for kw in ("从而", "进而", "因此", "否则", "同时")):
                        bonus -= 60.0
                    overflow_pen = ((seg_len - 46) ** 2) * 3.0 if seg_len > 46 else 0.0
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
            # 若 3 段过严无法满足每段 ≥ 15 字，退化寻找最优一刀对半切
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


def build_card_tts_plan(card: dict) -> tuple[str, list[dict]]:
    """
    为每张卡片生成：
    1. 完整 TTS 文本（标题引导句 + 各分段口语文本）
    2. 按分句展开的对齐列表 [{'kind': 'lead'|'clause', 'tts_text': ...}, ...]
    """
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
    clause_plan = [{"kind": "lead", "tts_text": lead}]

    for s_idx, seg in enumerate(card.get("segments", [])):
        raw_clauses = seg.get("raw_clauses") or split_raw_cloze_to_clauses(seg.get("raw_text", ""))
        seg_spoken_parts = []
        for c_idx, cl_raw in enumerate(raw_clauses):
            cl_spoken = normalize_spoken_fragment(cl_raw, is_title=False)
            seg_spoken_parts.append(cl_spoken)
            clause_plan.append({
                "kind": "clause",
                "seg_idx": s_idx,
                "clause_idx": c_idx,
                "raw_text": cl_raw,
                "tts_text": cl_spoken,
            })
        full_seg_spoken = "".join(seg_spoken_parts).strip()
        if full_seg_spoken and not full_seg_spoken.endswith(("。", "！", "？")):
            full_seg_spoken += "。"
        if full_seg_spoken:
            seg_lines.append(full_seg_spoken)

    return "\n".join(seg_lines), clause_plan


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
    return merge_split_question_cards(cards)


def _merge_two_titles(title_a: str, title_b: str) -> str:
    """将同一问拆分为（上）/（下）的两个卡片标题合并为完整的一问标题。"""
    clean_a = re.sub(r"[（(][上下][）)]", "", title_a).strip()
    clean_b = re.sub(r"[（(][上下][）)]", "", title_b).strip()
    if "·" in clean_a and "·" in clean_b:
        prefix_a, body_a = [x.strip() for x in clean_a.split("·", 1)]
        prefix_b, body_b = [x.strip() for x in clean_b.split("·", 1)]
        if prefix_a == prefix_b:
            if "：" in body_a and "：" in body_b:
                head_a, tail_a = [x.strip() for x in body_a.split("：", 1)]
                head_b, tail_b = [x.strip() for x in body_b.split("：", 1)]
                if head_a == head_b:
                    return f"{prefix_a} · {head_a}：{tail_a}与{tail_b}"
            return f"{prefix_a} · {body_a}、{body_b}"
    return f"{clean_a}、{clean_b}"


def merge_split_question_cards(cards: list[dict]) -> list[dict]:
    """合并同一道设问被拆成 A（上）与 B（下）的相邻卡片，确保一问一卡完整陈列。"""
    merged: list[dict] = []
    i = 0
    while i < len(cards):
        cur = cards[i]
        m_a = re.match(r"^(Q\d+-S\d+-\d+)A$", cur.get("code", ""))
        if m_a and i + 1 < len(cards):
            nxt = cards[i + 1]
            stem = m_a.group(1)
            if nxt.get("code") == f"{stem}B":
                slug = stem.lower().replace("-", "_")
                merged.append({
                    "id": f"pol_sp_{slug}",
                    "code": stem,
                    "num": len(merged) + 1,
                    "title": _merge_two_titles(cur["title"], nxt["title"]),
                    "priority": cur["priority"],
                    "triggers": f"{cur['triggers']}；{nxt['triggers']}",
                    "segments": cur["segments"] + nxt["segments"],
                })
                i += 2
                continue
        cur_copy = dict(cur)
        cur_copy["num"] = len(merged) + 1
        merged.append(cur_copy)
        i += 1
    return merged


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
        if mod_id in ("Sprint-Q34", "Sprint-Q35"):
            clean_title = clean_title.replace("（12 卡）", "（8 卡）")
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
                if mod_id in ("Sprint-Q34", "Sprint-Q35"):
                    v = v.replace("前 12 张卡", "前 8 张卡（全4套8问均按完整一问合并）")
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
    if total_cards < 41:
        raise RuntimeError(f"Expected >= 41 cards in handoff doc, got {total_cards}")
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


def synthesize_card_to_cache(card: dict, tts_text: str, force: bool = False) -> tuple[Path, float, list[dict]]:
    CARD_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256(f"{MODEL_NAME}|{VOICE_NAME}|{tts_text}".encode("utf-8")).hexdigest()[:12]
    base = f"{card['code']}_{digest}"
    wav_path = CARD_CACHE_DIR / f"{base}.wav"
    meta_path = CARD_CACHE_DIR / f"{base}.json"

    if not force and wav_path.exists() and meta_path.exists() and wav_path.stat().st_size > 2000:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        if isinstance(meta.get("words"), list) and len(meta["words"]) > 0:
            return wav_path, float(meta["duration_sec"]), meta["words"]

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
            if not cb.done.wait(timeout=120):
                raise RuntimeError(f"Timeout synthesizing {card['code']}")
            if cb.err:
                raise RuntimeError(f"DashScope error on {card['code']}: {cb.err}")
            if len(cb.audio) < 2000:
                raise RuntimeError(f"Tiny audio ({len(cb.audio)} bytes) on {card['code']}")
            if not cb.words:
                raise RuntimeError(f"No word timestamps returned on {card['code']}")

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

    raise RuntimeError(f"Failed to synthesize {card['code']} after 3 attempts: {last_err}")


def stitch_module_audio(
    mod: dict,
    card_assets: list[tuple[dict, Path, float, list[dict]]],
    out_mp3: Path,
) -> tuple[float, list[tuple[float, float, list[tuple[float, float]]]]]:
    """
    将模块内所有卡片 WAV 无损拼接为单一 44.1kHz/96kbps MP3，
    同时基于词级时间戳精确对齐每张卡内 [lead, *body_clauses] 的绝对起止秒数。
    """
    out_mp3.parent.mkdir(parents=True, exist_ok=True)
    lead_frames = int(round(LEAD_PAD_SEC * SAMPLE_RATE))
    gap_frames = int(round(INTER_CARD_GAP_SEC * SAMPLE_RATE))
    tail_frames = int(round(TAIL_PAD_SEC * SAMPLE_RATE))

    pcm_chunks = [b"\x00\x00" * lead_frames]
    cursor_sec = lead_frames / float(SAMPLE_RATE)
    card_results = []

    for idx, (card, wpath, _dur, words) in enumerate(card_assets):
        with wave.open(str(wpath), "rb") as wf:
            assert wf.getnchannels() == 1 and wf.getframerate() == SAMPLE_RATE and wf.getsampwidth() == 2
            frames = wf.getnframes()
            pcm = wf.readframes(frames)
        dur = frames / float(SAMPLE_RATE)

        plan = card["_clause_plan"]
        local_spans = _align_batch_words_to_clauses(words, plan)
        assert len(local_spans) == len(plan), f"{card['code']}: span count mismatch"

        abs_spans = []
        for l_st, l_en in local_spans:
            a_st = round(cursor_sec + max(0.0, l_st), 3)
            a_en = round(cursor_sec + min(dur, max(l_st + 0.08, l_en)), 3)
            if abs_spans and a_st < abs_spans[-1][1] + 0.005:
                a_st = round(abs_spans[-1][1] + 0.008, 3)
                a_en = max(a_st + 0.08, a_en)
            abs_spans.append((a_st, a_en))

        card_start = round(abs_spans[0][0], 3)
        card_end = round(max(abs_spans[-1][1], cursor_sec + dur), 3)
        card_results.append((card_start, card_end, abs_spans))

        pcm_chunks.append(pcm)
        cursor_sec += dur
        if idx < len(card_assets) - 1:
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
    return total_dur, card_results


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
    parser = argparse.ArgumentParser(description="Build Sprint-Q34..Q38 (5-page base) sentence-segmented data & broadcast audio")
    parser.add_argument("--handoff", type=Path, default=DEFAULT_HANDOFF_MD, help="Path to handoff markdown")
    parser.add_argument("--append-md", type=Path, default=None, help="Optional HOT cards markdown to append to Q35/Q36")
    parser.add_argument("--from-source", action="store_true", help="Read existing data/sprint_5pages_source.json instead of reparsing handoff md")
    parser.add_argument("--only-module", action="append", default=[], help="Restrict update/synthesis to specific module_id(s), e.g. Sprint-Q34, leaving all other modules untouched")
    parser.add_argument("--dry-run", action="store_true", help="Parse & validate Cloze/clause splitting without calling TTS API")
    parser.add_argument("--force-tts", action="store_true", help="Ignore card WAV cache and re-synthesize")
    parser.add_argument("--workers", type=int, default=3, help="Parallel DashScope synthesis workers")
    args = parser.parse_args()

    only_mods = {m.strip() for m in (args.only_module or []) if m.strip()}

    if args.from_source and SOURCE_JSON.exists():
        modules = json.loads(SOURCE_JSON.read_text(encoding="utf-8"))
        print(f"Loaded {len(modules)} modules from {SOURCE_JSON}")
    else:
        modules = parse_handoff_markdown(args.handoff)
        print(f"Parsed {len(modules)} modules ({sum(len(m['points']) for m in modules)} cards) from {args.handoff}")

    if args.append_md:
        modules = append_hot_cards_from_md(modules, args.append_md)

    target_modules = [m for m in modules if not only_mods or m["module_id"] in only_mods]
    if only_mods and not target_modules:
        raise ValueError(f"--only-module {sorted(only_mods)} matched zero modules!")

    total_clauses = 0
    for mod in target_modules:
        for idx, card in enumerate(mod["points"], 1):
            card["num"] = idx
            for seg in card["segments"]:
                raw_clauses = split_raw_cloze_to_clauses(seg["raw_text"])
                seg["raw_clauses"] = raw_clauses
                seg["html"] = convert_cloze_to_html(seg["raw_text"])
                seg["clause_htmls"] = [convert_cloze_to_html(rc) for rc in raw_clauses]
                total_clauses += len(raw_clauses)
            tts_text, clause_plan = build_card_tts_plan(card)
            card["tts_text"] = tts_text
            card["_clause_plan"] = clause_plan

    if args.dry_run:
        for mod in target_modules:
            mod_cl = sum(len(seg["raw_clauses"]) for c in mod["points"] for seg in c["segments"])
            print(f"\n=== {mod['module_id']}: {mod['title']} ({len(mod['points'])} cards, {mod_cl} body clauses) ===")
            for c in mod["points"]:
                print(f"  [{c['code']}] {c['title']} | {c['priority']}")
                for seg in c["segments"]:
                    for ci, rc in enumerate(seg["raw_clauses"], 1):
                        print(f"    {seg['label']}-{ci} ({_plain_char_len(rc)}字): {rc}")
        print(f"\n[DRY RUN] Verified {total_clauses} body clauses across {sum(len(m['points']) for m in target_modules)} cards with 100% verbatim round-trip.")
        return

    # Save clean source JSON: when --only-module is set, preserve untouched modules verbatim from existing SOURCE_JSON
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
            c_copy = {k: v for k, v in c.items() if k != "_clause_plan"}
            c_copy["segments"] = [
                {"label": s["label"], "raw_text": s["raw_text"], "html": s["html"]}
                for s in c["segments"]
            ]
            m_copy["points"].append(c_copy)
        clean_source.append(m_copy)

    SOURCE_JSON.parent.mkdir(parents=True, exist_ok=True)
    SOURCE_JSON.write_text(json.dumps(clean_source, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Saved source definition -> {SOURCE_JSON}")

    # Synthesize cards in parallel only for target_modules (with cache hit when words already exist)
    all_cards = [c for mod in target_modules for c in mod["points"]]
    synth_map: dict[str, tuple[Path, float, list[dict]]] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        fut_to_code = {
            pool.submit(synthesize_card_to_cache, c, c["tts_text"], args.force_tts): c["code"]
            for c in all_cards
        }
        for fut in concurrent.futures.as_completed(fut_to_code):
            code = fut_to_code[fut]
            wpath, dur, words = fut.result()
            synth_map[code] = (wpath, dur, words)
            print(f"  [OK] {code} ({dur:.2f}s, {len(words)} words)", flush=True)

    cur_pol = load_pol_js_via_node()
    existing_pol_sprint_by_id = {m["module_id"]: m for m in (cur_pol.get("sprint5pages") or [])}

    # Stitch each target module & align every clause; preserve non-target modules verbatim
    sprint_out_modules = []
    for mod in modules:
        if only_mods and mod["module_id"] not in only_mods:
            if mod["module_id"] not in existing_pol_sprint_by_id:
                raise RuntimeError(f"Missing existing module {mod['module_id']} in kaoyan_data_pol.js")
            sprint_out_modules.append(existing_pol_sprint_by_id[mod["module_id"]])
            continue

        card_assets = []
        for c in mod["points"]:
            wpath, dur, words = synth_map[c["code"]]
            card_assets.append((c, wpath, dur, words))

        out_mp3 = REPO_DIR / mod["audio"]
        total_dur, card_results = stitch_module_audio(mod, card_assets, out_mp3)
        print(f"  -> Stitched {out_mp3.name}: {total_dur:.2f}s ({len(card_results)} cards)", flush=True)

        out_points = []
        for c, (c_start, c_end, abs_spans) in zip(mod["points"], card_results):
            lead_st, lead_en = abs_spans[0]
            plan = c["_clause_plan"]
            seg_clause_map: dict[int, list[dict]] = {}
            sent_serial = 0
            for item, (st, en) in zip(plan, abs_spans):
                if item["kind"] != "clause":
                    continue
                sent_serial += 1
                s_idx = item["seg_idx"]
                c_idx = item["clause_idx"]
                cl_html = c["segments"][s_idx]["clause_htmls"][c_idx]
                cl_plain = re.sub(r"<[^>]+>", "", html_lib.unescape(cl_html))
                seg_clause_map.setdefault(s_idx, []).append({
                    "id": f"{c['id']}_s{sent_serial}",
                    "html": cl_html,
                    "text": cl_plain,
                    "start": st,
                    "end": en,
                })

            out_segments = []
            for s_idx, seg in enumerate(c["segments"]):
                out_segments.append({
                    "label": seg["label"],
                    "html": seg["html"],
                    "clauses": seg_clause_map.get(s_idx, []),
                })

            out_points.append({
                "id": c["id"],
                "code": c["code"],
                "num": c["num"],
                "title": c["title"],
                "priority": c["priority"],
                "triggers": c["triggers"],
                "lead_start": lead_st,
                "lead_end": lead_en,
                "segments": out_segments,
                "anlang_start": c_start,
                "anlang_end": c_end,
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
    before_untouched = {
        mid: json.dumps(existing_pol_sprint_by_id[mid], ensure_ascii=False)
        for mid in existing_pol_sprint_by_id
        if only_mods and mid not in only_mods
    }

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
    verify_by_id = {m["module_id"]: m for m in verify_pol["sprint5pages"]}
    for mid, before_str in before_untouched.items():
        assert json.dumps(verify_by_id[mid], ensure_ascii=False) == before_str, f"{mid} mutated!"

    size_mb = POL_JS_PATH.stat().st_size / (1024 * 1024)
    total_cards = sum(len(m["points"]) for m in verify_pol["sprint5pages"])
    total_body_sents = sum(len(seg["clauses"]) for m in verify_pol["sprint5pages"] for p in m["points"] for seg in p["segments"])
    print(f"\n✅ Merged {len(verify_pol['sprint5pages'])} modules ({total_cards} cards, {total_body_sents} sentence clauses) into {POL_JS_PATH} ({size_mb:.2f} MB) with ZERO changes to chapters47/xutao16/tuijie11.")


if __name__ == "__main__":
    main()
