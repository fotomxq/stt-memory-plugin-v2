// ============================================================
// 单元测试 · v3.52.21 请求级注入兜底（host/inject-request.js）
// 口径（真机取证）：TauriTavern 上 `setExtensionPrompt` 有值但请求体里没有注入块 →
//   在 `CHAT_COMPLETION_SETTINGS_READY` 把最近一次注入文本写进本次请求的 messages；
//   已有注入块时**不重复注入**；关闭注入/无文本时**不碰请求**；解绑后彻底失效。
// ============================================================
import { makeReporter, makeHost, installGlobalHost } from '../harness/st-mock.js';
import { cfg, setKernelState, setScopeKey } from '../../core/model/runtime.js';
import { emptyState } from '../../core/state.js';
import { pushMemoryInject, clearInject, lastInjectTextOf } from '../../host/inject.js';
import { injectIntoRequest, bindRequestInject, unbindRequestInject, requestInjectStats, REQUEST_INJECT_MARK } from '../../host/inject-request.js';

const R = makeReporter('inject-request 请求级注入兜底（v3.52.21）');
const host = makeHost({});
installGlobalHost(host, null);
const ctx = host.ctx;
ctx.eventTypes.CHAT_COMPLETION_SETTINGS_READY = 'CHAT_COMPLETION_SETTINGS_READY';
ctx.eventTypes.GENERATE_AFTER_DATA = 'GENERATE_AFTER_DATA';

// 造一份可构建的注入正文：当前状态 + 一条情节
function richState() {
    const s = emptyState();
    s.state = { time: '深夜', date: '2025-08-19', location: '1单元101室', sceneFocus: null };
    s.atoms = [{ id: 'a1', title: '木箱', text: '角色甲在码头发现木箱，断口整齐。', date: '2025-08-19', tags: ['码头'], floor: 2 }];
    return s;
}
setKernelState(richState());
setScopeKey('角色甲');
cfg.timelyAnalysis = true;
cfg.injectCurrentPrompt = false;
const push = await pushMemoryInject({ queryText: '' });
const text = lastInjectTextOf();

function freshMessages() {
    return [
        { role: 'system', content: '你是角色甲。' },
        { role: 'user', content: '走进房间。' },
    ];
}

R.assert('A1 bindRequestInject：绑定 CHAT_COMPLETION_SETTINGS_READY + GENERATE_AFTER_DATA（幂等）', (() => {
    const r1 = bindRequestInject();
    const r2 = bindRequestInject();
    return push.ok && String(text).indexOf(REQUEST_INJECT_MARK) === 0 && text.length > 100
        && r1.bound === true && r1.types.length === 2
        && r2.reused === true && requestInjectStats().bound === true;
})(), { push: push.reason, chars: text.length, stats: requestInjectStats() });

R.assert('A2 事件路径：请求里没有注入块 → 作为 system 消息插到最后一条 user 之前', (() => {
    const data = { messages: freshMessages() };
    host.emit('CHAT_COMPLETION_SETTINGS_READY', data);
    const msgs = data.messages;
    return msgs.length === 3
        && msgs[2].role === 'user' && msgs[2].content === '走进房间。'
        && msgs[1].role === 'system' && String(msgs[1].content).indexOf(REQUEST_INJECT_MARK) === 0
        && requestInjectStats().inserts === 1;
})(), { stats: requestInjectStats() });

R.assert('A3 重复触发同一份请求数据：不重复注入（标记已存在 → 跳过）', (() => {
    const data = { messages: freshMessages() };
    host.emit('CHAT_COMPLETION_SETTINGS_READY', data);
    const n1 = data.messages.length;
    host.emit('CHAT_COMPLETION_SETTINGS_READY', data);   // 同一次请求再触发（dry-run 等）
    const n2 = data.messages.length;
    const marks = data.messages.filter((m) => String(m.content || '').indexOf(REQUEST_INJECT_MARK) >= 0).length;
    return n1 === n2 && n1 === 3 && marks === 1;
})());

R.assert('A4 扩展提示词已生效（请求里已有注入块）→ 原样跳过、不重复注入', (() => {
    const data = { messages: [{ role: 'system', content: '人设' }, { role: 'system', content: text }, { role: 'user', content: 'x' }] };
    const r = injectIntoRequest(data);
    return r.ok === true && r.skipped === 'already-present' && data.messages.length === 3;
})(), { r: injectIntoRequest({ messages: [{ role: 'system', content: text }] }) });

R.assert('A5 文本补全宿主：prompt 字符串末尾追加；重复不追加', (() => {
    const d1 = { prompt: '开场白' };
    const r1 = injectIntoRequest(d1);
    const d2 = { prompt: d1.prompt };
    const r2 = injectIntoRequest(d2);
    return r1.ok === true && d1.prompt.indexOf(REQUEST_INJECT_MARK) > 0 && d1.prompt.indexOf('开场白') === 0
        && r2.skipped === 'already-present' && d2.prompt === d1.prompt;
})());

R.assert('A6 关卡关闭（timelyAnalysis/injectCurrentPrompt 都关）与无文本时：一律不碰请求', (() => {
    const before = String(lastInjectTextOf());
    cfg.timelyAnalysis = false;
    cfg.injectCurrentPrompt = false;
    const d1 = { messages: freshMessages() };
    const r1 = injectIntoRequest(d1);
    cfg.timelyAnalysis = true;
    clearInject();
    const d2 = { messages: freshMessages() };
    const r2 = injectIntoRequest(d2);
    cfg.timelyAnalysis = true;
    return r1.ok === false && r1.reason === 'gate-closed' && d1.messages.length === 2
        && r2.ok === false && r2.reason === 'no-text' && d2.messages.length === 2
        && before.length > 0 && String(lastInjectTextOf()) === '';
})());

R.assert('A7 unbindRequestInject：解绑后事件不再写请求；无 eventSource 时绑定安全失败', (() => {
    unbindRequestInject();
    const data = { messages: freshMessages() };
    host.emit('CHAT_COMPLETION_SETTINGS_READY', data);
    const still = data.messages.length === 2;
    const r = bindRequestInject();   // 重新绑定（后续用例/调试依赖）
    const st = requestInjectStats();
    return still && st.bound === true && r.bound === true && st.events >= 3;
})());

R.done();
