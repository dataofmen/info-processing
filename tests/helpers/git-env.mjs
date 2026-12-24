export const HERMETIC_GIT_ENV = Object.freeze({
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
});

/** Isolates ephemeral test repos from host global/system git config (e.g. core.hooksPath). */
export function isolateTestGit() {
  Object.assign(process.env, HERMETIC_GIT_ENV);
}
