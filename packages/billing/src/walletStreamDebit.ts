import { ConsumerFundingRequiredError } from '@account-bridge/core';
import type { ProviderId, WalletPricing, WalletStore } from '@account-bridge/core';

/** Default: debit after model chunks, before `[DONE]` (best-effort if debit fails post-flush). */
export type WalletStreamDebitTiming = 'after_content' | 'before_stream';

const DEFAULT_STREAM_OUTPUT_ESTIMATE_TOKENS = 500;

export interface StreamWalletDebitUsage {
  inputTokens: number;
  outputTokens?: number;
  model?: string;
  providerId: ProviderId;
}

export interface StreamWalletDebitParams {
  wallet: WalletStore;
  userId: string;
  appId: string;
  idempotencyKey: string;
  pricing?: WalletPricing;
  usage: StreamWalletDebitUsage;
}

export function estimateStreamPreDebitUsage(
  inputCharCount: number,
  providerId: ProviderId,
  model?: string,
): StreamWalletDebitUsage {
  return {
    inputTokens: Math.ceil(inputCharCount / 4),
    outputTokens: DEFAULT_STREAM_OUTPUT_ESTIMATE_TOKENS,
    model,
    providerId,
  };
}

/**
 * Debit wallet for an SSE response.
 * - `before_stream`: throws on failure (caller returns 402 before any bytes).
 * - `after_content` (default): logs and swallows failure — response bytes may already be sent.
 *   If the answer cost more than the balance, the rest of the balance is charged.
 */
export async function debitWalletForStream(
  timing: WalletStreamDebitTiming | undefined,
  phase: WalletStreamDebitTiming,
  params: StreamWalletDebitParams,
  onPostStreamDebitError?: (err: unknown) => void,
): Promise<void> {
  const mode = timing ?? 'after_content';
  if (mode !== phase) return;

  try {
    await params.wallet.debit({
      userId: params.userId,
      appId: params.appId,
      usage: params.usage,
      idempotencyKey: params.idempotencyKey,
      pricing: params.pricing,
    });
  } catch (err) {
    if (phase === 'after_content') {
      onPostStreamDebitError?.(err);
      if (err instanceof ConsumerFundingRequiredError) {
        await debitRemainingBalance(params).catch((rest) => onPostStreamDebitError?.(rest));
      }
      return;
    }
    throw err;
  }
}

/**
 * The answer is already sent, so take what is left. Otherwise the balance never
 * changes and the same request stays free.
 */
async function debitRemainingBalance(params: StreamWalletDebitParams): Promise<void> {
  // A concurrent request can spend credits between the read and the debit.
  for (let attempt = 1; ; attempt++) {
    const { balanceMicrocredits } = await params.wallet.getBalance(params.userId, params.appId);
    if (balanceMicrocredits <= 0) return;
    try {
      await params.wallet.debit({
        userId: params.userId,
        appId: params.appId,
        usage: params.usage,
        idempotencyKey: params.idempotencyKey,
        // Prices the request at exactly the remaining balance.
        pricing: { inputPer1kTokens: 0, outputPer1kTokens: 0, minPerRequest: balanceMicrocredits },
      });
      return;
    } catch (err) {
      if (!(err instanceof ConsumerFundingRequiredError) || attempt >= 3) throw err;
    }
  }
}

export function logPostStreamDebitFailure(err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[account-bridge] post-stream wallet debit failed (best-effort): ${message}`);
}
