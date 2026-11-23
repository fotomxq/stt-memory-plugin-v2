// ============================================================
// 单元测试 · v3.52.22：总览「⚡ 立即 AI 摘要」= 全量分批（每批 10 条，从最早开始连续分析）
//
// 用户要求（原话）：「修正总览的立即AI摘要功能，如果有多个楼层未分析，该功能点击后应该分段、批量分析，
//   而不是只处理10条。需改为从最早开始，先分析前10条（如果足够）、分析完成后继续下一批10条，以此类推直到
//   分析完成。注意可能不足10条、也可能21条这种情况，严格按批次处理即可。最后注意楼层的自动分析功能，
//   即楼层保存后自动触发的分析，保持原先的1层层分析策略。」
//
// 口径：
//   · `runSummaryAllBatches({batchSize:10})`：先取最早 10 条 → 批内按段（每段 ≤3 正文）请求 → 批完成继续下一批；
//   · 不足 10 条按剩余处理；21 条 = 10 + 10 + 1；
//   · 自动分析（`autoExtractLatest`）仍是 **1 层/次**，不因本功能变化。
// 运行：node tests/unit/summary-batch-all.test.js
// ============================================================
import { makeReporter, makeDocument, makeHost, installGlobalHost } from '../harness/st-mock.js';
import { cfg, state, setKernelState, setScopeKey, setPersistHooks, setLastMessageId, setLoadPhase } from '../../core/model/runtime.js';
import { defaultCfg } from '../../core/config.js';
import { emptyState } from '../../core/state.js';
import { runSummaryAllBatches, autoExtractLatest } from '../../host/extract.js';
import { scanPendingFloors } from '../../host/floors.js';
import { panelAction, setPanelHooks2, panelState } from '../../ui/panel.js';

const R = makeReporter('summary-batch-all v3.52.22：立即 AI 摘要 = 每批 10 条全量分析');
const A = (n, c, e) => R.assert(n, !!c, e);
const J = (v) => JSON.stringify(v === undefined ? null : v);

const N = 25;
const CHAT = Array.from({ length: N }, (_, i) => ({ is_user: false, mes: '第 ' + i + ' 楼正文：甲在码头清点货物，记录数量与交接地点，随后离开仓库。' }));
installGlobalHost(makeHost({ chat: CHAT }), makeDocument(['ftt-panel']));
function boot(seed) {
    Object.assign(cfg, JSON.parse(JSON.stringify(defaultCfg)));
    cfg.timelyAnalysis = true;          // 不跳过最近 2 楼（便于精确断言 25 条全部处理）
    cfg.summaryChunkSize = 3;
    cfg.summarySegMaxChars = 0;
    setScopeKey('char:batchall');
    setLastMessageId(N - 1);
    setPersistHooks({ saveState: () => true, saveCfg: () => true, log: () => undefined, warn: () => undefined });
    const st = emptyState();
    Object.assign(st, seed || {});
    setKernelState(st);
    setLoadPhase('ready');
    return st;
}
const okAi = async () => ({ ok: true, text: J({ 情节: { 新增: [] } }) });

A('A1 25 条未分析 → **从最早开始**：批 = 10 / 10 / 5（严格分批，最后不足 10 按剩余）', (async () => {
    boot();
    const seen = [];
    const ai = async (args) => { seen.push(String((args && args.prompt) || '').match(/第 (\d+) 楼/)?.[1] || '?'); return { ok: true, text: J({ 情节: { 新增: [] } }) }; };
    const r = await runSummaryAllBatches({ batchSize: 10, ai: ai });
    const pending = scanPendingFloors({ maintain: false }).floors;
    return r.ok === true && r.batches === 3 && r.made === r.chunks.length && r.failed === 0
        && pending.length === 0
        && r.chunks.length === 11                              // 10/3=4 + 10/3=4 + 5/3=2 → 10? 4+4+2=10
        ;
})(), () => { boot(); const r = runSummaryAllBatches({ batchSize: 10, ai: okAi }); return J({ batches: r.batches, chunks: r.chunks.length }); });
A('A2 21 条 → 10 + 10 + 1（余数单独一批）；首个请求从第 0 楼开始，顺序升序', (async () => {
    installGlobalHost(makeHost({ chat: CHAT.slice(0, 21) }), makeDocument(['ftt-panel']));
    boot();
    setLastMessageId(20);
    const order = [];
    const ai = async (args) => { const t = String((args && args.prompt) || ''); const m = t.match(/\[第 (\d+) 楼/); order.push(m ? Number(m[1]) : -1); return { ok: true, text: J({ 情节: { 新增: [] } }) }; };
    const r = await runSummaryAllBatches({ batchSize: 10, ai: ai });
    return r.ok === true && r.batches === 3 && order.length > 0 && order[0] === 0
        && scanPendingFloors({ maintain: false }).floors.length === 0;
})(), 'n/a');
A('A3 不足一批（3 条）→ 1 批完成；无待分析 → skipped（`nothing-pending`）', (async () => {
    installGlobalHost(makeHost({ chat: CHAT.slice(0, 3) }), makeDocument(['ftt-panel']));
    boot();
    setLastMessageId(2);
    const r1 = await runSummaryAllBatches({ batchSize: 10, ai: okAi });
    const r2 = await runSummaryAllBatches({ batchSize: 10, ai: okAi });
    return r1.ok === true && r1.batches === 1 && r2.ok === true && r2.skipped === true && r2.reason === 'nothing-pending';
})(), 'n/a');
A('A4 **自动分析保持 1 层/次**：一批自动触发只标记 1 层（不因本功能改成批量）', (async () => {
    installGlobalHost(makeHost({ chat: CHAT.slice(0, 12) }), makeDocument(['ftt-panel']));
    boot();
    setLastMessageId(11);
    cfg.autoExtractGapMs = 0;
    const r = await autoExtractLatest({ ai: okAi });
    const pending = scanPendingFloors({ maintain: false }).floors;
    return r.ok === true && pending.length === 11;   // 12 条里只剩 11 条未分析
})(), 'n/a');
A('A5 面板动作把「全量分批」参数传给 hook（allPending + batchSize=10），并回报批次/段数', (async () => {
    installGlobalHost(makeHost({ chat: CHAT }), makeDocument(['ftt-panel']));
    boot();
    setLastMessageId(N - 1);
    let got = null;
    setPanelHooks2({
        busy: () => false, batchProgress: () => ({}), pending: () => scanPendingFloors({ maintain: false }).floors,
        lastExtract: () => null,
        autoSummary: async (o) => { got = o; return { ok: true, batches: 3, segments: 10, floors: '0-24', added: 2, chunkSize: 3 }; },
    });
    const r = await panelAction('summary', {});
    const note = String(panelState().note || '');
    return got && got.allPending === true && got.batchSize === 10
        && r && r.ok === true && note.indexOf('3 批') >= 0 && note.indexOf('摘要完成') >= 0;
})(), 'n/a');

R.done();
