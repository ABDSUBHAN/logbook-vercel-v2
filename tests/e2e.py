"""End-to-end browser test of the Vercel build: login -> sample book -> big photo -> review -> Excel,
through the local Vercel stand-in with fakes for Redis, Vercel Blob (private) and the Anthropic API.
No real API is called.

    pip install playwright httpx fastapi uvicorn && playwright install chromium   (needs Node 20+)
    python tests/e2e.py
Exit code 0 = every check passed.
"""
import asyncio
import os
import subprocess
import sys
import time

import httpx
from playwright.async_api import async_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
BLOB_TOKEN = "vercel_blob_rw_teststore_secretvalue"
PORT = 8796
FAILS = []


def check(cond, label):
    print(("PASS " if cond else "FAIL ") + label)
    if not cond:
        FAILS.append(label)


def wait(port, t=15):
    import socket
    end = time.time() + t
    while time.time() < end:
        try:
            socket.create_connection(("127.0.0.1", port), 0.3).close(); return
        except OSError:
            time.sleep(0.1)
    raise RuntimeError(port)


procs = [subprocess.Popen([sys.executable, "-m", "uvicorn", "mock_anthropic:app", "--port", "8799"], cwd=HERE,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL),
         subprocess.Popen(["node", "mock-blob.mjs"], cwd=HERE, stdout=subprocess.DEVNULL,
                          env={**os.environ, "MOCK_BLOB_PORT": "8795", "MOCK_BLOB_TOKEN": BLOB_TOKEN})]
wait(8799); wait(8795)
env = {**os.environ, "ANTHROPIC_API_KEY": "test-anthropic-key-not-real", "ANTHROPIC_BASE_URL": "http://127.0.0.1:8799",
       "APP_PASSWORD": "plant-pass-123", "SECRET_KEY": "s" * 48, "BLOB_READ_WRITE_TOKEN": BLOB_TOKEN,
       "VERCEL_BLOB_API_URL": "http://127.0.0.1:8795", "PORT": str(PORT)}
procs.append(subprocess.Popen(["node", "dev-server.mjs"], cwd=HERE, env=env, stdout=subprocess.DEVNULL))
wait(PORT)
BASE = f"http://127.0.0.1:{PORT}"

# test helper injected before the page loads (the site's CSP forbids eval, so no string-eval helpers)
NOISE_INIT = """window.__mkNoise = async (w,h,q)=>{const c=document.createElement('canvas');c.width=w;c.height=h;const g=c.getContext('2d');
  const im=g.createImageData(w,h);for(let i=0;i<im.data.length;i++)im.data[i]=Math.random()*255;g.putImageData(im,0,0);
  return await new Promise(r=>c.toBlob(r,'image/jpeg',q));};"""


async def until(pg, js, timeout=180):
    """Poll a JS expression (page.evaluate is CSP-safe, unlike wait_for_function)."""
    end = time.time() + timeout
    while time.time() < end:
        if await pg.evaluate(js):
            return True
        await asyncio.sleep(0.5)
    raise TimeoutError(js)


async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch()
        ctx = await b.new_context(viewport={"width": 1280, "height": 900}, accept_downloads=True)
        await ctx.route("https://fonts.googleapis.com/**", lambda r: r.fulfill(body="", content_type="text/css"))
        await ctx.add_init_script(NOISE_INIT)
        pg = await ctx.new_page()
        errs, sample_sizes = [], []
        pg.on("pageerror", lambda e: errs.append("pageerror: " + str(e)))
        pg.on("console", lambda m: m.type == "error" and errs.append("console: " + m.text))
        pg.on("request", lambda r: r.url.endswith("/api/sample") and sample_sizes.append(len(r.post_data_buffer or b"")))

        # ---- login
        await pg.goto(BASE + "/"); await pg.wait_for_timeout(1200)
        check(pg.url.endswith("/login.html"), "signed-out visitor is sent to the sign-in page")
        await pg.fill("#n", "Ali"); await pg.fill("#p", "wrong-password"); await pg.click("button"); await pg.wait_for_timeout(1500)
        check("e=1" in pg.url and await pg.is_visible("#err"), "wrong password is refused with a message")
        await pg.fill("#n", "Ali"); await pg.fill("#p", "plant-pass-123"); await pg.click("button"); await pg.wait_for_timeout(1200)
        check(pg.url == BASE + "/", "correct password signs in")

        # ---- sample book (8 pages: render in browser -> private page images -> Claude (mock) -> records)
        await pg.click("#sampleBookBtn")
        await until(pg, "document.querySelector('#jobs .chip')?.textContent==='saved'")
        job = await pg.inner_text("#jobs")
        check("8 page(s)" in job and "16 to review" in job and "16 confirmed by cross-check" in job, "sample book processed: " + job.split("\n")[-1])
        check(len(sample_sizes) == 8 and max(sample_sizes) < 4_000_000,
              f"8 page reads sent, largest request {max(sample_sizes or [0]):,} bytes (< 4,000,000)")
        stored = httpx.get("http://127.0.0.1:8795/__log").json()
        check(stored["log"] and all(e["access"] == "private" for e in stored["log"]), f"{len(stored['log'])} page images stored, all private")

        # ---- request budget with worst-case images (3 x ~5 MB noise JPEGs)
        size = await pg.evaluate("""async ()=>{const imgs=[];for(let i=0;i<3;i++)imgs.push(await window.__mkNoise(2600,2600,0.97));
            const raw=imgs.reduce((a,b)=>a+b.size,0);const body=await window.__lbdBuildSampleBody('p'.repeat(6000),imgs);return [raw,body.length]}""")
        check(size[0] > 12_000_000 and size[1] <= 4_000_000, f"worst case: {size[0]:,} raw bytes of images -> request body {size[1]:,} bytes")

        # ---- a 13 MB phone photo (meter) still goes through the 4.5 MB limit
        await pg.evaluate("""async ()=>{const b=await window.__mkNoise(4000,3000,0.97);window.__big=b.size;
            const f=new File([b],'big_meter.jpg',{type:'image/jpeg'});const dt=new DataTransfer();dt.items.add(f);
            const inp=document.getElementById('fileInput');inp.files=dt.files;inp.dispatchEvent(new Event('change'));}""")
        big = await pg.evaluate("window.__big")
        await pg.click("#typeMeter"); await pg.click("#processBtn")
        await until(pg, "[...document.querySelectorAll('#jobs .chip')].filter(c=>['saved','failed','rejected'].includes(c.textContent)).length>=2", 120)
        first = (await pg.inner_text("#jobs")).split("\n")
        check(first[1] == "SAVED" and big > 4_500_000, f"{big/1e6:.1f} MB photo accepted and saved")

        # ---- review
        await pg.click("#tab-review"); await pg.wait_for_timeout(1200)
        n = await pg.eval_on_selector_all(".card", "e=>e.length")
        check(n == 17, f"review queue has {n} items (16 book + 1 meter)")
        imgs = await pg.evaluate("Promise.all([...document.querySelectorAll('.crop')].map(e=>fetch(e.dataset.zoom).then(r=>r.status)))")
        check(imgs and all(s == 200 for s in imgs), f"{len(imgs)} review images load from private storage")
        sugg = await pg.evaluate("[...document.querySelectorAll('.sugg b')].map(e=>e.textContent)")
        check("9234419.404" in sugg, "arithmetic suggestion offered for the overwritten page-6 reading")
        # act on the first card each round; the list re-renders on every sync, so retry stale clicks
        for _ in range(120):
            if await pg.locator(".card").count() == 0:
                break
            first = pg.locator(".card").first
            try:
                if await first.locator('[data-act="use_suggestion"]').count():
                    await first.locator('[data-act="use_suggestion"]').click(timeout=3000)
                elif await first.locator('[data-act="save"]').count():
                    await first.locator('[data-act="save"]').click(timeout=3000)
                else:
                    await first.locator('[data-act="not_recorded"]').click(timeout=3000)
            except Exception:
                pass
            await pg.wait_for_timeout(350)
        check(await pg.eval_on_selector_all(".card", "e=>e.length") == 0, "review queue emptied")
        hist = await pg.evaluate("fetch('/api/db/collection?path=readings',{headers:{'x-lbd-path':'readings'}}).then(r=>r.json()).then(j=>j.docs.find(d=>d.id.endsWith('_6_FO1_GAS_CTR')).data)")
        check(hist["value"] == 9234419.404 and hist["history"][-1]["by"] == "u:Ali" and hist["aiValue"] == 9234919.408,
              "correction saved with reviewer name; machine value kept")

        # ---- a second person sees the same records
        ctx2 = await b.new_context(); p2 = await ctx2.new_page()
        await p2.route("https://fonts.googleapis.com/**", lambda r: r.fulfill(body="", content_type="text/css"))
        await p2.goto(BASE + "/login.html"); await p2.fill("#n", "Sara"); await p2.fill("#p", "plant-pass-123"); await p2.click("button")
        await p2.wait_for_timeout(1500); await p2.click("#tab-records"); await p2.wait_for_timeout(800)
        check("Fuel_consumption_book.pdf" in await p2.inner_text("#recTable"), "second user sees the shared records")

        # ---- Excel
        await pg.click("#tab-excel"); await pg.fill("#xMonth", "2026-10"); await pg.click("#xBtn")
        await until(pg, "!!document.getElementById('xDl')", 60)
        async with pg.expect_download() as dl:
            await pg.click("#xDl")
        d = await dl.value
        out = os.path.join(HERE, "out.xlsx"); await d.save_as(out)
        rep = await pg.inner_text("#xReport")
        check("All 282 template formulas kept" in rep, "Excel export keeps all 282 formulas")
        try:
            import openpyxl
            ws = openpyxl.load_workbook(out)["Format"]
            check(ws["D32"].value == 9234419.404 and ws["D34"].value == "=D32-D28", "Excel cells D32 / D34 correct")
        except ImportError:
            print("SKIP openpyxl not installed: Excel cell check not run")
        os.remove(out)

        # ---- sign out
        await pg.goto(BASE + "/api/logout"); await pg.wait_for_timeout(600)
        check(pg.url.endswith("/login.html") and (await pg.request.get(BASE + "/api/me")).status == 401, "sign out ends the session")

        # the 401s logged while signed out (before sign-in / after sign-out) are the intended redirect
        real = [e for e in errs if "status of 401" not in e]
        check(not real, "no page errors, console errors or CSP violations" + ("" if not real else f": {real[:3]}"))
        await b.close()


try:
    asyncio.run(main())
finally:
    for pr in procs:
        pr.terminate()
print(f"\n{'ALL CHECKS PASSED' if not FAILS else str(len(FAILS)) + ' CHECK(S) FAILED'}")
sys.exit(1 if FAILS else 0)
