export type Decision = 'modify' | 'review' | 'commit' | 'stop' | 'ask';

export function decide(
  suggestion: Decision,
  e: { dirty: boolean; reviewed: boolean; wantsCommit: boolean },
): Decision {
  if (suggestion === 'ask' || suggestion === 'modify') return suggestion;
  if (!e.dirty) return e.wantsCommit || suggestion === 'commit' ? 'ask' : 'stop';
  if (!e.reviewed) return 'review';
  return e.wantsCommit ? 'commit' : 'stop';
}

export function progress(
  previous: { fingerprint: string; repeats: number } | undefined,
  fingerprint: string,
): { fingerprint: string; repeats: number } {
  return {
    fingerprint,
    repeats: previous?.fingerprint === fingerprint ? previous.repeats + 1 : 0,
  };
}
