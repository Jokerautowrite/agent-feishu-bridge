const assert = require('node:assert/strict');
const { handleCodexMessage } = require('../src/app/codex-event-service');
const { onFeishuTextEvent } = require('../src/app/dispatcher');
const { handleCardAction } = require('../src/presentation/card/card-service');
const { privateTasks, progressView } = require('../src/domain/interaction/task-progress');
const { withDeliveryHint } = require('../src/domain/attachments/delivery-hint');
const { closeInteractions } = require('../src/domain/interaction/card-flow');
const tick = () => new Promise(r => setImmediate(r));
async function test() {
  const cards = [], patches = [], replies = [];
  const ctx = { senderId:'person', messageId:'origin', chatId:'chat', chatType:'p2p' };
  const entry = { ...ctx, threadId:'task', turnId:'turn', state:'streaming' };
  const adapter = {
    sendInteractiveCard: async ({card}) => ({data:{message_id:'card'+cards.push(card)}}),
    patchInteractiveCard: async ({card}) => patches.push(card),
  };
  const rt = { backend:'codex', resolveChatType:()=> 'p2p', setChatType(){}, requireFeishuAdapter:()=>adapter,
    config:{cardActionSenderAllowlist:['uid'],feishuStreamingOutput:true}, upsertAssistantReplyCard:async()=>{},
    codex:{sendResponse:async (...args)=>replies.push(args)}, clearPendingReactionForThread:async()=>{},
    pendingChatContextByThreadId:new Map([['task',ctx]]),activeTurnIdByThreadId:new Map([['task','turn']]),
    currentRunKeyByThreadId:new Map([['task','task:turn']]),replyCardByRunKey:new Map([['task:turn',entry]]),
    pruneRuntimeMapSizes(){}, deliverToFeishu:async()=>{}, cleanupThreadRuntimeState(){}, sendInfoCardMessage:async()=>{},
  };
  for(const key of ['turnFailureTextByRunKey','assistantDeltaSeenByRunKey','toolTraceByRunKey','toolItemIdsByRunKey',
    'pendingApprovalByThreadId','activeTurnStartedAtByThreadId','activeTurnLastActivityAtByThreadId','reasoningTraceByRunKey',
    'latestTokenUsageByThreadId','progressRunKeyByThreadId'])rt[key]=new Map();
  function event(method,params={},id){handleCodexMessage(rt,{method,id,params:{threadId:'task',turnId:'turn',...params}});}
  const view=()=>progressView(rt,'task:turn',entry);
  const click=(number,value,form_value={},override={})=>handleCardAction(rt,{
    context:{open_chat_id:'chat',open_message_id:'card'+number},operator:{open_id:'person',user_id:'uid'},
    action:{value,form_value},...override,
  });
  assert.equal(view(),null);
  event('turn/plan/updated',{plan:[{step:'核对',status:'completed'},{step:'回归测试',status:'inProgress'}]});
  assert.match(view().title,/1\/2.*回归测试/);
  event('item/completed',{item:{id:'op',type:'commandExecution',command:'npm test',exitCode:1}});
  assert.match(view().content,/运行测试.*未成功/);
  assert.doesNotMatch(view().content,/npm/);
  for(const backend of ['claude','chuang','opencode','antigravity','gemini'])assert.deepEqual(progressView({...rt,backend},'task:turn',entry),view());
  const chuang = {...rt,backend:'chuang-os'};
  assert.deepEqual(progressView(chuang,'task:turn',entry),view());
  assert.equal(privateTasks(chuang,ctx.chatId),false);
  assert.equal(progressView({...chuang,resolveChatType:()=> 'group'},'task:turn',entry),undefined);
  assert.equal(progressView({...rt,resolveChatType:()=> 'group'},'task:turn',entry),undefined);
  const cmd='item/commandExecution/requestApproval';
  event(cmd,{command:'echo demo',turnId:'old'},50);
  event(cmd,{command:'echo demo'},1); event(cmd,{command:'echo demo'},1); await tick();
  assert.equal(cards.length,1);assert.equal(rt.pendingApprovalByThreadId.size,0);assert.match(view().title,/等待/);
  const button=cards[0].body.elements.at(-1).columns[0].elements[0].value;
  await click(2,button); await click(1,button,{}, {operator:{open_id:'stranger',user_id:'uid'}});
  await click(1,button,{}, {operator:{open_id:'person',user_id:'other'}});
  await click(1,{...button,decision:'always'}); assert.equal(replies.length,0);
  await Promise.all([click(1,button),click(1,button)]); await tick();
  assert.deepEqual(replies,[[1,{decision:'accept'}]]);assert.match(JSON.stringify(patches.at(-1)),/等待后端确认/);
  event('serverRequest/resolved',{requestId:1});await tick();assert.match(JSON.stringify(patches.at(-1)),/后端已确认/);
  event('item/tool/requestUserInput',{questions:[{id:'mode',question:'选哪个',options:[{label:'A'},{label:'B'}],isOther:true}]},2);await tick();
  const answer=cards[1].body.elements.find(c=>c.tag==='form').elements.at(-1).value;
  await click(2,answer,{q0_text:'   '}); assert.equal(replies.length,1);
  await click(2,answer,{q0:'opt1',q0_text:'  先列结论  '});
  assert.deepEqual(replies.at(-1),[2,{answers:{mode:{answers:['B\n补充：先列结论']}}}]);
  await click(2,answer,{q0:'opt0'}); assert.equal(replies.length,2);
  event('serverRequest/resolved',{requestId:2});
  event('item/permissions/requestApproval',{permissions:{network:{enabled:true},fileSystem:null}},3);await tick();
  const reject=cards[2].body.elements.at(-1).columns.at(-1).elements[0].value;
  await click(3,reject);assert.deepEqual(replies.at(-1),[3,{permissions:{},scope:'turn'}]);
  event('item/fileChange/requestApproval',{reason:'test'},4);await tick();
  const late=cards[3].body.elements.at(-1).columns[0].elements[0].value;
  closeInteractions(rt,'task','turn');await click(4,late);assert.equal(replies.length,3);
  await onFeishuTextEvent(rt,{message:{chat_id:'chat',chat_type:'p2p',message_type:'text',message_id:'origin',content:JSON.stringify({text:'测试卡片'})},sender:{sender_type:'user',sender_id:{open_id:'person'}}});
  assert.equal(cards.length,6);
  await click(5,cards[4].body.elements.at(-1).columns[0].elements[0].value);
  await click(6,cards[5].body.elements.find(c=>c.tag==='form').elements.at(-1).value,{q0:'b',q0_text:'先列结论'});await tick();
  assert.equal(replies.length,3);assert.match(JSON.stringify(patches.at(-1)),/详细.*补充：先列结论/);
  assert.match(withDeliveryHint(rt,{...ctx,text:'把视频发给我'},'发给我'),/deliverables/);
  assert.equal(withDeliveryHint(rt,{...ctx,text:'你好'},'你好'),'你好');
  assert.equal(withDeliveryHint(rt,{...ctx,chatType:'group',text:'发我图片'},'原文'),'原文');
  console.log('private task cards OK');
}
test().catch(e=>{console.error(e);process.exitCode=1});
