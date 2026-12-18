const assert = require('node:assert/strict');
const { handleCodexMessage } = require('../src/app/codex-event-service');
const { onFeishuTextEvent } = require('../src/app/dispatcher');
const { handleCardAction } = require('../src/presentation/card/card-service');
const { progressView } = require('../src/domain/interaction/task-progress');
const { withDeliveryHint } = require('../src/domain/attachments/delivery-hint');
const { OpencodeRpcClient } = require('../src/infra/opencode/rpc-client');
const tick = () => new Promise(r => setImmediate(r));
async function test() {
  const cards = [], patches = [], replies = [];
  const ctx = { senderId:'person', messageId:'origin', chatId:'chat', chatType:'p2p' };
  const entry = { ...ctx, threadId:'task', turnId:'turn', state:'streaming' };
  const adapter = {
    sendInteractiveCard: async ({card}) => ({data:{message_id:'card'+cards.push(card)}}),
    patchInteractiveCard: async ({card}) => patches.push(card),
  };
  const rt = { backend:'opencode', resolveChatType:()=> 'p2p', setChatType(){}, requireFeishuAdapter:()=>adapter,
    config:{cardActionSenderAllowlist:['uid'],feishuStreamingOutput:true}, upsertAssistantReplyCard:async()=>{},
    codex:new OpencodeRpcClient({serverUrl:'http://opencode.test'}), clearPendingReactionForThread:async()=>{},
    pendingChatContextByThreadId:new Map([['task',ctx]]),activeTurnIdByThreadId:new Map([['task','turn']]),
    currentRunKeyByThreadId:new Map([['task','task:turn']]),replyCardByRunKey:new Map([['task:turn',entry]]),
    pruneRuntimeMapSizes(){}, deliverToFeishu:async()=>{}, cleanupThreadRuntimeState(){}, sendInfoCardMessage:async()=>{},
  };
  for(const key of ['turnFailureTextByRunKey','assistantDeltaSeenByRunKey','toolTraceByRunKey','toolItemIdsByRunKey',
    'pendingApprovalByThreadId','activeTurnStartedAtByThreadId','activeTurnLastActivityAtByThreadId','reasoningTraceByRunKey',
    'latestTokenUsageByThreadId','progressRunKeyByThreadId'])rt[key]=new Map();
  const view=()=>progressView(rt,'task:turn',entry);
  const click=(number,value,form_value={},override={})=>handleCardAction(rt,{
    context:{open_chat_id:'chat',open_message_id:'card'+number},operator:{open_id:'person',user_id:'uid'},
    action:{value,form_value},...override,
  });
  const client = rt.codex;
  const active = { turnId: 'turn', toolItems: new Map(), buffer: '', streamParts: new Map() };
  client.running.set('task', active);
  client.sessionDirs.set('task', '/test/a&b');
  client.onMessage(msg => handleCodexMessage(rt, msg));
  const emit = (type, data) => client.handleSseEvent({type, properties:{sessionID:'task', ...data}});
  const decide = (number, index=0) => cards[number-1].body.elements.at(-1).columns[index].elements[0].value;
  const answer = number => cards[number-1].body.elements.find(c=>c.tag==='form').elements.at(-1).value;
  const original = global.fetch;
  let status = 200;
  global.fetch = async (path, options) => {
    const url = new URL(path);
    replies.push([url.pathname, url.searchParams.get('directory'), options.method, options.body && JSON.parse(options.body)]);
    return { status, ok:status===200, json:async()=>true };
  };
  try {
    emit('todo.updated',{todos:[{content:'核对',status:'completed'},{content:'验收',status:'in_progress'}, {content:'跳过',status:'cancelled'}]});
    assert.match(view().title,/1\/2.*验收/);
    emit('message.part.updated',{part:{type:'tool',tool:'read',callID:'r1',state:{status:'completed'}}});
    assert.match(view().content,/查看文件.*已结束/);
    const p = {id:'perm_1', permission:'read',patterns:['demo.txt'],metadata:{unused:'never-render'},always:['*']};
    emit('permission.asked',{...p,sessionID:'other'});
    rt.resolveChatType = () => 'group'; emit('permission.asked',p); rt.resolveChatType = () => 'p2p';
    assert.equal(cards.length,0);
    emit('permission.asked',p); emit('permission.asked',p); await tick();
    assert.equal(cards.length,1); assert.match(view().title,/等待/);
    assert.doesNotMatch(JSON.stringify(cards[0]),/never-render|always|perm_1/);
    const first = decide(1);
    await click(1,{...first, decision:'always'}); await click(1,first,{}, {operator:{open_id:'other',user_id:'uid'}});
    await click(2,first); assert.equal(replies.length,0);
    await Promise.all([click(1,first),click(1,first)]); await tick();
    assert.deepEqual(replies,[['/permission/perm_1/reply','/test/a&b','POST',{reply:'once'}]]);
    assert.match(JSON.stringify(patches.at(-1)),/后端已确认处理/);
    assert.doesNotMatch(view().title,/等待/);
    const q = {id:'que_1',questions:[{question:'展示方式',options:[{label:'精简'},{label:'详细'}]},
      {question:'选两项',multiple:true,custom:false,options:[{label:'A'},{label:'B'}]}]};
    emit('question.asked',q); await tick();
    const form = { q0:'opt1', q0_text:'  先列结论  ', q1:['opt0','opt1'] };
    await click(2,answer(2),{...form,q1_text:'非法'}); assert.equal(replies.length,1);
    await click(2,answer(2),form); await tick();
    assert.deepEqual(replies.at(-1),['/question/que_1/reply','/test/a&b','POST',{answers:[['详细\n补充：先列结论'],['A','B']]}]);
    emit('question.asked',{...q,id:'que_2'}); await tick();
    await click(3,cards[2].body.elements.at(-1).value);
    assert.deepEqual(replies.at(-1),['/question/que_2/reject','/test/a&b','POST',undefined]);
    emit('permission.asked',{...p,id:'perm_2'}); await tick();
    await click(4,decide(4,1)); assert.deepEqual(replies.at(-1).at(-1),{reply:'reject'});
    emit('permission.asked',{...p,id:'perm_3'}); await tick();
    emit('permission.replied',{requestID:'perm_3',reply:'reject'}); await tick();
    await click(5,decide(5)); assert.equal(replies.length,4); assert.match(JSON.stringify(patches.at(-1)),/已确认拒绝/);
    emit('question.asked',{...q,id:'que_3'}); await tick(); status=404;
    await click(6,answer(6),form); await tick(); assert.match(JSON.stringify(patches.at(-1)),/请求已过期/);
    emit('permission.asked',{...p,id:'perm_4'}); await tick(); status=503;
    await click(7,decide(7)); await click(7,decide(7)); await tick();
    assert.equal(replies.length,6);assert.match(JSON.stringify(patches.at(-1)),/结果未知/);
    emit('permission.replied',{requestID:'perm_4',reply:'once'});await tick();assert.match(JSON.stringify(patches.at(-1)),/后端已确认处理/);
    emit('permission.asked',{...p,id:'perm_5'}); await tick();
    const sent = [], order = [];
    const { extractSendDirectives, stripSendDirectives } = require('../src/domain/attachments/outbound-directive-service');
    let finish;
    const gate = new Promise(resolve => { finish = resolve; });
    rt.deliverToFeishu = async e => {
      if (e.type === 'im.agent_reply') {
        const paths = extractSendDirectives(e.payload.text);
        if (paths.length) { await gate; sent.push(...paths); }
        order.push(stripSendDirectives(e.payload.text, false));
      } else if (e.type === 'im.run_state') order.push(e.payload.state);
    };
    const delta = delta => client.emit('item/agentMessage/delta',{threadId:'task',turnId:'turn',delta});
    for(const ch of '图 [示例] [[codex-feishu-send:deliverables/demo.png]] 正文[') delta(ch);
    client.emit('turn/completed',{threadId:'task',turnId:'turn'});await tick();
    assert.equal(order.join(''),'图 [示例] ');finish();await tick();
    assert.deepEqual(sent,['deliverables/demo.png']);assert.equal(order.join(''),'图 [示例]  正文[completed');
    assert.equal(rt.directiveTails.size,0);
    await click(8,decide(8));assert.equal(replies.length,6);
    assert.match(withDeliveryHint(rt,{...ctx,text:'把截图发给我'},'正文'),/deliverables/);
    assert.equal(withDeliveryHint(rt,{...ctx,text:'不要发我图片'},'正文'),'正文');
    await onFeishuTextEvent(rt,{message:{chat_id:'chat',chat_type:'p2p',message_type:'text',message_id:'origin',content:JSON.stringify({text:'测试卡片'})},sender:{sender_type:'user',sender_id:{open_id:'person'}}});
    await click(9,decide(9)); await click(10,answer(10),{q0:'b',q0_text:'先列结论'});await tick();
    assert.equal(replies.length,6);assert.match(JSON.stringify(patches.at(-1)),/详细.*补充：先列结论/);
  } finally { global.fetch=original; }
  console.log('OpenCode task cards OK');
}
test().catch(e=>{console.error(e);process.exitCode=1});
