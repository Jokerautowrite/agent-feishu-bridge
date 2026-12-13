const assert = require('node:assert/strict');
const { onFeishuTextEvent } = require('../src/app/dispatcher');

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
  console.log('private text hook: ok');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
