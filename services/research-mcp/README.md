# Deep Research MCP Server

MCP server for deep market research, mounted into DeepSeek Harness (dsh)
via a Cordis patch. Bridges two local backends:

| Tool          | Backend                     | Guarantees                                                        |
|---------------|-----------------------------|-------------------------------------------------------------------|
| `deep_search` | SearXNG (`127.0.0.1:8080`)  | 10 s hard timeout; returns `[{title, url, snippet, engine}]`       |
| `deep_crawl`  | Crawl4AI headless Chromium  | 25 s hard wall-clock cap; scripts/styles/base64 stripped; markdown hard-capped at 12 000 chars |

## Files

- `docker-compose.yml` — SearXNG on port 8080
- `.env.example` — template for the local `.env` (SearXNG secret key)
- `searxng/settings.yml` — JSON format enabled, safe_search off, engines: google, duckduckgo, bing, brave, wikipedia
- `server.py` — FastMCP server (stdio)
- `patch.cordis.yml` — dsh plugin overlay (`@deepseek-ai/dsh-mcp-client`)
- `requirements.txt` — pinned dependencies
- `test_validation.py` — self-test (5 checks)
- `proto_check.py` — protocol-level check (spawns server, calls tools via MCP client)

## Setup

```bash
cd services/research-mcp

# 1. Start SearXNG (needs a secret key)
cp .env.example .env   # then set SEARXNG_SECRET (random hex, see the file)
docker compose up -d

# 2. Python environment (already built in .venv if you ran the original setup)
uv venv .venv --python 3.11
uv pip install --python ./.venv/bin/python -r requirements.txt
.venv/bin/playwright install chromium
```

## Validate

```bash
cd services/research-mcp
.venv/bin/python test_validation.py     # 5 functional tests
uv run python proto_check.py            # real MCP client over stdio
```

## Launch in dsh

Run from the **repo root** (so the patch's `--directory ./services/research-mcp`
resolves):

```bash
npx @deepseek-ai/dsh web --patch ./services/research-mcp/patch.cordis.yml
```

Requires `uv` on PATH (it is spawned by the dsh MCP client) and the
SearXNG container running. The patch registers the server as
`deep-research` with tools `deep_search` and `deep_crawl`.

## Behavior notes

- A crawl that fails (DNS, refusal, timeout) returns
  `{"status": "error" | "timeout", "error": "...", "markdown": ""}` —
  it never hangs.
- Crawl4AI's anti-bot heuristic marks pages with <100 bytes of stripped
  content as blocked; such pages return status `error` with a message.
- The browser is started lazily on first use and closed on server shutdown.
- Set `SEARXNG_URL` env var to point `deep_search` at a non-default endpoint.
- The SearXNG container will not start until `SEARXNG_SECRET` is set in `.env`
  (the shared placeholder default is rejected in production mode).
