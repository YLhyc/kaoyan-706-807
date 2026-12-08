# -*- coding: utf-8 -*-
"""
Targeted Playwright E2E regression test for 冲刺大题轨 · 5页底座 (Sprint-Q34..Q38, 41 cards):
1. Existing xutao16 (26 days, 608 pts) untouched, #count-pol shows 89讲
2. Submode button [data-pol-submode="sprint5"] renders 5 modules in strict order Q34->Q38 (41 cards)
3. Card front (code, title, priority, triggers), iron rule banner & Cloze keyword / body modes work cleanly
4. Real MP3 load + click-to-seek timestamp sync on Sprint-Q34 and Sprint-Q38
5. Mobile (390x844) layout sanity & zero pageerrors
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
            const spPts = sp.reduce((acc, m) => acc + m.points.length, 0);
            const sidebarIds = Array.from(document.querySelectorAll('#item-list .question-card-item')).map(el => el.dataset.id);
            return { xtLen: pol?.xutao16?.length, xtPts, spIds, spPts, sidebarIds };
        }""")
        check(
            data_check["xtLen"] == 26 and data_check["xtPts"] == 608,
            f"Existing xutao16 untouched (26 days / 608 pts): {data_check['xtLen']} / {data_check['xtPts']}",
        )
        check(
            data_check["spIds"] == ["Sprint-Q34", "Sprint-Q35", "Sprint-Q36", "Sprint-Q37", "Sprint-Q38"]
            and data_check["spPts"] == 45,
            f"sprint5pages has 5 modules in Q34..Q38 order & 45 cards ({data_check['spIds']} / {data_check['spPts']})",
        )
        check(
            data_check["sidebarIds"] == ["pol_sp_q34", "pol_sp_q35", "pol_sp_q36", "pol_sp_q37", "pol_sp_q38"],
            f"Sidebar lists all 5 sprint modules in exact order: {data_check['sidebarIds']}",
        )

        # Verify Q34 stage rendering, Cloze keyword mode & audio seek
        page.wait_for_function("() => window.audio && window.audio.readyState >= 1", timeout=12000)
        q34_info = page.evaluate("""() => {
            const cards = Array.from(document.querySelectorAll('.sp-micro-card'));
            const first = cards[0];
            const sentSpans = document.querySelectorAll('.sp-micro-card .sp-sent-span').length;
            const clozes = document.querySelectorAll('.sp-micro-card .xt-keyword.cloze').length;
            const text = document.querySelector('#paper-content')?.textContent || '';
            return {
                cardCount: cards.length,
                sentSpans,
                activeSentencesLen: window.state?.activeSentences?.length || 0,
                firstCode: first?.dataset.cardCode,
                hasIronRule: text.includes('答题三铁律'),
                hasTriggers: Boolean(first?.querySelector('.sp-card-triggers')),
                clozes,
                voiceBadge: document.querySelector('#headerVoiceBadge')?.textContent || '',
                voicePill: document.querySelector('#trackVoicePill')?.textContent || ''
            };
        }""")
        check(q34_info["cardCount"] == 13 and q34_info["firstCode"] == "Q34-S1-1", f"Sprint-Q34 renders 13 unified cards starting with Q34-S1-1 (got {q34_info['cardCount']} / {q34_info['firstCode']})")
        check(q34_info["sentSpans"] == 74 and q34_info["activeSentencesLen"] == 87, f"Sprint-Q34 has 74 clause spans & 87 total activeSentences (got {q34_info['sentSpans']} / {q34_info['activeSentencesLen']})")
        check(q34_info["hasIronRule"] and q34_info["hasTriggers"], "Iron rule banner & trigger row rendered")
        check(q34_info["clozes"] > 30, f"Cloze spans present in Q34 ({q34_info['clozes']})")
        check("龙安朗" in q34_info["voiceBadge"] and "5页底座" in q34_info["voicePill"], f"Voice badge & pill indicate 龙安朗 · 5页底座 ({q34_info['voiceBadge']!r} / {q34_info['voicePill']!r})")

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

        # Test Cloze body mode (title & triggers crisp, individual body clauses masked until clicked)
        page.click("#btn-cloze-mode")
        body_cloze_res = page.evaluate("""() => {
            const paper = document.querySelector('#paper-content');
            const card2 = document.querySelector('.sp-micro-card[data-point-idx="1"]');
            const titleEl = card2?.querySelector('.sp-card-title');
            const clause1 = card2?.querySelector('.sp-sent-span');
            const hasBodyMask = paper.classList.contains('cloze-body');
            const titleFilter = titleEl ? getComputedStyle(titleEl).filter : '';
            const clauseFilterBefore = clause1 ? getComputedStyle(clause1).filter : '';
            if (clause1) clause1.click();
            const revealedAfterClick = clause1 ? clause1.classList.contains('cloze-revealed') : false;
            return { hasBodyMask, titleFilter, clauseFilterBefore, revealedAfterClick };
        }""")
        check(
            body_cloze_res["hasBodyMask"]
            and body_cloze_res["titleFilter"] == "none"
            and "blur" in body_cloze_res["clauseFilterBefore"]
            and body_cloze_res["revealedAfterClick"],
            f"Cloze body mode blurs individual clauses while keeping title sharp & reveals clause on click ({body_cloze_res})",
        )

        # Turn cloze back off & test clause-level click-to-seek inside Q34-01 (3rd body clause) + spotlight
        page.click("#btn-cloze-mode")
        page.locator('.sp-micro-card[data-point-idx="0"] .sp-sent-span').nth(2).click()
        page.wait_for_timeout(350)
        clause_seek = page.evaluate("""() => {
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
            clause_seek["expStart"] > 5.0
            and abs(clause_seek["curTime"] - clause_seek["expStart"]) < 0.8
            and clause_seek["spotId"] == clause_seek["clId"]
            and clause_seek["clId"] == "pol_sp_q34_s1_1_s3",
            f"Click 3rd clause in Q34-S1-1 seeks specifically to clause timestamp & spotlights it ({clause_seek})",
        )

        # Test card-level header click jump on card #3 (Q34-S2-1)
        page.locator('.sp-micro-card[data-point-idx="2"] .sp-micro-card-header .sp-code-tag').click()
        page.wait_for_timeout(350)
        seek_info = page.evaluate("""() => {
            const p3 = window.KAOYAN_POL_DATA.sprint5pages[0].points[2];
            return {
                curTime: window.audio.currentTime,
                expectedStart: p3.anlang_start,
                spotSentId: document.querySelector('.recite-sent.active-spotlight')?.dataset.sentId
            };
        }""")
        check(
            abs(seek_info["curTime"] - seek_info["expectedStart"]) < 0.8
            and seek_info["spotSentId"] == "pol_sp_q34_s2_1_lead",
            f"Click Q34-S2-1 header seeks audio cleanly ({seek_info['curTime']:.2f}s vs {seek_info['expectedStart']:.2f}s, spot={seek_info['spotSentId']})",
        )

        # Open Sprint-Q35 (11 unified cards: Q35-S1-1..Q35-03, 68 body clauses), Sprint-Q36 (reserved hot slot), and Sprint-Q38
        page.click('#item-list .question-card-item[data-id="pol_sp_q35"]')
        page.wait_for_function("() => window.state?.activeItemId === 'pol_sp_q35' && window.audio.readyState >= 1", timeout=12000)
        q35_stats = page.evaluate("""() => {
            const cards = Array.from(document.querySelectorAll('.sp-micro-card'));
            return {
                cards: cards.length,
                firstCode: cards[0]?.dataset.cardCode,
                lastCode: cards[cards.length - 1]?.dataset.cardCode,
                clauses: document.querySelectorAll('.sp-micro-card .sp-sent-span').length,
                activeSentencesLen: window.state?.activeSentences?.length || 0,
                hasSplitCard: cards.some(c => /[（(][上下][）)]/.test(c.querySelector('.sp-card-title')?.textContent || ''))
            };
        }""")
        check(
            q35_stats["cards"] == 11
            and q35_stats["firstCode"] == "Q35-S1-1"
            and q35_stats["lastCode"] == "Q35-03"
            and q35_stats["clauses"] == 68
            and q35_stats["activeSentencesLen"] == 79
            and not q35_stats["hasSplitCard"],
            f"Sprint-Q35 renders 11 unified cards (Q35-S1-1..Q35-03) & 68 clauses ({q35_stats})",
        )
        page.locator('.sp-micro-card[data-point-idx="0"] .sp-sent-span').nth(1).click()
        page.wait_for_timeout(350)
        q35_seek = page.evaluate("""() => {
            const cl2 = document.querySelectorAll('.sp-micro-card[data-point-idx="0"] .sp-sent-span')[1];
            return {
                curTime: window.audio.currentTime,
                expStart: parseFloat(cl2?.dataset.start || '0'),
                clId: cl2?.dataset.sentId,
                spotId: document.querySelector('.sp-sent-span.active-spotlight')?.dataset.sentId
            };
        }""")
        check(
            q35_seek["expStart"] > 3.0
            and abs(q35_seek["curTime"] - q35_seek["expStart"]) < 0.8
            and q35_seek["spotId"] == "pol_sp_q35_s1_1_s2",
            f"Click 2nd clause in Q35-S1-1 seeks cleanly & spotlights ({q35_seek})",
        )

        page.click('#item-list .question-card-item[data-id="pol_sp_q36"]')
        page.wait_for_function("() => window.state?.activeItemId === 'pol_sp_q36'", timeout=8000)
        q36_has_hot = page.evaluate("() => Boolean(document.querySelector('.sp-reserved-hot-box'))")
        check(q36_has_hot, "Sprint-Q36 displays reserved HOT incremental slot notice")

        page.click('#item-list .question-card-item[data-id="pol_sp_q38"]')
        page.wait_for_function("() => window.state?.activeItemId === 'pol_sp_q38' && window.audio.readyState >= 1", timeout=12000)
        q38_stats = page.evaluate("""() => ({
            cards: document.querySelectorAll('.sp-micro-card').length,
            clauses: document.querySelectorAll('.sp-micro-card .sp-sent-span').length
        })""")
        check(q38_stats["cards"] == 10 and q38_stats["clauses"] == 46, f"Sprint-Q38 renders 10 cards & 46 clause spans and loads sp_q38.mp3 ({q38_stats})")

        # Mobile 390x844 layout check (no horizontal overflow in submode bar)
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

    print(f"\nSprint 5-Pages E2E Summary: {passed} passed, {failed} failed")
    if failed > 0:
        raise SystemExit(1)


if __name__ == "__main__":
    run()
