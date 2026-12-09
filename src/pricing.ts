export interface CatalogModel {
  id: string;
  name: string;
  creator: string;
  category: string;
  model_class: string;
  uncensored_tier: string | null;
  has_tee: boolean;
  context_length: number;
  max_output_tokens: number;
  supports_prompt_caching: boolean;
  min_cache_tokens: number | null;
  cache_read_multiplier: string;
  cache_write_5m_multiplier: string;
  long_context_threshold_tokens: number | null;
  long_context_input_multiplier: string;
  long_context_output_multiplier: string;
  retail_input_per_1m_usd: string;
  retail_output_per_1m_usd: string;
  retail_cache_read_per_1m_usd: string | null;
  failover_allowed: boolean;
  failover_condition: string | null;
  retention_days: number;
  spec_url: string;
}

export interface EstimateSavingsParams {
  model: CatalogModel;
  turns: number;
  sharedPrefixTokens: number;
  deltaInputTokensPerTurn: number;
  outputTokensPerTurn: number;
  applyCliffGuard?: boolean;
}

export interface SessionSavingsEstimate {
  modelId: string;
  modelName: string;
  turns: number;
  sharedPrefixTokens: number;
  deltaInputTokensPerTurn: number;
  outputTokensPerTurn: number;
  supportsPromptCaching: boolean;
  cacheActivated: boolean;
  cliffThresholdTokens: number | null;
  cliffTriggered: boolean;
  cliffGuardApplied: boolean;
  blockedByCliffGuard: boolean;
  blockedTurnsCount: number;
  uncachedCostUusd: string;
  cachedCostUusd: string;
  savedCostUusd: string;
  uncachedCostUsd: string;
  cachedCostUsd: string;
  savedCostUsd: string;
  prefixSavingsPctBps: string;
  sessionSavingsPctBps: string;
  prefixSavingsPct: string;
  sessionSavingsPct: string;
  explanation: string;
}

const E6_SCALE = 1_000_000n;
const BPS_SCALE = 10_000n;

function parseScaledDecimalE6(raw: string, allowDollarPrefix: boolean, label: string): bigint {
  const trimmed = raw.trim();
  const pattern = allowDollarPrefix ? /^\$?(\d+)(?:\.(\d+))?$/ : /^(\d+)(?:\.(\d+))?$/;
  const match = pattern.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid ${label} string: "${raw}"`);
  }
  const wholePart = match[1] ?? '0';
  const fracPart = match[2] ?? '';
  const padded = fracPart.padEnd(6, '0');
  const whole = BigInt(wholePart);
  const frac = BigInt(padded.slice(0, 6));
  let result = whole * E6_SCALE + frac;
  if (fracPart.length > 6) {
    const nextDigit = padded[6] ?? '0';
    if (nextDigit >= '5') {
      result += 1n;
    }
  }
  return result;
}

export function parseUsdPer1mToUusd(usdText: string): bigint {
  return parseScaledDecimalE6(usdText, true, 'USD per 1M rate');
}

export function parseMultiplierToE6(multText: string): bigint {
  return parseScaledDecimalE6(multText, false, 'multiplier');
}

export function formatUusd(uusd: bigint): string {
  const negative = uusd < 0n;
  const abs = negative ? -uusd : uusd;
  const whole = abs / E6_SCALE;
  const fracFull = (abs % E6_SCALE).toString().padStart(6, '0');
  let frac = fracFull;
  while (frac.length > 2 && frac.endsWith('0')) {
    frac = frac.slice(0, -1);
  }
  return `${negative ? '-' : ''}$${whole.toString()}.${frac}`;
}

export function formatBpsAsPercent(bps: bigint): string {
  const negative = bps < 0n;
  const abs = negative ? -bps : bps;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${whole.toString()}.${frac}%`;
}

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

function assertSafeIntInRange(value: number, min: number, max: number, name: string): bigint {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return BigInt(value);
}

export function estimateSessionSavings(params: EstimateSavingsParams): SessionSavingsEstimate {
  const turnsBig = assertSafeIntInRange(params.turns, 1, 10_000, 'turns');
  const prefixBig = assertSafeIntInRange(
    params.sharedPrefixTokens,
    0,
    10_000_000,
    'sharedPrefixTokens',
  );
  const deltaBig = assertSafeIntInRange(
    params.deltaInputTokensPerTurn,
    0,
    10_000_000,
    'deltaInputTokensPerTurn',
  );
  const outputBig = assertSafeIntInRange(
    params.outputTokensPerTurn,
    0,
    10_000_000,
    'outputTokensPerTurn',
  );

  const { model } = params;
  const applyCliffGuard = Boolean(params.applyCliffGuard);

  const baseInPer1m = parseUsdPer1mToUusd(model.retail_input_per_1m_usd);
  const baseOutPer1m = parseUsdPer1mToUusd(model.retail_output_per_1m_usd);
  const cacheReadMultE6 = parseMultiplierToE6(model.cache_read_multiplier);
  const cacheWrite5mMultE6 = parseMultiplierToE6(model.cache_write_5m_multiplier);
  const longCtxInMultE6 = parseMultiplierToE6(model.long_context_input_multiplier);
  const longCtxOutMultE6 = parseMultiplierToE6(model.long_context_output_multiplier);

  const turnInputBig = prefixBig + deltaBig;
  const thresholdBig =
    model.long_context_threshold_tokens !== null
      ? assertSafeIntInRange(
          model.long_context_threshold_tokens,
          1,
          100_000_000,
          'long_context_threshold_tokens',
        )
      : null;

  const hasCliffSurcharge = longCtxInMultE6 > E6_SCALE || longCtxOutMultE6 > E6_SCALE;
  const cliffTriggered =
    thresholdBig !== null && thresholdBig > 0n && hasCliffSurcharge && turnInputBig > thresholdBig;
  const blockedByCliffGuard = cliffTriggered && applyCliffGuard;
  const blockedTurnsCount = blockedByCliffGuard ? params.turns : 0;

  const minCacheBig =
    model.min_cache_tokens !== null
      ? assertSafeIntInRange(model.min_cache_tokens, 0, 10_000_000, 'min_cache_tokens')
      : 0n;

  const cacheActivated =
    model.supports_prompt_caching && prefixBig > 0n && prefixBig >= minCacheBig;

  if (blockedByCliffGuard && thresholdBig !== null) {
    const blockedExplanation = `Rejected with HTTP 400 (long_context_blocked) before balance reservation when per-key block_long_ctx_200k Cliff Guard is enabled: per-turn input (${turnInputBig.toString()} tokens) exceeds ${model.id}'s ${thresholdBig.toString()}-token threshold (${model.long_context_input_multiplier}x/${model.long_context_output_multiplier}x surcharge avoided). Reduce turn input below ${thresholdBig.toString()} tokens or disable Cliff Guard.`;
    return {
      modelId: model.id,
      modelName: model.name,
      turns: params.turns,
      sharedPrefixTokens: params.sharedPrefixTokens,
      deltaInputTokensPerTurn: params.deltaInputTokensPerTurn,
      outputTokensPerTurn: params.outputTokensPerTurn,
      supportsPromptCaching: model.supports_prompt_caching,
      cacheActivated,
      cliffThresholdTokens: model.long_context_threshold_tokens,
      cliffTriggered,
      cliffGuardApplied: true,
      blockedByCliffGuard: true,
      blockedTurnsCount,
      uncachedCostUusd: '0',
      cachedCostUusd: '0',
      savedCostUusd: '0',
      uncachedCostUsd: formatUusd(0n),
      cachedCostUsd: formatUusd(0n),
      savedCostUsd: formatUusd(0n),
      prefixSavingsPctBps: '0',
      sessionSavingsPctBps: '0',
      prefixSavingsPct: '0.00%',
      sessionSavingsPct: '0.00%',
      explanation: blockedExplanation,
    };
  }

  const cliffSurchargeActive = cliffTriggered && !applyCliffGuard;

  const effectiveInPer1m = cliffSurchargeActive
    ? divRoundHalfUp(baseInPer1m * longCtxInMultE6, E6_SCALE)
    : baseInPer1m;
  const effectiveOutPer1m = cliffSurchargeActive
    ? divRoundHalfUp(baseOutPer1m * longCtxOutMultE6, E6_SCALE)
    : baseOutPer1m;

  const uncachedPrefixNumerator = turnsBig * prefixBig * effectiveInPer1m;
  const deltaInputNumerator = turnsBig * deltaBig * effectiveInPer1m;
  const outputNumerator = turnsBig * outputBig * effectiveOutPer1m;

  const uncachedCostUusd = divRoundHalfUp(
    uncachedPrefixNumerator + deltaInputNumerator + outputNumerator,
    E6_SCALE,
  );
  const uncachedPrefixCostUusd = divRoundHalfUp(uncachedPrefixNumerator, E6_SCALE);

  let cachedCostUusd: bigint;
  let cachedPrefixCostUusd: bigint;

  if (cacheActivated) {
    const readTurns = turnsBig - 1n;
    const turn1WriteNum = prefixBig * effectiveInPer1m * cacheWrite5mMultE6;
    const subsequentReadNum = readTurns * prefixBig * effectiveInPer1m * cacheReadMultE6;
    const cachedPrefixE12 = turn1WriteNum + subsequentReadNum;

    cachedPrefixCostUusd = divRoundHalfUp(cachedPrefixE12, E6_SCALE * E6_SCALE);
    cachedCostUusd = divRoundHalfUp(
      cachedPrefixE12 + (deltaInputNumerator + outputNumerator) * E6_SCALE,
      E6_SCALE * E6_SCALE,
    );
  } else {
    cachedPrefixCostUusd = uncachedPrefixCostUusd;
    cachedCostUusd = uncachedCostUusd;
  }

  const savedCostUusd = uncachedCostUusd - cachedCostUusd;
  const prefixSavedUusd = uncachedPrefixCostUusd - cachedPrefixCostUusd;

  const prefixSavingsPctBpsBig =
    uncachedPrefixCostUusd > 0n
      ? divRoundHalfUp(prefixSavedUusd * BPS_SCALE, uncachedPrefixCostUusd)
      : 0n;
  const sessionSavingsPctBpsBig =
    uncachedCostUusd > 0n
      ? divRoundHalfUp(savedCostUusd * BPS_SCALE, uncachedCostUusd)
      : 0n;

  const prefixSavingsPct = formatBpsAsPercent(prefixSavingsPctBpsBig);
  const sessionSavingsPct = formatBpsAsPercent(sessionSavingsPctBpsBig);

  const notes: string[] = [];
  if (!model.supports_prompt_caching) {
    notes.push(
      `Model ${model.id} does not support prompt caching, so repeated input stays at 1.00x (${formatUusd(uncachedCostUusd)} total).`,
    );
  } else if (prefixBig < minCacheBig || prefixBig === 0n) {
    notes.push(
      `Shared prefix (${params.sharedPrefixTokens} tokens) is below the ${minCacheBig.toString()}-token minimum cache threshold for ${model.id}; Auto-Cache does not activate (0.00% repeated-input savings).`,
    );
  } else if (params.turns === 1) {
    const overheadUusd = savedCostUusd < 0n ? -savedCostUusd : 0n;
    notes.push(
      `Single turn (turns = 1): Turn 1 incurs a 5m cache write (${model.cache_write_5m_multiplier}x) with 0 subsequent cache reads, adding ${formatUusd(overheadUusd)} initial write overhead; Auto-Cache delivers net session savings on multi-turn sessions (turns >= 2).`,
    );
  } else {
    notes.push(
      `Repeated input prefix cost drops by ${prefixSavingsPct} (Turn 1 5m write ${model.cache_write_5m_multiplier}x, Turns 2-${params.turns} cache read ${model.cache_read_multiplier}x). Overall session spend drops by ${sessionSavingsPct} (${formatUusd(savedCostUusd)} saved out of ${formatUusd(uncachedCostUusd)}) because delta input (${params.deltaInputTokensPerTurn}/turn) and output (${params.outputTokensPerTurn}/turn) tokens remain billed at 1.00x.`,
    );
  }

  if (cliffTriggered && thresholdBig !== null) {
    notes.push(
      `Long-context cliff triggered: per-turn input (${turnInputBig.toString()} tokens) exceeds ${thresholdBig.toString()} tokens, applying ${model.long_context_input_multiplier}x input and ${model.long_context_output_multiplier}x output multipliers. Enable LLMFork Cliff Guard to block unexpected cliff overages.`,
    );
  } else if (thresholdBig !== null && hasCliffSurcharge) {
    notes.push(
      `Long-context cliff threshold is ${thresholdBig.toString()} tokens (not exceeded at ${turnInputBig.toString()} tokens/turn).`,
    );
  } else if (thresholdBig !== null) {
    notes.push(
      `Flat 1.00x long-context pricing applies across the window (no >1.00x surcharge above ${thresholdBig.toString()} tokens).`,
    );
  }

  return {
    modelId: model.id,
    modelName: model.name,
    turns: params.turns,
    sharedPrefixTokens: params.sharedPrefixTokens,
    deltaInputTokensPerTurn: params.deltaInputTokensPerTurn,
    outputTokensPerTurn: params.outputTokensPerTurn,
    supportsPromptCaching: model.supports_prompt_caching,
    cacheActivated,
    cliffThresholdTokens: model.long_context_threshold_tokens,
    cliffTriggered,
    cliffGuardApplied: applyCliffGuard,
    blockedByCliffGuard: false,
    blockedTurnsCount: 0,
    uncachedCostUusd: uncachedCostUusd.toString(),
    cachedCostUusd: cachedCostUusd.toString(),
    savedCostUusd: savedCostUusd.toString(),
    uncachedCostUsd: formatUusd(uncachedCostUusd),
    cachedCostUsd: formatUusd(cachedCostUusd),
    savedCostUsd: formatUusd(savedCostUusd),
    prefixSavingsPctBps: prefixSavingsPctBpsBig.toString(),
    sessionSavingsPctBps: sessionSavingsPctBpsBig.toString(),
    prefixSavingsPct,
    sessionSavingsPct,
    explanation: notes.join(' '),
  };
}
