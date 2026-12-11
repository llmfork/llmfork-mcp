import readline from 'node:readline';
import { LlmforkClient, sanitizeSecret, type LlmforkClientConfig } from './client.js';
import { estimateSessionSavings, formatUusd, type CatalogModel } from './pricing.js';

export const SERVER_NAME = '@llmfork/mcp-server';
export const SERVER_VERSION = '0.1.1';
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
      'List and filter the 51 curated frontier & ZDR models on LLMFork with retail USD rates per 1M tokens, prompt cache multipliers, long-context cliff thresholds, and spec URLs.',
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
          maximum: 51,
          default: 20,
          description: 'Maximum number of models to return (1..51, default 20).',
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
    description: 'Live LLMFork curated 51-model catalog JSON',
    mimeType: 'application/json',
  },
] as const;

function jsonRpcResult(id: string | number | null, result: unknown): string {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

function jsonRpcError(id: string | number | null, error: JsonRpcErrorPayload): string {
  return JSON.stringify({ jsonrpc: '2.0', id, error });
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
    const limitRes = readOptionalInt(args, 'limit', 1, 51, 20);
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

  async function handleMessage(rawLine: string): Promise<string | null> {
    const trimmed = rawLine.trim();
    if (!trimmed) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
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
