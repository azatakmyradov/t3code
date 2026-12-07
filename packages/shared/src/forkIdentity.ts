/** Install identities shared by the fork's clients, server, and packaging. */
export const FORK_HOME_DIRECTORY = ".t3-fork";
export const FORK_APP_NAME = "T3 Fork";
export const FORK_APP_ID = "com.azatakmyradov.t3fork";
export const FORK_CLI_COMMAND = "t3-fork";
const FORK_NPM_SCOPE = "@azatakmyradov";
export const FORK_NPM_PACKAGE = `${FORK_NPM_SCOPE}/${FORK_CLI_COMMAND}`;
export const FORK_REPOSITORY = "azatakmyradov/t3code";
export const FORK_INSTALL_SCRIPT_BASE = `https://raw.githubusercontent.com/${FORK_REPOSITORY}/main/scripts`;
export const FORK_DEFAULT_PORT = 4773;
// Upstream's provider compatibility manifest names upstream releases, so the fork rates
// providers as the upstream release its code matches. Raise it with each upstream sync.
export const FORK_UPSTREAM_VERSION = "0.1.14";
// Upstream Clerk allows this renderer origin; OAuth callbacks share its OS handler.
export const FORK_DESKTOP_SCHEME = "t3code";
export const FORK_MOBILE_SCHEME = "t3-fork";
export const FORK_DEVELOPMENT_SCHEME = "t3-fork-dev";
export const FORK_PREVIEW_SCHEME = "t3-fork-preview";
