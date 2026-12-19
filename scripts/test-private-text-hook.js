const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { onFeishuTextEvent } = require('../src/app/dispatcher');

function testPrivateTextHookEnvResolution() {
  const extPath = require.resolve('../src/app/runtime-extensions');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-private-hook-'));
  const modernHook = path.join(tempDir, 'modern-hook.js');
  const legacyHook = path.join(tempDir, 'legacy-hook.js');
  fs.writeFileSync(modernHook, 'module.exports = async () => "modern";\n');
  fs.writeFileSync(legacyHook, 'module.exports = async () => "legacy";\n');
  const prevModern = process.env.AGENT_BRIDGE_PRIVATE_TEXT_HOOK;
  const prevLegacy = process.env.CODEX_IM_PRIVATE_TEXT_HOOK;
  const loadFresh = () => {
    delete require.cache[extPath];
    return require(extPath).privateText;
  };
  try {
    delete process.env.AGENT_BRIDGE_PRIVATE_TEXT_HOOK;
    delete process.env.CODEX_IM_PRIVATE_TEXT_HOOK;
    assert.equal(loadFresh(), undefined);

    process.env.CODEX_IM_PRIVATE_TEXT_HOOK = legacyHook;
    assert.equal(loadFresh(), require(legacyHook), 'legacy hook env var remains supported');

    process.env.AGENT_BRIDGE_PRIVATE_TEXT_HOOK = modernHook;
    const bothLoaded = loadFresh();
    assert.equal(bothLoaded, require(modernHook), 'new hook env var takes precedence over legacy');

    delete process.env.CODEX_IM_PRIVATE_TEXT_HOOK;
    assert.equal(loadFresh(), require(modernHook));

    process.env.AGENT_BRIDGE_PRIVATE_TEXT_HOOK = 'relative/hook.js';
    assert.throws(() => loadFresh(), /absolute module path/);
  } finally {
    delete require.cache[extPath];
    if (prevModern === undefined) delete process.env.AGENT_BRIDGE_PRIVATE_TEXT_HOOK;
    else process.env.AGENT_BRIDGE_PRIVATE_TEXT_HOOK = prevModern;
    if (prevLegacy === undefined) delete process.env.CODEX_IM_PRIVATE_TEXT_HOOK;
    else process.env.CODEX_IM_PRIVATE_TEXT_HOOK = prevLegacy;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function main() {
  let normal = 0;
  const calls = [], replies = [];
  const runtime = {
    config: { adminOpenIds: ['owner'] }, setChatType() {},
    dispatchTextCommand: async () => false,
    extensions: { privateText: async input => { calls.push(input); return input.text === 'ping' ? 'pong' : null; } },
    sendInfoCardMessage: async input => replies.push(input),
    resolveWorkspaceContext: async () => { normal++; return null; }, sendWelcomeCard: async () => {},
  };
  const send = (who, text, type = 'user') => onFeishuTextEvent(runtime, {
    sender: { sender_type: type, sender_id: { open_id: who } },
    message: { message_id: 'msg', parent_id: 'ancestor', chat_id: 'direct', chat_type: 'p2p',
               message_type: 'text', content: JSON.stringify({ text }) },
  });
  await send('owner', 'ping');
  assert.deepEqual(calls, [{sender:'owner', chat:'direct', message:'msg', parent:'ancestor', text:'ping'}]);
  assert.equal(replies[0].text, 'pong');
  assert.equal(normal, 0);
  await send('owner', 'ordinary');
  await send('other', 'ping');
  await send('owner', 'ping', 'app');
  runtime.config.adminOpenIds = [];
  await send('owner', 'ping');
  assert.equal(calls.length, 2);
  assert.equal(normal, 4);
  runtime.config.adminOpenIds = ['owner'];
  runtime.dispatchTextCommand = async () => true;
  await send('owner', 'ping');
  assert.equal(calls.length, 2);
  const received = [];
  const restricted = {
    config: { adminOpenIds: ['owner'], privateAdminOnly: true }, setChatType() {},
    dispatchTextCommand: async m => { received.push(m.senderId); return true; },
  };
  const incoming = (id, type = 'p2p', senderType = 'user') => ({
    sender: { sender_type: senderType, sender_id: { open_id: id } },
    message: { message_type: 'text', chat_type: type, chat_id: 'private', message_id: 'probe',
      content: JSON.stringify({ text: '/help' }) },
  });
  await onFeishuTextEvent(restricted, incoming('visitor'));
  await onFeishuTextEvent(restricted, incoming('owner', 'group'));
  await onFeishuTextEvent(restricted, incoming('owner', 'p2p', 'app'));
  await onFeishuTextEvent(restricted, incoming('owner'));
  assert.deepEqual(received, ['owner']);
  restricted.config = { adminOpenIds: ['other'], privateTextHookOpenIds: ['operator'] };
  restricted.dispatchTextCommand = async () => false;
  restricted.extensions = { privateText: async ({ sender }) => 'hook:' + sender };
  restricted.sendInfoCardMessage = async ({ text }) => received.push(text);
  restricted.resolveWorkspaceContext = async () => null;
  restricted.sendWelcomeCard = async () => {};
  for (const id of ['operator', 'other', 'visitor']) {
    const message = incoming(id);
    message.message.content = JSON.stringify({ text: 'ping' });
    await onFeishuTextEvent(restricted, message);
  }
  assert.deepEqual(received, ['owner', 'hook:operator']);
  testPrivateTextHookEnvResolution();
  console.log('private text hook: ok');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
