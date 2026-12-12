#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
冲刺大题轨 · 苏一肖四「原版高清思维导图 + 完整考场原句听背」移动端 E2E 验收测试
"""

from __future__ import annotations

import functools
import http.server
import socketserver
import sys
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

REPO_DIR = Path(__file__).resolve().parent.parent


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass


def start_server():
    handler = functools.partial(QuietHandler, directory=str(REPO_DIR))
    httpd = socketserver.TCPServer(("127.0.0.1", 0), handler)
    port = httpd.server_address[1]
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    return httpd, port


def run_tests():
    httpd, port = start_server()
    base_url = f"http://127.0.0.1:{port}/index.html"
    passed = 0
    failed = 0

    def check(name: str, cond: bool, detail: str = ""):
        nonlocal passed, failed
        if cond:
            passed += 1
            print(f"  [PASS] {name}")
        else:
            failed += 1
            print(f"  [FAIL] {name} -- {detail}")

    try:
        with sync_playwright() as p:
            browser = None
            for launch_kwargs in ({"headless": True}, {"headless": True, "channel": "msedge"}, {"headless": True, "channel": "chrome"}):
                try:
                    browser = p.chromium.launch(**launch_kwargs)
                    break
                except Exception:
                    continue
            if browser is None:
                raise RuntimeError("No Chromium/Edge/Chrome browser available for Playwright")
            context = browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True)
            page = context.new_page()
            console_errors = []
            page.on("pageerror", lambda err: console_errors.append(str(err)))

            page.goto(base_url, wait_until="domcontentloaded", timeout=30000)

            page.evaluate("""() => {
                localStorage.removeItem('sp_mindmap_ans_mode');
                const polBtn = document.getElementById('btn-subject-pol');
                if (polBtn) polBtn.click();
            }""")
            page.wait_for_function("() => window.KAOYAN_POL_DATA && window.KAOYAN_POL_DATA.sprint5pages", timeout=20000)
            page.wait_for_timeout(200)
            page.evaluate("""() => {
                const spBtn = document.querySelector('[data-pol-submode="sprint5"]');
                if (spBtn) spBtn.click();
            }""")
            page.wait_for_selector(".sp-d-card .sp-mm-img", timeout=10000)
            page.wait_for_timeout(300)

            # 1. 验证原版高清思维导图加载 + 默认收起文字答案 + 零横向溢出
            stats = page.evaluate("""() => {
                const cards = document.querySelectorAll('.sp-d-card').length;
                const imgs = Array.from(document.querySelectorAll('.sp-mm-img'));
                const firstLoaded = imgs.length > 0 && imgs[0].complete && imgs[0].naturalWidth > 500;
                const firstAns = document.querySelector('.sp-mm-ans-body');
                const ansDisplay = firstAns ? getComputedStyle(firstAns).display : 'missing';
                const overflow = document.documentElement.scrollWidth > window.innerWidth + 2;
                return { cards, imgCount: imgs.length, firstLoaded, ansDisplay, overflow };
            }""")
            check("Q34 renders 8 cards with 9 original mindmap images", stats["cards"] == 8 and stats["imgCount"] == 9, str(stats))
            check("First mindmap WebP loaded with high resolution (>500px)", stats["firstLoaded"], str(stats))
            check("Default mindmap-only mode hides answer body", stats["ansDisplay"] == "none", str(stats))
            check("Mobile 390px zero horizontal overflow", not stats["overflow"], str(stats))

            # 2. 点击思维导图打开全屏缩放灯箱，测试 1.6x 缩放与关闭
            page.locator(".sp-mm-frame").first.click()
            lb_open = page.evaluate("() => document.getElementById('spMindmapLightbox')?.classList.contains('open')")
            check("Tap mindmap opens fullscreen zoom lightbox", bool(lb_open))
            page.locator('.sp-mm-lb-zoom[data-zoom="1.6"]').click()
            zoomed_w = page.evaluate("() => document.querySelector('.sp-mm-lb-img')?.style.width")
            check("Lightbox 1.6x zoom scales mindmap cleanly", zoomed_w == "160%", f"got {zoomed_w}")
            page.locator(".sp-mm-lb-close").click()
            lb_closed = page.evaluate("() => !document.getElementById('spMindmapLightbox')?.classList.contains('open')")
            check("Lightbox close button dismisses overlay", bool(lb_closed))

            # 3. 点击答案展开条 -> 展开完整考场原句 -> 单点红字局部遮盖 -> 收起
            page.locator(".sp-mm-ans-toggle").first.click()
            ans_open = page.evaluate("() => getComputedStyle(document.querySelector('.sp-mm-ans-body')).display === 'flex'")
            check("Click answer toggle expands clean full exam sentences", ans_open)
            page.locator(".sp-mm-ans-body .xt-keyword.cloze").first.click()
            solo_masked = page.evaluate("() => document.querySelector('.sp-mm-ans-body .xt-keyword.cloze').classList.contains('solo-masked')")
            check("Click red cloze keyword in answer toggles solo-masked", solo_masked)

            # 4. 全局「导图+答案 / 仅看导图」切换
            page.locator('.sp-d-seg-btn[data-sp-view="all"]').click()
            all_open = page.evaluate("() => document.getElementById('spCardsGrid').classList.contains('view-full')")
            page.locator('.sp-d-seg-btn[data-sp-view="map"]').click()
            back_map = page.evaluate("() => !document.getElementById('spCardsGrid').classList.contains('view-full')")
            check("Global map/all segmented toggle works cleanly", all_open and back_map)

            # 5. 遍历全部 5 科模块（Q34–Q38）确认共 40 张卡、41 张原版导图全部渲染
            total_cards = 0
            total_imgs = 0
            for mod_id in ["pol_sp_q34", "pol_sp_q35", "pol_sp_q36", "pol_sp_q37", "pol_sp_q38"]:
                page.evaluate(f"""() => {{
                    const it = document.querySelector('#syllabus-list [data-id="{mod_id}"], .syllabus-item[data-id="{mod_id}"], [data-id="{mod_id}"]');
                    if (it) it.click();
                }}""")
                page.wait_for_timeout(150)
                c, im = page.evaluate("() => [document.querySelectorAll('.sp-d-card').length, document.querySelectorAll('.sp-mm-img').length]")
                total_cards += c
                total_imgs += im
            check("All 5 modules render 40 cards & 41 original mindmaps", total_cards == 40 and total_imgs == 41, f"cards={total_cards}, imgs={total_imgs}")
            check("Zero uncaught page errors", len(console_errors) == 0, str(console_errors))

            browser.close()
    finally:
        httpd.shutdown()

    print(f"\nE2E Summary: {passed}/{passed + failed} PASSED ({failed} failed)")
    sys.exit(0 if failed == 0 else 1)


if __name__ == "__main__":
    run_tests()
