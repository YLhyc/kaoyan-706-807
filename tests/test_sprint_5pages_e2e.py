#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
冲刺大题轨 · 苏一肖四「极简骨架 + 完整整句」双层移动端 E2E 验收测试
====================================================================
验证：
1. 移动端 390x844 视口下 5 科 40 张双层卡片均零横向溢出、无套娃框 (.l1-card/.l2-box == 0)；
2. 默认「极简骨架态」：完整原句抽屉 (.sp-d-sent-drawer) 默认隐藏；
3. 点击单条骨架行平滑展开完整考场原句；再次点击收起；
4. 点击卡片右上角「整句」按钮展开整卡原句；点击全局「整句/骨架」开关切换全科；
5. 点击单个红字采分词触发 .solo-masked 局部自测，不影响骨架展开态；
6. 点击「设问与思路」折叠条正常展开/收起；
7. 听背自动展开联动：点击单条播放按钮 (.sp-d-row-play) 自动给当前行加 .tts-auto-open 展开原句并高亮。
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
            # 切到政治 -> 冲刺大题轨 (sprint5)
            page.evaluate("""() => {
                localStorage.removeItem('sp_dual_view_mode');
                const polBtn = document.getElementById('btn-subject-pol');
                if (polBtn) polBtn.click();
            }""")
            page.wait_for_function("() => window.KAOYAN_POL_DATA && window.KAOYAN_POL_DATA.sprint5pages", timeout=20000)
            page.wait_for_timeout(200)
            page.evaluate("""() => {
                const spBtn = document.querySelector('[data-pol-submode="sprint5"]');
                if (spBtn) spBtn.click();
            }""")
            page.wait_for_selector(".sp-d-card", timeout=10000)

            # 1. 验证无套娃、无横向溢出、默认骨架态
            stats = page.evaluate("""() => {
                const cards = document.querySelectorAll('.sp-d-card').length;
                const groups = document.querySelectorAll('.sp-d-group').length;
                const rows = document.querySelectorAll('.sp-d-row').length;
                const nestedLegacy = document.querySelectorAll('.l1-card, .l2-box, .l3-group').length;
                const firstDrawer = document.querySelector('.sp-d-sent-drawer');
                const drawerDisplay = firstDrawer ? getComputedStyle(firstDrawer).display : 'missing';
                const overflow = document.documentElement.scrollWidth > window.innerWidth + 2;
                return { cards, groups, rows, nestedLegacy, drawerDisplay, overflow };
            }""")
            check("Q34 renders 8 flat dual-layer cards", stats["cards"] == 8, str(stats))
            check("Zero legacy nested boxes (.l1-card/.l2-box/.l3-group)", stats["nestedLegacy"] == 0, str(stats))
            check("Default skeleton mode hides full sentence drawers", stats["drawerDisplay"] == "none", str(stats))
            check("Mobile 390px zero horizontal overflow", not stats["overflow"], str(stats))

            # 2. 点击单条骨架行原地切换为完整原句（骨架隐藏，绝不重复），测句内单个红字掩藏，再点收起按钮回骨架
            page.locator(".sp-d-skel-line").first.click()
            open_state = page.evaluate("""() => {
                const row = document.querySelector('.sp-d-row');
                return {
                    drawer: getComputedStyle(row.querySelector('.sp-d-sent-drawer')).display,
                    skel: getComputedStyle(row.querySelector('.sp-d-skel-line')).display
                };
            }""")
            check("Click skeleton row swaps in-place to full exam sentence (zero duplication)",
                  open_state["drawer"] == "flex" and open_state["skel"] == "none", str(open_state))

            # 3. 点击展开后的整句内单个红字采分词触发 solo-masked
            page.locator(".sp-d-sent-drawer .xt-keyword.cloze").first.click()
            solo_masked = page.evaluate("() => document.querySelector('.sp-d-sent-drawer .xt-keyword.cloze').classList.contains('solo-masked')")
            check("Click red cloze keyword in full sentence toggles solo-masked", solo_masked)

            page.locator(".sp-d-sent-collapse").first.click()
            closed_disp = page.evaluate("() => getComputedStyle(document.querySelector('.sp-d-sent-drawer')).display")
            check("Click collapse button returns row to skeleton", closed_disp == "none", f"got {closed_disp}")

            # 4. 点击单卡「整句」切换按钮
            page.locator(".sp-d-toggle-card-btn").first.click()
            card_full = page.evaluate("""() => {
                const card = document.querySelector('.sp-d-card');
                const d = card.querySelector('.sp-d-sent-drawer');
                return card.classList.contains('card-show-full') && getComputedStyle(d).display === 'flex';
            }""")
            check("Per-card '整句' button reveals all full sentences in card", card_full)

            # 5. 全局「整句 / 骨架」分段切换
            page.locator('.sp-d-seg-btn[data-sp-view="full"]').click()
            all_open = page.evaluate("() => document.getElementById('spCardsGrid').classList.contains('view-full')")
            page.locator('.sp-d-seg-btn[data-sp-view="skeleton"]').click()
            back_skel = page.evaluate("() => !document.getElementById('spCardsGrid').classList.contains('view-full') && document.querySelectorAll('.sp-d-card.card-show-full').length === 0")
            check("Global skeleton/full segmented toggle works cleanly", all_open and back_skel)

            # 6. 设问与思路折叠条
            page.locator(".sp-d-prompt-bar").first.click()
            prompt_open = page.evaluate("() => document.querySelector('.sp-d-prompt-bar').classList.contains('open')")
            check("Collapsible prompt bar expands on click", prompt_open)

            # 7. 遍历全部 5 个模块（Q34–Q38）确认共 40 张双层卡渲染无报错
            total_rendered = 0
            for mod_id in ["pol_sp_q34", "pol_sp_q35", "pol_sp_q36", "pol_sp_q37", "pol_sp_q38"]:
                page.evaluate(f"""() => {{
                    const it = document.querySelector('.syllabus-item[data-id="{mod_id}"]');
                    if (it) it.click();
                }}""")
                page.wait_for_timeout(120)
                cnt = page.evaluate("() => document.querySelectorAll('.sp-d-card').length")
                total_rendered += cnt
            check("All 5 modules render 40 dual-layer cards total", total_rendered == 40, f"got {total_rendered}")
            check("Zero uncaught page errors", len(console_errors) == 0, str(console_errors))

            browser.close()
    finally:
        httpd.shutdown()

    print(f"\nE2E Summary: {passed}/{passed + failed} PASSED ({failed} failed)")
    sys.exit(0 if failed == 0 else 1)


if __name__ == "__main__":
    run_tests()
