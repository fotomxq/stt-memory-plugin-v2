// ============================================================
// 单元测试 · v3.52.23：分析请求的**输入字符上限**（整份提示词闸门）
//
// 用户报告（原话）：「近期更新造成token暴增，实测发现每次发送24万token用来分析一层剧情。
//   请核对限制器是不是失效了；其次token发送上限限制呢？」
//
// 口径：
//   · `summarySegMaxChars` / 单段硬上限只管「本轮正文」；本版补 `cfg.aiPromptMaxChars`（默认 60000）**整份提示词**闸；
//   · 未超限 → **逐字节原样**（零行为变化）；
//   · 超限 → 世界书参考 → 已有条目索引 → 货币账本 → 本轮正文（保留末尾）→ 系统提示词（截尾）；
//   · 分析路径（单楼/分段）统一走 `guardPromptBudget`，并回报 `promptChars` / `promptTruncated`。
// 运行：node tests/unit/prompt-budget.test.js
// ============================================================
import { makeReporter, makeDocument, makeHost, installGlobalHost } from '../harness/st-mock.js';
import { cfg, state, setKernelState, setScopeKey, setPersistHooks, setLastMessageId, setLoadPhase } from '../../core/model/runtime.js';
import { defaultCfg } from '../../core/config.js';
import { emptyState } from '../../core/state.js';
import { fitPromptBudget } from '../../core/prompt-budget.js';
import { analyzeFloor } from '../../host/extract.js';

const R = makeReporter('prompt-budget v3.52.23：分析请求输入字符上限');
const A = (n, c, e) => R.assert(n, !!c, e);
const J = (v) => JSON.stringify(v === undefined ? null : v);

installGlobalHost(makeHost({ chat: [{ is_user: false, mes: 'x' }] }), makeDocument(['ftt-panel']));
function boot() {
    Object.assign(cfg, JSON.parse(JSON.stringify(defaultCfg)));
    setScopeKey('char:pb');
    setLastMessageId(0);
    setPersistHooks({ saveState: () => true, saveCfg: () => true, log: () => undefined, warn: () => undefined });
    setKernelState(emptyState());
    setLoadPhase('ready');
    return state;
}
const mk = (sys, user) => [{ role: 'system', content: sys }, { role: 'user', content: user }];
const size = (ms) => ms.reduce((n, m) => n + String(m.content).length, 0);

A('A1 未超上限 → **逐字节原样**（不裁剪、不标记）', (() => {
    const ms = mk('sys', '【本轮对话】\n' + 'x'.repeat(100));
    const r = fitPromptBudget(ms, 10000);
    return J(r.messages) === J(ms) && r.truncated === false && r.dropped.length === 0 && r.charsAfter === r.charsBefore;
})(), 'n/a');
A('A2 超限 → 按序丢可选段（世界书 → 条目索引 → 货币账本），本轮正文保留', (() => {
    const user = '【世界书参考】' + 'W'.repeat(400)
        + '\n\n【已有条目索引（抽取前必须先查，避免重复录入）】' + 'I'.repeat(400)
        + '\n\n【当前货币账本（主角 + 已标定跟踪角色；**更新参照**，请勿重复新增）】' + 'C'.repeat(400)
        + '\n\n【本轮对话】\n' + 'F'.repeat(300);
    const cap = 750;
    const r = fitPromptBudget(mk('S'.repeat(100), user), cap);
    const out = r.messages[1].content;
    return r.truncated === true && r.charsAfter <= cap
        && out.indexOf('【世界书参考】') < 0 && out.indexOf('【已有条目索引') < 0 && out.indexOf('【当前货币账本') < 0
        && out.indexOf('【本轮对话】') >= 0 && out.indexOf('F'.repeat(300)) >= 0
        && r.dropped.length >= 1;
})(), 'n/a');
A('A3 可选段丢完仍超限 → 本轮正文**保留末尾**（最近楼层优先）并带截断说明', (() => {
    const user = '【本轮对话】\n' + 'A'.repeat(200) + 'TAIL-关键楼层';
    const r = fitPromptBudget(mk('S'.repeat(50), user), 200);
    const out = r.messages[1].content;
    return r.charsAfter <= 200 && out.indexOf('TAIL-关键楼层') >= 0 && out.indexOf('已按提示词预算截断前段') >= 0;
})(), () => J(fitPromptBudget(mk('S', '【本轮对话】\n' + 'A'.repeat(500)), 120)));
A('A4 系统提示词本身过大 → 截尾部并留痕；`cap = 0` → 不限（原样）', (() => {
    const big = mk('S'.repeat(500), '【本轮对话】\n短正文');
    const r = fitPromptBudget(big, 100);
    const r0 = fitPromptBudget(big, 0);
    return r.charsAfter <= 100 && r.messages[0].content.indexOf('系统提示词超长') >= 0
        && J(r0.messages) === J(big) && r0.truncated === false;
})(), 'n/a');
A('A5 分析路径生效：超长模板/正文 → 请求体字符 ≤ cap，结果带 `promptChars` + `promptTruncated`', (async () => {
    boot();
    cfg.aiPromptMaxChars = 2000;
    cfg.promptTemplates = Object.assign({}, cfg.promptTemplates, { general: 'G'.repeat(5000) });   // 系统提示词本身就超限
    let sent = null;
    const r = await analyzeFloor(0, { ai: async (args) => { sent = String((args && args.systemPrompt) || '').length + String((args && args.prompt) || '').length; return { ok: true, text: J({ 情节: { 新增: [] } }) }; } });
    return r.ok === true && sent > 0 && sent <= 2000 && Number(r.promptChars) <= 2000 && r.promptTruncated === true;
})(), 'n/a');
A('A6 默认值：`aiPromptMaxChars = 60000`（0 = 不限）', (() => Number(defaultCfg.aiPromptMaxChars) === 60000)(), 'n/a');

R.done();
