// ============================================================
// core/retired-purge.js —— **已移除功能的数据清理**（v3.52.26）
//
// 用户要求（原话）：「1. 去掉快照功能，相关设置项移除。2. 去掉历史删除记录，不再记录历史删除数据、不支持回滚。」
//
// 本模块在启动载入完成后执行一次（幂等）：
//   · **快照链**：删除 `state.snapStore` / `state.snapIndex` / `state.snapFp`（不再生成、不再展示、不再回滚）；
//   · **历史删除记录**：删除 `state.deleted`（id 墓碑 = 最近删除/回滚数据源）。
//     保留 `state.deletedH`（内容哈希墓碑）——它只用于**跨端防复活**，不是可回滚的历史记录。
//   · 只动上述辅助数据，不碰任何记忆本体。
// ============================================================
import { state, saveState, dbgLog } from './model/runtime.js';

/** @returns {{ok:boolean, removed:Object<string,number>, changed:boolean}} */
export function purgeRetiredFeatures() {
    const removed = {};
    try {
        const drop = (k) => {
            try {
                const v = state[k];
                if (v === undefined) return 0;
                if (Array.isArray(v)) { const n = v.length; state[k] = []; if (n) removed[k] = n; return n; }
                if (v && typeof v === 'object') { const n = Object.keys(v).length; state[k] = {}; if (n) removed[k] = n; return n; }
                delete state[k];
                return 0;
            } catch (e) { return 0; }
        };
        // ① 快照链
        try { if (Array.isArray(state.snapStore) && state.snapStore.length) { removed.snapStore = state.snapStore.length; state.snapStore = []; } } catch (e) { /* 忽略 */ }
        try { if (state.snapIndex && typeof state.snapIndex === 'object' && Object.keys(state.snapIndex).length) { removed.snapIndex = Object.keys(state.snapIndex).length; state.snapIndex = null; } } catch (e) { /* 忽略 */ }
        try { if (state.snapFp && typeof state.snapFp === 'object' && Object.keys(state.snapFp).length) { removed.snapFp = Object.keys(state.snapFp).length; state.snapFp = {}; } } catch (e) { /* 忽略 */ }
        // ② 历史删除记录（id 墓碑；内容墓碑保留）
        try {
            const del = state.deleted;
            if (del && typeof del === 'object') {
                let n = 0;
                Object.keys(del).forEach((dim) => { const m = del[dim]; if (m && typeof m === 'object') n += Object.keys(m).length; });
                if (n) { removed.deleted = n; state.deleted = {}; }
            }
        } catch (e) { /* 忽略 */ }
        const changed = Object.keys(removed).length > 0;
        if (changed) {
            try { saveState(); } catch (e) { /* 忽略：落盘失败不改变内存已完成的清理 */ }
            try { dbgLog('存储', { action: '已移除功能的数据清理（快照链 / 历史删除记录）', removed: removed }); } catch (e) { /* 忽略 */ }
        }
        return { ok: true, removed: removed, changed: changed };
    } catch (e) {
        return { ok: false, removed: removed, changed: false };
    }
}
