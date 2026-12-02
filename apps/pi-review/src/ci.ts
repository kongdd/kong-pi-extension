export const SUBMIT_EVENT = "watch-ci:submit";
export type Submission = { sha: string; repo?: string };

export function githubRepository(remote: string) {
  return remote.match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/)?.[1];
}
