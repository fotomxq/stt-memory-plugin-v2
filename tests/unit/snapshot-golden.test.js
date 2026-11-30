// ============================================================
// 单元测试 · B7-1 快照链（与**真实 V1 插件**逐项比对 + 整理/还原/清空/接线）
// 黄金样本：tests/fixtures/v1-golden-snapshot.json（oracle = 真实 V1 插件 v1.206）
//   序列：建根 → 新增 a3（增量1）→ 删除 a2（增量2）→ 统计与还原结果
// 口径：结构指纹（kind/baseId/atoms 键/atomsHashes/deleted）逐项一致；还原到根得到 a1+a2；还原到增量2 不得复活 a2。
// ============================================================
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeReporter, makeHost, makeDocument, installGlobalHost, installGlobalFetch } from '../harness/st-mock.js';
import { cfg, state, setKernelState, setScopeKey, setPersistHooks, setTimerHooks, setLastMessageId } from '../../core/model/runtime.js';
import { defaultCfg } from '../../core/config.js';
import { emptyState } from '../../core/state.js';
import { entryIndexBuild, entryIndexInit, tombstoneSweep } from '../../core/sweep.js';
import { snapshotCreateFull, snapshotCreateIncr, snapshotConsolidate, snapshotRestore, snapshotClear, snapshotStats, SNAP_CAP } from '../../core/snapshots.js';
import { snapshotSectionHtml, snapshotStatText, snapshotSummary, snapshotAction, snapshotInspectItems, snapshotInspectState } from '../../ui/snapshots.js';
import { saveStateNow, maintainSnapshots } from '../../adapters/store.js';
import { panelAction, panelBodyHtml, setPanelHooks2, openPanel } from '../../ui/panel.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const G = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'v1-golden-snapshot.json'), 'utf8'));
const R = makeReporter('snapshot-golden B7-1 快照链（V1 对齐）');
const J = (v) => JSON.stringify(v);
const clone = (v) => JSON.parse(JSON.stringify(v));

const doc = makeDocument(['ftt-panel']);
doc.body = { insertAdjacentHTML() { }, addEventListener() { } };
const host = makeHost({});
const un = installGlobalHost(host, doc);
const unFetch = installGlobalFetch(() => ({ status: 200, body: {} }));

/** 与 oracle 相同的结构指纹 */
const fp = (snaps) => (snaps || []).map((s) => ({
    kind: s.kind, hasBase: !!s.baseId && s.kind === 'incr', atomIds: Object.keys(s.atoms || {}).sort(),
    hashLen: String(s.hash || '').length > 0, hasHashes: Object.keys(s.atomsHashes || {}).sort(),
    deleted: Object.keys(s.deleted || {}).sort(),
})).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'root' ? -1 : 1));

/** v3.0.18：内核 saveState() 调用计数 */
let saveCount = 0;
function boot(extra) {
    Object.assign(cfg, clone(defaultCfg));
    setScopeKey('甲');
    setLastMessageId(3);
    setKernelState(Object.assign(emptyState(), { atoms: clone(G.atomsInput), snapStore: [] }, extra || {}));
    // v3.0.18：统计内核 `saveState()` 调用次数 —— 用于断言「删除快照必须立即落盘」（此前只改内存）
    saveCount = 0;
    setPersistHooks({ saveState: () => { saveCount += 1; return true; }, saveCfg: () => true, log: () => undefined, warn: () => undefined });
    entryIndexInit();
}

// ---------- 与 V1 oracle 逐项比对 ----------
boot();
const root = snapshotCreateFull();
state.atoms.push(clone(G.added));
entryIndexBuild(true);
const incr1 = snapshotCreateIncr();
state.atoms = state.atoms.filter((x) => x.id !== G.removedId);
entryIndexBuild(true);
const incr2 = snapshotCreateIncr();
const st = snapshotStats();

R.assert('S1 快照结构指纹与真实 V1 插件逐项一致（类型 / 基线 / 原子键 / 哈希表 / 删除账本）', (() => {
    return J(fp(state.snapStore)) === J(G.snapStore) && st.total === 3 && st.root === 1 && st.incr === 2;
})(), (() => { const st2 = snapshotStats(); return { got: fp(state.snapStore), want: G.snapStore, stats: st2 }; })());

R.assert('S2 统计与 V1 一致（total/root/incr/covered/deleted）', (() => {
    return J(st) === J(G.stats) && st.covered === 3 && st.deleted === 1;
})(), st);

R.assert('S3 还原到根快照：得到该时刻的原子集合（新增的 a3 不出现、被删的 a2 回来），与 V1 相同', (() => {
    const r = snapshotRestore(root.id);
    return r.ok === true && J(state.atoms.map((x) => x.id)) === J(G.restoredIds)
        && J(G.restoredIds) === J(['a1', 'a2']);
})(), state.atoms.map((x) => x.id));

R.assert('S4 还原到「最新增量」：按删除账本不复活已删条目（V1 v1.196 口径）', (() => {
    boot();
    const r0 = snapshotCreateFull();
    state.atoms.push(clone(G.added));
    entryIndexBuild(true);
    snapshotCreateIncr();
    state.atoms = state.atoms.filter((x) => x.id !== G.removedId);
    entryIndexBuild(true);
    const i2 = snapshotCreateIncr();
    const r = snapshotRestore(i2.id);
    const ids = state.atoms.map((x) => x.id).sort();
    return r.ok === true && J(ids) === J(['a1', 'a3']) && ids.indexOf(G.removedId) < 0 && !!r0;
})(), state.atoms.map((x) => x.id));

// ---------- 整理（超上限并入根） ----------
R.assert('S5 整理：创建过程**自带整理**（链长不超上限、根唯一）；显式整理在超限时把最早 15 个增量并入根', (() => {
    boot();
    snapshotCreateFull();
    for (let i = 0; i < 40; i++) {
        state.atoms.push({ id: 'x' + i, text: '第 ' + i + ' 条情节正文足够长。' });
        entryIndexBuild(true);
        snapshotCreateIncr();          // V1：创建后即整理 → 链长始终 ≤ 上限
    }
    const st1 = snapshotStats();
    const autoOk = state.snapStore.length <= SNAP_CAP && st1.root === 1 && st1.total <= SNAP_CAP;
    const idem = snapshotConsolidate();                       // 已在限内 → 幂等（不裁剪）
    // 强制超限：直接塞入 20 个空增量，再整理 → 应删除最旧增量直到 ≤ 3（v3.52.24）
    for (let i = 0; i < 20; i++) {
        state.snapStore.push({ id: 'dummy' + i, kind: 'incr', ts: new Date(Date.now() + i).toISOString(), baseId: state.snapStore[0].id, hash: 'h', atomsHashes: {}, atoms: {}, deleted: {} });
    }
    const over = state.snapStore.length;
    const c = snapshotConsolidate();
    const st2 = snapshotStats();
    const rootId = state.snapStore.filter((x) => x.kind === 'root')[0].id;
    const r = snapshotRestore(rootId);
    return autoOk && idem.folded === 0 && idem.changed === false
        && over > SNAP_CAP && c.dropped >= 18 && c.changed === true && st2.total <= SNAP_CAP   // 删除最旧增量直至 ≤ 3
        && r.ok === true && state.atoms.length > 0;
})(), (() => { try { const st2 = snapshotStats(); return { total: st2.total, root: st2.root }; } catch (e) { return String(e.message); } })());

// ---------- 清空与删除 ----------
R.assert('S6 清空/删除快照：只动快照链与指纹，**不删除记忆条目**；删除单个快照后统计递减；v3.0.18：**删除单个快照也必须立即落盘**（此前只改内存 → 重开应用后删掉的快照又回来）', (() => {
    boot();
    snapshotCreateFull();
    state.atoms.push(clone(G.added));
    entryIndexBuild(true);
    snapshotCreateIncr();
    const n0 = snapshotStats().total;
    const atoms0 = state.atoms.length;
    const savesBeforeDel = saveCount;
    const del = snapshotAction('snapDelete', { id: state.snapStore[0].id });
    const delSaved = saveCount > savesBeforeDel;
    const n1 = snapshotStats().total;
    const clear = snapshotAction('snapshotClear', {});
    const st2 = snapshotStats();
    return n0 === 2 && del.ok === true && delSaved === true && n1 === 1 && clear.ok === true
        && st2.total === 0 && state.atoms.length === atoms0 && mainOk(state);
})(), (() => { try { return snapshotStats(); } catch (e) { return String(e.message); } })());

function mainOk(s) { try { return Array.isArray(s.atoms) && s.atoms.length >= 2; } catch (e) { return false; } }


// ---------- 快照内容查看（V1 `snapshotInspect`）----------
R.assert('S7 查看快照内容 snapshotInspect：清单口径与 V1 一致（类别 · 摘要 60 字截断）、行内展开/再点收起、快照不存在返回 not-found；**不改动记忆本体**', (() => {
    // 额外放一条记忆 / 物品 / 概念，确保清单跨类别（V1 的类别中文映射被真实覆盖）
    boot({
        memories: [{ id: 'snap-s7-m', title: '记忆一', content: '角色甲记得钥匙。', date: '2020-01-01', importance: 0.5, tags: [], uses: 1, floorStart: 1, floorEnd: 2 }],
        items: [{ id: 'snap-s7-i', name: '铜钥匙', desc: '开门的钥匙。', tags: [], uses: 1, floorStart: 1, floorEnd: 2 }],
        concepts: [{ id: 'snap-s7-c', name: '天机阁', content: '情报机构。', tags: [], uses: 1, floorStart: 1, floorEnd: 2 }],
    });
    snapshotCreateFull();
    const snap = state.snapStore[state.snapStore.length - 1];
    const sid = snap.id;
    const atoms0 = state.atoms.length;
    const items = snapshotInspectItems(sid);
    const wantCat = { atoms: '情节', currentStates: '状态', snapshots: '角色', memories: '记忆', items: '物品', currencies: '货币', plans: '计划', suspense: '悬念', scenes: '场景', concepts: '概念' };
    const catOk = items.every((x) => x.catLabel === (wantCat[x.cat] || x.cat));
    const seen = {}; items.forEach((x) => { seen[x.cat] = true; });
    const multiDim = !!(seen.atoms && seen.memories && seen.items && seen.concepts);
    const briefOk = items.every((x) => x.brief.length <= 60 && x.brief.length > 0);
    const open = snapshotAction('snapshotInspect', { id: sid });
    const htmlOpen = snapshotSectionHtml();
    const opened = snapshotInspectState() === sid && htmlOpen.indexOf('data-ftt-snap-inspect="' + sid + '"') >= 0
        && htmlOpen.indexOf('包含 ' + items.length + ' 条原子') >= 0 && htmlOpen.indexOf('🔍') >= 0;
    const close = snapshotAction('snapshotInspect', { id: sid });
    const closed = snapshotInspectState() === '' && snapshotSectionHtml().indexOf('data-ftt-snap-inspect=') < 0;
    const miss = snapshotAction('snapshotInspect', { id: 'no-such-snap' });
    return Array.isArray(items) && items.length === Object.keys(snap.atoms).length && items.length >= 5
        && catOk && multiDim && briefOk
        && open.ok === true && open.items.length === items.length && opened
        && close.ok === true && close.id === '' && closed
        && miss.ok === false && miss.reason === 'not-found' && snapshotInspectItems('no-such-snap') === null
        && state.atoms.length === atoms0 && mainOk(state);
})(), (() => { try { return { inspect: snapshotInspectState(), snaps: (state.snapStore || []).length }; } catch (e) { return String(e.message); } })());

// ---------- 保存流水线接线 ----------
/** 异步断言助手（防「Promise 恒真」的假绿） */
async function A(name, fn, detail) {
    let cond = false, extra = detail;
    try { cond = await fn(); } catch (e) { cond = false; extra = String((e && e.message) || e); }
    R.assert(name, cond === true, extra);
}

await A('S7 保存流水线：无快照时自动建根；已有快照则调度增量（timerHooks 注入定时器后可观察到链增长）', async () => {
    boot();
    let timers = 0;
    setTimerHooks({ set: (fn) => { timers++; fn(); return 1; }, clear: () => undefined });
    const r1 = await saveStateNow({ reason: 'test' });
    const st1 = snapshotStats();
    state.atoms.push(clone(G.added));
    entryIndexBuild(true);
    const r2 = await saveStateNow({ reason: 'test2' });
    const st2 = snapshotStats();
    setTimerHooks({ set: () => 0, clear: () => undefined });
    return r1.ok === true && st1.total === 1 && st1.root === 1
        && r2.ok === true && st2.total === 2 && st2.incr === 1 && timers === 1
        && maintainSnapshots().scheduled === 'incr';
}, (() => { try { return snapshotStats(); } catch (e) { return String(e.message); } })());

// ---------- 界面接线 ----------
await A('S8 数据管理页：快照区块（统计/列表/还原/删除/建根/整理/清空）与动作转发、提示文案', async () => {
    boot();
    snapshotCreateFull();
    state.atoms.push(clone(G.added));
    entryIndexBuild(true);
    snapshotCreateIncr();
    openPanel('settings');
    setPanelHooks2({});
    const sub = await panelAction('settingsSub', { sub: 'data' });
    const page = panelBodyHtml('settings');
    const cons = await panelAction('snapConsolidate', {});
    const create = await panelAction('snapCreate', {});
    const restore = await panelAction('snapRestore', { snapId: state.snapStore[0].id });
    const clear = await panelAction('snapshotClear', {});
    return sub.ok === true && page.indexOf('🧬 快照链') >= 0 && page.indexOf('data-ftt-action="snapCreate"') >= 0
        && page.indexOf('data-ftt-action="snapRestore"') >= 0 && page.indexOf('data-ftt-action="snapConsolidate"') >= 0
        && page.indexOf('data-ftt-action="snapshotClear"') >= 0
        && cons.ok === true && create.ok === true && restore.ok === true && clear.ok === true
        && String(clear.html).indexOf('（暂无快照') >= 0;
}, (() => { try { return { total: snapshotStats().total }; } catch (e) { return String(e.message); } })());

// ---------- v2.54.0：只统计 + 明细折叠（用户要求「展示信息仅为统计信息，而不是具体明细」） ----------
R.assert('S9 快照统计行与链内容**逐项一致**（total/root/incr/deleted/covered/bytes 全部现算，不与明细打架）', (() => {
    boot();
    snapshotCreateFull();
    state.atoms.push(clone(G.added));
    entryIndexBuild(true);
    snapshotCreateIncr();
    state.atoms = state.atoms.filter((x) => x.id !== G.removedId);
    entryIndexBuild(true);
    snapshotCreateIncr();
    const list = state.snapStore || [];
    const st = snapshotSummary();
    const root = list.filter((s) => s.kind === 'root').length;
    const deleted = list.reduce((n, s) => n + Object.keys(s.deleted || {}).length, 0);
    const covered = Object.keys(list.reduce((m, s) => { Object.keys(s.atomsHashes || {}).forEach((id) => { m[id] = true; }); return m; }, {})).length;
    const bytes = new TextEncoder().encode(JSON.stringify(list)).length;
    const text = snapshotStatText();
    return st.total === list.length && st.root === root && st.incr === list.length - root
        && st.deleted === deleted && st.covered === covered && st.bytes === bytes && st.cap === SNAP_CAP
        && text.indexOf('共 ' + list.length + ' 条') >= 0 && text.indexOf('根 ' + root) >= 0
        && text.indexOf('增量 ' + (list.length - root)) >= 0 && text.indexOf('可还原原子 ' + covered) >= 0
        && text.indexOf('删除台账 ' + deleted) >= 0 && text.indexOf('上限 ' + SNAP_CAP) >= 0;
})(), (() => { try { return { summary: snapshotSummary(), list: (state.snapStore || []).length }; } catch (e) { return String(e.message); } })());

R.assert('S10 数据管理页默认**只出统计**：统计行在明处、逐条明细收在默认折叠的 details 里（且数字同源）', (() => {
    boot();
    snapshotCreateFull();
    state.atoms.push(clone(G.added));
    entryIndexBuild(true);
    snapshotCreateIncr();
    const h = snapshotSectionHtml();
    const n = (state.snapStore || []).length;
    const statAt = h.indexOf('data-ftt-snap-stat');
    const detAt = h.indexOf('data-ftt-snap-details');
    const rowAt = h.indexOf('data-ftt-action="snapRestore"');
    return statAt >= 0 && detAt > statAt && rowAt > detAt
        && h.indexOf(snapshotStatText()) >= 0                                  // 统计行 = 快照真实统计
        && h.indexOf('<details class="ftt-details" data-ftt-snap-details>') >= 0   // 默认收起（无 open）
        && h.indexOf('🔧 高级：快照明细与还原（' + n + ' 条）') >= 0
        && h.indexOf('data-ftt-action="snapDelete"') >= 0                      // 明细仍在（只是折叠）
        && h.indexOf('共 ' + n + ' 条（根 ') >= 0;
})(), (() => { try { return snapshotSectionHtml().slice(0, 200); } catch (e) { return String(e.message); } })());

unFetch();
un();
R.done();
