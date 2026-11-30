// ============================================================
// 单元测试 · v3.52.25：设置里「日志 / 台账历史」的内置上限（超出自动删除）
//
// 用户要求（原话）：「设置中的相关日志、台帐历史，分别内置一些上限，避免挤占空间。超出部分自动删除。
//   注意该部分与总览、情节这些大板块内容没什么关系。」
//
// 口径：只动**辅助日志/台账**（已分析楼层 / 丢弃标记 / 最近删除 / 内容墓碑 / 失败记账 / 修复日志）；
//   **绝不动**记忆本体（atoms / plotSegments / memories 等）。
// 运行：node tests/unit/log-caps.test.js
// ============================================================
import { makeReporter, makeDocument, makeHost, installGlobalHost } from '../harness/st-mock.js';
import { cfg, state, setKernelState, setScopeKey, setPersistHooks, setLoadPhase } from '../../core/model/runtime.js';
import { defaultCfg } from '../../core/config.js';
import { emptyState } from '../../core/state.js';
import { enforceLogCaps, LOG_CAPS } from '../../core/log-caps.js';

const R = makeReporter('log-caps v3.52.25：日志/台账历史内置上限');
const A = (n, c, e) => R.assert(n, !!c, e);
const J = (v) => JSON.stringify(v === undefined ? null : v);

installGlobalHost(makeHost({ chat: [{ is_user: false, mes: 'x' }] }), makeDocument(['ftt-panel']));
function boot() {
    Object.assign(cfg, JSON.parse(JSON.stringify(defaultCfg)));
    setScopeKey('char:lc');
    setPersistHooks({ saveState: () => true, saveCfg: () => true, log: () => undefined, warn: () => undefined });
    setKernelState(emptyState());
    setLoadPhase('ready');
    return state;
}
const mkFloor = (n) => Array.from({ length: n }, (_, i) => ({ f: i, h: 'h' + i }));
const mkTs = (n) => { const o = {}; for (let i = 0; i < n; i++) o['id' + i] = 1000 + i; return o; };

A('A1 上限常量：楼层台账 2000 / 丢弃 600 / 最近删除 6 / 内容墓碑 2000 / 失败 200 / 修复日志 5', (() => {
    return LOG_CAPS.processedFloors === 2000 && LOG_CAPS.processedDropped === 600 && LOG_CAPS.deleted === 6
        && LOG_CAPS.deletedH === 2000 && LOG_CAPS.extractFailures === 200 && LOG_CAPS.repairLog === 5;
})(), 'n/a');
A('A2 超限 → 只删最旧部分并如实回报；记忆本体（atoms / plotSegments）**一条不动**', (() => {
    const st = boot();
    st.atoms = [{ id: 'a1', text: '情节正文' }, { id: 'a2', text: '情节二' }];
    st.plotSegments = [{ id: 's1', header: '分段' }];
    st.processedFloors = mkFloor(2500);
    st.processedDropped = Array.from({ length: 900 }, (_, i) => ({ f: i, h: 'd' + i }));
    st.deleted = { memories: mkTs(10) };
    st.deletedH = { memories: mkTs(2600) };
    st.extractFailures = { '0-1': { n: 1, at: 1 }, '1-2': { n: 2, at: 2 } };
    for (let i = 0; i < 280; i++) st.extractFailures['k' + i] = { n: 1, at: 1000 + i };
    st.repairLog = Array.from({ length: 9 }, (_, i) => ({ at: i, action: 'x' }));
    const r = enforceLogCaps();
    return r.ok === true && r.changed === true
        && st.processedFloors.length === 2000 && r.trimmed.processedFloors === 500
        && st.processedDropped.length === 600 && r.trimmed.processedDropped === 300
        && Object.keys(st.deleted.memories).length === 6 && r.trimmed.deleted === 4
        && Object.keys(st.deletedH.memories).length === 2000 && r.trimmed.deletedH === 600
        && Object.keys(st.extractFailures).length === 200 && r.trimmed.extractFailures >= 80
        && st.repairLog.length === 5 && r.trimmed.repairLog === 4
        && st.atoms.length === 2 && st.plotSegments.length === 1;
})(), () => { const st = boot(); st.processedFloors = mkFloor(2500); const r = enforceLogCaps(); return J({ trimmed: r.trimmed, floors: st.processedFloors.length }); });
A('A3 幂等：已在限内 → 零裁剪、不写盘；楼层台账保留的是**最新**（末尾）标记', (() => {
    const st = boot();
    st.processedFloors = mkFloor(2000);
    st.processedDropped = [];
    const r1 = enforceLogCaps();
    const r2 = enforceLogCaps();
    return r1.changed === false && r2.changed === false && st.processedFloors.length === 2000
        && st.processedFloors[0].f === 0 && st.processedFloors[1999].f === 1999;
})(), 'n/a');
A('A4 最近删除收敛与 recycle-bin 同口径（保留最新 6 条；内容墓碑单独按维度上限收敛）', (() => {
    const st = boot();
    st.deleted = { memories: { old: 1, mid: 2, new1: 3, new2: 4, new3: 5, new4: 6, new5: 7, new6: 8 } };
    st.deletedH = { atoms: mkTs(2100) };
    const r = enforceLogCaps();
    const ids = Object.keys(st.deleted.memories).sort();
    return r.trimmed.deleted === 2 && ids.indexOf('old') < 0 && ids.indexOf('mid') < 0
        && Object.keys(st.deletedH.atoms).length === 2000;
})(), 'n/a');

R.done();
