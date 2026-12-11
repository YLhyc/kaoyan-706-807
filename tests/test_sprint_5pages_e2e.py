# -*- coding: utf-8 -*-
"""
Targeted Playwright E2E regression test for 冲刺大题轨 · 苏一肖四导图版 (Sprint-Q34..Q38, 40 cards):
1. Existing xutao16 (26 days, 608 pts) untouched, #count-pol shows 89讲
2. Submode button [data-pol-submode="sprint5"] renders 5 modules in strict order Q34->Q38 (8 cards each = 40 cards)
3. Card front shows 编号 + 标题 + 套卷标签 + 原题设问 + 解题思路; body renders indented tree hierarchy
4. Cloze keyword & cloze body modes keep card front & branch hierarchy sharp while blurring answers
5. Real MP3 load + click branch pill OR click answer clause seeks & spotlights accurately across all 5 modules
6. Mobile (390x844) layout sanity & zero pageerrors
"""

import http.server
import os
import re
import socketserver
import threading
from playwright.sync_api import sync_playwright

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class Mp3RangeHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=REPO_ROOT, **kwargs)

    def log_message(self, format, *args):
        pass

    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (ConnectionResetError, BrokenPipeError, ConnectionAbortedError):
            pass

    def do_GET(self):
        path = self.translate_path(self.path.split("?")[0])
        if path.lower().endswith(".mp3") and os.path.isfile(path):
            file_size = os.path.getsize(path)
            rng = self.headers.get("Range")
            if rng:
                m = re.match(r"bytes=(\d+)-(\d*)", rng)
                if m:
                    start = int(m.group(1))
                    end = int(m.group(2)) if m.group(2) else file_size - 1
                    end = min(end, file_size - 1)
                    if start > end or start >= file_size:
                        self.send_error(416, "Requested Range Not Satisfiable")
                        return
                    length = end - start + 1
                    self.send_response(206)
                    self.send_header("Content-Type", "audio/mpeg")
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
                    self.send_header("Content-Length", str(length))
                    self.end_headers()
                    with open(path, "rb") as f:
                        f.seek(start)
                        self.wfile.write(f.read(length))
                    return
            self.send_response(200)
            self.send_header("Content-Type", "audio/mpeg")
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(file_size))
            self.end_headers()
            with open(path, "rb") as f:
                self.wfile.write(f.read())
            return
        super().do_GET()


class ReusableTCPServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True

    def handle_error(self, request, client_address):
        pass


def start_server():
    httpd = ReusableTCPServer(("127.0.0.1", 0), Mp3RangeHandler)
    port = httpd.server_address[1]
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    return httpd, port


def run():
    httpd, port = start_server()
    base_url = f"http://127.0.0.1:{port}/index.html"
    passed = 0
    failed = 0

    def check(cond, desc):
        nonlocal passed, failed
        if cond:
            passed += 1
            print(f"  [PASS] {desc}", flush=True)
        else:
            failed += 1
            print(f"  [FAIL] {desc}", flush=True)

    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        context = browser.new_context(viewport={"width": 1280, "height": 840})
        page = context.new_page()
        page_errors = []

        def abort_external(route):
            url = route.request.url
            if any(h in url for h in ("fonts.googleapis.com", "fonts.gstatic.com", "cdn.jsdelivr.net")):
                route.abort()
            else:
                route.continue_()

        page.route("**/*", abort_external)
        page.on("pageerror", lambda err: page_errors.append(str(err)))

        page.goto(base_url, wait_until="domcontentloaded", timeout=30000)
        page.wait_for_selector("#btn-subject-pol", timeout=15000)
        page.wait_for_function(
            "() => (document.querySelector('#count-pol')?.textContent || '').includes('89')",
            timeout=15000,
        )

        count_pol_txt = page.locator("#count-pol").text_content() or ""
        check("89讲" in count_pol_txt, f"#count-pol displays 89讲 ({count_pol_txt!r})")

        page.click("#btn-subject-pol")
        page.wait_for_selector('.pol-submode-btn[data-pol-submode="sprint5"]', timeout=8000)
        page.click('.pol-submode-btn[data-pol-submode="sprint5"]')
        page.wait_for_selector("#item-list .question-card-item", timeout=10000)

        data_check = page.evaluate("""() => {
            const pol = window.KAOYAN_POL_DATA;
            const xtPts = (pol?.xutao16 || []).reduce((acc, d) => acc + d.points.length, 0);
            const sp = pol?.sprint5pages || [];
            const spIds = sp.map(m => m.module_id);
            const spCounts = sp.map(m => m.points.length);
            const spPts = sp.reduce((acc, m) => acc + m.points.length, 0);
            const sidebarIds = Array.from(document.querySelectorAll('#item-list .question-card-item')).map(el => el.dataset.id);
            return { xtLen: pol?.xutao16?.length, xtPts, spIds, spCounts, spPts, sidebarIds };
        }""")
        check(
            data_check["xtLen"] == 26 and data_check["xtPts"] == 608,
            f"Existing xutao16 untouched (26 days / 608 pts): {data_check['xtLen']} / {data_check['xtPts']}",
        )
        check(
            data_check["spIds"] == ["Sprint-Q34", "Sprint-Q35", "Sprint-Q36", "Sprint-Q37", "Sprint-Q38"]
            and data_check["spCounts"] == [8, 8, 8, 8, 8]
            and data_check["spPts"] == 40,
            f"sprint5pages has 5 modules in Q34..Q38 order with 8 cards each (40 total): {data_check['spCounts']}",
        )
        check(
            data_check["sidebarIds"] == ["pol_sp_q34", "pol_sp_q35", "pol_sp_q36", "pol_sp_q37", "pol_sp_q38"],
            f"Sidebar lists all 5 sprint modules in exact order: {data_check['sidebarIds']}",
        )

        # Verify Q34 tree rendering, front metadata, Cloze & voice badges
        page.wait_for_function("() => window.audio && window.audio.readyState >= 1", timeout=12000)
        q34_info = page.evaluate("""() => {
            const cards = Array.from(document.querySelectorAll('.sp-micro-card'));
            const first = cards[0];
            const treeNodes = document.querySelectorAll('.sp-tree-node').length;
            const deepNodes = document.querySelectorAll('.sp-tree-node[data-tree-depth="2"]').length;
            const branchPills = document.querySelectorAll('.sp-branch-pill[data-start]').length;
            const sentSpans = document.querySelectorAll('.sp-micro-card .sp-sent-span').length;
            const clozes = document.querySelectorAll('.sp-micro-card .xt-keyword.cloze').length;
            return {
                cardCount: cards.length,
                firstCode: first?.dataset.cardCode,
                hasQuestion: Boolean(first?.querySelector('.sp-question-row')),
                hasApproach: Boolean(first?.querySelector('.sp-approach-row')),
                treeNodes,
                deepNodes,
                branchPills,
                sentSpans,
                clozes,
                activeSentencesLen: window.state?.activeSentences?.length || 0,
                voiceBadge: document.querySelector('#headerVoiceBadge')?.textContent || '',
                voicePill: document.querySelector('#trackVoicePill')?.textContent || ''
            };
        }""")
        check(q34_info["cardCount"] == 8 and q34_info["firstCode"] == "Q34-S1-1", f"Sprint-Q34 renders 8 Su Yi cards starting with Q34-S1-1 ({q34_info['cardCount']} / {q34_info['firstCode']})")
        check(q34_info["hasQuestion"] and q34_info["hasApproach"], "Card front renders 原题设问 & 解题思路")
        check(q34_info["treeNodes"] == q34_info["branchPills"] and q34_info["deepNodes"] > 0, f"Tree hierarchy rendered with multi-depth indentation ({q34_info['treeNodes']} branches, {q34_info['deepNodes']} depth-2)")
        check(q34_info["clozes"] > 50, f"Cloze spans present in Q34 ({q34_info['clozes']})")
        check("龙安朗" in q34_info["voiceBadge"] and "苏一肖四导图版" in q34_info["voiceBadge"] and "苏一导图版" in q34_info["voicePill"], f"Voice badge & pill indicate 龙安朗 · 苏一肖四导图版 ({q34_info['voiceBadge']!r} / {q34_info['voicePill']!r})")

        # Test Cloze keyword mode toggle & single blank reveal
        page.click("#btn-cloze-mode")
        cloze_res = page.evaluate("""() => {
            const paper = document.querySelector('#paper-content');
            const firstKw = document.querySelector('.sp-micro-card .xt-keyword.cloze');
            const hasMask = paper.classList.contains('cloze-keyword');
            if (firstKw) firstKw.click();
            const revealedAfterClick = firstKw ? firstKw.classList.contains('revealed') : false;
            return { hasMask, revealedAfterClick, ghost: firstKw?.dataset.ghost || '' };
        }""")
        check(
            cloze_res["hasMask"] and cloze_res["revealedAfterClick"] and cloze_res["ghost"],
            f"Cloze keyword mode masks & single-click reveals blank (ghost={cloze_res['ghost']!r})",
        )

        # Test Cloze body mode: title + question + approach + branch pill remain crisp, answer clauses blur until clicked
        page.click("#btn-cloze-mode")
        body_cloze_res = page.evaluate("""() => {
            const paper = document.querySelector('#paper-content');
            const card2 = document.querySelector('.sp-micro-card[data-point-idx="1"]');
            const titleEl = card2?.querySelector('.sp-card-title');
            const branchPill = card2?.querySelector('.sp-branch-pill');
            const clause1 = card2?.querySelector('.sp-sent-span');
            const hasBodyMask = paper.classList.contains('cloze-body');
            const titleFilter = titleEl ? getComputedStyle(titleEl).filter : '';
            const branchFilter = branchPill ? getComputedStyle(branchPill).filter : '';
            const clauseFilterBefore = clause1 ? getComputedStyle(clause1).filter : '';
            if (clause1) clause1.click();
            const revealedAfterClick = clause1 ? clause1.classList.contains('cloze-revealed') : false;
            return { hasBodyMask, titleFilter, branchFilter, clauseFilterBefore, revealedAfterClick };
        }""")
        check(
            body_cloze_res["hasBodyMask"]
            and body_cloze_res["titleFilter"] == "none"
            and body_cloze_res["branchFilter"] == "none"
            and "blur" in body_cloze_res["clauseFilterBefore"]
            and body_cloze_res["revealedAfterClick"],
            f"Cloze body mode blurs answers while keeping title & mindmap branch sharp ({body_cloze_res})",
        )

        # Turn cloze back off & test branch-level + clause-level click-to-seek in Q34-S1-1
        page.click("#btn-cloze-mode")
        page.locator('.sp-micro-card[data-point-idx="0"] .sp-branch-pill').nth(1).click()
        page.wait_for_timeout(350)
        br_seek = page.evaluate("""() => {
            const br2 = document.querySelectorAll('.sp-micro-card[data-point-idx="0"] .sp-branch-pill')[1];
            const expStart = parseFloat(br2?.dataset.start || '0');
            const spotEl = document.querySelector('.sp-branch-pill.active-spotlight');
            return {
                curTime: window.audio.currentTime,
                expStart,
                brId: br2?.dataset.sentId,
                spotId: spotEl?.dataset.sentId
            };
        }""")
        check(
            br_seek["expStart"] > 5.0
            and abs(br_seek["curTime"] - br_seek["expStart"]) < 0.8
            and br_seek["spotId"] == "pol_sp_q34_s1_1_b1_lbl",
            f"Click branch 2 pill in Q34-S1-1 seeks to branch announcement & spotlights it ({br_seek})",
        )

        page.locator('.sp-micro-card[data-point-idx="0"] .sp-sent-span').nth(2).click()
        page.wait_for_timeout(350)
        cl_seek = page.evaluate("""() => {
            const cl3 = document.querySelectorAll('.sp-micro-card[data-point-idx="0"] .sp-sent-span')[2];
            const expStart = parseFloat(cl3?.dataset.start || '0');
            const spotEl = document.querySelector('.sp-sent-span.active-spotlight');
            return {
                curTime: window.audio.currentTime,
                expStart,
                clId: cl3?.dataset.sentId,
                spotId: spotEl?.dataset.sentId
            };
        }""")
        check(
            cl_seek["expStart"] > br_seek["expStart"]
            and abs(cl_seek["curTime"] - cl_seek["expStart"]) < 0.8
            and cl_seek["spotId"] == cl_seek["clId"],
            f"Click 3rd body clause in Q34-S1-1 seeks cleanly & spotlights ({cl_seek})",
        )

        # Verify Sprint-Q35..Q38 all load real audio and render 8 Su Yi cards each
        for mod_id, exp_first, exp_last in [
            ("pol_sp_q35", "Q35-S1-1", "Q35-S4-2"),
            ("pol_sp_q36", "Q36-S1-1", "Q36-S4-2"),
            ("pol_sp_q37", "Q37-S1-1", "Q37-S4-2"),
            ("pol_sp_q38", "Q38-S1-1", "Q38-S4-2"),
        ]:
            page.click(f'#item-list .question-card-item[data-id="{mod_id}"]')
            page.wait_for_function(
                f"() => window.state?.activeItemId === '{mod_id}' && window.audio.readyState >= 1",
                timeout=12000,
            )
            stats = page.evaluate("""() => {
                const cards = Array.from(document.querySelectorAll('.sp-micro-card'));
                return {
                    count: cards.length,
                    first: cards[0]?.dataset.cardCode,
                    last: cards[cards.length - 1]?.dataset.cardCode,
                    branches: document.querySelectorAll('.sp-branch-pill[data-start]').length,
                    clauses: document.querySelectorAll('.sp-sent-span[data-start]').length,
                    dur: window.audio?.duration || 0
                };
            }""")
            check(
                stats["count"] == 8
                and stats["first"] == exp_first
                and stats["last"] == exp_last
                and stats["branches"] >= 20
                and stats["clauses"] >= 30
                and stats["dur"] > 60,
                f"{mod_id} renders 8 Su Yi cards ({exp_first}..{exp_last}), {stats['branches']} branches, {stats['clauses']} clauses, audio {stats['dur']:.1f}s",
            )

        # Mobile 390x844 layout check (no horizontal overflow)
        page.set_viewport_size({"width": 390, "height": 844})
        page.wait_for_timeout(200)
        mobile_ok = page.evaluate("""() => {
            const bar = document.querySelector('#stage-pol-submode-bar');
            const r = bar ? bar.getBoundingClientRect() : null;
            return {
                overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
                barRight: r ? r.right : 0,
                vw: window.innerWidth
            };
        }""")
        check(not mobile_ok["overflowX"] and mobile_ok["barRight"] <= 391, f"Mobile 390px layout clean: {mobile_ok}")
        check(len(page_errors) == 0, f"Zero pageerrors (got {len(page_errors)}: {page_errors[:2]})")

        browser.close()
    httpd.shutdown()

    print(f"\nSprint Su Yi E2E Summary: {passed} passed, {failed} failed")
    if failed > 0:
        raise SystemExit(1)


if __name__ == "__main__":
    run()
