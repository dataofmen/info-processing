export const HERMETIC_GIT_ENV = Object.freeze({
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'core.excludesFile',
  GIT_CONFIG_VALUE_0: '/dev/null',
});

/** Isolates ephemeral test repos from host global/system git config (e.g. core.hooksPath). */
export function isolateTestGit() {
  Object.assign(process.env, HERMETIC_GIT_ENV);
}
