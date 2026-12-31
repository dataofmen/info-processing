export const HERMETIC_GIT_ENV = Object.freeze({
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'core.excludesFile',
  GIT_CONFIG_VALUE_0: '/dev/null',
  // CI처럼 git 사용자 정보가 없는 조건. 커밋하는 쪽이 작성자를 직접 정해야 한다
  GIT_CONFIG_KEY_1: 'user.useConfigOnly',
  GIT_CONFIG_VALUE_1: 'true',
});

/** Isolates ephemeral test repos from host global/system git config (e.g. core.hooksPath). */
export function isolateTestGit() {
  Object.assign(process.env, HERMETIC_GIT_ENV);
}
