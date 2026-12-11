#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
tools/build_sprint_5pages.py

将《双轨背诵接入交接包_苏一助记小图图_B版全5科40问.md》无损解析为「版本 B · 纵向分层导图卡」数据源 data/sprint_5pages_source.json：
- 严格保留 Sprint-Q34 至 Sprint-Q38（每科 8 张卡，共 40 张纯【助记小图图】卡片）；
- 严格保留「1 级主干 → 2 级分支 → 3 级叶子（含可选小分组）」多级嵌套树，绝不拍平、绝不改写原文、绝不掺入长篇参考答案；
- 将 {{关键词}} 无损转换为 <strong class="xt-keyword cloze" ...> 挖空标记；
- 听觉轨使用阿里云通义语音大模型播音腔 (qwen-audio-3.1-tts-flash + longanlang_v3.1)，
  按【助记小图图】树状顺序（标题 → 一级主干 → 二级分支与引导词 → 叶子短句，自动过滤 {{}} 与 【】）逐卡缓存合成并对齐每个节点的毫秒级时间戳，
  无损合入 data/kaoyan_data_pol.js（严禁改动 chapters47 / xutao16 / tuijie11）。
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

DEFAULT_HANDOFF_MD = Path(r"D:\AAA考研\政治复习助手\outputs\知识框架\双轨背诵接入交接包_苏一助记小图图_B版全5科40问.md")
SOURCE_JSON = REPO_DIR / "data" / "sprint_5pages_source.json"
POL_JS_PATH = REPO_DIR / "data" / "kaoyan_data_pol.js"
AUDIO_OUT_DIR = REPO_DIR / "audio_sprint"
CARD_CACHE_DIR = REPO_DIR / "tts_cache" / "sprint_b_cards"

MODEL_NAME = "qwen-audio-3.1-tts-flash"
VOICE_NAME = "longanlang_v3.1"
SAMPLE_RATE = 44100
LEAD_PAD_SEC = 0.08
INTER_CARD_GAP_SEC = 0.75
TAIL_PAD_SEC = 0.25

IRON_RULE_DEFAULT = "苏一【助记小图图】B版纵向分层导图卡：先看设问与思路，再按 1/2/3/4 主干卡折叠自测、点击红字挖空、极速导图听背。"

MODULE_META_DEFAULTS = {
    "Sprint-Q34": {
        "day": 1,
        "question_num": 34,
        "subject": "马原",
        "cadence": "优先滚熟套一/二，再过套三/四",
        "audio": "audio_sprint/sp_q34.mp3",
    },
    "Sprint-Q35": {
        "day": 2,
        "question_num": 35,
        "subject": "新思想",
        "cadence": "优先滚熟套一/二，再过套三/四",
        "audio": "audio_sprint/sp_q35.mp3",
    },
    "Sprint-Q36": {
        "day": 3,
        "question_num": 36,
        "subject": "史纲",
        "cadence": "优先滚熟套一/二，再过套三/四",
        "audio": "audio_sprint/sp_q36.mp3",
    },
    "Sprint-Q37": {
        "day": 4,
        "question_num": 37,
        "subject": "思法",
        "cadence": "优先滚熟套一/二，再过套三/四",
        "audio": "audio_sprint/sp_q37.mp3",
    },
    "Sprint-Q38": {
        "day": 5,
        "question_num": 38,
        "subject": "当代",
        "cadence": "优先滚熟套一/二，再过套三/四",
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
    {"有啥作用": "you3 sha2 zuo4 yong4"},
    {"做了啥": "zuo4 le5 sha2"},
    {"干了啥": "gan4 le5 sha2"},
])

CN_ORD = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"]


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
    """将 {{关键词}} 无损转换为 <strong class="xt-keyword cloze" ...>，并处理行内 **加粗**，校验纯文本 100% 一致。"""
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
    # 校验无 {{...}} 时的纯文本一致性
    expected_plain = pattern.sub(r"\1", raw_text)
    actual_plain = html_lib.unescape(re.sub(r"<[^>]+>", "", result_html))
    if actual_plain != expected_plain:
        raise ValueError(f"Cloze round-trip mismatch:\n  expected: {expected_plain}\n  actual:   {actual_plain}")
    # 清理标题或《**中俄美元首和平宣言**》残留的成对 Markdown **
    result_html = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", result_html)
    return result_html


def _plain_no_cloze(raw_text: str) -> str:
    s = re.sub(r"\{\{(.+?)\}\}", r"\1", raw_text)
    s = re.sub(r"\*\*([^*]+)\*\*", r"\1", s)
    return s.strip()


def _extract_heading_and_annotations(raw_line: str) -> dict:
    """
    解析 `- **标题**（引导词：...）/（联动：...）/（右侧大括号汇总：...）`：
    保留完整正文不改写，拆出主标题 text、引导词/备注 bridge、以及联动徽章 link。
    """
    s = raw_line.strip()
    is_italic_note = False
    if s.startswith("*(") and s.endswith(")*"):
        is_italic_note = True
        s = s[2:-2].strip()

    # 提取主体加粗（如 **1. 相互区别** 或 **签订**《**中俄美元首和平宣言**》）
    head_raw = s
    suffix_notes = []

    m_head = re.match(r"^\*\*(.+?)\*\*(.*)$", s)
    if m_head and "《**" not in s:
        head_raw = m_head.group(1).strip()
        tail = m_head.group(2).strip()
    else:
        head_raw = re.sub(r"\*\*([^*]+)\*\*", r"\1", s).strip()
        tail = ""

    bridge_parts = []
    link_parts = []

    if tail:
        # 遍历尾部的括号标注（可能含 1~2 个中文括号块）
        pos = 0
        n = len(tail)
        while pos < n:
            if tail[pos] in "（(":
                depth = 1
                j = pos + 1
                while j < n and depth > 0:
                    if tail[j] in "（(":
                        depth += 1
                    elif tail[j] in "）)":
                        depth -= 1
                    j += 1
                inner = tail[pos + 1:j - 1].strip() if depth == 0 else tail[pos + 1:].strip()
                inner = inner.replace("`", "")
                if inner.startswith("联动箭头：") or inner.startswith("联动："):
                    link_parts.append(re.sub(r"^联动(?:箭头)?[：:]\s*", "", inner))
                elif inner.startswith("引导词："):
                    bridge_parts.append(re.sub(r"^引导词[：:]\s*", "", inner))
                elif inner.startswith("右侧大括号汇总标注：") or inner.startswith("右大括号汇总："):
                    val = re.sub(r"^右(?:侧)?大括号汇总(?:标注)?[：:]\s*", "", inner)
                    bridge_parts.append(f"汇总：{val}")
                elif inner.startswith("上方提示："):
                    bridge_parts.append(re.sub(r"^上方提示[：:]\s*", "", inner))
                elif inner.startswith("总括：") or inner.startswith("助记："):
                    bridge_parts.append(inner)
                else:
                    # 普通语义后缀仍属于标题本身（如 助记 等）
                    head_raw = f"{head_raw}（{inner}）"
                pos = j
            else:
                rest_ch = tail[pos]
                if rest_ch not in " ：:":
                    head_raw += rest_ch
                pos += 1

    # 清理标题末尾多余冒号（保留如“是什么？”的问号）
    head_display = head_raw.strip()
    bridge_raw = " · ".join(bridge_parts)
    link_raw = " · ".join(link_parts)
    return {
        "raw": head_display,
        "html": convert_cloze_to_html(head_display),
        "plain": _plain_no_cloze(head_display),
        "bridge_raw": bridge_raw,
        "bridge_html": convert_cloze_to_html(bridge_raw) if bridge_raw else "",
        "link_raw": link_raw,
        "link_html": convert_cloze_to_html(link_raw) if link_raw else "",
        "is_italic_note": is_italic_note,
    }


def _parse_leaf(raw_line: str) -> dict:
    """
    解析叶子短句，分离：
    - cue: 开头的 【...】 加粗提示词（含 ①【注入确定性】 中的【...】）
    - link: 末尾的 （联动：可以接...） 绿色虚线徽章
    - text: 完整保留的原文短句（含 {{...}}）
    """
    s = raw_line.strip()
    is_note = False
    if s.startswith("*(") and s.endswith(")*"):
        is_note = True
        s = s[2:-2].strip()

    s = re.sub(r"\*\*([^*]+)\*\*", r"\1", s)
    link_raw = ""
    m_link = re.search(r"（联动[：:]\s*(.+?)）\s*$", s)
    if m_link:
        link_raw = m_link.group(1).strip()
        s = s[:m_link.start()].strip()

    cue = ""
    text_body = s
    # 情况1：【发展】①高质量发展
    m_cue1 = re.match(r"^(【[^】]+】)\s*(.+)$", s)
    if m_cue1:
        cue = m_cue1.group(1).strip()
        text_body = m_cue1.group(2).strip()
    else:
        # 情况2：①【注入确定性】中国始终践行...
        m_cue2 = re.match(r"^([①②③④⑤]\s*【[^】]+】)\s*(.+)$", s)
        if m_cue2:
            cue = m_cue2.group(1).strip()
            text_body = m_cue2.group(2).strip()

    return {
        "cue": cue,
        "text_raw": text_body,
        "text_html": convert_cloze_to_html(text_body),
        "text_plain": _plain_no_cloze(f"{cue} {text_body}".strip() if cue else text_body),
        "link_raw": link_raw,
        "link_html": convert_cloze_to_html(link_raw) if link_raw else "",
        "is_note": is_note,
    }


def _build_nested_tree_from_lines(tree_lines: list[tuple[int, str]]) -> tuple[list[dict], list[dict]]:
    """
    从带缩进的 `- ...` 树行构造严格的 1级(L1) -> 2级(L2) -> 3级(L3/Leaf) 树。
    """
    root = {"indent": -1, "raw": "", "children": []}
    stack = [root]
    for indent, content in tree_lines:
        node = {"indent": indent, "raw": content, "children": []}
        while len(stack) > 1 and stack[-1]["indent"] >= indent:
            stack.pop()
        stack[-1]["children"].append(node)
        stack.append(node)

    pre_links = []
    l1_branches = []

    for top in root["children"]:
        raw_top = top["raw"]
        if "（前置联动）" in raw_top:
            clean_pre = re.sub(r"\*\*（前置联动）\*\*[：:]\s*", "", raw_top).strip()
            pre_links.append({
                "raw": clean_pre,
                "html": convert_cloze_to_html(clean_pre),
                "plain": _plain_no_cloze(clean_pre),
            })
            continue

        parsed_l1 = _extract_heading_and_annotations(raw_top)
        m_num = re.match(r"^(\d+)\.\s*(.+)$", parsed_l1["raw"])
        if m_num:
            l1_idx = int(m_num.group(1))
            l1_title_raw = m_num.group(2).strip()
        else:
            l1_idx = len(l1_branches) + 1
            l1_title_raw = parsed_l1["raw"]

        l1_items = []
        for child in top["children"]:
            if child["children"]:
                # 二级分支子分区 (.l2-box)
                parsed_l2 = _extract_heading_and_annotations(child["raw"])
                sub_items = []
                for gchild in child["children"]:
                    if gchild["children"]:
                        # 三级嵌套小分组 (.l3-group) — 绝不拍平
                        parsed_l3 = _extract_heading_and_annotations(gchild["raw"])
                        l3_leaves = [_parse_leaf(gg["raw"]) for gg in gchild["children"]]
                        sub_items.append({
                            "kind": "l3_group",
                            "title_raw": parsed_l3["raw"],
                            "title_html": parsed_l3["html"],
                            "title_plain": parsed_l3["plain"],
                            "bridge_raw": parsed_l3["bridge_raw"],
                            "bridge_html": parsed_l3["bridge_html"],
                            "link_raw": parsed_l3["link_raw"],
                            "link_html": parsed_l3["link_html"],
                            "leaves": l3_leaves,
                        })
                    else:
                        leaf = _parse_leaf(gchild["raw"])
                        leaf["kind"] = "leaf"
                        sub_items.append(leaf)
                l1_items.append({
                    "kind": "l2_box",
                    "title_raw": parsed_l2["raw"],
                    "title_html": parsed_l2["html"],
                    "title_plain": parsed_l2["plain"],
                    "bridge_raw": parsed_l2["bridge_raw"],
                    "bridge_html": parsed_l2["bridge_html"],
                    "link_raw": parsed_l2["link_raw"],
                    "link_html": parsed_l2["link_html"],
                    "items": sub_items,
                })
            else:
                leaf = _parse_leaf(child["raw"])
                leaf["kind"] = "leaf"
                l1_items.append(leaf)

        l1_branches.append({
            "idx": l1_idx,
            "title_raw": l1_title_raw,
            "title_html": convert_cloze_to_html(l1_title_raw),
            "title_plain": _plain_no_cloze(l1_title_raw),
            "bridge_raw": parsed_l1["bridge_raw"],
            "bridge_html": parsed_l1["bridge_html"],
            "link_raw": parsed_l1["link_raw"],
            "link_html": parsed_l1["link_html"],
            "items": l1_items,
        })

    return pre_links, l1_branches


def parse_cards_from_section(section_text: str) -> list[dict]:
    card_pat = re.compile(
        r"^####\s+`([A-Z0-9-]+)`\s+(.+?)\s+`\[(.+?)\]`\s*$([\s\S]*?)(?=^####\s+`|^###\s+模块|\Z)",
        re.M,
    )
    cards = []
    for idx, m in enumerate(card_pat.finditer(section_text), 1):
        code = m.group(1).strip()
        title = m.group(2).strip()
        priority = m.group(3).strip()
        body = m.group(4)

        question = ""
        approach = ""
        tree_lines: list[tuple[int, str]] = []
        in_tree = False

        for raw_line in body.splitlines():
            stripped = raw_line.strip()
            if not stripped or stripped.startswith(">") or stripped == "---":
                continue
            if not in_tree:
                q_m = re.match(r"^-\s+\*\*原题设问\*\*[：:]\s*(.+)$", stripped)
                if q_m:
                    question = q_m.group(1).strip()
                    continue
                a_m = re.match(r"^-\s+\*\*解题思路\*\*[：:]\s*(.+)$", stripped)
                if a_m:
                    approach = a_m.group(1).strip()
                    continue
                if re.match(r"^-\s+\*\*导图主干\*\*[：:]\s*$", stripped):
                    in_tree = True
                    continue
                raise ValueError(f"Unrecognized header line inside card {code}: {stripped}")
            else:
                lead_spaces = len(raw_line) - len(raw_line.lstrip(" "))
                item_m = re.match(r"^-\s+(.+)$", stripped)
                if not item_m:
                    raise ValueError(f"Expected bullet inside 导图主干 of {code}: {raw_line}")
                tree_lines.append((lead_spaces, item_m.group(1).strip()))

        if not question or not approach:
            raise ValueError(f"Missing question or approach in card {code}")
        if not tree_lines:
            raise ValueError(f"Missing 导图主干 in card {code}")

        pre_links, branches = _build_nested_tree_from_lines(tree_lines)
        if not branches:
            raise ValueError(f"No L1 branches parsed in card {code}")

        slug = code.lower().replace("-", "_")
        cards.append({
            "id": f"pol_sp_{slug}",
            "code": code,
            "num": idx,
            "title": title,
            "priority": priority,
            "question": question,
            "approach": approach,
            "pre_links": pre_links,
            "branches": branches,
        })
    return cards


def parse_handoff_markdown(md_path: Path) -> list[dict]:
    md = md_path.read_text(encoding="utf-8").replace("\r\n", "\n")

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
        cards = parse_cards_from_section(sec_body)
        modules.append({
            "id": f"pol_sp_q{meta['question_num']}",
            "module_id": mod_id,
            "day": meta["day"],
            "question_num": meta["question_num"],
            "subject": meta["subject"],
            "title": clean_title,
            "subtitle": meta["cadence"],
            "cadence": meta["cadence"],
            "iron_rule": IRON_RULE_DEFAULT,
            "audio": meta["audio"],
            "points": cards,
        })

    expected_order = ["Sprint-Q34", "Sprint-Q35", "Sprint-Q36", "Sprint-Q37", "Sprint-Q38"]
    got_order = [x["module_id"] for x in modules]
    if got_order != expected_order:
        raise RuntimeError(f"Module order mismatch: expected {expected_order}, got {got_order}")
    for mod in modules:
        if len(mod["points"]) != 8:
            raise RuntimeError(f"{mod['module_id']} expected 8 cards, got {len(mod['points'])}")
    return modules


def _clean_tts_text(raw: str) -> str:
    """将导图文本清洗为自然流畅的极速听背口语脚本（过滤 {{ }} 与 【】 符号，规范省略号与序号）。"""
    t = re.sub(r"\{\{(.+?)\}\}", r"\1", raw)
    t = re.sub(r"\*\*([^*]+)\*\*", r"\1", t)
    t = t.replace("`", "")
    t = re.sub(r"【([^】]+)】", r"，\1，", t)
    t = t.replace("【", "").replace("】", "")
    t = t.replace("？", "，").replace("?", "，")
    t = re.sub(r"是…+的需要/有利于…+", "是什么的需要，有利于什么", t)
    t = re.sub(r"……", "什么", t)
    t = re.sub(r"\.{3,}", "什么", t)
    t = re.sub(r"…+", "什么", t)
    t = re.sub(r"\s*[→⇢↓]+\s*", "，", t)
    t = re.sub(r"—\[([^\]]+)\][→]+", r"\1，", t)
    t = t.replace("①", "，一，").replace("②", "，二，").replace("③", "，三，").replace("④", "，四，").replace("⑤", "，五，")
    t = re.sub(r"[（(](\d+)[）)]", lambda m: f"，{CN_ORD[int(m.group(1))] if int(m.group(1)) <= 10 else m.group(1)}是，", t)
    t = re.sub(r"(\d+)\.\s*", lambda m: f"，{CN_ORD[int(m.group(1))] if int(m.group(1)) <= 10 else m.group(1)}，", t)
    t = re.sub(r"\s*/\s*", "，", t)
    t = t.replace("：", "，").replace(":", "，").replace("—", "，")
    t = t.replace("（", "，").replace("）", "，").replace("(", "，").replace(")", "，")
    t = t.replace("\u3000", "，")
    t = re.sub(r"[“”\"']", "", t)
    t = re.sub(r"[，,、\s]{2,}", "，", t).strip("，。、 ")
    return f"{t}。" if t else "略。"


def _title_spoken(title: str) -> str:
    t = re.sub(r"\*\*([^*]+)\*\*", r"\1", title).strip()
    t = t.replace("问1", "问一").replace("问2", "问二").replace("问3", "问三").replace("问4", "问四")
    t = re.sub(r"\s*·\s*", "，", t)
    t = re.sub(r"\s*/\s*", "，", t)
    t = re.sub(r"[（(]([^）)]+)[）)]", r"\1", t)
    t = re.sub(r"[“”`]", "", t)
    t = re.sub(r"[，,]{2,}", "，", t).strip("，。、 ")
    return f"{t}。"


def _subhead_spoken(title_plain: str, bridge_raw: str) -> str:
    core = title_plain
    if re.match(r"^\(\d+\)\s*", core):
        m = re.match(r"^\((\d+)\)\s*(.+)$", core)
        n = int(m.group(1))
        ord_txt = CN_ORD[n] if n <= 10 else str(n)
        core = f"{ord_txt}是，{m.group(2)}"
    combined = f"{core}，{bridge_raw}" if bridge_raw else core
    return _clean_tts_text(combined)


def build_card_tts_queue(card: dict) -> list[dict]:
    """
    严格按照【助记小图图】树状顺序生成听背脚本队列：
    标题 -> 一级主干(第一/二/...) -> [二级分支+引导词 -> [三级小分组] -> 叶子短句]
    并为每个叶子预先分配唯一 dom id（同时赋值回树节点）。
    """
    queue: list[dict] = []
    node_serial = 0

    def next_id(prefix: str) -> str:
        nonlocal node_serial
        node_serial += 1
        return f"{card['id']}_{prefix}_{node_serial}"

    # 1. 卡片标题
    lead_id = f"{card['id']}_lead"
    queue.append({
        "kind": "title",
        "dom_id": lead_id,
        "tts_text": _title_spoken(card["title"]),
        "text": card["title"],
        "target_ref": card,
        "field": "lead",
    })

    # 2. 按树状顺序展开 1级主干 -> 2级分支 -> 3级叶子
    for l1 in card["branches"]:
        l1_ord = CN_ORD[l1["idx"]] if l1["idx"] < len(CN_ORD) else str(l1["idx"])
        l1_parts = [f"第{l1_ord}，{l1['title_plain']}"]
        if l1.get("bridge_raw"):
            l1_parts.append(l1["bridge_raw"])
        l1_id = next_id("l1")
        l1["tts_id"] = l1_id
        queue.append({
            "kind": "l1",
            "dom_id": l1_id,
            "tts_text": _clean_tts_text("，".join(l1_parts)),
            "text": f"{l1['idx']}. {l1['title_plain']}",
            "target_ref": l1,
            "field": "tts",
        })

        for item in l1["items"]:
            if item["kind"] == "l2_box":
                l2_id = next_id("l2")
                item["tts_id"] = l2_id
                queue.append({
                    "kind": "l2",
                    "dom_id": l2_id,
                    "tts_text": _subhead_spoken(item["title_plain"], item.get("bridge_raw", "")),
                    "text": item["title_plain"],
                    "target_ref": item,
                    "field": "tts",
                })
                for sub in item["items"]:
                    if sub["kind"] == "l3_group":
                        l3_id = next_id("l3")
                        sub["tts_id"] = l3_id
                        queue.append({
                            "kind": "l3",
                            "dom_id": l3_id,
                            "tts_text": _subhead_spoken(sub["title_plain"], sub.get("bridge_raw", "")),
                            "text": sub["title_plain"],
                            "target_ref": sub,
                            "field": "tts",
                        })
                        for lf in sub["leaves"]:
                            lf_id = next_id("lf")
                            lf["id"] = lf_id
                            lf["tts_id"] = lf_id
                            raw_spoken = f"{lf['cue']}，{lf['text_raw']}" if lf.get("cue") else lf["text_raw"]
                            queue.append({
                                "kind": "leaf",
                                "dom_id": lf_id,
                                "tts_text": _clean_tts_text(raw_spoken),
                                "text": lf["text_plain"],
                                "target_ref": lf,
                                "field": "tts",
                            })
                    else:
                        lf = sub
                        lf_id = next_id("lf")
                        lf["id"] = lf_id
                        lf["tts_id"] = lf_id
                        raw_spoken = f"{lf['cue']}，{lf['text_raw']}" if lf.get("cue") else lf["text_raw"]
                        queue.append({
                            "kind": "leaf",
                            "dom_id": lf_id,
                            "tts_text": _clean_tts_text(raw_spoken),
                            "text": lf["text_plain"],
                            "target_ref": lf,
                            "field": "tts",
                        })
            else:
                lf = item
                lf_id = next_id("lf")
                lf["id"] = lf_id
                lf["tts_id"] = lf_id
                raw_spoken = f"{lf['cue']}，{lf['text_raw']}" if lf.get("cue") else lf["text_raw"]
                queue.append({
                    "kind": "leaf",
                    "dom_id": lf_id,
                    "tts_text": _clean_tts_text(raw_spoken),
                    "text": lf["text_plain"],
                    "target_ref": lf,
                    "field": "tts",
                })

    return queue


def synthesize_card_to_cache(card: dict, queue: list[dict], force: bool = False) -> tuple[Path, float, list[dict]]:
    CARD_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    tts_lines = [q["tts_text"] for q in queue]
    script = "\n".join(tts_lines)
    digest = hashlib.sha256(f"{MODEL_NAME}|{VOICE_NAME}|b_v1|{script}".encode("utf-8")).hexdigest()[:14]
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
            for ln in tts_lines:
                syn.streaming_call(ln)
            syn.streaming_complete()
            if not cb.done.wait(timeout=90):
                raise RuntimeError(f"Timeout synthesizing {card['code']}")
            if cb.err:
                raise RuntimeError(f"DashScope error on {card['code']}: {cb.err}")
            if len(cb.audio) < 1500:
                raise RuntimeError(f"Tiny audio ({len(cb.audio)} bytes) on {card['code']}")
            if not cb.words:
                raise RuntimeError(f"No word timestamps returned on {card['code']}")

            with tempfile.TemporaryDirectory(prefix="sp_b_") as tmpd:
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
                        "tts_text": script,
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
) -> float:
    out_mp3.parent.mkdir(parents=True, exist_ok=True)
    lead_frames = int(round(LEAD_PAD_SEC * SAMPLE_RATE))
    gap_frames = int(round(INTER_CARD_GAP_SEC * SAMPLE_RATE))
    tail_frames = int(round(TAIL_PAD_SEC * SAMPLE_RATE))

    pcm_chunks = [b"\x00\x00" * lead_frames]
    cursor_sec = lead_frames / float(SAMPLE_RATE)

    for idx, (card, wpath, _dur, words) in enumerate(card_assets):
        with wave.open(str(wpath), "rb") as wf:
            assert wf.getnchannels() == 1 and wf.getframerate() == SAMPLE_RATE and wf.getsampwidth() == 2
            frames = wf.getnframes()
            pcm = wf.readframes(frames)
        dur = frames / float(SAMPLE_RATE)

        queue = card["_tts_queue"]
        local_spans = _align_batch_words_to_clauses(words, queue)
        assert len(local_spans) == len(queue), f"{card['code']}: queue alignment mismatch"

        abs_spans = []
        for q_item, (l_st, l_en) in zip(queue, local_spans):
            a_st = round(cursor_sec + max(0.0, l_st), 3)
            a_en = round(cursor_sec + min(dur, max(l_st + 0.08, l_en)), 3)
            if abs_spans and a_st < abs_spans[-1][1] + 0.005:
                a_st = round(abs_spans[-1][1] + 0.008, 3)
                a_en = max(a_st + 0.08, a_en)
            abs_spans.append((a_st, a_en))

            ref = q_item["target_ref"]
            if q_item["field"] == "lead":
                ref["lead_start"] = a_st
                ref["lead_end"] = a_en
            else:
                ref["start"] = a_st
                ref["end"] = a_en

        card["anlang_start"] = round(abs_spans[0][0], 3)
        card["anlang_end"] = round(max(abs_spans[-1][1], cursor_sec + dur), 3)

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
    return float(probe_out.strip())


def load_pol_js_via_node() -> dict:
    js = (
        "const fs=require('fs'), vm=require('vm');"
        "const ctx={window:{}};"
        f"vm.runInNewContext(fs.readFileSync({json.dumps(str(POL_JS_PATH))}, 'utf8'), ctx);"
        "process.stdout.write(JSON.stringify(ctx.window.KAOYAN_POL_DATA));"
    )
    raw = subprocess.check_output(["node", "-e", js], text=True, encoding="utf-8")
    return json.loads(raw)


def _strip_private_keys(obj):
    if isinstance(obj, list):
        return [_strip_private_keys(x) for x in obj]
    if isinstance(obj, dict):
        return {k: _strip_private_keys(v) for k, v in obj.items() if not k.startswith("_") and k != "target_ref"}
    return obj


def main():
    parser = argparse.ArgumentParser(description="Build Sprint-Q34..Q38 (Su Yi B-version Mindmap Cards) & TTS audio")
    parser.add_argument("--handoff", type=Path, default=DEFAULT_HANDOFF_MD, help="Path to Su Yi B-version markdown")
    parser.add_argument("--dry-run", action="store_true", help="Parse & validate tree/cloze/TTS queues without calling API")
    parser.add_argument("--force-tts", action="store_true", help="Ignore card WAV cache and re-synthesize")
    parser.add_argument("--workers", type=int, default=3, help="Parallel DashScope synthesis workers")
    args = parser.parse_args()

    modules = parse_handoff_markdown(args.handoff)
    print(f"Parsed {len(modules)} modules ({sum(len(m['points']) for m in modules)} cards) from {args.handoff}")

    total_nodes = 0
    for mod in modules:
        for card in mod["points"]:
            q = build_card_tts_queue(card)
            card["_tts_queue"] = q
            total_nodes += len(q)

    if args.dry_run:
        for mod in modules:
            l1_cnt = sum(len(c["branches"]) for c in mod["points"])
            l2_cnt = sum(sum(1 for it in b["items"] if it["kind"] == "l2_box") for c in mod["points"] for b in c["branches"])
            q_cnt = sum(len(c["_tts_queue"]) for c in mod["points"])
            print(f"\n=== {mod['module_id']}: {mod['title']} (8 cards, {l1_cnt} L1, {l2_cnt} L2, {q_cnt} TTS nodes) ===")
            for c in mod["points"]:
                print(f"  [{c['code']}] {c['title']} ({len(c['branches'])} L1, {len(c['_tts_queue'])} spoken nodes)")
                for qi, q in enumerate(c["_tts_queue"][:8]):
                    print(f"    [{q['kind']}] {q['tts_text']}")
        print(f"\n[DRY RUN] Verified 40 cards & {total_nodes} spoken tree nodes with 100% verbatim nesting & cloze round-trip.")
        return

    # Save clean source JSON
    clean_source = _strip_private_keys(modules)
    SOURCE_JSON.parent.mkdir(parents=True, exist_ok=True)
    SOURCE_JSON.write_text(json.dumps(clean_source, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Saved source definition -> {SOURCE_JSON}")

    # Synthesize cards in parallel
    all_cards = [c for mod in modules for c in mod["points"]]
    synth_map: dict[str, tuple[Path, float, list[dict]]] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        fut_to_code = {
            pool.submit(synthesize_card_to_cache, c, c["_tts_queue"], args.force_tts): c["code"]
            for c in all_cards
        }
        for fut in concurrent.futures.as_completed(fut_to_code):
            code = fut_to_code[fut]
            wpath, dur, words = fut.result()
            synth_map[code] = (wpath, dur, words)
            print(f"  [OK] {code} ({dur:.2f}s, {len(words)} words)", flush=True)

    # Stitch each module audio & write exact timestamps directly onto cards/branches/leaves
    sprint_out_modules = []
    for mod in modules:
        card_assets = []
        for c in mod["points"]:
            wpath, dur, words = synth_map[c["code"]]
            card_assets.append((c, wpath, dur, words))

        out_mp3 = REPO_DIR / mod["audio"]
        total_dur = stitch_module_audio(mod, card_assets, out_mp3)
        print(f"  -> Stitched {out_mp3.name}: {total_dur:.2f}s (8 cards)", flush=True)

        mod_clean = _strip_private_keys(mod)
        mod_clean["duration_sec"] = int(round(total_dur))
        sprint_out_modules.append(mod_clean)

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

    verify_pol = load_pol_js_via_node()
    assert json.dumps(verify_pol["chapters47"], ensure_ascii=False) == before_47, "chapters47 mutated!"
    assert json.dumps(verify_pol["xutao16"], ensure_ascii=False) == before_xt, "xutao16 mutated!"
    assert json.dumps(verify_pol["tuijie11"], ensure_ascii=False) == before_tj, "tuijie11 mutated!"

    size_mb = POL_JS_PATH.stat().st_size / (1024 * 1024)
    print(f"\n✅ Merged 5 modules (40 cards, {total_nodes} spoken tree nodes) into {POL_JS_PATH} ({size_mb:.2f} MB) with ZERO changes to chapters47/xutao16/tuijie11.")


if __name__ == "__main__":
    main()
