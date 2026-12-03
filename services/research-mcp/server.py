#!/usr/bin/env python3
"""Deep Research MCP server for DeepSeek Harness (dsh).

Tools
-----
deep_search : query the local SearXNG meta-search engine (http://127.0.0.1:8080).
deep_crawl  : crawl a URL with headless Chromium via Crawl4AI.

Robustness guarantees
---------------------
* deep_search : hard 10 second timeout on the SearXNG HTTP call.
* deep_crawl  : hard 25 second wall-clock cap on the whole call (20 s
                Playwright navigation timeout inside, 25 s outer guard).
* deep_crawl  : strips scripts, styles and base64 payloads; the returned
                markdown is hard-capped at 12 000 characters.

Launch (stdio; this is what the dsh Cordis patch invokes):
    uv run --directory ./services/research-mcp server.py
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import re
import time
from contextlib import asynccontextmanager
from typing import Optional

import httpx
from crawl4ai import AsyncWebCrawler, BrowserConfig, CrawlerRunConfig
from mcp.server.fastmcp import FastMCP

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

PROJECT_DIR = os.path.dirname(os.path.abspath(__file__))
SEARXNG_URL = os.environ.get("SEARXNG_URL", "http://127.0.0.1:8080/search")
SEARCH_TIMEOUT_S = 10.0          # hard timeout for SearXNG calls
CRAWL_HARD_CAP_S = 25.0          # hard wall-clock cap for the whole crawl call
CRAWL_NAV_TIMEOUT_MS = 20_000    # Playwright navigation timeout (inside the cap)
MAX_MARKDOWN_CHARS = 12_000      # context-window protection
MAX_RESULTS_CAP = 50

TRUNCATION_NOTE = "\n\n[content truncated: 12000 character limit reached]"

logging.getLogger("crawl4ai").setLevel(logging.ERROR)
logging.getLogger("httpx").setLevel(logging.ERROR)

# ---------------------------------------------------------------------------
# Crawler lifecycle (shared instance; lazy start, closed on server shutdown)
# ---------------------------------------------------------------------------

_crawler: Optional[AsyncWebCrawler] = None
_crawler_lock = asyncio.Lock()


def _build_crawler() -> AsyncWebCrawler:
    return AsyncWebCrawler(
        config=BrowserConfig(
            headless=True,
            browser_type="chromium",
            verbose=False,
        ),
        base_directory=PROJECT_DIR,
    )


async def _ensure_crawler() -> AsyncWebCrawler:
    """Return the shared crawler, starting it on first use."""
    global _crawler
    async with _crawler_lock:
        if _crawler is None or not _crawler.ready:
            _crawler = _build_crawler()
            await _crawler.start()
        return _crawler


# ---------------------------------------------------------------------------
# Markdown cleaning
# ---------------------------------------------------------------------------

_SCRIPT_STYLE_RE = re.compile(
    r"<\s*(script|style)\b[^>]*>.*?<\s*/\s*\1\s*>", re.I | re.S
)
_IMAGE_DATA_URI_RE = re.compile(r"!\[[^\]]*\]\(\s*data:[^()\s]*\s*\)")
_LINK_DATA_URI_RE = re.compile(r"\[[^\]]*\]\(\s*data:[^()\s]*\s*\)")
_BARE_DATA_URI_RE = re.compile(r"data:[a-z.+/+-]+;base64,[A-Za-z0-9+/=]{64,}")


def clean_markdown(markdown: str) -> str:
    """Strip scripts, styles and base64 payloads; normalise whitespace."""
    if not markdown:
        return ""
    text = _SCRIPT_STYLE_RE.sub("", markdown)
    text = _IMAGE_DATA_URI_RE.sub("", text)
    text = _LINK_DATA_URI_RE.sub("", text)
    text = _BARE_DATA_URI_RE.sub("", text)
    text = re.sub(r"[ \t]+\n", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def cap_markdown(markdown: str, limit: int = MAX_MARKDOWN_CHARS) -> str:
    """Hard-cap markdown at `limit` characters (marker included)."""
    if len(markdown) <= limit:
        return markdown
    budget = max(0, limit - len(TRUNCATION_NOTE))
    return markdown[:budget] + TRUNCATION_NOTE


# ---------------------------------------------------------------------------
# MCP server
# ---------------------------------------------------------------------------


@asynccontextmanager
async def lifespan(server: FastMCP):
    """Warm the browser on startup; shut it down on exit."""
    with contextlib.suppress(Exception):
        await _ensure_crawler()
    try:
        yield
    finally:
        global _crawler
        if _crawler is not None:
            with contextlib.suppress(Exception):
                await _crawler.close()
            _crawler = None


mcp = FastMCP(
    "deep-research",
    instructions=(
        "Deep market research tools. Use deep_search to find sources, "
        "then deep_crawl to read the most promising ones. Crawl output is "
        "clean markdown hard-capped at 12000 characters; failed crawls "
        "return status 'error' or 'timeout' instead of hanging."
    ),
    lifespan=lifespan,
)


@mcp.tool()
async def deep_search(
    query: str,
    categories: str = "general",
    max_results: int = 8,
) -> list[dict]:
    """Search the web through the local SearXNG meta-search engine.

    Args:
        query: Search terms.
        categories: SearXNG category (general, news, science, it, files).
        max_results: Maximum results to return (1-50).

    Returns:
        List of dicts: {"title", "url", "snippet", "engine"}.
        Raises RuntimeError if SearXNG is unreachable or times out (10 s).
    """
    cap = max(1, min(int(max_results), MAX_RESULTS_CAP))
    params = {
        "q": query,
        "format": "json",
        "categories": categories,
    }
    try:
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(SEARCH_TIMEOUT_S),
            follow_redirects=True,
        ) as client:
            resp = await client.get(SEARXNG_URL, params=params)
            resp.raise_for_status()
            payload = resp.json()
    except httpx.TimeoutException as exc:
        raise RuntimeError(
            f"SearXNG timed out after {SEARCH_TIMEOUT_S:.0f}s "
            f"for query {query!r}"
        ) from exc
    except httpx.HTTPError as exc:
        raise RuntimeError(
            f"SearXNG request failed for query {query!r}: {exc}"
        ) from exc

    seen: set[str] = set()
    results: list[dict] = []
    for item in payload.get("results", []):
        if len(results) >= cap:
            break
        url = (item.get("url") or "").strip()
        if not url or url in seen:
            continue
        seen.add(url)
        results.append(
            {
                "title": (item.get("title") or "").strip(),
                "url": url,
                "snippet": (item.get("content") or "").strip()[:500],
                "engine": item.get("engine") or "",
            }
        )
    return results


def _crawl_response(
    url: str,
    result,
    *,
    status: str,
    error: Optional[str] = None,
    started: float,
) -> dict:
    """Shape a crawl result (or failure) into the documented dict."""
    markdown = ""
    if result is not None and result.markdown is not None:
        fit = getattr(result.markdown, "fit_markdown", None)
        markdown = cap_markdown(clean_markdown(fit if fit else str(result.markdown)))
    return {
        "status": status,
        "url": getattr(result, "redirected_url", None) or url,
        "status_code": getattr(result, "status_code", None),
        "error": error,
        "word_count": len(markdown.split()) if markdown else 0,
        "elapsed_sec": round(time.monotonic() - started, 2),
        "markdown": markdown,
    }


@mcp.tool()
async def deep_crawl(url: str) -> dict:
    """Crawl a URL with headless Chromium and return clean, size-capped markdown.

    Guarantees:
    * Hard 25 second wall-clock cap - this tool can never hang.
    * Scripts, styles and base64 payloads are stripped.
    * Markdown is hard-capped at 12 000 characters.

    Returns:
        {"status": "ok" | "error" | "timeout",
         "url", "status_code", "error", "word_count",
         "elapsed_sec", "markdown"}
    """
    if not re.match(r"^[a-zA-Z][a-zA-Z0-9+.\-]*://", url):
        url = "https://" + url

    crawler = await _ensure_crawler()
    settings = CrawlerRunConfig(
        page_timeout=CRAWL_NAV_TIMEOUT_MS,
        wait_until="domcontentloaded",
        screenshot=False,
        verbose=False,
    )
    started = time.monotonic()
    try:
        result = await asyncio.wait_for(
            crawler.arun(url=url, config=settings),
            timeout=CRAWL_HARD_CAP_S,
        )
    except asyncio.TimeoutError:
        return _crawl_response(
            url, None,
            status="timeout",
            error=f"hard {CRAWL_HARD_CAP_S:.0f}s cap exceeded",
            started=started,
        )
    except Exception as exc:  # noqa: BLE001 - surface any crawl failure
        return _crawl_response(
            url, None,
            status="error",
            error=f"{type(exc).__name__}: {exc}",
            started=started,
        )

    if result.success:
        return _crawl_response(url, result, status="ok", started=started)
    error = str(result.error_message or "crawl failed")
    status = "timeout" if "timeout" in error.lower() else "error"
    return _crawl_response(url, result, status=status, error=error, started=started)


def main() -> None:
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
