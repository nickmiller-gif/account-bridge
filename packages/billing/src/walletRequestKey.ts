import { randomUUID } from 'node:crypto';

const MAX_CLIENT_KEY_LENGTH = 200;

/**
 * Ledger key for one wallet-funded model call.
 *
 * The caller's `x-idempotency-key` is kept in the key so a charge can be traced
 * back to a request, but it never decides whether a charge happens: every call
 * that reaches the model costs the host money, and a stored answer is not
 * replayed. Using the header as the ledger key let a caller send the same value
 * on every request and pay once, and let two users who sent the same value share
 * one charge.
 */
export function createWalletRequestKey(clientKey: string | string[] | undefined): string {
  const first = Array.isArray(clientKey) ? clientKey[0] : clientKey;
  const label = (first ?? '').trim().slice(0, MAX_CLIENT_KEY_LENGTH);
  return label ? `req:${randomUUID()}:${label}` : `req:${randomUUID()}`;
}
