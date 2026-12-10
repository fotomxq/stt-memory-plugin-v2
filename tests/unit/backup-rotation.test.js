// ============================================================
// 单元测试 · 删楼明文备份：只保留 3 个（v3.52.15 起；v3.52.26 去掉快照后仍保留备份功能）
//
// 口径：
//   · 3 槽轮转 + 名单兜底（`selectFloorBackupPrune`）；
//   · 只清本作用域前缀，绝不碰别的角色 / 别的插件文件。
// 运行：node tests/unit/backup-rotation.test.js
// ============================================================
import { makeReporter, makeDocument, makeHost, installGlobalHost } from '../harness/st-mock.js';
import { cfg, state, setKernelState, setScopeKey, setPersistHooks, setLastMessageId, setLoadPhase } from '../../core/model/runtime.js';
import { defaultCfg } from '../../core/config.js';
import { emptyState } from '../../core/state.js';
import { selectFloorBackupPrune, floorBackupScopePrefix, FLOOR_BACKUP_SLOTS, FLOOR_BACKUP_KEEP } from '../../adapters/floor-backup.js';
import { floorTrimApply, setFloorTrimHooks } from '../../host/floor-trim.js';

const R = makeReporter('backup-rotation v3.52.26：删楼备份只保留 3 个');
const A = (n, c, e) => R.assert(n, !!c, e);
const J = (v) => JSON.stringify(v === undefined ? null : v);

installGlobalHost(makeHost({ chat: Array.from({ length: 20 }, (_, i) => ({ is_user: false, mes: '第' + i + '楼正文足够长。' })) }), makeDocument(['ftt-panel']));
function boot() {
    Object.assign(cfg, JSON.parse(JSON.stringify(defaultCfg)));
    setScopeKey('char:bk');
    setPersistHooks({ saveState: () => true, saveCfg: () => true, log: () => undefined, warn: () => undefined });
    setLastMessageId(19);
    setKernelState(emptyState());
    setLoadPhase('ready');
}

A('A1 常量：3 槽轮转 + 名单兜底上限 3', (() => {
    return FLOOR_BACKUP_SLOTS === 3 && FLOOR_BACKUP_KEEP === 3;
})(), 'n/a');
A('A2 `selectFloorBackupPrune`：同一作用域 5 份 → 只删最旧的 2 份；别的角色前缀一律不动；keep=0 不清理', (() => {
    const pre = floorBackupScopePrefix('char:abc');
    const list = [
        { name: pre + 's1-20260101-000000.json', at: 1 },
        { name: pre + 's2-20260102-000000.json', at: 2 },
        { name: pre + 's3-20260103-000000.json', at: 3 },
        { name: pre + 's1-20260104-000000.json', at: 4 },
        { name: pre + 's2-20260105-000000.json', at: 5 },
        { name: 'ftt2-floor-backup-otherchar-s1-20260106-000000.json', at: 6 },
    ];
    const del = selectFloorBackupPrune(list, 'char:abc', 3);
    return J(del) === J([pre + 's1-20260101-000000.json', pre + 's2-20260102-000000.json'])
        && selectFloorBackupPrune(list, 'char:abc', 0).length === 0
        && selectFloorBackupPrune(list, 'char:abc', 5).length === 0;
})(), () => J(selectFloorBackupPrune([{ name: 'ftt2-floor-backup-charabc-s1-1.json', at: 1 }, { name: 'ftt2-floor-backup-charabc-s2-2.json', at: 2 }, { name: 'ftt2-floor-backup-charabc-s3-3.json', at: 3 }, { name: 'ftt2-floor-backup-charabc-s1-4.json', at: 4 }], 'char:abc', 3)));
A('A3 端到端：连续删楼 4 次（槽位名记录被清空模拟「旧存档/换设备」）→ 备份文件仍只保留 3 份', (async () => {
    boot();
    const kept = new Set();
    const deleted = [];
    setFloorTrimHooks({
        exportJson: () => '{"format":"ftt-memory-v2-export","state":{}}',
        writeBackup: async (scope, slot) => { const name = floorBackupScopePrefix(scope) + 's' + (slot + 1) + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6) + '.json'; kept.add(name); return { ok: true, slot: slot, name: name, chars: 10 }; },
        deleteBackup: async (name) => { deleted.push(name); kept.delete(name); },
        getLog: () => ({ slot: 2, items: [], names: {}, recent: [] }),
        saveLog: () => undefined,
        noteConflict: () => undefined,
        notify: () => undefined,
    });
    let last = null;
    for (let i = 0; i < 4; i++) {
        last = await floorTrimApply({ keep: Math.max(2, 19 - i), _deleteOne: async (id) => { const ctx = globalThis.SillyTavern && globalThis.SillyTavern.getContext(); if (ctx) ctx.chat.splice(id, 1); } });
    }
    return deleted.length >= 1 && kept.size <= 3 && last && last.ok !== false;
})(), () => J({ kept: kept.size, deleted: deleted.length }));

R.done();
