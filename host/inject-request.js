// ============================================================
// host/inject-request.js —— 请求级注入兜底（v3.52.21）
//
// 为什么需要它（真机取证）：
//   TauriTavern 2.4.0（SillyTavern 1.13.4 前端）上，
//   `setExtensionPrompt('ftt_memory_v2', 11657 字, IN_PROMPT, 0)` 之后
//   `extensionPrompts` 里确实有值（拦截器 lastPush.chars = 11657、readInject 也正常），
//   但紧接着的 `llm-api-*.request.json` 请求体里**没有** `# FTT 记忆注入` 块 ——
//   扩展提示词没有进入该宿主的 Chat Completion 组装结果（世界引擎插件的 `【世界信息】`
//   同样不在任何留档请求里，说明这不是本插件独有的写法问题）。
//
// 做法：只作用于**本次请求数据**的兜底 ——
//   监听 `CHAT_COMPLETION_SETTINGS_READY`（ST 在「请求已组装、尚未发出」时发出，事件参数
//   即本次请求数据，可原地修改 `messages`；ST-Prompt-Template 同款用法），
//   若请求里没有本插件的注入块，就把最近一次构建的注入文本作为一条 `system` 消息插到
//   **最后一条 user 消息之前**；已有注入块（浏览器版酒馆里扩展提示词生效的路径）则原样跳过，
//   绝不重复注入。文本补全宿主再兜底处理 `data.prompt`（字符串）末尾追加。
//
// 边界：
//   · 不写任何持久化数据、不调用 AI、不新增配置键；
//   · 注入文本只来自 `host/inject.js` 的**最近一次成功构建**（`lastInjectTextOf()`），
//     因此与面板读数、注入预算、召回口径完全一致；
//   · 关闭注入（`injectGateOpen()` 为假）或没有可注入文本时，一律不碰请求。
// ============================================================
import { getCtx } from './st-api.js';
import { lastInjectTextOf, injectGateOpen } from './inject.js';
import { debugLogPush } from '../adapters/debug-log.js';

/** 注入块的固定标记（与 `host/inject.js#wrapInjectText` 的结构头逐字一致） */
export const REQUEST_INJECT_MARK = '# FTT 记忆注入';

const state = {
    bound: false,
    events: 0,
    inserts: 0,
    skips: 0,
    chars: 0,
    removed: 0,
    errors: 0,
    lastAt: 0,
    lastReason: '',
};

/** 请求级兜底的只读读数（调试页 / 调试桥 `ftt.snapshot`） */
export function requestInjectStats() { return Object.assign({}, state, { mark: REQUEST_INJECT_MARK }); }

function dbg(data) { try { debugLogPush('发送记忆', data); } catch (e) { /* 日志失败不影响注入 */ } }

/** 取一条消息的纯文本（兼容 string / 多段 content 数组） */
function textOfMessage(m) {
    const c = m && m.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
        let out = '';
        for (const p of c) { if (p && typeof p.text === 'string') out += p.text; }
        return out;
    }
    return '';
}

/** 在消息数组里找注入块所在下标（找不到 → -1） */
function markIndex(msgs) {
    for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i] && textOfMessage(msgs[i]).indexOf(REQUEST_INJECT_MARK) >= 0) return i;
    }
    return -1;
}

/**
 * 把记忆块写进一份请求数据（原地修改）。纯函数式语义：返回统计结果，不做 I/O。
 * @param {object} data 宿主给出的请求数据（含 `messages` 数组；文本补全为 `prompt` 字符串）
 * @returns {{ok:boolean, reason?:string, skipped?:string, index?:number, chars?:number}}
 */
export function injectIntoRequest(data) {
    if (!data || typeof data !== 'object') return { ok: false, reason: 'no-data' };
    if (!injectGateOpen()) return { ok: false, reason: 'gate-closed' };
    const text = String(lastInjectTextOf() || '');
    if (!text.trim()) return { ok: false, reason: 'no-text' };

    const msgs = Array.isArray(data.messages) ? data.messages : null;
    if (!msgs || !msgs.length) {
        // 文本补全宿主：prompt 是整段字符串 → 末尾追加（已有标记则不重复）
        const p = typeof data.prompt === 'string' ? data.prompt : '';
        if (!p) return { ok: false, reason: 'no-messages' };
        if (p.indexOf(REQUEST_INJECT_MARK) >= 0) { state.skips += 1; return { ok: true, skipped: 'already-present' }; }
        data.prompt = p + '\n\n' + text;
        state.inserts += 1;
        state.chars = text.length;
        state.lastAt = Date.now();
        state.lastReason = 'inserted-prompt';
        dbg({ action: '请求级注入兜底（文本补全 prompt 末尾追加）', chars: text.length });
        return { ok: true, chars: text.length };
    }

    const present = markIndex(msgs);
    if (present >= 0) {
        state.skips += 1;
        state.lastReason = 'already-present';
        return { ok: true, skipped: 'already-present', index: present };
    }
    // 防御式清理：同一次请求里若被别处重复插入过带标记的消息，先移除
    for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i] && textOfMessage(msgs[i]).indexOf(REQUEST_INJECT_MARK) >= 0) {
            msgs.splice(i, 1);
            state.removed += 1;
        }
    }
    // 插到**最后一条 user 消息之前**（等价深度 0：贴近本轮输入、在上下文末尾附近）
    let pos = msgs.length;
    for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i] && msgs[i].role === 'user') { pos = i; break; }
    }
    msgs.splice(pos, 0, { role: 'system', content: text });
    state.inserts += 1;
    state.chars = text.length;
    state.lastAt = Date.now();
    state.lastReason = 'inserted';
    dbg({ action: '请求级注入兜底（扩展提示词未进入请求 → 写进 messages）', role: 'system', index: pos, messages: msgs.length, chars: text.length });
    return { ok: true, index: pos, chars: text.length };
}

/**
 * 绑定请求级兜底（幂等）。宿主没有 eventSource 时返回 `{bound:false}`，绝不抛错。
 * @returns {{bound:boolean, types?:string[], reason?:string, reused?:boolean}}
 */
export function bindRequestInject() {
    if (state.bound) return { bound: true, reused: true };
    let ctx = null;
    try { ctx = getCtx(); } catch (e) { ctx = null; }
    const es = ctx && ctx.eventSource;
    const et = (ctx && ctx.eventTypes) || {};
    if (!es || typeof es.on !== 'function') return { bound: false, reason: 'no-eventSource' };
    const handler = (data) => {
        state.events += 1;
        try { injectIntoRequest(data); } catch (e) {
            state.errors += 1;
            state.lastReason = 'error:' + String((e && e.message) || e);
        }
    };
    const types = [];
    if (et.CHAT_COMPLETION_SETTINGS_READY) types.push(et.CHAT_COMPLETION_SETTINGS_READY);
    if (et.GENERATE_AFTER_DATA) types.push(et.GENERATE_AFTER_DATA);
    const offs = [];
    for (const t of types) {
        try { es.on(t, handler); offs.push(() => { try { if (typeof es.removeListener === 'function') es.removeListener(t, handler); else if (typeof es.off === 'function') es.off(t, handler); } catch (e) { /* noop */ } }); } catch (e) { /* 单个事件失败跳过 */ }
    }
    if (!offs.length) return { bound: false, reason: 'no-events' };
    state.bound = true;
    state.offs = offs;
    dbg({ action: '请求级注入兜底已绑定', events: types.length });
    return { bound: true, types };
}

/** 解绑（disable / teardown 调用；失败不抛） */
export function unbindRequestInject() {
    try {
        for (const off of state.offs || []) { try { off(); } catch (e) { /* noop */ } }
    } catch (e) { /* noop */ }
    state.offs = [];
    state.bound = false;
    return true;
}
