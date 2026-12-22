import readline from 'node:readline';
import { LlmforkClient, sanitizeSecret, type LlmforkClientConfig } from './client.js';
import {
  estimateSessionSavings,
  formatBpsAsPercent,
  formatUusd,
  parseMultiplierToE6,
  parseUsdPer1mToUusd,
  type CatalogModel,
} from './pricing.js';

export const SERVER_NAME = '@llmfork/mcp-server';
export const SERVER_VERSION = '0.1.2';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

export interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export interface McpServerDeps {
  client?: LlmforkClient;
  clientConfig?: LlmforkClientConfig;
}

export interface McpServerInstance {
  handleMessage: (rawLine: string) => Promise<string | null>;
  startStdio: (
    input?: NodeJS.ReadableStream,
    output?: NodeJS.WritableStream,
  ) => { close: () => void; done: Promise<void> };
}

interface JsonRpcErrorPayload {
  code: number;
  message: string;
}

const TOOL_DEFINITIONS = [
  {
    name: 'llmfork_list_models',
    description:
      'List and filter the 62 curated frontier & ZDR models on LLMFork with retail USD rates per 1M tokens, prompt cache multipliers, long-context cliff thresholds, and spec URLs.',
    inputSchema: {
      type: 'object',
      properties: {
        creator: {
          type: 'string',
          description: 'Filter by creator slug (e.g. anthropic, openai, deepseek, google, x-ai).',
        },
        category: {
          type: 'string',
          description: 'Filter by category (e.g. coding, reasoning, budget, utility).',
        },
        modelClass: {
          type: 'string',
          description: 'Filter by route class (e.g. class_a_us_closed, class_b_open_or_direct, class_c_uncensored).',
        },
        supportsPromptCaching: {
          type: 'boolean',
          description: 'Filter to models with prompt caching enabled or disabled.',
        },
        search: {
          type: 'string',
          description: 'Case-insensitive substring match against canonical id, display name, or creator.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 62,
          default: 20,
          description: 'Maximum number of models to return (1..62, default 20).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'llmfork_estimate_savings',
    description:
      'Compute exact BigInt microdollar session cost (uncached vs Auto-Cache with 5m cache write + cache read multipliers and long-context cliff notes) for any curated LLMFork model.',
    inputSchema: {
      type: 'object',
      properties: {
        modelId: {
          type: 'string',
          description: 'Canonical model ID (e.g. anthropic/claude-fable-5.2 or deepseek/deepseek-v4.1-flash).',
        },
        turns: {
          type: 'integer',
          minimum: 1,
          maximum: 10000,
          default: 12,
          description: 'Number of agent turns in the session (default 12).',
        },
        sharedPrefixTokens: {
          type: 'integer',
          minimum: 0,
          maximum: 10000000,
          default: 32000,
          description: 'Repeated system + tools + context prefix tokens per turn (default 32000).',
        },
        deltaInputTokensPerTurn: {
          type: 'integer',
          minimum: 0,
          maximum: 10000000,
          default: 1200,
          description: 'Uncached new input tokens per turn (default 1200).',
        },
        outputTokensPerTurn: {
          type: 'integer',
          minimum: 0,
          maximum: 10000000,
          default: 800,
          description: 'Output tokens generated per turn (default 800).',
        },
        applyCliffGuard: {
          type: 'boolean',
          default: false,
          description:
            'Simulate per-key LLMFork Cliff Guard (block_long_ctx_200k): requests exceeding the model threshold are rejected with HTTP 400 (long_context_blocked) before balance reservation.',
        },
      },
      required: ['modelId'],
      additionalProperties: false,
    },
  },
  {
    name: 'llmfork_ping',
    description:
      'Run a zero-cost ($0.00) connectivity and auth dry-run probe using model "llmfork/ping" over OpenAI or Anthropic protocol. Reads LLMFORK_API_KEY strictly from server environment.',
    inputSchema: {
      type: 'object',
      properties: {
        protocol: {
          type: 'string',
          enum: ['openai', 'anthropic'],
          default: 'openai',
          description: 'Gateway endpoint protocol to test (openai or anthropic).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'llmfork_gateway_status',
    description:
      'Inspect live LLMFork gateway uptime, active curated model count, Class C enclave/ZDR count, Glass-Box probe metrics, and supported USDC/USDT/TON funding rails.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'llmfork_compare_models',
    description:
      'Compare two curated LLMFork models side-by-side in exact BigInt microdollars (0% vs cached single-turn cost, context cliff thresholds, repeated-input cache discount vs all-in turn savings, and dynamic comparator URL).',
    inputSchema: {
      type: 'object',
      properties: {
        modelA: {
          type: 'string',
          description: 'Canonical ID for the first model (e.g. deepseek/deepseek-v4.1-flash-1214).',
        },
        modelB: {
          type: 'string',
          description: 'Canonical ID for the second model (e.g. mistralai/mistral-5-flash).',
        },
        inputTokens: {
          type: 'integer',
          minimum: 1,
          maximum: 10000000,
          default: 100000,
          description: 'Prompt input tokens per single turn (default 100000).',
        },
        outputTokens: {
          type: 'integer',
          minimum: 1,
          maximum: 10000000,
          default: 5000,
          description: 'Output tokens generated per single turn (default 5000).',
        },
        cacheHitPct: {
          type: 'integer',
          minimum: 0,
          maximum: 100,
          default: 85,
          description: 'Share of input tokens served from prompt cache (0..100, default 85).',
        },
      },
      required: ['modelA', 'modelB'],
      additionalProperties: false,
    },
  },
] as const;

const RESOURCE_DEFINITIONS = [
  {
    uri: 'llmfork://llms.txt',
    name: 'llmfork-llms-txt',
    description: 'Live LLMFork llms.txt machine-readable platform reference',
    mimeType: 'text/plain',
  },
  {
    uri: 'llmfork://models.json',
    name: 'llmfork-models-json',
    description: 'Live LLMFork curated 62-model catalog JSON',
    mimeType: 'application/json',
  },
] as const;

function jsonRpcResult(id: string | number | null, result: unknown): string {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

function jsonRpcError(id: string | number | null, error: JsonRpcErrorPayload): string {
  return JSON.stringify({ jsonrpc: '2.0', id, error });
}

const E6_SCALE = 1_000_000n;
const E12_SCALE = 1_000_000_000_000n;
const BPS_SCALE = 10_000n;
const MIN_SAFE_INT_BIG = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_INT_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const INTEGER_TOKEN_RE = /^-?(?:0|[1-9]\d*)$/;
const INVALID_NUMERIC_SENTINEL = Object.freeze({ __invalidNumeric: true });
const MAX_JSON_DEPTH = 64;

function divRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new Error('Division by non-positive denominator');
  }
  if (numerator >= 0n) {
    return (numerator + denominator / 2n) / denominator;
  }
  const absNum = -numerator;
  return -((absNum + denominator / 2n) / denominator);
}

class JsonRpcSafeParser {
  private readonly text: string;
  private pos = 0;

  constructor(text: string) {
    this.text = text;
  }

  parseRoot(): unknown {
    this.skipWs();
    if (this.pos >= this.text.length) {
      throw new Error('Unexpected end of JSON input');
    }
    const val = this.parseValue(0);
    this.skipWs();
    if (this.pos !== this.text.length) {
      throw new Error(`Unexpected trailing token at position ${this.pos}`);
    }
    return val;
  }

  private skipWs(): void {
    while (this.pos < this.text.length) {
      const c = this.text.charCodeAt(this.pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
        this.pos += 1;
      } else {
        break;
      }
    }
  }

  private parseValue(depth: number): unknown {
    this.skipWs();
    if (this.pos >= this.text.length) {
      throw new Error('Unexpected end of JSON input');
    }
    const ch = this.text.charCodeAt(this.pos);
    if (ch === 0x7b) return this.parseObject(depth + 1);
    if (ch === 0x5b) return this.parseArray(depth + 1);
    if (ch === 0x22) return this.parseString();
    if (ch === 0x74) return this.parseLiteral('true', true);
    if (ch === 0x66) return this.parseLiteral('false', false);
    if (ch === 0x6e) return this.parseLiteral('null', null);
    if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) return this.parseNumber();
    throw new Error(`Unexpected token at position ${this.pos}`);
  }

  private parseLiteral<T extends boolean | null>(lit: string, value: T): T {
    if (this.text.slice(this.pos, this.pos + lit.length) !== lit) {
      throw new Error(`Invalid literal at position ${this.pos}`);
    }
    this.pos += lit.length;
    return value;
  }

  private parseObject(depth: number): Record<string, unknown> {
    if (depth > MAX_JSON_DEPTH) {
      throw new Error(`JSON nesting depth exceeds ${MAX_JSON_DEPTH}`);
    }
    this.pos += 1;
    this.skipWs();
    const out: Record<string, unknown> = {};
    if (this.text.charCodeAt(this.pos) === 0x7d) {
      this.pos += 1;
      return out;
    }
    while (true) {
      this.skipWs();
      if (this.text.charCodeAt(this.pos) !== 0x22) {
        throw new Error(`Expected object key at position ${this.pos}`);
      }
      const key = this.parseString();
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new Error(`Forbidden object key "${key}"`);
      }
      this.skipWs();
      if (this.text.charCodeAt(this.pos) !== 0x3a) {
        throw new Error(`Expected ':' at position ${this.pos}`);
      }
      this.pos += 1;
      const val = this.parseValue(depth);
      Object.defineProperty(out, key, {
        value: val,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      this.skipWs();
      const sep = this.text.charCodeAt(this.pos);
      if (sep === 0x7d) {
        this.pos += 1;
        return out;
      }
      if (sep !== 0x2c) {
        throw new Error(`Expected ',' or '}' at position ${this.pos}`);
      }
      this.pos += 1;
    }
  }

  private parseArray(depth: number): unknown[] {
    if (depth > MAX_JSON_DEPTH) {
      throw new Error(`JSON nesting depth exceeds ${MAX_JSON_DEPTH}`);
    }
    this.pos += 1;
    this.skipWs();
    const arr: unknown[] = [];
    if (this.text.charCodeAt(this.pos) === 0x5d) {
      this.pos += 1;
      return arr;
    }
    while (true) {
      arr.push(this.parseValue(depth));
      this.skipWs();
      const sep = this.text.charCodeAt(this.pos);
      if (sep === 0x5d) {
        this.pos += 1;
        return arr;
      }
      if (sep !== 0x2c) {
        throw new Error(`Expected ',' or ']' at position ${this.pos}`);
      }
      this.pos += 1;
    }
  }

  private parseString(): string {
    this.pos += 1;
    let out = '';
    while (this.pos < this.text.length) {
      const ch = this.text.charCodeAt(this.pos);
      if (ch === 0x22) {
        this.pos += 1;
        return out;
      }
      if (ch < 0x20) {
        throw new Error(`Unescaped control char at position ${this.pos}`);
      }
      if (ch === 0x5c) {
        this.pos += 1;
        const esc = this.text.charAt(this.pos);
        this.pos += 1;
        if (esc === '"' || esc === '\\' || esc === '/') out += esc;
        else if (esc === 'b') out += '\b';
        else if (esc === 'f') out += '\f';
        else if (esc === 'n') out += '\n';
        else if (esc === 'r') out += '\r';
        else if (esc === 't') out += '\t';
        else if (esc === 'u') {
          const hex = this.text.slice(this.pos, this.pos + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            throw new Error(`Invalid unicode escape at position ${this.pos}`);
          }
          this.pos += 4;
          out += String.fromCharCode(parseInt(hex, 16));
        } else {
          throw new Error(`Invalid escape sequence at position ${this.pos}`);
        }
      } else {
        out += this.text.charAt(this.pos);
        this.pos += 1;
      }
    }
    throw new Error('Unterminated JSON string');
  }

  private parseNumber(): number | typeof INVALID_NUMERIC_SENTINEL {
    const start = this.pos;
    if (this.text.charCodeAt(this.pos) === 0x2d) this.pos += 1;
    if (this.text.charCodeAt(this.pos) === 0x30) {
      this.pos += 1;
    } else {
      const d = this.text.charCodeAt(this.pos);
      if (!(d >= 0x31 && d <= 0x39)) {
        throw new Error(`Invalid number at position ${this.pos}`);
      }
      while (this.pos < this.text.length) {
        const c = this.text.charCodeAt(this.pos);
        if (c >= 0x30 && c <= 0x39) this.pos += 1;
        else break;
      }
    }
    if (this.pos < this.text.length && this.text.charCodeAt(this.pos) === 0x2e) {
      this.pos += 1;
      let fracDigits = 0;
      while (this.pos < this.text.length) {
        const c = this.text.charCodeAt(this.pos);
        if (c >= 0x30 && c <= 0x39) {
          this.pos += 1;
          fracDigits += 1;
        } else {
          break;
        }
      }
      if (fracDigits === 0) throw new Error(`Invalid fractional number at position ${this.pos}`);
    }
    if (
      this.pos < this.text.length &&
      (this.text.charCodeAt(this.pos) === 0x65 || this.text.charCodeAt(this.pos) === 0x45)
    ) {
      this.pos += 1;
      if (
        this.pos < this.text.length &&
        (this.text.charCodeAt(this.pos) === 0x2b || this.text.charCodeAt(this.pos) === 0x2d)
      ) {
        this.pos += 1;
      }
      let expDigits = 0;
      while (this.pos < this.text.length) {
        const c = this.text.charCodeAt(this.pos);
        if (c >= 0x30 && c <= 0x39) {
          this.pos += 1;
          expDigits += 1;
        } else {
          break;
        }
      }
      if (expDigits === 0) throw new Error(`Invalid exponent at position ${this.pos}`);
    }
    const raw = this.text.slice(start, this.pos);
    if (!INTEGER_TOKEN_RE.test(raw)) {
      return INVALID_NUMERIC_SENTINEL;
    }
    if (raw === '-0') return 0;
    const asBig = BigInt(raw);
    if (asBig < MIN_SAFE_INT_BIG || asBig > MAX_SAFE_INT_BIG) {
      return INVALID_NUMERIC_SENTINEL;
    }
    return parseInt(raw, 10);
  }
}

function parseJsonRpcMessage(raw: string): unknown {
  return new JsonRpcSafeParser(raw).parseRoot();
}

interface ModelTurnComparison {
  id: string;
  name: string;
  supportsPromptCaching: boolean;
  cacheReadMultiplier: string;
  longContextThresholdTokens: number | null;
  cliffTriggered: boolean;
  effectiveInputPer1mUusd: string;
  effectiveOutputPer1mUusd: string;
  uncachedTurnCostUusd: string;
  uncachedTurnCostUsd: string;
  cachedTurnCostUusd: string;
  cachedTurnCostUsd: string;
  repeatedInputCacheDiscountBps: string;
  repeatedInputCacheDiscountPct: string;
  allInTurnSavingsBps: string;
  allInTurnSavingsPct: string;
}

function computeModelTurnComparison(
  model: CatalogModel,
  inputTokens: number,
  outputTokens: number,
  cacheHitPct: number,
): ModelTurnComparison {
  const inputBig = BigInt(inputTokens);
  const outputBig = BigInt(outputTokens);
  const cacheHitBig = BigInt(cacheHitPct);

  const baseInPer1m = parseUsdPer1mToUusd(model.retail_input_per_1m_usd);
  const baseOutPer1m = parseUsdPer1mToUusd(model.retail_output_per_1m_usd);
  const cacheReadMultE6 = parseMultiplierToE6(model.cache_read_multiplier);
  const longCtxInMultE6 = parseMultiplierToE6(model.long_context_input_multiplier);
  const longCtxOutMultE6 = parseMultiplierToE6(model.long_context_output_multiplier);

  const minCacheBig =
    model.min_cache_tokens !== null && model.min_cache_tokens > 0
      ? BigInt(model.min_cache_tokens)
      : 0n;
  const hasCliffSurcharge = longCtxInMultE6 > E6_SCALE || longCtxOutMultE6 > E6_SCALE;
  const cliffTriggered =
    model.long_context_threshold_tokens !== null &&
    model.long_context_threshold_tokens > 0 &&
    hasCliffSurcharge &&
    inputTokens > model.long_context_threshold_tokens;

  const effectiveInPer1m = cliffTriggered
    ? divRoundHalfUp(baseInPer1m * longCtxInMultE6, E6_SCALE)
    : baseInPer1m;
  const effectiveOutPer1m = cliffTriggered
    ? divRoundHalfUp(baseOutPer1m * longCtxOutMultE6, E6_SCALE)
    : baseOutPer1m;

  const uncachedTurnCostUusd = divRoundHalfUp(
    inputBig * effectiveInPer1m + outputBig * effectiveOutPer1m,
    E6_SCALE,
  );

  const candidateCachedInput =
    model.supports_prompt_caching && cacheHitBig > 0n ? (inputBig * cacheHitBig) / 100n : 0n;
  const cachingActive =
    model.supports_prompt_caching &&
    cacheHitBig > 0n &&
    candidateCachedInput > 0n &&
    candidateCachedInput >= minCacheBig;
  const cachedInputBig = cachingActive ? candidateCachedInput : 0n;
  const uncachedInputBig = inputBig - cachedInputBig;

  const cachedTurnCostUusd = cachingActive
    ? divRoundHalfUp(
        cachedInputBig * effectiveInPer1m * cacheReadMultE6 +
          uncachedInputBig * effectiveInPer1m * E6_SCALE +
          outputBig * effectiveOutPer1m * E6_SCALE,
        E12_SCALE,
      )
    : uncachedTurnCostUusd;

  const rawDiscountBps = cachingActive
    ? divRoundHalfUp((E6_SCALE - cacheReadMultE6) * BPS_SCALE, E6_SCALE)
    : 0n;
  const repeatedInputCacheDiscountBps = rawDiscountBps > 0n ? rawDiscountBps : 0n;

  const savedUusd = uncachedTurnCostUusd - cachedTurnCostUusd;
  const allInTurnSavingsBps =
    uncachedTurnCostUusd > 0n ? divRoundHalfUp(savedUusd * BPS_SCALE, uncachedTurnCostUusd) : 0n;

  return {
    id: model.id,
    name: model.name,
    supportsPromptCaching: model.supports_prompt_caching,
    cacheReadMultiplier: model.cache_read_multiplier,
    longContextThresholdTokens: model.long_context_threshold_tokens,
    cliffTriggered,
    effectiveInputPer1mUusd: effectiveInPer1m.toString(),
    effectiveOutputPer1mUusd: effectiveOutPer1m.toString(),
    uncachedTurnCostUusd: uncachedTurnCostUusd.toString(),
    uncachedTurnCostUsd: formatUusd(uncachedTurnCostUusd),
    cachedTurnCostUusd: cachedTurnCostUusd.toString(),
    cachedTurnCostUsd: formatUusd(cachedTurnCostUusd),
    repeatedInputCacheDiscountBps: repeatedInputCacheDiscountBps.toString(),
    repeatedInputCacheDiscountPct: formatBpsAsPercent(repeatedInputCacheDiscountBps),
    allInTurnSavingsBps: allInTurnSavingsBps.toString(),
    allInTurnSavingsPct: formatBpsAsPercent(allInTurnSavingsBps),
  };
}

function formatCompareCliffCell(comp: ModelTurnComparison, model: CatalogModel): string {
  if (comp.cliffTriggered) {
    return `TRIGGERED (>${comp.longContextThresholdTokens})`;
  }
  const hasCliffSurcharge =
    parseMultiplierToE6(model.long_context_input_multiplier) > E6_SCALE ||
    parseMultiplierToE6(model.long_context_output_multiplier) > E6_SCALE;
  if (comp.longContextThresholdTokens !== null && hasCliffSurcharge) {
    return `Below (${comp.longContextThresholdTokens})`;
  }
  return comp.longContextThresholdTokens !== null ? 'Linear (flat 1.00x)' : 'Linear';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOptionalString(
  args: Record<string, unknown>,
  key: string,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  const raw = args[key];
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, error: `Argument "${key}" must be a string` };
  }
  return { ok: true, value: raw.trim() };
}

function readOptionalBoolean(
  args: Record<string, unknown>,
  key: string,
): { ok: true; value: boolean | undefined } | { ok: false; error: string } {
  const raw = args[key];
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'boolean') {
    return { ok: false, error: `Argument "${key}" must be a boolean` };
  }
  return { ok: true, value: raw };
}

function readOptionalInt(
  args: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
  fallback: number,
): { ok: true; value: number } | { ok: false; error: string } {
  const raw = args[key];
  if (raw === undefined) return { ok: true, value: fallback };
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min || raw > max) {
    return {
      ok: false,
      error: `Argument "${key}" must be an integer between ${min} and ${max}`,
    };
  }
  return { ok: true, value: raw };
}

function findCloseMatches(models: CatalogModel[], query: string): string[] {
  const needle = query.toLowerCase();
  const tokens = needle.split(/[\/_\s-]+/).filter((t) => t.length >= 2);
  const scored: Array<{ id: string; score: number }> = [];

  for (const m of models) {
    const hay = `${m.id} ${m.name} ${m.creator}`.toLowerCase();
    let score = 0;
    if (hay.includes(needle)) score += 10;
    for (const tok of tokens) {
      if (hay.includes(tok)) score += 2;
    }
    if (score > 0) {
      scored.push({ id: m.id, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  if (scored.length > 0) {
    return scored.slice(0, 5).map((s) => s.id);
  }
  return models.slice(0, 5).map((m) => m.id);
}

function formatModelsSummaryTable(models: CatalogModel[], totalCatalogCount: number): string {
  const lines: string[] = [
    `Showing ${models.length} of ${totalCatalogCount} curated active models (plus 600+ upstream on request):`,
    '',
    '| Model ID | Class | Input/1M | Output/1M | Cache Read | Cliff | Spec URL |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
  ];
  for (const m of models) {
    const cacheCol = m.supports_prompt_caching
      ? `${m.retail_cache_read_per_1m_usd ?? 'n/a'} (${m.cache_read_multiplier}x)`
      : 'n/a';
    const cliffCol =
      m.long_context_threshold_tokens !== null
        ? `>${m.long_context_threshold_tokens} (${m.long_context_input_multiplier}x/${m.long_context_output_multiplier}x)`
        : 'Linear';
    lines.push(
      `| ${m.id} | ${m.model_class} | ${m.retail_input_per_1m_usd} | ${m.retail_output_per_1m_usd} | ${cacheCol} | ${cliffCol} | ${m.spec_url} |`,
    );
  }
  return lines.join('\n');
}

export function createMcpServer(deps: McpServerDeps = {}): McpServerInstance {
  const client = deps.client ?? new LlmforkClient(deps.clientConfig);

  const makeToolError = (msg: string): McpToolResult => ({
    content: [{ type: 'text', text: client.sanitize(sanitizeSecret(msg)) }],
    isError: true,
  });

  const makeToolSuccess = (text: string, data: unknown): McpToolResult => ({
    content: [
      {
        type: 'text',
        text: `${text}\n\n${JSON.stringify(data, null, 2)}`,
      },
    ],
  });

  async function handleListModels(args: Record<string, unknown>): Promise<McpToolResult> {
    const creatorRes = readOptionalString(args, 'creator');
    if (!creatorRes.ok) return makeToolError(creatorRes.error);
    const categoryRes = readOptionalString(args, 'category');
    if (!categoryRes.ok) return makeToolError(categoryRes.error);
    const modelClassRes = readOptionalString(args, 'modelClass');
    if (!modelClassRes.ok) return makeToolError(modelClassRes.error);
    const cachingRes = readOptionalBoolean(args, 'supportsPromptCaching');
    if (!cachingRes.ok) return makeToolError(cachingRes.error);
    const searchRes = readOptionalString(args, 'search');
    if (!searchRes.ok) return makeToolError(searchRes.error);
    const limitRes = readOptionalInt(args, 'limit', 1, 62, 20);
    if (!limitRes.ok) return makeToolError(limitRes.error);

    const catalog = await client.fetchModelsCatalog();
    let filtered = catalog.models;

    if (creatorRes.value) {
      const target = creatorRes.value.toLowerCase();
      filtered = filtered.filter((m) => m.creator.toLowerCase() === target);
    }
    if (categoryRes.value) {
      const target = categoryRes.value.toLowerCase();
      filtered = filtered.filter((m) => m.category.toLowerCase() === target);
    }
    if (modelClassRes.value) {
      const target = modelClassRes.value.toLowerCase();
      filtered = filtered.filter((m) => m.model_class.toLowerCase().includes(target));
    }
    if (cachingRes.value !== undefined) {
      filtered = filtered.filter((m) => m.supports_prompt_caching === cachingRes.value);
    }
    if (searchRes.value) {
      const needle = searchRes.value.toLowerCase();
      filtered = filtered.filter(
        (m) =>
          m.id.toLowerCase().includes(needle) ||
          m.name.toLowerCase().includes(needle) ||
          m.creator.toLowerCase().includes(needle),
      );
    }

    const sliced = filtered.slice(0, limitRes.value);
    const summaryTable = formatModelsSummaryTable(sliced, catalog.count);
    return makeToolSuccess(summaryTable, {
      totalCatalogCount: catalog.count,
      matchedCount: filtered.length,
      returnedCount: sliced.length,
      catalogOnRequest: catalog.catalog_on_request,
      models: sliced,
    });
  }

  async function handleEstimateSavings(args: Record<string, unknown>): Promise<McpToolResult> {
    const modelIdRes = readOptionalString(args, 'modelId');
    if (!modelIdRes.ok || !modelIdRes.value) {
      return makeToolError(
        modelIdRes.ok ? 'Argument "modelId" is required and must be non-empty' : modelIdRes.error,
      );
    }
    const turnsRes = readOptionalInt(args, 'turns', 1, 10_000, 12);
    if (!turnsRes.ok) return makeToolError(turnsRes.error);
    const prefixRes = readOptionalInt(args, 'sharedPrefixTokens', 0, 10_000_000, 32_000);
    if (!prefixRes.ok) return makeToolError(prefixRes.error);
    const deltaRes = readOptionalInt(args, 'deltaInputTokensPerTurn', 0, 10_000_000, 1200);
    if (!deltaRes.ok) return makeToolError(deltaRes.error);
    const outputRes = readOptionalInt(args, 'outputTokensPerTurn', 0, 10_000_000, 800);
    if (!outputRes.ok) return makeToolError(outputRes.error);
    const cliffGuardRes = readOptionalBoolean(args, 'applyCliffGuard');
    if (!cliffGuardRes.ok) return makeToolError(cliffGuardRes.error);

    const catalog = await client.fetchModelsCatalog();
    const targetLower = modelIdRes.value.toLowerCase();
    const matched = catalog.models.find((m) => m.id.toLowerCase() === targetLower);
    if (!matched) {
      const closeMatches = findCloseMatches(catalog.models, modelIdRes.value);
      return makeToolError(
        `Model "${modelIdRes.value}" was not found in the curated LLMFork catalog (${catalog.count} active models). Close matches: ${closeMatches.join(', ')}`,
      );
    }

    const estimate = estimateSessionSavings({
      model: matched,
      turns: turnsRes.value,
      sharedPrefixTokens: prefixRes.value,
      deltaInputTokensPerTurn: deltaRes.value,
      outputTokensPerTurn: outputRes.value,
      applyCliffGuard: cliffGuardRes.value ?? false,
    });

    const savedBig = BigInt(estimate.savedCostUusd);
    const outcomeLine =
      savedBig < 0n
        ? `- Write overhead (1-turn cache warmup): +${formatUusd(-savedBig)} (${(-savedBig).toString()} µUSD · amortizes from turn 2+; ${estimate.sessionSavingsPct} overall session)`
        : `- Estimated savings: ${estimate.savedCostUsd} (${estimate.sessionSavingsPct} overall session · ${estimate.prefixSavingsPct} on repeated input prefix)`;

    const summary = estimate.blockedByCliffGuard
      ? [
          `Auto-Cache Savings Estimate for ${estimate.modelId} (${estimate.turns} turns — BLOCKED by Cliff Guard):`,
          `- Blocked turns: ${estimate.blockedTurnsCount} (HTTP 400 long_context_blocked before balance reservation)`,
          `- Estimated charge: ${estimate.cachedCostUsd} (${estimate.cachedCostUusd} µUSD)`,
          `- Details: ${estimate.explanation}`,
        ].join('\n')
      : [
          `Auto-Cache Savings Estimate for ${estimate.modelId} (${estimate.turns} turns):`,
          `- Without cache: ${estimate.uncachedCostUsd} (${estimate.uncachedCostUusd} µUSD)`,
          `- With Auto-Cache: ${estimate.cachedCostUsd} (${estimate.cachedCostUusd} µUSD)`,
          outcomeLine,
          `- Details: ${estimate.explanation}`,
        ].join('\n');

    return makeToolSuccess(summary, estimate);
  }

  async function handlePing(args: Record<string, unknown>): Promise<McpToolResult> {
    if ('apiKey' in args || 'api_key' in args) {
      return makeToolError(
        'Passing apiKey as a tool argument is forbidden for ZDR security. Set LLMFORK_API_KEY in the MCP server environment instead.',
      );
    }
    const protocolRes = readOptionalString(args, 'protocol');
    if (!protocolRes.ok) return makeToolError(protocolRes.error);
    const rawProto = protocolRes.value ?? 'openai';
    if (rawProto !== 'openai' && rawProto !== 'anthropic') {
      return makeToolError('Argument "protocol" must be either "openai" or "anthropic"');
    }

    const pingResult = await client.pingGateway(rawProto);
    if (!pingResult.configured) {
      return makeToolSuccess(pingResult.message, pingResult);
    }
    if (!pingResult.ok) {
      return {
        content: [
          {
            type: 'text',
            text: `${pingResult.message}\n\n${JSON.stringify(pingResult, null, 2)}`,
          },
        ],
        isError: true,
      };
    }

    return makeToolSuccess(pingResult.message, pingResult);
  }

  async function handleGatewayStatus(): Promise<McpToolResult> {
    const status = await client.fetchGatewayStatus();
    const lines = [
      `LLMFork Gateway Status: ${status.status.toUpperCase()} (HTTP ${status.httpStatus})`,
      `- Active curated models: ${status.activeModelsCount ?? 'n/a'} (Class C enclave/ZDR: ${status.classCModelsCount ?? 'n/a'})`,
      `- Uptime: ${status.uptimeSeconds !== null ? `${status.uptimeSeconds}s` : 'n/a'}`,
    ];
    if (status.glassBox) {
      lines.push(
        `- Glass-Box probe: model=${status.glassBox.model ?? 'n/a'}, ttftMs=${status.glassBox.ttftMs ?? 'n/a'}, cacheReadVerified=${String(status.glassBox.cacheReadVerified ?? false)}, checkedAt=${status.glassBox.checkedAtUtc ?? status.glassBox.timestamp ?? 'n/a'}`,
      );
    }
    lines.push(`- Crypto funding rails: ${status.fundedCryptoRails.join(' · ')}`);
    return makeToolSuccess(lines.join('\n'), status);
  }

  async function handleCompareModels(args: Record<string, unknown>): Promise<McpToolResult> {
    const modelARes = readOptionalString(args, 'modelA');
    if (!modelARes.ok || !modelARes.value) {
      return makeToolError(
        modelARes.ok ? 'Argument "modelA" is required and must be non-empty' : modelARes.error,
      );
    }
    const modelBRes = readOptionalString(args, 'modelB');
    if (!modelBRes.ok || !modelBRes.value) {
      return makeToolError(
        modelBRes.ok ? 'Argument "modelB" is required and must be non-empty' : modelBRes.error,
      );
    }
    const inputTokensRes = readOptionalInt(args, 'inputTokens', 1, 10_000_000, 100_000);
    if (!inputTokensRes.ok) return makeToolError(inputTokensRes.error);
    const outputTokensRes = readOptionalInt(args, 'outputTokens', 1, 10_000_000, 5_000);
    if (!outputTokensRes.ok) return makeToolError(outputTokensRes.error);
    const cacheHitPctRes = readOptionalInt(args, 'cacheHitPct', 0, 100, 85);
    if (!cacheHitPctRes.ok) return makeToolError(cacheHitPctRes.error);

    const catalog = await client.fetchModelsCatalog();
    const matchedA = catalog.models.find((m) => m.id.toLowerCase() === modelARes.value!.toLowerCase());
    if (!matchedA) {
      const closeMatches = findCloseMatches(catalog.models, modelARes.value);
      return makeToolError(
        `Model "${modelARes.value}" was not found in the curated LLMFork catalog (${catalog.count} active models). Close matches: ${closeMatches.join(', ')}`,
      );
    }
    const matchedB = catalog.models.find((m) => m.id.toLowerCase() === modelBRes.value!.toLowerCase());
    if (!matchedB) {
      const closeMatches = findCloseMatches(catalog.models, modelBRes.value);
      return makeToolError(
        `Model "${modelBRes.value}" was not found in the curated LLMFork catalog (${catalog.count} active models). Close matches: ${closeMatches.join(', ')}`,
      );
    }

    const compA = computeModelTurnComparison(
      matchedA,
      inputTokensRes.value,
      outputTokensRes.value,
      cacheHitPctRes.value,
    );
    const compB = computeModelTurnComparison(
      matchedB,
      inputTokensRes.value,
      outputTokensRes.value,
      cacheHitPctRes.value,
    );

    const costDeltaUncached =
      BigInt(compA.uncachedTurnCostUusd) - BigInt(compB.uncachedTurnCostUusd);
    const costDeltaCached = BigInt(compA.cachedTurnCostUusd) - BigInt(compB.cachedTurnCostUusd);
    const compareUrl = `https://llmfork.com/compare/custom?a=${encodeURIComponent(matchedA.id)}&b=${encodeURIComponent(matchedB.id)}`;
    const disclosure =
      'Cache discounts apply strictly to repeated prompt input tokens; output tokens bill at 1.00x.';

    const table = [
      `Model Comparison (${inputTokensRes.value} input / ${outputTokensRes.value} output tokens · ${cacheHitPctRes.value}% cache hit):`,
      '',
      '| Model ID | Uncached (0%) | Cached | Input Cache Discount | All-In Savings | Cliff |',
      '| :--- | :--- | :--- | :--- | :--- | :--- |',
      `| ${compA.id} | ${compA.uncachedTurnCostUsd} (${compA.uncachedTurnCostUusd} µUSD) | ${compA.cachedTurnCostUsd} (${compA.cachedTurnCostUusd} µUSD) | ${compA.repeatedInputCacheDiscountPct} | ${compA.allInTurnSavingsPct} | ${formatCompareCliffCell(compA, matchedA)} |`,
      `| ${compB.id} | ${compB.uncachedTurnCostUsd} (${compB.uncachedTurnCostUusd} µUSD) | ${compB.cachedTurnCostUsd} (${compB.cachedTurnCostUusd} µUSD) | ${compB.repeatedInputCacheDiscountPct} | ${compB.allInTurnSavingsPct} | ${formatCompareCliffCell(compB, matchedB)} |`,
      '',
      `- Delta (A - B) uncached: ${formatUusd(costDeltaUncached)} (${costDeltaUncached.toString()} µUSD)`,
      `- Delta (A - B) cached: ${formatUusd(costDeltaCached)} (${costDeltaCached.toString()} µUSD)`,
      `- Interactive comparator: ${compareUrl}`,
      `- Note: ${disclosure}`,
    ].join('\n');

    return makeToolSuccess(table, {
      inputTokens: inputTokensRes.value,
      outputTokens: outputTokensRes.value,
      cacheHitPct: cacheHitPctRes.value,
      modelA: compA,
      modelB: compB,
      costDeltaUncachedUusd: costDeltaUncached.toString(),
      costDeltaUncachedUsd: formatUusd(costDeltaUncached),
      costDeltaCachedUusd: costDeltaCached.toString(),
      costDeltaCachedUsd: formatUusd(costDeltaCached),
      compareUrl,
      disclosure,
    });
  }

  async function handleMessage(rawLine: string): Promise<string | null> {
    const trimmed = rawLine.trim();
    if (!trimmed) return null;

    let parsed: unknown;
    try {
      parsed = parseJsonRpcMessage(trimmed);
    } catch {
      return jsonRpcError(null, { code: -32700, message: 'Parse error: invalid JSON' });
    }

    if (!isPlainRecord(parsed) || parsed['jsonrpc'] !== '2.0') {
      return jsonRpcError(null, { code: -32600, message: 'Invalid Request: expected JSON-RPC 2.0 object' });
    }

    const hasId = 'id' in parsed && parsed['id'] !== undefined;
    const rawId = parsed['id'];
    const isValidId =
      rawId === null ||
      typeof rawId === 'string' ||
      (typeof rawId === 'number' && Number.isFinite(rawId));
    if (hasId && !isValidId) {
      return jsonRpcError(null, { code: -32600, message: 'Invalid Request: invalid JSON-RPC id' });
    }
    const id: string | number | null = hasId ? (rawId as string | number | null) : null;

    const method = parsed['method'];
    if (typeof method !== 'string' || method.length === 0) {
      return hasId
        ? jsonRpcError(id, { code: -32600, message: 'Invalid Request: missing method string' })
        : null;
    }

    // Notifications must not carry an id per JSON-RPC 2.0 and produce no response
    if (method.startsWith('notifications/')) {
      if (hasId) {
        return jsonRpcError(id, {
          code: -32600,
          message: 'Invalid Request: notifications must not include id',
        });
      }
      return null;
    }

    if (!hasId) {
      return null;
    }

    const params = isPlainRecord(parsed['params']) ? parsed['params'] : {};

    try {
      switch (method) {
        case 'initialize': {
          const requestedVersion =
            typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : '';
          const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
            ? requestedVersion
            : DEFAULT_PROTOCOL_VERSION;
          return jsonRpcResult(id, {
            protocolVersion,
            capabilities: {
              tools: {},
              resources: {},
            },
            serverInfo: {
              name: SERVER_NAME,
              version: SERVER_VERSION,
            },
          });
        }

        case 'ping': {
          return jsonRpcResult(id, {});
        }

        case 'tools/list': {
          return jsonRpcResult(id, { tools: TOOL_DEFINITIONS });
        }

        case 'tools/call': {
          const toolName = params['name'];
          if (typeof toolName !== 'string' || toolName.length === 0) {
            return jsonRpcError(id, { code: -32602, message: 'Invalid params: missing tool name' });
          }
          const rawArgs = params['arguments'];
          if (rawArgs !== undefined && !isPlainRecord(rawArgs)) {
            return jsonRpcError(id, {
              code: -32602,
              message: 'Invalid params: tool arguments must be an object',
            });
          }
          const toolArgs = rawArgs ?? {};

          let result: McpToolResult;
          if (toolName === 'llmfork_list_models') {
            result = await handleListModels(toolArgs);
          } else if (toolName === 'llmfork_estimate_savings') {
            result = await handleEstimateSavings(toolArgs);
          } else if (toolName === 'llmfork_ping') {
            result = await handlePing(toolArgs);
          } else if (toolName === 'llmfork_gateway_status') {
            result = await handleGatewayStatus();
          } else if (toolName === 'llmfork_compare_models') {
            result = await handleCompareModels(toolArgs);
          } else {
            return jsonRpcError(id, {
              code: -32602,
              message: `Unknown tool: ${client.sanitize(toolName)}`,
            });
          }
          return jsonRpcResult(id, result);
        }

        case 'resources/list': {
          return jsonRpcResult(id, { resources: RESOURCE_DEFINITIONS });
        }

        case 'resources/read': {
          const uri = params['uri'];
          if (typeof uri !== 'string' || uri.length === 0) {
            return jsonRpcError(id, { code: -32602, message: 'Invalid params: missing resource uri' });
          }
          if (uri === 'llmfork://llms.txt') {
            const text = await client.fetchLlmsTxt();
            return jsonRpcResult(id, {
              contents: [{ uri, mimeType: 'text/plain', text }],
            });
          }
          if (uri === 'llmfork://models.json') {
            const catalog = await client.fetchModelsCatalog();
            return jsonRpcResult(id, {
              contents: [
                {
                  uri,
                  mimeType: 'application/json',
                  text: JSON.stringify(catalog, null, 2),
                },
              ],
            });
          }
          return jsonRpcError(id, {
            code: -32002,
            message: `Resource not found: ${client.sanitize(uri)}`,
          });
        }

        default: {
          return jsonRpcError(id, {
            code: -32601,
            message: `Method not found: ${client.sanitize(method)}`,
          });
        }
      }
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : 'Internal server error';
      const safeMsg = client.sanitize(sanitizeSecret(rawMsg));
      if (method === 'tools/call') {
        return jsonRpcResult(id, makeToolError(safeMsg));
      }
      return jsonRpcError(id, { code: -32603, message: safeMsg });
    }
  }

  function startStdio(
    input: NodeJS.ReadableStream = process.stdin,
    output: NodeJS.WritableStream = process.stdout,
  ): { close: () => void; done: Promise<void> } {
    const rl = readline.createInterface({
      input,
      crlfDelay: Infinity,
    });

    let queue = Promise.resolve();
    let resolveDone: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    rl.on('line', (line: string) => {
      queue = queue.then(async () => {
        try {
          const response = await handleMessage(line);
          if (response !== null) {
            output.write(`${response}\n`);
          }
        } catch (err) {
          const rawMsg = err instanceof Error ? err.message : 'Unexpected stdio error';
          process.stderr.write(`${SERVER_NAME}: ${client.sanitize(sanitizeSecret(rawMsg))}\n`);
        }
      });
    });

    rl.on('close', () => {
      void queue.finally(() => {
        resolveDone();
      });
    });

    return {
      close: () => {
        rl.close();
      },
      done,
    };
  }

  return {
    handleMessage,
    startStdio,
  };
}
