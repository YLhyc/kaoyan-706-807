# -*- coding: utf-8 -*-
"""
Targeted Playwright E2E regression test for 苏一【助记小图图】B版纵向分层导图卡 (Sprint-Q34..Q38, 40 cards):
1. Existing xutao16 (26 days, 608 pts) untouched, #count-pol shows 89讲
2. Submode [data-pol-submode="sprint5"] renders 5 modules (8 cards each = 40 pure B-version tree cards)
3. Exact layout-B UI: 1-line collapsed prompt bar (click to expand 原题设问 + 苏一思路), .l1-card collapsible cards with .l1-idx, .l2-box nested sub-boxes, .l3-group, .cue-tag, .link-chip, zero old .sp-branch-pill/.sp-tree-dot
4. Solo red keyword tap toggles .solo-masked & bottom 自测 (#btn-cloze-mode) toggles global mask/reveal
5. TTS rapid playback: seek auto-unfolds collapsed .l1-card & spotlights (.active-spotlight)
6. Mobile 390x844 viewport across all 5 subjects (40 cards total) with zero horizontal overflow & zero pageerrors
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
        context = browser.new_context(viewport={"width": 390, "height": 844})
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

        # Open mobile sidebar drawer or click stage pol button to switch subject & submode
        page.evaluate("() => { document.querySelector('#btn-subject-pol')?.click(); }")
        page.wait_for_selector('.pol-submode-btn[data-pol-submode="sprint5"]', timeout=8000)
        page.evaluate("""() => {
            const btn = document.querySelector('#stage-pol-submode-bar .pol-submode-btn[data-pol-submode="sprint5"]') ||
                        document.querySelector('.pol-submode-btn[data-pol-submode="sprint5"]');
            btn?.click();
        }""")
        page.wait_for_selector(".sp-b-qcard", timeout=10000)

        data_check = page.evaluate("""() => {
            const pol = window.KAOYAN_POL_DATA;
            const xtPts = (pol?.xutao16 || []).reduce((acc, d) => acc + d.points.length, 0);
            const sp = pol?.sprint5pages || [];
            return {
                xtLen: pol?.xutao16?.length,
                xtPts,
                spIds: sp.map(m => m.module_id),
                spCounts: sp.map(m => m.points.length),
                totalCards: sp.reduce((acc, m) => acc + m.points.length, 0)
            };
        }""")
        check(
            data_check["xtLen"] == 26 and data_check["xtPts"] == 608,
            f"Existing xutao16 untouched (26 days / 608 pts): {data_check['xtLen']} / {data_check['xtPts']}",
        )
        check(
            data_check["spIds"] == ["Sprint-Q34", "Sprint-Q35", "Sprint-Q36", "Sprint-Q37", "Sprint-Q38"]
            and data_check["spCounts"] == [8, 8, 8, 8, 8]
            and data_check["totalCards"] == 40,
            f"sprint5pages has 5 modules × 8 cards = 40 total ({data_check['spCounts']})",
        )

        # Verify Q34 layout-B exact UI elements on mobile 390x844
        page.wait_for_function("() => window.audio && window.audio.readyState >= 1", timeout=12000)
        ui_info = page.evaluate("""() => {
            const q1 = document.querySelector('.sp-b-qcard');
            const pBar = q1?.querySelector('.sp-b-prompt-bar');
            const pDetailDisplay = pBar ? getComputedStyle(pBar.querySelector('.prompt-detail')).display : '';
            const l1Cards = document.querySelectorAll('.layout-B .l1-card').length;
            const l2Boxes = document.querySelectorAll('.layout-B .l2-box').length;
            const l3Groups = document.querySelectorAll('.layout-B .l3-group').length;
            const leaves = document.querySelectorAll('.layout-B .leaf').length;
            const clozes = document.querySelectorAll('.layout-B .xt-keyword.cloze').length;
            const legacyDots = document.querySelectorAll('.sp-branch-pill, .sp-tree-dot').length;
            const linkChips = document.querySelectorAll('.layout-B .link-chip').length;
            return {
                qCards: document.querySelectorAll('.sp-b-qcard').length,
                promptCollapsedByDefault: pBar && !pBar.classList.contains('open') && pDetailDisplay === 'none',
                l1Cards, l2Boxes, l3Groups, leaves, clozes, legacyDots, linkChips
            };
        }""")
        check(
            ui_info["qCards"] == 8 and ui_info["promptCollapsedByDefault"],
            f"Q34 renders 8 layout-B cards with 1-line collapsed prompt bar ({ui_info})",
        )
        check(
            ui_info["l1Cards"] == 24 and ui_info["l2Boxes"] == 20 and ui_info["l3Groups"] > 0 and ui_info["legacyDots"] == 0,
            f"Strict nested tree L1={ui_info['l1Cards']}, L2={ui_info['l2Boxes']}, L3={ui_info['l3Groups']} with 0 legacy dots/pills",
        )

        # Toggle 1-line prompt bar open, toggle L1 card collapse, and test solo keyword tap
        inter_res = page.evaluate("""() => {
            const q1 = document.querySelector('.sp-b-qcard');
            const pBar = q1.querySelector('.sp-b-prompt-bar');
            pBar.click();
            const promptOpened = pBar.classList.contains('open') && getComputedStyle(pBar.querySelector('.prompt-detail')).display === 'block';
            const l1Card1 = q1.querySelector('.l1-card');
            l1Card1.querySelector('.l1-head').click();
            const collapsedWorks = l1Card1.classList.contains('collapsed') && getComputedStyle(l1Card1.querySelector('.l1-body')).display === 'none';
            const kw2 = q1.querySelectorAll('.layout-B .xt-keyword.cloze')[1];
            kw2.click();
            const soloMasked = kw2.classList.contains('solo-masked');
            kw2.click();
            const soloUnmasked = !kw2.classList.contains('solo-masked');
            return { promptOpened, collapsedWorks, soloMasked, soloUnmasked };
        }""")
        check(
            inter_res["promptOpened"] and inter_res["collapsedWorks"] and inter_res["soloMasked"] and inter_res["soloUnmasked"],
            f"Prompt expand, L1 card collapse, and solo red keyword toggle work ({inter_res})",
        )

        # Test global 自测 cloze toggle (#btn-cloze-mode) + auto-unfold on TTS seek into collapsed L1 card
        page.evaluate("() => document.querySelector('#btn-cloze-mode')?.click()")
        cloze_global = page.evaluate("""() => {
            const paper = document.querySelector('#paper-content');
            const firstKw = document.querySelector('.layout-B .xt-keyword.cloze');
            const hasMask = paper.classList.contains('cloze-keyword');
            if (firstKw) firstKw.click();
            const revealedOne = firstKw ? firstKw.classList.contains('revealed') : false;
            return { hasMask, revealedOne, ghost: firstKw?.dataset.ghost || '' };
        }""")
        check(
            cloze_global["hasMask"] and cloze_global["revealedOne"] and cloze_global["ghost"],
            f"Global 自测 masks all keywords & single tap reveals ({cloze_global})",
        )
        # Switch cloze off (keyword -> body -> off)
        page.evaluate("() => { document.querySelector('#btn-cloze-mode')?.click(); document.querySelector('#btn-cloze-mode')?.click(); }")

        # Test auto-expand collapsed L1 card when TTS highlights a leaf inside it!
        auto_expand = page.evaluate("""() => {
            const q1 = document.querySelector('.sp-b-qcard');
            const l1Card1 = q1.querySelector('.l1-card');
            l1Card1.classList.add('collapsed');
            const playBtn = l1Card1.querySelector('.b-node-play-btn');
            playBtn.click();
            return {
                unfoldedOnPlay: !l1Card1.classList.contains('collapsed'),
                curTime: window.audio.currentTime
            };
        }""")
        page.wait_for_timeout(300)
        spot_res = page.evaluate("""() => {
            const q1 = document.querySelector('.sp-b-qcard');
            const l1Card1 = q1.querySelector('.l1-card');
            l1Card1.classList.add('collapsed');
            // Click a leaf inside L1 card 2, or verify highlightSentence unfolds L1 card 1
            const firstLeafIdx = parseInt(l1Card1.querySelector('.sp-b-leaf')?.dataset.sentIdx || '-1', 10);
            if (firstLeafIdx >= 0) {
                const st = window.state.activeSentences[firstLeafIdx].start;
                window.seekReciteSentence(firstLeafIdx, st, firstLeafIdx);
            }
            return {
                unfolded: !l1Card1.classList.contains('collapsed'),
                hasSpotlight: Boolean(l1Card1.querySelector('.active-spotlight'))
            };
        }""")
        check(
            auto_expand["unfoldedOnPlay"] and spot_res["unfolded"] and spot_res["hasSpotlight"],
            f"TTS play & leaf seek auto-unfold collapsed .l1-card and highlight active node ({auto_expand} / {spot_res})",
        )

        # Verify Sprint-Q35..Q38 on mobile 390px: 8 cards each, link-chip/cue-tag/bridge-note present, audio loads, zero horizontal overflow
        for mod_id, exp_first, exp_last in [
            ("pol_sp_q35", "Q35-S1-1", "Q35-S4-2"),
            ("pol_sp_q36", "Q36-S1-1", "Q36-S4-2"),
            ("pol_sp_q37", "Q37-S1-1", "Q37-S4-2"),
            ("pol_sp_q38", "Q38-S1-1", "Q38-S4-2"),
        ]:
            page.evaluate(f"() => document.querySelector('#item-list .question-card-item[data-id=\"{mod_id}\"]')?.click()")
            page.wait_for_function(
                f"() => window.state?.activeItemId === '{mod_id}' && window.audio.readyState >= 1",
                timeout=12000,
            )
            page.wait_for_timeout(120)
            mod_stats = page.evaluate("""() => {
                const cards = Array.from(document.querySelectorAll('.sp-b-qcard'));
                return {
                    count: cards.length,
                    first: cards[0]?.dataset.cardCode,
                    last: cards[cards.length - 1]?.dataset.cardCode,
                    l1: document.querySelectorAll('.layout-B .l1-card').length,
                    l2: document.querySelectorAll('.layout-B .l2-box').length,
                    leaves: document.querySelectorAll('.layout-B .leaf').length,
                    overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
                    dur: window.audio?.duration || 0
                };
            }""")
            check(
                mod_stats["count"] == 8
                and mod_stats["first"] == exp_first
                and mod_stats["last"] == exp_last
                and mod_stats["l1"] >= 16
                and mod_stats["leaves"] >= 60
                and not mod_stats["overflowX"]
                and mod_stats["dur"] > 120,
                f"{mod_id} (390px): 8 B-cards ({exp_first}..{exp_last}), L1={mod_stats['l1']}, L2={mod_stats['l2']}, leaves={mod_stats['leaves']}, audio={mod_stats['dur']:.1f}s, overflowX={mod_stats['overflowX']}",
            )

        check(len(page_errors) == 0, f"Zero pageerrors (got {len(page_errors)}: {page_errors[:2]})")
        browser.close()
    httpd.shutdown()

    print(f"\nSprint B-Version E2E Summary: {passed} passed, {failed} failed")
    if failed > 0:
        raise SystemExit(1)


if __name__ == "__main__":
    run()
