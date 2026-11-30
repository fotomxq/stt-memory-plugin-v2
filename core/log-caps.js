// ============================================================
// core/log-caps.js —— **设置里「日志 / 台账历史」的内置上限**（v3.52.25）
//
// 用户要求（原话）：「设置中的相关日志、台帐历史，分别内置一些上限，避免挤占空间。超出部分自动删除。
//   注意该部分与总览、情节这些大板块内容没什么关系。」
//
// 边界：**只管「日志 / 台账历史」一类的辅助数据**，绝不动记忆本体（atoms / plotSegments / memories …）。
//   · 纯设置/调试类：调试日志 300 条、事件时间线 800 条、读取台账 240 条、同步日志 30 条、
//     时钟取值追踪 5 条、跨端待确认 50/20 条、修复日志 5 条 —— 这些在各自模块写入时已按上限环形挤出；
//   · **状态里的台账历史**（本模块负责在载入后统一收敛，双保险）：
//       `processedFloors`（已分析楼层台账）、`processedDropped`（丢弃标记）、
//       `deleted`（最近删除 id 墓碑）、`deletedH`（内容哈希墓碑）、
//       `extractFailures`（分析失败记账）、`repairLog`（修复日志）、`autoRepair.ops` 计数（不裁剪）。
// ============================================================
import { state, saveState, dbgLog } from './model/runtime.js';

/** 内置上限（单一事实源；`host/floors.js` 与 `core/debug-catalog.js` 引用同一组数值） */
export const LOG_CAPS = Object.freeze({
    processedFloors: 2000,      // 已分析楼层台账（此前 5000）
    processedDropped: 600,      // 丢弃标记（与 host/floors 常量一致）
    deleted: 6,                 // 最近删除（与 core/recycle-bin.js#RECYCLE_BIN_MAX 一致）
    deletedH: 2000,             // 内容哈希墓碑（此前无上限）
    extractFailures: 200,       // 分析失败记账（core/atomic 层已有同值，这里兜底）
    repairLog: 5,               // 修复日志（与 core/repair.js#REPAIR_LOG_MAX 一致）
});

/** 按时间戳从新到旧保留 `cap` 条（对象 map：`{id: ts}`） */
function trimTsMap(map, cap) {
    if (!map || typeof map !== 'object') return 0;
    const keys = Object.keys(map);
    if (keys.length <= cap) return 0;
    keys.sort((a, b) => (Number(map[b]) || 0) - (Number(map[a]) || 0));
    const drop = keys.slice(cap);
    for (const k of drop) { try { delete map[k]; } catch (e) { /* 忽略 */ } }
    return drop.length;
}

/**
 * **把状态里的日志 / 台账历史收敛到内置上限**（幂等；只动辅助数据，不碰记忆本体）。
 * @returns {{ok:boolean, trimmed:Object<string,number>, changed:boolean}}
 */
export function enforceLogCaps() {
    const trimmed = {};
    try {
        // ① 已分析楼层台账：按楼层号保留最新的 N 条（台账本身按 f 升序）
        try {
            const arr = Array.isArray(state.processedFloors) ? state.processedFloors : [];
            if (arr.length > LOG_CAPS.processedFloors) {
                const keep = arr.slice(-LOG_CAPS.processedFloors);
                trimmed.processedFloors = arr.length - keep.length;
                state.processedFloors = keep;
            }
        } catch (e) { /* 忽略 */ }
        // ② 丢弃标记
        try {
            const arr = Array.isArray(state.processedDropped) ? state.processedDropped : [];
            if (arr.length > LOG_CAPS.processedDropped) {
                const keep = arr.slice(-LOG_CAPS.processedDropped);
                trimmed.processedDropped = arr.length - keep.length;
                state.processedDropped = keep;
            }
        } catch (e) { /* 忽略 */ }
        // ③ 最近删除 id 墓碑：整表超过 6 → 永久删除最旧（与 recycle-bin 同口径）
        try {
            const del = (state.deleted && typeof state.deleted === 'object') ? state.deleted : null;
            if (del) {
                const rows = [];
                Object.keys(del).forEach((dim) => {
                    const m = (del[dim] && typeof del[dim] === 'object') ? del[dim] : {};
                    Object.keys(m).forEach((id) => rows.push({ dim: dim, id: id, ts: Number(m[id]) || 0 }));
                });
                if (rows.length > LOG_CAPS.deleted) {
                    rows.sort((a, b) => (b.ts - a.ts) || (a.id < b.id ? -1 : (a.id > b.id ? 1 : 0)));
                    const drop = rows.slice(LOG_CAPS.deleted);
                    for (const r of drop) {
                        try { delete del[r.dim][r.id]; if (!Object.keys(del[r.dim]).length) delete del[r.dim]; } catch (e) { /* 忽略 */ }
                    }
                    trimmed.deleted = drop.length;
                }
            }
        } catch (e) { /* 忽略 */ }
        // ④ 内容哈希墓碑：全维度合计保留最新 N 条（每个维度内按时间）
        try {
            const delH = (state.deletedH && typeof state.deletedH === 'object') ? state.deletedH : null;
            if (delH) {
                let total = 0;
                Object.keys(delH).forEach((dim) => { total += trimTsMap(delH[dim], LOG_CAPS.deletedH); });
                // 说明：按维度分别保留 N 条（上限是每维度的安全余量，避免跨维度误删）
                if (total) trimmed.deletedH = total;
            }
        } catch (e) { /* 忽略 */ }
        // ⑤ 分析失败记账：保留最新 N 条
        try {
            const f = state.extractFailures;
            if (f && typeof f === 'object') {
                const n = trimTsMap(f, LOG_CAPS.extractFailures);
                if (n) trimmed.extractFailures = n;
            }
        } catch (e) { /* 忽略 */ }
        // ⑥ 修复日志
        try {
            const arr = Array.isArray(state.repairLog) ? state.repairLog : [];
            if (arr.length > LOG_CAPS.repairLog) {
                const keep = arr.slice(0, LOG_CAPS.repairLog);
                trimmed.repairLog = arr.length - keep.length;
                state.repairLog = keep;
            }
        } catch (e) { /* 忽略 */ }
        const changed = Object.keys(trimmed).length > 0;
        if (changed) {
            try { saveState(); } catch (e) { /* 忽略：落盘失败不改变内存已完成的清理 */ }
            try { dbgLog('存储', { action: '日志/台账历史超过内置上限 → 自动删除最旧部分', trimmed: trimmed, caps: LOG_CAPS }); } catch (e) { /* 忽略 */ }
        }
        return { ok: true, trimmed: trimmed, changed: changed };
    } catch (e) {
        return { ok: false, trimmed: trimmed, changed: false };
    }
}
