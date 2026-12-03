# tools

DeepSeek Harness (DSH) **Plugins & Services** for [`connorbless1990/tools`](https://github.com/connorbless1990/tools) — a monorepo of local building blocks that plug into DeepSeek Harness.

## Catalog

| Path | What it is |
| --- | --- |
| [`plugins/tds-context-guard`](plugins/tds-context-guard/README.md) | Context ceiling & random-ping cost guard + one-click new-chat handoff. **Requires [token-disrespector](https://github.com/connorbless1990/token-disrespector) installed & running first**, then add the plugin. |
| [`plugins/tds-output-compression`](plugins/tds-output-compression/README.md) | Static output-compression contract (off / demystify-lite / caveman / two-tier) injected KV-cache-safe. Works standalone or paired with token-disrespector + tds-context-guard. |
| [`services/research-mcp`](services/research-mcp/README.md) | Local Deep Research MCP server — SearXNG + Crawl4AI Docker stack + FastMCP (`deep_search` / `deep_crawl`). |

## Quick start

### `plugins/tds-context-guard`

1. Install and run [token-disrespector](https://github.com/connorbless1990/token-disrespector) first (`tds` proxy + `ctxroom` MCP server writing to `~/.tds`).
2. Ensure `pnpm` is installed (`npm install -g pnpm`).
3. In DSH, **Plugins → Add plugin** pointing to `plugins/tds-context-guard/` (or `link:/path/to/tools/plugins/tds-context-guard`).

```sh
cd plugins/tds-context-guard
node --test        # 15 tests
```

### `plugins/tds-output-compression`

1. Ensure `pnpm` is installed (`npm install -g pnpm`).
2. In DSH, **Plugins → Add plugin** pointing to `plugins/tds-output-compression/` (or `link:/path/to/tools/plugins/tds-output-compression`).
3. Pick a mode in **Plugins → Settings** (`off` / `demystify-lite` / `caveman` / `two-tier`).

```sh
cd plugins/tds-output-compression
node --test
```

### `services/research-mcp`

```sh
cd services/research-mcp
cp .env.example .env                       # set SEARXNG_SECRET (random hex)
docker compose up -d                       # SearXNG on http://127.0.0.1:8080
uv venv .venv --python 3.11
uv pip install --python ./.venv/bin/python -r requirements.txt
.venv/bin/playwright install chromium
.venv/bin/python test_validation.py        # 5 functional tests
```

Mount into DSH from the **repo root**:

```sh
npx @deepseek-ai/dsh web --patch ./services/research-mcp/patch.cordis.yml
```

## Repository layout

```
tools/
├── plugins/
│   ├── tds-context-guard/        # DSH plugin: context ceiling & cold-ping cost guard
│   └── tds-output-compression/   # DSH plugin: static output-compression contract
└── services/
    └── research-mcp/             # Deep Research MCP server (SearXNG + Crawl4AI + FastMCP)
```
