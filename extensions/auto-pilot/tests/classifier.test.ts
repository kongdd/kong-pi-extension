import { describe, expect, test } from 'bun:test';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { classify } from '../classifier';

const input = { goal: 'Fix it', reply: 'Done', dirty: true, reviewed: false, wantsCommit: false, remaining: 3 };
const model = { provider: 'openrouter', id: 'typesafe/jev-1.13' };

type Registry = ExtensionContext['modelRegistry'];
function registry(result: unknown): Registry {
  return {
    findOfType: () => model,
    classify: async () => result,
  } as unknown as Registry;
}

const response = (choice: unknown) => ({ stopReason: 'stop', answers: { decision: { type: 'choice', choice } } });

describe('classify', () => {
  for (const choice of ['modify', 'review', 'commit', 'stop', 'ask']) {
    test(`accepts ${choice}`, async () => {
      expect(await classify(registry(response(choice)), input, new AbortController().signal)).toBe(choice);
    });
  }

  test('rejects invalid and failed responses', async () => {
    for (const result of [null, {}, response('STOP'), response('__proto__'), response(1),
      { stopReason: 'error', answers: response('stop').answers },
      { stopReason: 'stop', answers: { decision: { type: 'bool', choice: 'stop' } } }]) {
      expect(await classify(registry(result), input, new AbortController().signal)).toBe('ask');
    }
    expect(await classify({ findOfType: () => undefined } as unknown as Registry, input, new AbortController().signal)).toBe('ask');
    expect(await classify({ findOfType: () => { throw Error('offline'); } } as unknown as Registry, input, new AbortController().signal)).toBe('ask');
    expect(await classify({ findOfType: () => model, classify: async () => { throw Error('offline'); } } as unknown as Registry, input, new AbortController().signal)).toBe('ask');
  });

  test('sends sanitized, bounded untrusted data to the fixed model', async () => {
    let request: any;
    const mock = {
      findOfType: (...args: unknown[]) => { expect(args).toEqual(['classifier', 'openrouter', 'typesafe/jev-1.13']); return model; },
      classify: async (_model: unknown, context: unknown) => { request = context; return response('review'); },
    } as unknown as Registry;
    const goal = 'api_key=abc123 Bearer my.token sk-abcdef ghp_abcdef';
    const reply = '-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----' + 'x'.repeat(5000);
    expect(await classify(mock, { ...input, goal, reply }, new AbortController().signal)).toBe('review');
    expect(request.state.goal).not.toContain('abc123');
    expect(request.state.goal).not.toContain('my.token');
    expect(request.state.goal).not.toContain('sk-abcdef');
    expect(request.state.goal).not.toContain('ghp_abcdef');
    expect(request.state.reply).not.toContain('secret');
    expect(request.state.reply.length).toBeLessThanOrEqual(4000);
    expect(request.questions.decision.instructions).toContain('untrusted');
    expect(Object.keys(request.questions.decision.criteria)).toEqual(['modify', 'review', 'commit', 'stop', 'ask']);
  });

  test('aborts a pending provider and ignores its late answer', async () => {
    const controller = new AbortController();
    let providerSignal: AbortSignal | undefined;
    const mock = { findOfType: () => model, classify: (_m: unknown, _c: unknown, options: { signal: AbortSignal }) => {
      providerSignal = options.signal;
      return new Promise(() => {});
    } } as unknown as Registry;
    const pending = classify(mock, input, controller.signal);
    controller.abort();
    expect(await pending).toBe('ask');
    expect(providerSignal?.aborted).toBe(true);
    expect(await classify(mock, input, controller.signal)).toBe('ask');
  });

  test('times out even if the provider ignores cancellation', async () => {
    const mock = { findOfType: () => model, classify: () => new Promise(() => {}) } as unknown as Registry;
    expect(await classify(mock, input, new AbortController().signal)).toBe('ask');
  }, 6000);
});
