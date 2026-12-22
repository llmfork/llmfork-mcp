# `@llmfork/mcp-server`

Official Model Context Protocol (MCP) stdio server for **[LLMFork](https://llmfork.com)** — inspect 62 curated frontier and ZDR models, compute exact `BigInt` microdollar KV-cache savings, inspect live gateway health, and execute zero-cost (`$0.00`) `llmfork/ping` dry-run diagnostics directly from your AI coding assistant.

- **Zero runtime dependencies** — pure Node.js 22+ TypeScript (`dependencies: {}`)
- **Zero-Float billing math** — all prices, multipliers, and savings computed in `BigInt` microdollars (`$1.00 = 1,000,000 µUSD`)
- **Two-Layer ZDR security** — zero prompt payloads written to disk; `LLMFORK_API_KEY` is read strictly from `process.env` (never accepted as a tool argument and never echoed in outputs, errors, stdout, or stderr)
- **`Auto-Cache` framing** — cuts repeated prompt input prefix cost by `~88%–97.5%` (cache-read pricing vs `1.00x` input), yielding `~50%–80%` overall session savings depending on output token share

---

## Quick Start

Run via `npx` (no global install required):

```bash
npx -y @llmfork/mcp-server
```

Optional environment variable (only needed for `llmfork_ping`; catalog, savings estimator, status, and resources work without an API key):

```bash
export LLMFORK_API_KEY="sk-lfrk-v1-your-key-here"
```

Get a free `$0.00` virtual API key at [https://app.llmfork.com](https://app.llmfork.com).

---

## Client Configuration

### Claude Code

```bash
claude mcp add llmfork -- npx -y @llmfork/mcp-server
```

With optional API key for `$0.00` ping checks:

```bash
claude mcp add llmfork -e LLMFORK_API_KEY=sk-lfrk-v1-your-key-here -- npx -y @llmfork/mcp-server
```

### Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "llmfork": {
      "command": "npx",
      "args": ["-y", "@llmfork/mcp-server"],
      "env": {
        "LLMFORK_API_KEY": "sk-lfrk-v1-your-key-here"
      }
    }
  }
}
```

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "llmfork": {
      "command": "npx",
      "args": ["-y", "@llmfork/mcp-server"],
      "env": {
        "LLMFORK_API_KEY": "sk-lfrk-v1-your-key-here"
      }
    }
  }
}
```

### Windsurf (`mcp_config.json`)

```json
{
  "mcpServers": {
    "llmfork": {
      "command": "npx",
      "args": ["-y", "@llmfork/mcp-server"],
      "env": {
        "LLMFORK_API_KEY": "sk-lfrk-v1-your-key-here"
      }
    }
  }
}
```

### Cline (`cline_mcp_settings.json`)

```json
{
  "mcpServers": {
    "llmfork": {
      "command": "npx",
      "args": ["-y", "@llmfork/mcp-server"],
      "env": {
        "LLMFORK_API_KEY": "sk-lfrk-v1-your-key-here"
      }
    }
  }
}
```

---

## Tools & Resources Reference

### Tools

| Name | Description | Auth Required |
| :--- | :--- | :--- |
| `llmfork_list_models` | Filter the 62 active curated models by `creator`, `category`, `modelClass`, `supportsPromptCaching`, `search`, or `limit` (`1..62`) with retail rates, cache multipliers, context cliffs, and spec URLs. | No |
| `llmfork_estimate_savings` | Calculate exact `BigInt` microdollar session cost (uncached vs `Auto-Cache` with 5m write + cache-read multipliers and long-context cliff notes) for any catalog model. | No |
| `llmfork_ping` | Execute a `$0.00` dry-run probe (`model: "llmfork/ping"`) over OpenAI `/v1/chat/completions` or Anthropic `/v1/messages`, returning latency, HTTP status, and Glass-Box headers (`X-LLMFork-Mode`, `X-LLMFork-Cost-Uusd`, `X-LLMFork-Settlement-Status`). | Optional (`LLMFORK_API_KEY` env var) |
| `llmfork_gateway_status` | Query live gateway uptime, active model count (`62`), Class C enclave/ZDR count (`10`), Glass-Box probe snapshot, and supported crypto funding rails. | No |
| `llmfork_compare_models` | Compare two curated models side-by-side in exact `BigInt` microdollars (`0%` vs cached single-turn cost, context cliff thresholds, repeated-input cache discount vs all-in turn savings, and dynamic comparator URL). | No |

### Resources

| URI | MIME Type | Description |
| :--- | :--- | :--- |
| `llmfork://llms.txt` | `text/plain` | Live machine-readable LLMFork documentation index (`/llms.txt`). |
| `llmfork://models.json` | `application/json` | Live curated 62-model catalog JSON (`/models.json`). |

---

## Prepaid USDC, USDT & TON Funding

LLMFork settles confirmed **USDC** and **USDT** deposits `1:1` into a permanent prepaid `BigInt` microdollar (`$1.00 = 1,000,000 µUSD`) usage balance (live processing rate shown in Console):

- **USDC (5 networks):** Ethereum ERC-20 (`$50.00` min), Arbitrum One (`$5.00` min), Base (`$5.00` min), BNB Smart Chain BEP-20 (`$5.00` min), Polygon (`$5.00` min)
- **USDT (7 networks):** Ethereum ERC-20 (`$50.00` min), Arbitrum One (`$5.00` min), Base (`$5.00` min), BNB Smart Chain BEP-20 (`$5.00` min), Polygon (`$5.00` min), TON (`$5.00` min), Tron TRC-20 (`$20.00` min)
- **Native TON / GRAM:** TON blockchain (`$5.00` equivalent via 15m locked QR quote or spot address rate — not a `1:1` stablecoin; shared permanent TON deposit address for native TON and USDT on TON)

Links:
- Platform: [https://llmfork.com](https://llmfork.com)
- Model Catalog: [https://llmfork.com/models](https://llmfork.com/models)
- Pricing Estimator: [https://llmfork.com/pricing](https://llmfork.com/pricing)
- Crypto Funding Rails: [https://llmfork.com/pay](https://llmfork.com/pay)
- Support: `support@llmfork.com`
