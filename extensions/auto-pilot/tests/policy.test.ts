import { describe, expect, test } from 'bun:test';
import { decide, progress, type Decision } from '../policy';

describe('decide', () => {
  const suggestions: Decision[] = ['modify', 'review', 'commit', 'stop', 'ask'];

  for (const dirty of [false, true]) {
    for (const reviewed of [false, true]) {
      for (const wantsCommit of [false, true]) {
        test(`dirty=${dirty}, reviewed=${reviewed}, wantsCommit=${wantsCommit}`, () => {
          const final = wantsCommit ? 'commit' : 'stop';
          const noChanges = wantsCommit ? 'ask' : 'stop';
          const expected: Decision[] = !dirty
            ? ['modify', noChanges, 'ask', noChanges, 'ask']
            : !reviewed
              ? ['modify', 'review', 'review', 'review', 'ask']
              : ['modify', final, final, final, 'ask'];

          const actual = suggestions.map((s) => decide(s, { dirty, reviewed, wantsCommit }));
          expect(actual).toEqual(expected);
        });
      }
    }
  }
});

describe('progress', () => {
  test('counts consecutive repeats and resets when the fingerprint changes', () => {
    const first = progress(undefined, 'a');
    expect(first).toEqual({ fingerprint: 'a', repeats: 0 });
    const second = progress(first, 'a');
    expect(second).toEqual({ fingerprint: 'a', repeats: 1 });
    const third = progress(second, 'a');
    expect(third).toEqual({ fingerprint: 'a', repeats: 2 });
    expect(progress(third, 'b')).toEqual({ fingerprint: 'b', repeats: 0 });
    expect(progress(third, 'a')).toEqual({ fingerprint: 'a', repeats: 3 });
  });
});
