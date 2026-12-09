import type { CatalogModel } from './pricing.js';

export interface LlmforkClientConfig {
  siteUrl?: string;
  apiUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface ModelsCatalogResponse {
  source?: string;
  count: number;
  catalog_on_request: string;
  models: CatalogModel[];
}

export interface GlassBoxProbeInfo {
  status?: string;
  model?: string;
  ttftMs?: number;
  cacheReadVerified?: boolean;
  checkedAtUtc?: string;
  timestamp?: string;
}

export interface GatewayStatusResponse {
  sourceUrl: string;
  httpStatus: number;
  status: string;
  uptimeSeconds: number | null;
  version: string | null;
  activeModelsCount: number | null;
  publicModelsCount: number | null;
  classCModelsCount: number | null;
  glassBox: GlassBoxProbeInfo | null;
  fundedCryptoRails: string[];
}

export interface PingResult {
  configured: boolean;
  ok: boolean;
  protocol: 'openai' | 'anthropic';
  endpoint: string;
  httpStatus: number | null;
  latencyMs: number;
  headers: Record<string, string>;
  message: string;
  setupUrl: string;
}

const DEFAULT_SITE_URL = 'https://llmfork.com';
const DEFAULT_API_URL = 'https://api.llmfork.com';
const DEFAULT_TIMEOUT_MS = 15_000;

export const SUPPORTED_CRYPTO_RAILS: readonly string[] = [
  'USDC (5 networks: Ethereum ERC-20 [$50 min], Arbitrum One [$5 min], Base [$5 min], BNB Smart Chain BEP-20 [$5 min], Polygon [$5 min])',
  'USDT (7 networks: Ethereum ERC-20 [$50 min], Arbitrum One [$5 min], Base [$5 min], BNB Smart Chain BEP-20 [$5 min], Polygon [$5 min], TON [$5 min], Tron TRC-20 [$20 min])',
  'Native TON / GRAM (TON blockchain, $5.00 equivalent via 15m locked QR quote or spot address rate — not a 1:1 stablecoin)',
];

const SAFE_HEADER_ALLOWLIST: readonly string[] = [
  'x-llmfork-mode',
  'x-llmfork-cost-uusd',
  'x-llmfork-settlement-status',
  'x-llmfork-resolved-model',
  'x-llmfork-upstream-class',
  'x-llmfork-cache-ratio',
  'x-llmfork-loop-saved-uusd',
];

export function sanitizeSecret(text: string, apiKey?: string): string {
  let clean = text.replace(/sk-lfrk-[A-Za-z0-9_-]+/g, 'sk-lfrk-[REDACTED]');
  const trimmedKey = apiKey?.trim();
  if (trimmedKey && trimmedKey.length >= 8) {
    clean = clean.split(trimmedKey).join('[REDACTED]');
  }
  return clean;
}

function normalizeBaseUrl(raw: string | undefined, fallback: string): string {
  const val = raw?.trim();
  if (!val) return fallback;
  return val.replace(/\/+$/, '');
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function normalizeCatalogModel(raw: unknown): CatalogModel | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const id = asString(rec['id']);
  if (!id) return null;

  return {
    id,
    name: asString(rec['name'], id),
    creator: asString(rec['creator'], id.split('/')[0] ?? 'unknown'),
    category: asString(rec['category'], 'coding'),
    model_class: asString(rec['model_class'], 'class_b_open_or_direct'),
    uncensored_tier: asNullableString(rec['uncensored_tier']),
    has_tee: asBoolean(rec['has_tee'], false),
    context_length: asNumber(rec['context_length'], 0),
    max_output_tokens: asNumber(rec['max_output_tokens'], 0),
    supports_prompt_caching: asBoolean(rec['supports_prompt_caching'], false),
    min_cache_tokens: asNullableNumber(rec['min_cache_tokens']),
    cache_read_multiplier: asString(rec['cache_read_multiplier'], '1.00'),
    cache_write_5m_multiplier: asString(rec['cache_write_5m_multiplier'], '1.00'),
    long_context_threshold_tokens: asNullableNumber(rec['long_context_threshold_tokens']),
    long_context_input_multiplier: asString(rec['long_context_input_multiplier'], '1.00'),
    long_context_output_multiplier: asString(rec['long_context_output_multiplier'], '1.00'),
    retail_input_per_1m_usd: asString(rec['retail_input_per_1m_usd'], '$0.00'),
    retail_output_per_1m_usd: asString(rec['retail_output_per_1m_usd'], '$0.00'),
    retail_cache_read_per_1m_usd: asNullableString(rec['retail_cache_read_per_1m_usd']),
    failover_allowed: asBoolean(rec['failover_allowed'], false),
    failover_condition: asNullableString(rec['failover_condition']),
    retention_days: asNumber(rec['retention_days'], 0),
    spec_url: asString(rec['spec_url'], `https://llmfork.com/models/${id}`),
  };
}

export class LlmforkClient {
  private readonly siteUrl: string;
  private readonly apiUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(config: LlmforkClientConfig = {}) {
    this.siteUrl = normalizeBaseUrl(config.siteUrl, DEFAULT_SITE_URL);
    this.apiUrl = normalizeBaseUrl(config.apiUrl, DEFAULT_API_URL);
    this.apiKey = config.apiKey?.trim() ?? '';
    this.timeoutMs =
      typeof config.timeoutMs === 'number' && config.timeoutMs > 0
        ? config.timeoutMs
        : DEFAULT_TIMEOUT_MS;
    this.fetchFn = config.fetchImpl ?? globalThis.fetch;
  }

  public hasApiKey(): boolean {
    return this.apiKey.length > 0;
  }

  public sanitize(text: string): string {
    return sanitizeSecret(text, this.apiKey);
  }

  public async fetchModelsCatalog(): Promise<ModelsCatalogResponse> {
    const url = `${this.siteUrl}/models.json`;
    const res = await this.fetchFn(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch models catalog (${res.status}) from ${url}`);
    }
    const rawJson: unknown = await res.json();
    if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
      throw new Error('Invalid models catalog response shape');
    }
    const obj = rawJson as Record<string, unknown>;
    if (!Array.isArray(obj['models'])) {
      throw new Error('Models catalog response missing models array');
    }

    const models: CatalogModel[] = [];
    for (const item of obj['models']) {
      const normalized = normalizeCatalogModel(item);
      if (normalized) {
        models.push(normalized);
      }
    }

    return {
      source: asString(obj['source'], 'config/models.whitelist.json'),
      count: typeof obj['count'] === 'number' ? obj['count'] : models.length,
      catalog_on_request: asString(obj['catalog_on_request'], '600+'),
      models,
    };
  }

  public async fetchGatewayStatus(): Promise<GatewayStatusResponse> {
    const candidates = [
      `${this.siteUrl}/api/status`,
      `${this.apiUrl}/api/status`,
      `${this.apiUrl}/healthz`,
    ];
    const uniqueCandidates = Array.from(new Set(candidates));

    let lastError = 'Gateway status endpoint unreachable';
    for (const endpoint of uniqueCandidates) {
      try {
        const res = await this.fetchFn(endpoint, {
          method: 'GET',
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) {
          lastError = `Status endpoint ${endpoint} returned HTTP ${res.status}`;
          continue;
        }
        const rawJson: unknown = await res.json();
        if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
          lastError = `Invalid JSON object from ${endpoint}`;
          continue;
        }
        const obj = rawJson as Record<string, unknown>;
        const rawGlassBox = obj['glassBox'];
        let glassBox: GlassBoxProbeInfo | null = null;
        if (rawGlassBox && typeof rawGlassBox === 'object' && !Array.isArray(rawGlassBox)) {
          const gb = rawGlassBox as Record<string, unknown>;
          glassBox = {
            status: asNullableString(gb['status']) ?? undefined,
            model: asNullableString(gb['model']) ?? undefined,
            ttftMs: asNullableNumber(gb['ttftMs']) ?? undefined,
            cacheReadVerified:
              typeof gb['cacheReadVerified'] === 'boolean' ? gb['cacheReadVerified'] : undefined,
            checkedAtUtc: asNullableString(gb['checkedAtUtc']) ?? undefined,
            timestamp: asNullableString(gb['timestamp']) ?? undefined,
          };
        }

        return {
          sourceUrl: endpoint,
          httpStatus: res.status,
          status: asString(obj['status'], 'ok'),
          uptimeSeconds: asNullableNumber(obj['uptimeSeconds']),
          version: asNullableString(obj['version']),
          activeModelsCount: asNullableNumber(obj['activeModelsCount']),
          publicModelsCount: asNullableNumber(obj['publicModelsCount']),
          classCModelsCount: asNullableNumber(obj['classCModelsCount']),
          glassBox,
          fundedCryptoRails: [...SUPPORTED_CRYPTO_RAILS],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Network error';
        lastError = this.sanitize(msg);
      }
    }

    throw new Error(lastError);
  }

  public async fetchLlmsTxt(): Promise<string> {
    const url = `${this.siteUrl}/llms.txt`;
    const res = await this.fetchFn(url, {
      method: 'GET',
      headers: { accept: 'text/plain' },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch llms.txt (${res.status}) from ${url}`);
    }
    return await res.text();
  }

  public async pingGateway(protocol: 'openai' | 'anthropic' = 'openai'): Promise<PingResult> {
    const endpoint =
      protocol === 'anthropic'
        ? `${this.apiUrl}/v1/messages`
        : `${this.apiUrl}/v1/chat/completions`;

    if (!this.hasApiKey()) {
      return {
        configured: false,
        ok: false,
        protocol,
        endpoint,
        httpStatus: null,
        latencyMs: 0,
        headers: {},
        message:
          'LLMFORK_API_KEY is not set in the server environment. Get a free $0.00 virtual key at https://app.llmfork.com and configure LLMFORK_API_KEY in your MCP client environment to run zero-cost llmfork/ping dry-run checks.',
        setupUrl: 'https://app.llmfork.com',
      };
    }

    const headers: Record<string, string> =
      protocol === 'anthropic'
        ? {
            'content-type': 'application/json',
            'x-api-key': this.apiKey,
            'anthropic-version': '2023-06-01',
          }
        : {
            'content-type': 'application/json',
            authorization: `Bearer ${this.apiKey}`,
          };

    const body =
      protocol === 'anthropic'
        ? {
            model: 'llmfork/ping',
            max_tokens: 16,
            messages: [{ role: 'user', content: 'ping' }],
          }
        : {
            model: 'llmfork/ping',
            max_tokens: 16,
            messages: [{ role: 'user', content: 'ping' }],
          };

    const startMs = Date.now();
    try {
      const res = await this.fetchFn(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const latencyMs = Math.max(0, Date.now() - startMs);

      const capturedHeaders: Record<string, string> = {};
      for (const headerName of SAFE_HEADER_ALLOWLIST) {
        const value = res.headers.get(headerName);
        if (value !== null) {
          capturedHeaders[headerName] = this.sanitize(value);
        }
      }

      if (!res.ok) {
        const rawErr = await res.text();
        const safeErr = this.sanitize(rawErr).slice(0, 300);
        return {
          configured: true,
          ok: false,
          protocol,
          endpoint,
          httpStatus: res.status,
          latencyMs,
          headers: capturedHeaders,
          message: `Gateway returned HTTP ${res.status} for llmfork/ping (${safeErr || 'no body'})`,
          setupUrl: 'https://app.llmfork.com',
        };
      }

      // Consume response body cleanly without leaking prompt or secret data
      await res.text();
      return {
        configured: true,
        ok: true,
        protocol,
        endpoint,
        httpStatus: res.status,
        latencyMs,
        headers: capturedHeaders,
        message: `Zero-cost llmfork/ping (${protocol}) succeeded in ${latencyMs}ms (HTTP ${res.status}).`,
        setupUrl: 'https://app.llmfork.com',
      };
    } catch (err) {
      const latencyMs = Math.max(0, Date.now() - startMs);
      const rawMsg = err instanceof Error ? err.message : 'Ping request failed';
      return {
        configured: true,
        ok: false,
        protocol,
        endpoint,
        httpStatus: null,
        latencyMs,
        headers: {},
        message: `Ping error: ${this.sanitize(rawMsg)}`,
        setupUrl: 'https://app.llmfork.com',
      };
    }
  }
}
