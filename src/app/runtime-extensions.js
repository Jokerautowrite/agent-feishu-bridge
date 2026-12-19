const emptyCodexProfiles = Object.freeze({
  displayNames: Object.freeze({}),
  profiles: Object.freeze({}),
  beforeSwitchCodexAppServerProfile: async () => {},
  getProfileHelpLines: () => [],
  getProfileNote: () => "",
});

function loadPrivateTextHook(file) {
  if (!file) return undefined;
  if (!require('node:path').isAbsolute(file)) throw new Error('Private text hook requires an absolute module path');
  const hook = require(file);
  if (typeof hook !== 'function') throw new Error('Private text hook must export a function');
  return hook;
}

module.exports = {
  privateText: loadPrivateTextHook(
    (process.env.AGENT_BRIDGE_PRIVATE_TEXT_HOOK || "").trim()
      || (process.env.CODEX_IM_PRIVATE_TEXT_HOOK || "").trim()
  ),
  codexProfiles: emptyCodexProfiles,
};
