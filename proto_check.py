#!/usr/bin/env python3
"""Protocol-level check: spawn the MCP server over stdio (as dsh would)
and call both tools through a real MCP client session."""

import asyncio
import json
import os
import sys

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

HERE = os.path.dirname(os.path.abspath(__file__))


def _parse(result):
    if result.structuredContent is not None:
        sc = result.structuredContent
        if isinstance(sc, dict) and "result" in sc:
            return sc["result"]
        return sc
    return json.loads(result.content[0].text)


async def main() -> int:
    params = StdioServerParameters(
        command=os.path.join(HERE, ".venv", "bin", "python"),
        args=["server.py"],
        cwd=HERE,
    )
    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            tools = await session.list_tools()
            names = sorted(t.name for t in tools.tools)
            print(f"MCP handshake OK; tools: {names}")
            assert "deep_search" in names and "deep_crawl" in names

            r = await session.call_tool(
                "deep_search", {"query": "market research", "max_results": 3}
            )
            data = _parse(r)
            print(f"deep_search -> {len(data)} results, first: "
                  f"{data[0]['title'][:50]!r} {data[0]['url'][:60]}")
            assert len(data) >= 1

            r2 = await session.call_tool(
                "deep_crawl", {"url": "https://news.ycombinator.com"}
            )
            d2 = _parse(r2)
            print(f"deep_crawl  -> status={d2['status']} "
                  f"markdown_len={len(d2['markdown'])} words={d2['word_count']}")
            assert d2["status"] == "ok"
            assert 0 < len(d2["markdown"]) <= 12000

    print("PROTOCOL CHECK PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
