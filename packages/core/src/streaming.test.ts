import { describe, expect, it } from 'vitest';
import { createHostBridgeClient } from './hostClient.js';
import { parseSseTextStream } from './streaming.js';

function sse(...events: string[]): Response {
  return new Response(events.map((e) => `data: ${e}\n\n`).join(''));
}

const hello = JSON.stringify({ choices: [{ delta: { content: 'Hel' } }] });

async function collect(stream: AsyncIterable<string>): Promise<{ text: string; error?: string }> {
  let text = '';
  try {
    for await (const chunk of stream) text += chunk;
  } catch (err) {
    return { text, error: (err as Error).message };
  }
  return { text };
}

describe('parseSseTextStream', () => {
  it.each([
    ['OpenAI-style', { error: { message: 'Provider stream interrupted' } }, 'Provider stream interrupted'],
    ['Anthropic-style', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, 'Overloaded'],
    ['plain string', { error: 'Stream interrupted' }, 'Stream interrupted'],
  ])('throws on a %s error event after yielding the text before it', async (_name, event, message) => {
    const result = await collect(parseSseTextStream(sse(hello, JSON.stringify(event)).body));
    expect(result).toEqual({ text: 'Hel', error: message });
  });

  it('still skips malformed and null chunks', async () => {
    const withNullError = JSON.stringify({ error: null, choices: [{ delta: { content: 'lo' } }] });
    const result = await collect(
      parseSseTextStream(sse(hello, '{not json', 'null', withNullError, '[DONE]').body),
    );
    expect(result).toEqual({ text: 'Hello' });
  });

  it('reaches callers of the host client', async () => {
    const bridge = createHostBridgeClient({
      baseUrl: 'https://host.test',
      getAuthHeaders: () => ({}),
      fetch: async () => sse(hello, JSON.stringify({ error: { message: 'Provider stream interrupted' } })),
      _suppressDeprecationWarning: true,
    });
    const client = await bridge.getClient('openai');
    const result = await collect(client.stream!([{ role: 'user', content: 'hi' }]));
    expect(result).toEqual({ text: 'Hel', error: 'Provider stream interrupted' });
  });
});
