#!/usr/bin/env python3
"""Automated self-test for the Deep Research MCP stack.

Runs without the DSH UI:
  Test 1 : SearXNG JSON endpoint returns valid JSON with results.
  Test 2 : deep_crawl(news.ycombinator.com) -> non-empty markdown under cap.
  Test 3 : deep_crawl(blackhole IP) fails gracefully inside the timeout.
  Test 4 : base64 images / scripts / styles are stripped from markdown.

Exit code 0 = all green. Run:  python test_validation.py
"""

from __future__ import annotations

import asyncio
import contextlib
import os
import sys
import tempfile
import time

import httpx

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import server  # noqa: E402

SEARXNG_READY_TIMEOUT_S = 90
CRAWL_WALL_CLOCK_LIMIT_S = 45.0  # generous; hard cap inside is 25 s

RESULTS: list[tuple[str, bool, str]] = []


def record(name: str, ok: bool, detail: str) -> None:
    RESULTS.append((name, ok, detail))
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}: {detail}")


# ---------------------------------------------------------------------------
# Test 1: SearXNG endpoint
# ---------------------------------------------------------------------------


async def wait_for_searxng() -> bool:
    url = server.SEARXNG_URL
    deadline = time.monotonic() + SEARXNG_READY_TIMEOUT_S
    async with httpx.AsyncClient(timeout=5.0) as client:
        while time.monotonic() < deadline:
            try:
                resp = await client.get(url, params={"q": "test", "format": "json"})
                if resp.status_code == 200 and "results" in resp.json():
                    return True
            except httpx.HTTPError:
                pass
            await asyncio.sleep(2)
    return False


async def test1_searxng() -> None:
    print("\nTest 1: SearXNG JSON endpoint")
    if not await wait_for_searxng():
        record("searxng", False, f"endpoint not ready after {SEARXNG_READY_TIMEOUT_S}s")
        return
    async with httpx.AsyncClient(timeout=15.0) as client:
        resp = await client.get(
            server.SEARXNG_URL,
            params={
                "q": "python programming language",
                "format": "json",
                "categories": "general",
            },
        )
    ok = resp.status_code == 200
    detail = f"HTTP {resp.status_code}"
    if ok:
        payload = resp.json()
        results = payload.get("results", [])
        fields_ok = all(
            isinstance(r.get("title"), str) and isinstance(r.get("url"), str)
            for r in results
        )
        ok = bool(results) and fields_ok
        detail = f"HTTP 200, {len(results)} results, fields valid={fields_ok}"
    record("searxng", ok, detail)

    # Bonus: exercise the actual MCP tool function end-to-end.
    try:
        tool_results = await server.deep_search(
            query="python programming language", max_results=5
        )
        record(
            "deep_search tool",
            bool(tool_results) and all("url" in r for r in tool_results),
            f"tool returned {len(tool_results)} results",
        )
    except RuntimeError as exc:
        record("deep_search tool", False, str(exc))


# ---------------------------------------------------------------------------
# Test 2: deep_crawl on news.ycombinator.com
# ---------------------------------------------------------------------------


async def test2_crawl_hn() -> None:
    print("\nTest 2: deep_crawl(https://news.ycombinator.com)")
    started = time.monotonic()
    try:
        out = await server.deep_crawl("https://news.ycombinator.com")
    except Exception as exc:  # noqa: BLE001
        record(
            "crawl-hn", False,
            f"raised {type(exc).__name__}: {exc} after {time.monotonic() - started:.1f}s",
        )
        return
    elapsed = time.monotonic() - started
    md = out.get("markdown", "")
    checks = {
        "status ok": out.get("status") == "ok",
        "non-empty": len(md) > 100,
        "under cap": 0 < len(md) <= server.MAX_MARKDOWN_CHARS,
        "word count sane": out.get("word_count", 0) > 50,
        "no hang": elapsed < CRAWL_WALL_CLOCK_LIMIT_S,
    }
    ok = all(checks.values())
    record(
        "crawl-hn", ok,
        f"status={out.get('status')} len={len(md)} words={out.get('word_count')} "
        f"elapsed={elapsed:.1f}s checks={checks}",
    )


# ---------------------------------------------------------------------------
# Test 3: blackhole IP must fail gracefully, never hang
# ---------------------------------------------------------------------------


async def test3_blackhole() -> None:
    print("\nTest 3: deep_crawl(http://10.255.255.1) blackhole IP")
    started = time.monotonic()
    try:
        out = await server.deep_crawl("http://10.255.255.1")
    except Exception as exc:  # noqa: BLE001
        elapsed = time.monotonic() - started
        record(
            "blackhole", False,
            f"raised instead of returning dict: {type(exc).__name__}: {exc} "
            f"(elapsed {elapsed:.1f}s)",
        )
        return
    elapsed = time.monotonic() - started
    checks = {
        "graceful status": out.get("status") in ("error", "timeout"),
        "empty markdown": out.get("markdown", "") == "",
        "no hang": elapsed < CRAWL_WALL_CLOCK_LIMIT_S,
    }
    record(
        "blackhole",
        all(checks.values()),
        f"status={out.get('status')} error={str(out.get('error'))[:80]!r} "
        f"elapsed={elapsed:.1f}s checks={checks}",
    )


# ---------------------------------------------------------------------------
# Test 4: base64 images / scripts / styles are stripped
# ---------------------------------------------------------------------------


async def test4_strip() -> None:
    print("\nTest 4: stripping of scripts, styles, base64 images")
    html = (
        "<html><head><style>body{color:red}</style></head><body>"
        "<script>var x = 1; console.log(x);</script>"
        "<h1>Marker Heading</h1>"
        "<img src='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFc43"
        "AAAAAAAAAAAADElEQVR4nGNgYPj///8/CAAJGAPz/7OoMwAA//+DyP//IPL//yDy"
        "//8g8v//IPL//wAAAAAAAAAAAAAAAAD//wAA//8AAAD/AAABGkR4fgAAAABJRU5ErkJggg==' />"
        "<p>Marker paragraph with body text. The quick brown fox jumps over the "
        "lazy dog. This sentence is long enough to keep the page above the "
        "crawler near-empty threshold used by its anti-bot heuristic, while the "
        "payloads above must still be stripped from the generated markdown.</p>"
        "</body></html>"
    )
    with tempfile.NamedTemporaryFile(
        "w", suffix=".html", delete=False, dir=server.PROJECT_DIR
    ) as fh:
        fh.write(html)
        path = fh.name
    try:
        out = await server.deep_crawl(f"file://{path}")
    finally:
        os.unlink(path)
    md = out.get("markdown", "")
    checks = {
        "status ok": out.get("status") == "ok",
        "content kept": "Marker Heading" in md and "Marker paragraph" in md,
        "no script": "<script" not in md.lower(),
        "no style": "<style" not in md.lower(),
        "no base64": "base64" not in md and "data:image" not in md,
        "under cap": len(md) <= server.MAX_MARKDOWN_CHARS,
    }
    record("strip", all(checks.values()), f"checks={checks}")


# ---------------------------------------------------------------------------


async def main() -> int:
    print("=" * 60)
    print("Deep Research MCP - self-validation")
    print("=" * 60)

    await test1_searxng()
    await test2_crawl_hn()
    await test3_blackhole()
    await test4_strip()

    # Clean browser shutdown (tests bypass the MCP lifespan).
    if server._crawler is not None and server._crawler.ready:
        with contextlib.suppress(Exception):
            await asyncio.wait_for(server._crawler.close(), timeout=15)

    print("\n" + "=" * 60)
    passed = sum(1 for _, ok, _ in RESULTS if ok)
    for name, ok, detail in RESULTS:
        print(f"  {'PASS' if ok else 'FAIL'}  {name}")
    print("=" * 60)
    print(f"Result: {passed}/{len(RESULTS)} passed")
    if passed < len(RESULTS):
        print("SOME TESTS FAILED")
        return 1
    print("ALL TESTS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
