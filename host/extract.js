// ============================================================
// host/extract.js —— 提取编排：楼层正文 → AI 摘要提示词 → JSON 增量 → `mergeDelta` 落库 → 落盘
// 事实源：V1 `runSummaryFloor` / `runSummarySeparate`（src/FTT记忆组件-v1.206.js）
//   ① 判据与台账走 host/floors.js（可分析正文 / 已分析楼层 / 记录台账）
//   ② 提示词由 core/prompt.js#buildSummaryPrompt 构造（V1 逐字移植，读 cfg.promptTemplates）
//   ③ AI 调用走 host/generation.js（ST `generateRaw`），提示词为 V1 的 `[{role,content}, …]`
//   ④ 返回值经 core/util.js#extractJsonObject 解析，再交 core/ingest.js#mergeDelta **按 V1 口径落库**
//   ⑤ 成功即 `recordProcessedFloors` + 落盘（内核 `saveState()` 经适配器写到本地缓冲/服务端文件）
//   ⑥ **独立分组**（P9d）：`cfg.dimensionGrouping === 'separate'` 时按维度分组分别构造提示词并**并行**请求
//      （V1 `runSummarySeparate` 约 14785~14837；V1 仅在**分段**路径判定，见下方 `analyzeSegment`）
//   ⑦ **被动调度**（P9d）：合并成功后 `scheduleParallelWeave(floorRange, jsExtractKeywords(text))`（V1 15240/15490/14806/14829），
//      单楼分析与批量分析收尾各做一次 `scheduleAtomCompact()`（V1 15242 / 15537，情节总结 4s 防抖检查点）
// 失败姿态：任何一步失败都只回报原因（不抛出、不 abort、不改 chat）；并行分组中单组失败不影响其余组。
// ============================================================
import { DIMENSIONS } from '../core/constants.js';
import { cfg, state, dbgLog, log, warn, getLastMessageId } from '../core/model/runtime.js';
import { buildSummaryPrompt } from '../core/prompt.js';
// v2.61.0（用户要求：「提取记忆优化，第一步先校对时钟等基本信息，然后再去提取」）
import { calibrateBasics, withBasics, atomsSignature, recalibrateAfterExtract } from './preflight.js';
import { extractJsonObject, hashText } from '../core/util.js';
import { fitPromptBudget } from '../core/prompt-budget.js';   // v3.52.23：整份分析提示词的输入字符上限
import { mergeDelta } from '../core/ingest.js';
import { scheduleAutoRepairOnMergeFail, bumpRepairOp } from '../core/repair.js';
import { scheduleParallelWeave, jsExtractKeywords, setParallelLastKeywords, parallelLastKeywords } from '../core/parallel.js';
import { scheduleAtomCompact } from '../core/atom-compact.js';
import { DIM_LABELS } from '../core/config.js';
// v2.35.0（API 三通道）：抽取管线的 AI 调用带上**用途 target**（V1 `overrideMain` / `dimensionPresets[维度]` 的等价物）
import { resolveApiTarget } from '../core/api-channel.js';
import { rawGenerate, generationAvailability } from './generation.js';
import {
    floorAnalyzableText, hashFloorText, isFloorProcessed, recordProcessedFloors, listUnprocessedFloors, processedStats,
    collectFloorLinesInRange, clearProcessedFloors, scanPendingFloors,
    // v3.0.16（用户报告「删楼后无法衔接继续分析」）：区间一律取**活值**末楼号，不用可能过期的内核快照
    liveLastFloorId,
} from './floors.js';
import { applyFeedRegex } from '../core/prompt.js';
import { cleanText } from '../core/html-text.js';
// v2.95.0 修复（用户报告「管线状态的倒计时 / 流文字展示都没生效」）：**摘要管线本身**从未进入管线状态 ——
//   本文件的三处 AI 调用原本直连 `rawGenerate`，绕过了 `core/ai-hooks.js#aiCallText`（v2.90.0 唯一的接入点），
//   于是用户真正在看的「批量摘要 / 单楼分析」永远没有 token 计数、预估倒计时、阶段与结构摘要。
//   现在统一经 `genTracked()` 记账（并发安全：每路各持自己的 runId）。
import { beginPipeline, endPipeline, addStreamChunk, noteResponseText, setPipelinePhase, setPipelineKeys, summarizeResponseKeys } from '../core/pipeline.js';
// v3.23.0（用户要求）：「全部 AI 摘要需支持分段处理，且默认采用 3 个正文进行切片，分批进行处理。避免一次性分析记忆。」
//   → 段长口径收敛到内核纯函数（默认 3、段内必连续、段长只作上界），批量摘要 / 多楼（全量）提取共用同一实现。
import { SUMMARY_CHUNK_DEFAULT, normalizeChunkSize, chunkFloorRange, chunkFloorIds, chunkFloorIdsByChars } from '../core/chunk.js';
// v3.0.3（用户要求）：「每次被动提取记忆…应该触发保存到服务器的操作」—— 提取结束后**立即**落一次服务端
import { persistNow } from '../core/model/runtime.js';

const extractState = {
    runs: 0, ok: 0, fail: 0, lastAt: 0, lastFloor: -1, lastReason: '', lastAdded: 0, lastMs: 0, lastDims: [], busy: false,
    busySince: 0,   // v2.63.0：忙位开始时刻（真实任务的起点；面板读秒据此计算）
    // v2.59.0（用户报告：「概览缺少展示最后一次提取记忆内容的组件」）：记录**最后一次提取**的时间/来源/范围/
    //   新增条数/维度/关键词/AI 回复正文（截断），供总览渲染 —— V1 总览用 `lastExtractTime` + `lastExtractKeywords`
    //   只给了时间与关键词，V2 连**提取内容**（AI 回复）一并留存，便于「刚才到底提了什么」一目了然。
    // B3：分段批量（V1 runAutoSummary）状态
    segTotal: 0, segDone: 0, segRange: '', activeSeg: null, aborted: 0, lastBatch: null,
    // v3.23.0：本次批量实际生效的「每段正文数」（默认 3；面板进度与调试桥可读）
    segChunkSize: 0,
};
/** v2.61.0：最后一次「提取前校对」结果（总览/日志展示） */
let lastPreflight = null;
export function lastPreflightInfo() { try { return lastPreflight ? JSON.parse(JSON.stringify(lastPreflight)) : null; } catch (e) { return null; } }
/** 最后一次提取记录里保留的 AI 回复上限（字符；避免总览带着几十 KB 文本到处跑） */
export const LAST_EXTRACT_TEXT_CAP = 4000;
/** v2.59.0：最后一次提取记录（总览「📤 最后一次提取」组件的数据源） */
let lastExtract = null;
/** 最近一个分段分析得到的 AI 回复（批量记录时带上，供总览展示「提取内容」） */
let lastSegmentText = '';
/** 中断请求标志（协作式中断：段与段之间生效；在途 AI 请求由宿主决定是否可取消） */
let abortRequested = false;
/** 请求中断当前批量分析（V1 abortAnalysis 的 V2 版） */
export function abortExtract() {
    const active = extractState.busy === true;
    abortRequested = true;
    if (!active) abortRequested = false;
    return { ok: true, busy: active };
}
/** 中断标志是否处于请求态（诊断/测试） */
export function abortPending() { return abortRequested === true; }
/** 当前正在分析的楼层区间（面板动效/进度用） */
export function activeSegment() { return extractState.activeSeg ? Object.assign({}, extractState.activeSeg) : null; }
/** 批量进度（面板头部 busy 文案用） */
export function batchProgress() {
    // v2.63.0（用户报告「管线状态的计时器不动」）：带上**忙位起始时刻** `since` —— 面板据此显示真实读秒，
    //   而不是「面板渲染那一刻」才开始计时（V1 的 `busy.pipe.startedAt` 同口径）。
    // v3.23.0：带上**每段正文数** `chunkSize`（面板/调试桥据此说明「一段几个正文」）。
    return {
        segTotal: extractState.segTotal, segDone: extractState.segDone, range: extractState.segRange,
        activeSeg: activeSegment(), aborted: extractState.aborted, since: Number(extractState.busySince) || 0,
        chunkSize: Number(extractState.segChunkSize) || summaryChunkSize(),
    };
}

/** 提取统计（/ftt、FTT 调试导出与设置面板共用） */
export function extractStats() { return Object.assign({}, extractState); }

/** 最后一次提取的记忆（只读快照；无记录 → null） */
export function lastExtractRecord() {
    try { return lastExtract ? JSON.parse(JSON.stringify(lastExtract)) : null; } catch (e) { return null; }
}
/** 写入最后一次提取记录（内部；同时把关键词登记到推演模块，V1 `lastExtractKeywords` 同源） */
function recordLastExtract(rec) {
    try {
        lastExtract = Object.assign({ at: Date.now() }, rec || {});
        if (Array.isArray(lastExtract.keywords) && lastExtract.keywords.length) { try { setParallelLastKeywords(lastExtract.keywords); } catch (e2) { /* 忽略 */ } }
    } catch (e) { /* 记录失败不影响主流程 */ }
    return lastExtract;
}
/** 单段正文**硬上限**（v3.52.17）：即使单楼超长，也绝不把超过该字符数的正文塞进一次请求 */
export const SUMMARY_SEG_HARD_MAX = 30000;
/** 失败记录上限与保留期（防无限增长） */
const EXTRACT_FAIL_KEEP = 200;
const EXTRACT_FAIL_TTL_MS = 7 * 24 * 3600 * 1000;
/** 自动提取冷却时间戳（v3.52.17：防高频次分析） */
let lastAutoExtractAt = 0;

/** 失败记录表（`state.extractFailures`；懒建、有界） */
function failMap() {
    try {
        if (!state.extractFailures || typeof state.extractFailures !== 'object' || Array.isArray(state.extractFailures)) state.extractFailures = {};
        return state.extractFailures;
    } catch (e) { return {}; }
}
function failKey(start, end) { return String(start) + '-' + String(end); }
/**
 * v3.52.17（用户报告「提交后没标记 → 重复提交」）：**同段连续失败记账**。
 *   · 同一段「内容哈希」不变才累加次数；内容变化 → 从 1 重新算（改过的楼值得重试）；
 *   · 达到 `cfg.summaryFailMarkAfter`（默认 3）→ **记为已处理**（停止自动重投；手动清台账可重来）；
 *   · 表有界（≤200 条）并按 7 天过期清理。
 * @returns {{n:number, marked:boolean}}
 */
function noteExtractFail(start, end, reason, text) {
    try {
        const map = failMap();
        const k = failKey(start, end);
        const prev = map[k];
        const h = (() => { try { return String(hashText(String(text || ''))); } catch (e) { return ''; } })();
        const n = (prev && prev.h === h ? Number(prev.n) || 0 : 0) + 1;
        map[k] = { n: n, at: Date.now(), h: h, reason: String(reason || '') };
        // 有界 + 过期清理
        const now = Date.now();
        const keys = Object.keys(map);
        if (keys.length > EXTRACT_FAIL_KEEP || keys.some((x) => now - (Number(map[x] && map[x].at) || 0) > EXTRACT_FAIL_TTL_MS)) {
            const keep = keys.filter((x) => now - (Number(map[x] && map[x].at) || 0) <= EXTRACT_FAIL_TTL_MS)
                .sort((a, b) => (Number(map[b].at) || 0) - (Number(map[a].at) || 0))
                .slice(0, EXTRACT_FAIL_KEEP);
            const next = {};
            for (const x of keep) next[x] = map[x];
            state.extractFailures = next;
        }
        const cap = Math.max(1, Number(cfg && cfg.summaryFailMarkAfter) || 3);
        if (n >= cap) {
            try { recordProcessedFloors(start, end); } catch (e) { /* 忽略 */ }
            try { state.extractFailures[k].markedAt = Date.now(); } catch (e) { /* 忽略 */ }
            try { dbgLog('摘要', { action: '同段连续失败达阈值 → 标记已处理（停止自动重投）', range: start + '-' + end, tries: n, reason: String(reason || '') }); } catch (e) { /* 忽略 */ }
            return { n: n, marked: true };
        }
        return { n: n, marked: false };
    } catch (e) { return { n: 0, marked: false }; }
}
/** 成功后清掉该段的失败记账 */
function clearExtractFail(start, end) {
    try { const map = failMap(); delete map[failKey(start, end)]; } catch (e) { /* 忽略 */ }
}
/** 失败记账快照（诊断 / 测试；只读） */
export function extractFailuresSnapshot() {
    try { return JSON.parse(JSON.stringify(state.extractFailures || {})); } catch (e) { return {}; }
}

export function extractBusy() { return extractState.busy; }

/**
 * 维度开关的「别名键」：V1 存档的 `cfg.dimensionEnabled` 用 **V1 界面键** `states`，
 *   V2 容器键是 `currentStates` —— 两边都要认（用户报告「状态大类总是没数据」的排查中发现该口径不统一）。
 * 优先级：**精确键优先**（显式 `currentStates:true` 可覆盖 V1 遗留的 `states:false`），无精确键时才看别名。
 */
const DIM_KEY_ALIAS = { currentStates: ['states'] };
/** 该维度是否被用户关闭（V1 别名键一并认） */
export function dimDisabledOf(map, kind) {
    const m = map || {};
    if (Object.prototype.hasOwnProperty.call(m, kind)) return m[kind] === false;
    const al = DIM_KEY_ALIAS[kind] || [];
    return al.some((k) => Object.prototype.hasOwnProperty.call(m, k) && m[k] === false);
}

/** 生效维度（V1 `dimensionEnabled`）：未配置即全部启用 */
export function enabledDims() {
    try {
        const map = cfg.dimensionEnabled || {};
        const on = DIMENSIONS.filter((d) => !dimDisabledOf(map, d.kind)).map((d) => d.kind);
        return on.length ? on : DIMENSIONS.map((d) => d.kind);
    } catch (e) { return DIMENSIONS.map((d) => d.kind); }
}

/**
 * v2.68.0（用户报告：「状态大类总是没数据」）——**提示词维度键投影**（本轮真 BUG 的修复点）。
 *   `buildSummaryPrompt()` 的维度说明按 **V1 模板键**（`atoms/states/snapshots/…`，见 `V1_SUMMARY_DIM_KEYS`）取模板
 *   （`if (pt[d]) lines.push(pt[d])`）；而 V2 的容器 kind 是 `currentStates` —— 直接把 kind 传进去时
 *   `pt['currentStates']` 不存在 → **「状态记录」的抽取说明整段不会进提示词**（AI 不知道要抽状态 → 状态大类长期为空）。
 *   此外 V2 容器还含 `parallels`（V1 摘要**不抽**平行事件，由交织管线负责）与 `links/plotSegments/suspense`
 *   （无摘要模板），一并投影掉，保持与 V1 提示词一致。
 * @param {string[]} [dimsOverride] 显式维度子集（可用 V2 kind 或 V1 键）
 * @returns {string[]} V1 摘要维度键（顺序 = V1 `DIMENSIONS`）
 */
export function summaryDimsForPrompt(dimsOverride) {
    try {
        const on = (Array.isArray(dimsOverride) && dimsOverride.length) ? dimsOverride.map(String) : enabledDims();
        const keys = [];
        for (const k of on) {
            const v1 = KIND_TO_SUMMARY_DIM[k] || String(k);
            if ((V1_SUMMARY_DIM_KEYS.indexOf(v1) >= 0 || V2_SUMMARY_DIM_KEYS.indexOf(v1) >= 0) && keys.indexOf(v1) < 0) keys.push(v1);
        }
        const base = keys.length ? V1_SUMMARY_DIM_KEYS.filter((d) => keys.indexOf(d) >= 0) : V1_SUMMARY_DIM_KEYS.slice();
        // v3.47.0（W16 数-22）：V2 增量维度**追加在 V1 清单之后** —— 未启用时不追加（V1 路径逐字不变）
        return base.concat(V2_SUMMARY_DIM_KEYS.filter((d) => keys.indexOf(d) >= 0));
    } catch (e) { return V1_SUMMARY_DIM_KEYS.slice(); }
}

/** v3.52.23：分析提示词的**总量闸门**（`cfg.aiPromptMaxChars`）——
 *   未超限逐字节不变；超限按优先级裁剪并留痕（调试日志 + 结果字段），绝不静默。
 * @returns {{messages:Array, info:object}}
 */
function guardPromptBudget(messages) {
    try {
        const cap = Number(cfg && cfg.aiPromptMaxChars) || 0;
        const fit = fitPromptBudget(messages, cap);
        if (fit.truncated) {
            try {
                dbgLog('摘要', {
                    action: '分析提示词超上限 → 已按预算裁剪', cap: fit.cap,
                    charsBefore: fit.charsBefore, charsAfter: fit.charsAfter, dropped: fit.dropped.slice(0, 6),
                });
            } catch (e) { /* 忽略 */ }
        }
        return { messages: fit.messages, info: fit };
    } catch (e) { return { messages: messages, info: null }; }
}

/** 提示词 → ST generateRaw 的入参（V1 是 messages 数组：首条 system，其余并入 prompt） */
export function promptToGenerateArgs(messages) {
    const list = Array.isArray(messages) ? messages : [{ role: 'user', content: String(messages == null ? '' : messages) }];
    const sys = list.filter((m) => m && m.role === 'system').map((m) => String(m.content || '')).join('\n\n');
    const rest = list.filter((m) => m && m.role !== 'system').map((m) => String(m.content || '')).join('\n\n');
    return { systemPrompt: sys, prompt: rest || sys };
}

/**
 * v2.95.0：**把一次摘要 AI 调用纳入「管线状态」**（token / 预估倒计时 / 阶段 / 结构摘要）。
 *
 * 背景（用户报告「倒计时、流文字展示都没有生效」）：摘要管线（本文件）原本直连 `rawGenerate`，
 *   而 v2.90.0 的管线状态只挂在 `core/ai-hooks.js#aiCallText` 上 —— 用户真正盯着看的「批量摘要 / 单楼分析」
 *   因此**从不进入**管线状态（token=0、无倒计时、无阶段、无结构摘要）。
 *
 * 口径：
 *   · prompt token 按 `systemPrompt + prompt` 字符数估；响应到达后按文本长度对齐（`noteResponseText`）；
 *   · **只有宿主逐块回调**（`onToken`）才算「流式块」——非流式通道整段返回时**不谎报**成「流式 1 块」；
 *   · 并发（独立分组 `Promise.all`）下每路各持自己的 `runId`，快照聚合为一条读数；
 *   · 结束即记录本次耗时 → 该行为的**预估倒计时**从此有真实样本（首次仍用内置默认表）。
 * @param {Function} gen 生成函数（`rawGenerate` 或测试注入的 `o.ai`）
 * @param {object} args 生成入参（`generateRaw` 形状）
 * @param {string} label 行为标签（批量摘要 / 单楼分析 …：决定 ETA 用哪组历史）
 * @param {string} phase 初始阶段文案
 * @param {string} [callLabel] 传给生成函数的**调用标签**（V1 口径，如 `摘要[情节]`；宿主按它判定用途）。
 *   与 `label` 分开：`label` 只决定 ETA 归组，`callLabel` 才是调用方原本透传的第二参 —— 混用会让
 *   「按标签分流」的宿主/测试（如 `separate-dim-golden` 的失败模拟）全部走错分支。
 */
async function genTracked(gen, args, label, phase, callLabel) {
    const a = args || {};
    const chars = String(a.systemPrompt || '').length + String(a.prompt || '').length;
    let runId;
    try { runId = (beginPipeline(label, { chars: chars, phase: phase || '请求 AI', kind: 'ai' }) || {}).runId; } catch (e) { /* 忽略 */ }
    const args2 = Object.assign({}, a, {
        onToken: (chunk) => { try { addStreamChunk(chunk, { id: runId }); } catch (e) { /* 忽略 */ } },
        // v3.42.0（用量账本）：把本次调用的**归组标签**透传给 `rawGenerate` —— 记账用，不改变发送语义
        //   （`o.ai` 注入的测试桩忽略未知键；`rawGenerate` 只把它当 `usageLabel`）
        usageLabel: callLabel === undefined ? label : callLabel,
    });
    let resp;
    try {
        resp = await gen(args2, callLabel === undefined ? label : callLabel);
    } catch (e) {
        try { endPipeline(false, runId); } catch (e2) { /* 忽略 */ }
        throw e;                                  // 保持原语义：调用方各自兜住异常
    }
    try {
        const text = String((resp && resp.text) || '');
        if (text) {
            noteResponseText(text, { id: runId });
            setPipelineKeys(summarizeResponseKeys(text), { id: runId });
            setPipelinePhase('解析响应', '响应 ' + text.length + ' 字', { id: runId });
        }
        endPipeline(!!(resp && resp.ok !== false) && !!text, runId);
    } catch (e) { /* 记账失败不影响主流程 */ }
    return resp;
}

// ==================== 独立分组（V1 `runSummarySeparate`，v1.206 14785~14837） ====================
/**
 * 摘要维度键（**逐字取自 V1 `DIMENSIONS`**，v1.206 1135）——即 `buildSummaryPrompt` 的维度模板键 + `mergeDelta` 的增量键。
 * 注：V1 此表**不含** `suspense`（悬念与计划共用「计划库与悬念库」模板，随 `plans` 组一起请求/落库）、
 *   **不含** `parallels`（平行事件由交织管线产出，不走摘要抽取）。
 * V2 适配：`core/constants.js#DIMENSIONS` 是 14 个 `{kind,part,label}` 容器（含 `currentStates` / `links` / `plotSegments` 等
 *   V2 扩展容器），故分组前需做 kind → 本表键的投影（见 `KIND_TO_SUMMARY_DIM`）。`core/constants.js` 本批不改。
 */
export const V1_SUMMARY_DIM_KEYS = ['atoms', 'states', 'snapshots', 'memories', 'items', 'plans', 'scenes', 'concepts', 'currencies', 'rumors'];
/**
 * v3.47.0（`docs/D22` W16 `数-22` / `docs/D27` §3.4）：**V2 新增的摘要维度**（V1 无此维度）——
 *   与 `V1_SUMMARY_DIM_KEYS` 分开列出：前者是「与 V1 逐字对齐」的清单（P1 黄金样本据此保护），
 *   本表是 V2 增量。`summaryDimsForPrompt()` 把启用的 V2 维度**追加在 V1 清单之后**（V1 顺序与内容不变）。
 */
// v3.52.19（用户要求）：地图设计下线 → 抽取维度**不再包含 maps**（模板保留但不再请求；存量数据下一版清理）
export const V2_SUMMARY_DIM_KEYS = [];
/** V2 容器键 → 摘要维度键（仅 `currentStates` 是 V1 `states` 的别名；其余同名；`links`/`plotSegments`/`parallels`/`suspense` 不参与分组） */
const KIND_TO_SUMMARY_DIM = { currentStates: 'states' };

/** 是否启用独立分组（V1 `cfg.dimensionGrouping === 'separate'`；默认 `'unified'`） */
export function separateGroupingEnabled() { return !!(cfg && cfg.dimensionGrouping === 'separate'); }

/**
 * 独立分组构造（V1 `runSummarySeparate` 的 14786~14787 口径）：
 *   · `enabled` —— 生效维度**各自一组**（V1 `DIMENSIONS.filter(d => cfg.dimensionEnabled[d])`）；
 *   · `rest` —— 其余维度**合成一个「统一」组**（V1 `DIMENSIONS.filter(d => !cfg.dimensionEnabled[d])`；
 *     ⚠️ V1 原样：这些「未启用」的维度**仍会被请求**，只是并成一次）。
 * V2 适配（与 V1 的差异，已在 docs/P9d 逐条登记）：
 *   ① 「生效维度」取 V2 既有口径 `enabledDims()`（**空表 = 全部启用**）；V1 的迁移器会给每个维度补 `false`（V1 2392），
 *      故 V1 默认配置在独立分组下等价于「单个统一请求」，而 V2 默认空表 = 10 组并行 —— 要复现 V1 默认需显式把维度置 `false`；
 *   ② `o.dims` 显式给出时按 V2 既有「dims 覆盖」约定只用该子集（V1 无此参数）。
 * @param {string[]} [dimsOverride] 显式维度子集（V2 扩展；V1 无）
 * @returns {{enabled:string[], rest:string[]}} 两组均为 V1 `DIMENSIONS` 顺序
 */
export function summaryDimGroups(dimsOverride) {
    const on = (Array.isArray(dimsOverride) && dimsOverride.length) ? dimsOverride.map(String) : enabledDims();
    const keys = [];
    for (const k of on) {
        const v1 = KIND_TO_SUMMARY_DIM[k] || String(k);
        if (V1_SUMMARY_DIM_KEYS.indexOf(v1) >= 0 && keys.indexOf(v1) < 0) keys.push(v1);
    }
    return {
        enabled: V1_SUMMARY_DIM_KEYS.filter((d) => keys.indexOf(d) >= 0),
        rest: V1_SUMMARY_DIM_KEYS.filter((d) => keys.indexOf(d) < 0),
    };
}

/** 逐组增量切片（V1 原样：`plans` 组一并带 `suspense`；无任何该组键 → 调用方判「无该维度数据」） */
function groupDeltaSlice(dims, delta) {
    const sub = {};
    for (const d of dims) {
        if (d === 'plans') { sub.plans = delta.plans; sub.suspense = delta.suspense; }
        else sub[d] = delta[d];
    }
    return sub;
}

/**
 * 单组执行（V1 `runSummarySeparate` 内层 task）：构造该组提示词 → AI → 解析 → 取该组切片 → `mergeDelta` →
 * 合并成功即 `scheduleParallelWeave(floorRange, jsExtractKeywords(floorText))`（V1 14806 / 14829）。
 * 失败语义（V1 原样）：本组失败只回报本组（`{dim, ok:false, error}`），**不抛出、不影响其它组**。
 * V1 原样保留：成功时返回的 `ok` 是 `mergeDelta` 的**返回对象**（`{ok:true,added,total}`，真值），失败时是 `false`
 *   —— 调用方按真值判定（`results.filter(r => r.ok)`）。
 * @returns {Promise<{dim:string, ok:object|boolean, error?:string}>}
 */
async function runSeparateGroup(groupDim, dims, floorText, floorRange, gen, o) {
    const label = '摘要[' + (groupDim === '统一' ? '统一' : (DIM_LABELS[groupDim] || groupDim)) + ']';
    try {
        const messages = await buildSummaryPrompt(floorText, dims);
        // v2.35.0：该组按维度解析 API target —— V1 `runSummarySeparate` 的 `dimensionPresets[dim] || overrideMain`
        //   （v1.206 14795~14796）。`o.ai` 注入时（测试）该字段被忽略，行为不变。
        const args = Object.assign(promptToGenerateArgs(messages), { target: resolveApiTarget({ purpose: 'dim', dimension: groupDim }) });
        // 第二参 label 与 V1 `callChatCompletion(prompt, override, label, 'analysis')` 的标签同源（宿主按它判定用途；
        //   本组的**连接**已由上面的 `target` 决定，label 只作留痕）
        const resp = await genTracked(gen, args, '批量摘要', '请求 AI（维度 ' + (DIM_LABELS[groupDim] || groupDim) + '）', label);
        if (!resp || resp.ok === false) return { dim: groupDim, ok: false, error: String((resp && resp.error) || 'ai-error').slice(0, 80), label };
        const delta = extractJsonObject(resp.text);
        if (!delta) return { dim: groupDim, ok: false, error: 'AI 未返回有效 JSON', label };
        const sub = groupDeltaSlice(dims, delta);
        if (!Object.keys(sub).some((k) => sub[k] !== undefined)) return { dim: groupDim, ok: false, error: '无该维度数据', label };
        // v2.81.0：合并前取情节签名 → 落库成功后「情节有更新则按最新情节同步日期/时间/地点/在场角色」
        const atomSig = atomsSignature();
        const ok = mergeDelta(sub, floorRange);
        let postCalib = null;
        if (ok) {
            try { postCalib = recalibrateAfterExtract(atomSig); } catch (e) { /* 忽略 */ }
            try { scheduleParallelWeave(floorRange, jsExtractKeywords(floorText)); } catch (e) { /* 忽略 */ }
            // v3.0.3：独立分组的每一组落库后立即写服务端
            try { persistNow('提取记忆（分组）'); } catch (e) { /* 忽略 */ }
        }
        return { dim: groupDim, ok, label, postCalib };
    } catch (e) {
        warn('维度[' + (DIM_LABELS[groupDim] || groupDim) + ']摘要失败', e);
        return { dim: groupDim, ok: false, error: String((e && e.message) || e).slice(0, 80), label };
    }
}

/**
 * 独立分组抽取（V1 `runSummarySeparate(floorText, floorRange, silent)` 的 V2 版）。
 * 语义（V1 原样）：生效维度各自构造提示词并**并行**请求；未启用维度合成一个「统一」组；
 *   每组独立解析/切片/`mergeDelta`/计成功失败；合并成功的组各自触发被动推演。
 * V2 适配（逐条见 docs/P9d）：
 *   ① AI 通道 = 注入钩子（`o.ai` 注入点 / 宿主 `rawGenerate`）；**v2.35.0 起** `cfg.dimensionPresets[维度]`
 *      （按维度选 API 分组）**已实现**：每组按 `resolveApiTarget({purpose:'dim',dimension})` 解析出 target
 *      并随 `args.target` 传给宿主（P9d 当年的「不适用」判定已被推翻 —— 酒馆向扩展暴露了
 *      `ConnectionManagerRequestService` 官方通道，见 `docs/history/P10a-API页与按用途渠道对齐.md`）；
 *   ② V1 的 `abortTick()` / `newTaskStart()` / `pipeUpdate()` 未移植（V2 无任务中断标志与管线状态 UI）；
 *   ③ 形参 `silent` 在 V1 函数体内**从未被引用**（v1.206 原样），V2 直接不设该参数。
 * @param {string} floorText 楼层（或段）正文
 * @param {{start:number,end:number}} floorRange 落库楼层区间
 * @param {object} [opts] ai（注入生成函数，测试用）
 * @returns {Promise<Array<{dim:string, ok:object|boolean, error?:string}>>} 永不全量 reject（每组内部已兜住异常）
 */
export async function runSummarySeparate(floorText, floorRange, opts) {
    const o = opts || {};
    const gen = o.ai || rawGenerate;
    const { enabled, rest } = summaryDimGroups(o.dims);
    const tasks = [];
    for (const dim of enabled) tasks.push(runSeparateGroup(dim, [dim], floorText, floorRange, gen, o));
    if (rest.length) tasks.push(runSeparateGroup('统一', rest, floorText, floorRange, gen, o));
    return await Promise.all(tasks);
}

/**
 * 分析单楼（V1 `runSummaryFloor` 的 V2 版）。
 * @param {number} floorId 楼层号
 * @param {object} [opts] dims（维度子集）/ silent / ai（注入的生成函数，测试用）
 * @returns {Promise<{ok:boolean, reason?:string, added?:number, total?:number, chars?:number, ms?:number, deltaKeys?:string[]}>}
 */
export async function analyzeFloor(floorId, opts) {
    const o = opts || {};
    const t0 = Date.now();
    extractState.runs += 1;
    extractState.lastAt = t0;
    extractState.lastFloor = Number(floorId);
    // v3.52.20（用户要求）：**每一次分析**都计入自动修复闸门（含失败/无 JSON —— 闸门看的是「分析了几次」）
    try { bumpRepairOp(); } catch (e) { /* 忽略 */ }
    try {
        const text = floorAnalyzableText(floorId);
        if (!text) { extractState.fail += 1; extractState.lastReason = 'empty-floor'; return { ok: false, reason: 'empty-floor' }; }
        const av = generationAvailability();
        const gen = o.ai || rawGenerate;
        if (!o.ai && !av.generateRaw) { extractState.fail += 1; extractState.lastReason = 'no-generate'; return { ok: false, reason: 'no-generate' }; }
        // v2.68.0：这里必须投影成 **V1 摘要维度键**（`currentStates` → `states`），否则「状态记录」模板整段丢失
        const dims = summaryDimsForPrompt(o.dims);
        // ① 先校对时钟等基本信息（时钟唯一来源仍是「最新情节」，见 host/preflight.js 头注）
        const calib = calibrateBasics({ text: text });
        lastPreflight = calib;
        // ② 再用「已校对的基本信息 + 正文」去提取
        const guarded = guardPromptBudget(withBasics(await buildSummaryPrompt(text, dims), calib));
        const messages = guarded.messages;
        // v2.35.0：主路径 target（V1 `overrideMain = { preset: cfg.activeApiPreset || undefined, ... }`，v1.206 14789）
        const args = Object.assign(promptToGenerateArgs(messages), { target: resolveApiTarget({ purpose: 'main' }) });
        const resp = await genTracked(gen, args, '单楼分析', '请求 AI（第 ' + Number(floorId) + ' 楼）');
        if (!resp || resp.ok === false) {
            extractState.fail += 1; extractState.lastReason = 'ai-error';
            noteExtractFail(Number(floorId), Number(floorId), 'ai-error', text);   // v3.52.17：失败记账（达阈值标记已处理）
            return { ok: false, reason: 'ai-error', error: (resp && resp.error) || '' };
        }
        const delta = extractJsonObject(resp.text);
        if (!delta) {
            extractState.fail += 1; extractState.lastReason = 'no-json';
            noteExtractFail(Number(floorId), Number(floorId), 'no-json', text);
            try { scheduleAutoRepairOnMergeFail(); } catch (e) { /* 忽略 */ }
            return { ok: false, reason: 'no-json', chars: String(resp.text || '').length };
        }
        const atomSig = atomsSignature();      // v2.81.0：分析前的情节基线
        const mr = mergeDelta(delta, { start: Number(floorId), end: Number(floorId) });
        // V1 v1.206 15240~15242（单楼分析 `runSummaryFloor`）：合并成功 → 被动调度推演（关键词取该楼正文）；
        //   紧随其后**无条件**做一次情节总结检查点（V1 该行在 `if (mr && mr.ok)` 之外）
        if (mr && mr.ok) { try { scheduleParallelWeave({ start: Number(floorId), end: Number(floorId) }, jsExtractKeywords(text)); } catch (e) { /* 忽略 */ } }
        try { scheduleAtomCompact(); } catch (e) { /* 忽略 */ }
        if (!mr || !mr.ok) { extractState.fail += 1; extractState.lastReason = 'merge-fail'; noteExtractFail(Number(floorId), Number(floorId), 'merge-fail', text); return { ok: false, reason: 'merge-fail' }; }
        // v2.81.0（用户要求）：**情节发生更新 → 按最新的一条更新日期/时间/地点/在场角色**
        const postCalib = (() => { try { return recalibrateAfterExtract(atomSig); } catch (e) { return null; } })();
        recordProcessedFloors(Number(floorId), Number(floorId));
        clearExtractFail(Number(floorId), Number(floorId));   // v3.52.17：成功 → 清失败记账
        // v3.0.3：单楼（也是**被动自动提取**走的路径）落库后立即写服务端（台账 / 重要度 / 时钟一并落盘）
        try { persistNow('提取记忆（单楼）'); } catch (e) { /* 忽略 */ }
        const ms = Date.now() - t0;
        extractState.ok += 1;
        extractState.lastReason = '';
        extractState.lastAdded = mr.added;
        extractState.lastMs = ms;
        extractState.lastDims = Object.keys(delta);
        try { dbgLog('摘要', { action: '单楼分析完成', floor: Number(floorId), added: mr.added, total: mr.total, ms, chars: String(resp.text || '').length, dims: Object.keys(delta).slice(0, 8) }); } catch (e) { /* 忽略 */ }
        const kws = (() => { try { return jsExtractKeywords(text); } catch (e2) { return []; } })();
        recordLastExtract({
            via: 'floor', trigger: String(o.trigger || 'manual'), floors: String(Number(floorId)),
            calib: (calib ? { changed: !!calib.changed, skipped: String(calib.skipped || ''), note: String(calib.note || ''), clock: calib.clock } : null),
            postCalib: (postCalib ? { changed: !!postCalib.changed, skipped: String(postCalib.skipped || ''), note: String(postCalib.note || ''), clock: postCalib.clock } : null),
            added: Number(mr.added) || 0, total: Number(mr.total) || 0, chars: String(resp.text || '').length, ms: ms,
            dims: Object.keys(delta).slice(0, 12), keywords: kws, text: String(resp.text || '').slice(0, LAST_EXTRACT_TEXT_CAP),
        });
        return { ok: true, added: mr.added, total: mr.total, chars: String(resp.text || '').length, ms, deltaKeys: Object.keys(delta), postCalib: postCalib,
            promptChars: (guarded.info ? guarded.info.charsAfter : 0), promptTruncated: !!(guarded.info && guarded.info.truncated) };
    } catch (e) {
        extractState.fail += 1;
        extractState.lastReason = String((e && e.message) || e);
        warn('单楼分析失败', e);
        return { ok: false, reason: 'error', error: String((e && e.message) || e) };
    }
}

/**
 * 批量分析（默认分析「未分析楼层」；`onlyLatest` 只分析最后一楼）。
 *
 * **v3.23.0（用户要求「全部AI摘要需支持分段处理…避免一次性分析记忆」）**：
 *   · 单楼（`ids` 恰好一个，含 `autoExtractLatest` 的被动路径）→ **行为一字不变**（走 `analyzeFloor`）；
 *   · 多楼 / 全量（`ids` 多个，如 `/ftt-analyze`、面板「提取」回落路径）→ **按段推进**：
 *       先把清单按「连续」断开，再按 `cfg.summaryChunkSize`（默认 **3** 个正文）切片，
 *       **一段 = 一次 AI 调用 = 一次 `mergeDelta(整段)`**（与批量摘要完全同一套口径）。
 *       修复前：一楼一次 AI 调用（没有任何"段"概念）；现在同一条"不一次性分析记忆"的口径覆盖全部摘要入口。
 * @param {object} [opts] ids / onlyLatest / limit / dims / ai / silent / chunkSize
 * @returns {Promise<{ok:boolean, floors:number[], results:Array, segments:number, done:number, failed:number, note?:string}>}
 */
export async function analyzeFloors(opts) {
    const o = opts || {};
    if (extractState.busy) return { ok: false, reason: 'busy' };
    extractState.busy = true;
    extractState.busySince = Date.now();
    try {
        let ids = Array.isArray(o.ids) ? o.ids.slice() : null;
        if (!ids) ids = o.onlyLatest ? listUnprocessedFloors({ limit: 1 }).slice(-1) : listUnprocessedFloors({ limit: Number(o.limit) > 0 ? Number(o.limit) : 0 });
        if (!ids.length) return { ok: true, floors: [], results: [], segments: 0, note: '没有未分析楼层' };
        // 单楼：保持「单楼分析」原语义（提示词/台账/`via:'floor'` 记账一字不变）
        if (ids.length === 1) {
            const one = Number(ids[0]);
            const r = await analyzeFloor(one, o);
            const results = [Object.assign({ floor: one, start: one, end: one, floors: [one] }, r)];
            return { ok: r.ok === true, floors: ids, results, segments: 1, done: r.ok ? 1 : 0, failed: r.ok ? 0 : 1 };
        }
        // 多楼 / 全量：按「连续段 + 段长」切片，逐段分析（一次 AI = 一段）
        // v3.52.17（用户报告「超长上下文」）：段内再加**字符预算**（`cfg.summarySegMaxChars`），
        //   按「累计正文字符数」提前收口；单楼本身超长时仍独占一段（由 analyzeSegment 硬上限兜底）。
        const chunkLenOf = (id) => { try { return String(floorAnalyzableText(id) || '').length; } catch (e) { return 0; } };
        const chunks = chunkFloorIdsByChars(ids, o.chunkSize, cfg.summaryChunkSize, cfg.summarySegMaxChars, chunkLenOf);
        extractState.segTotal = chunks.length;
        extractState.segDone = 0;
        extractState.segRange = chunks.length ? (chunks[0].start + '-' + chunks[chunks.length - 1].end) : '';
        const results = [];
        for (const c of chunks) {
            const r = await analyzeSegment(c.start, c.end, o);
            extractState.segDone += 1;
            results.push(Object.assign({ floor: c.start, start: c.start, end: c.end, floors: c.ids }, r));
            if (typeof o.onProgress === 'function') { try { o.onProgress({ seg: { start: c.start, end: c.end }, result: r, done: extractState.segDone, total: chunks.length }); } catch (e) { /* 忽略 */ } }
        }
        const done = results.filter((r) => r.ok).length;
        return { ok: done > 0, floors: ids, results, segments: chunks.length, done, failed: results.length - done };
    } finally {
        extractState.busy = false;
        extractState.busySince = 0;
        extractState.segTotal = 0;
        extractState.segDone = 0;
        extractState.segRange = '';
    }
}

/** 分析**一个楼层段**（V1 `runAutoSummary` 的段分析：一段拼成一次 AI 调用，整段记账） */
export async function analyzeSegment(start, end, opts) {
    const o = opts || {};
    const s0 = Math.max(0, Number(start) || 0);
    const e0 = Math.max(s0, Number(end) || s0);
    const t0 = Date.now();
    extractState.activeSeg = { start: s0, end: e0 };
    // v3.52.20（用户要求）：分段分析同样按「一次分析」计数（含失败）；闸门只放行「距上次自动修复 ≥ N 次分析」
    try { bumpRepairOp(); } catch (e) { /* 忽略 */ }
    try {
        // v2.44.0：先按投喂标签过滤（需标签），再去 HTML 交 AI（顺序不可颠倒，见 host/floors.js 头注）
        // v3.52.1（用户报告「换存档后不分析新存档楼层」）：**投喂过滤把整段清空时回退原文** ——
        //   旧口径直接把整段记为「已处理」且不调 AI（`empty: true`），一旦投喂白名单与正文格式不匹配
        //   （真机：白名单是旧存档的 `content` 标签名，新正文把它当属性名 `<q content="…">`），
        //   整个批次会**逐段静默登记为已处理却没有任何分析**。现在只有「原文本身也是空」才沿用该语义。
        const segSrc = collectFloorLinesInRange(s0, e0).join('\n');
        const segBody = (t) => String(t || '').replace(/\[第\d+楼[^\]]*\]/g, '').trim();
        let text = String(cleanText(applyFeedRegex(segSrc)) || '').trim();
        let filterFallback = false;
        if (!segBody(text)) {
            const unfiltered = String(cleanText(segSrc) || '').trim();
            if (segBody(unfiltered)) {
                text = unfiltered;
                filterFallback = true;
                try { dbgLog('摘要', { action: '投喂过滤把整段清空 → 回退原文', range: s0 + '-' + e0, whitelist: ((cfg && cfg.feedRegexWhitelist) || []).slice(), chars: unfiltered.length }); } catch (e) { /* 忽略 */ }
            }
        }
        if (!text) { recordProcessedFloors(s0, e0); return { ok: true, empty: true, added: 0, floorStart: s0, floorEnd: e0 }; }
        // v3.52.17（用户报告「超长上下文」）：单段**硬上限**兜底 —— 即便单楼超长，也绝不整段塞给 AI
        let segTruncated = 0;
        if (text.length > SUMMARY_SEG_HARD_MAX) {
            segTruncated = text.length - SUMMARY_SEG_HARD_MAX;
            text = text.slice(0, SUMMARY_SEG_HARD_MAX) + '\n…（正文超长，已截断 ' + segTruncated + ' 字）';
            try { dbgLog('摘要', { action: '单段正文超长 → 截断后提交', range: s0 + '-' + e0, truncated: segTruncated, cap: SUMMARY_SEG_HARD_MAX }); } catch (e) { /* 忽略 */ }
        }
        const gen = o.ai || rawGenerate;
        if (!o.ai && !generationAvailability().generateRaw) return { ok: false, reason: 'no-generate', floorStart: s0, floorEnd: e0 };
        // V1 v1.206 15477~15485：**独立分组分支**（`cfg.dimensionGrouping === 'separate'` → `runSummarySeparate`）。
        //   事实核验：V1 仅在**分段路径**（`runAutoSummary` 的 `runSegment`）判定该开关；单楼分析（`runSummaryFloor`）
        //   与其它路径**没有**该分支（`grep dimensionGrouping` 仅 1432 默认值 / 15477 此处分支 / 两处 UI 代理键）。
        if (separateGroupingEnabled()) {
            const results = await runSummarySeparate(text, { start: s0, end: e0 }, Object.assign({}, o, { ai: gen }));
            const okN = results.filter((r) => r && r.ok).length;
            // V1 原样：独立分组下**无论成败**都记该段已处理（与统一模式一致）
            recordProcessedFloors(s0, e0);
            if (okN > 0) clearExtractFail(s0, e0);   // v3.52.17：有成功组才清失败记账
            const ms = Date.now() - t0;
            // V1 原样怪癖：独立分组分支**不累加** `totalAdded`（V1 通知里的「本次提取 N 条」在独立分组下恒为 0）→ 这里 `added: 0`
            // v2.81.0：各组的「分析后同步」汇总（每组各自新增的情节都应被反映；任一组同步即算同步）
            const postCalib = (() => {
                try {
                    const hit = results.map((r) => r && r.postCalib).filter((x) => x && x.ok);
                    if (!hit.length) return (results.map((r) => r && r.postCalib).filter(Boolean)[0] || null);
                    return hit.reduce((a, b) => (b.changed ? b : a), hit[0]);
                } catch (e) { return null; }
            })();
            return {
                ok: okN > 0, added: 0, separate: true, groups: results.length, groupOk: okN,
                groupFailed: results.length - okN, groupResults: results, chars: text.length, ms, floorStart: s0, floorEnd: e0,
                postCalib: (postCalib ? { changed: !!postCalib.changed, skipped: String(postCalib.skipped || ''), note: String(postCalib.note || ''), clock: postCalib.clock } : null),
            };
        }
        const dims = summaryDimsForPrompt(o.dims);   // v2.68.0：同上，投影成 V1 摘要维度键（含 states）
        // ① 先校对时钟等基本信息（与单楼同一套口径与顺序）
        const calib = calibrateBasics({ text: text });
        lastPreflight = calib;
        // ② 再提取
        const guarded = guardPromptBudget(withBasics(await buildSummaryPrompt(text, dims), calib));
        const messages = guarded.messages;
        // v2.35.0：主路径 target（V1 `overrideMain = { preset: cfg.activeApiPreset || undefined, ... }`，v1.206 14789）
        const args = Object.assign(promptToGenerateArgs(messages), { target: resolveApiTarget({ purpose: 'main' }) });
        const resp = await genTracked(gen, args, '批量摘要', '请求 AI（第 ' + s0 + '-' + e0 + ' 楼）');
        if (!resp || resp.ok === false) {
            noteExtractFail(s0, e0, 'ai-error', text);   // v3.52.17：失败记账（达阈值标记已处理，防反复提交）
            return { ok: false, reason: 'ai-error', error: (resp && resp.error) || '', floorStart: s0, floorEnd: e0 };
        }
        const delta = extractJsonObject(resp.text);
        if (!delta) {
            noteExtractFail(s0, e0, 'no-json', text);
            try { scheduleAutoRepairOnMergeFail(); } catch (e) { /* 忽略 */ }
            return { ok: false, reason: 'no-json', chars: String(resp.text || '').length, floorStart: s0, floorEnd: e0 };
        }
        const atomSig = atomsSignature();      // v2.81.0：分析前的情节基线
        const mr = mergeDelta(delta, { start: s0, end: e0 });
        // v3.0.3：分段（批量摘要）落库后立即写服务端
        if (mr && mr.ok) { try { persistNow('提取记忆（分段）'); } catch (e) { /* 忽略 */ } }
        if (!mr || !mr.ok) { noteExtractFail(s0, e0, 'merge-fail', text); return { ok: false, reason: 'merge-fail', floorStart: s0, floorEnd: e0 }; }
        // v2.81.0（用户要求）：**情节发生更新 → 按最新的一条更新日期/时间/地点/在场角色**
        const postCalib = (() => { try { return recalibrateAfterExtract(atomSig); } catch (e) { return null; } })();
        // V1 v1.206 15490（分段分析）：合并成功 → 被动调度推演（关键词取**段文本**）
        try { scheduleParallelWeave({ start: s0, end: e0 }, jsExtractKeywords(text)); } catch (e) { /* 忽略 */ }
        // V1 口径：**无论合并是否新增**都记该段为已处理（失败/无 JSON 则不记，下次重试）
        recordProcessedFloors(s0, e0);
        clearExtractFail(s0, e0);   // v3.52.17：本段成功 → 清失败记账（下次内容变化重新计）
        const ms = Date.now() - t0;
        lastSegmentText = String(resp.text || '').slice(0, LAST_EXTRACT_TEXT_CAP);
        recordLastExtract({
            via: 'segment', trigger: String(o.trigger || 'manual'), floors: s0 + '-' + e0,
            calib: (calib ? { changed: !!calib.changed, skipped: String(calib.skipped || ''), note: String(calib.note || ''), clock: calib.clock } : null),
            postCalib: (postCalib ? { changed: !!postCalib.changed, skipped: String(postCalib.skipped || ''), note: String(postCalib.note || ''), clock: postCalib.clock } : null),
            added: Number(mr.added) || 0, total: Number(mr.total) || 0, chars: String(resp.text || '').length, ms: ms,
            dims: Object.keys(delta).slice(0, 12), keywords: (() => { try { return jsExtractKeywords(text); } catch (e2) { return []; } })(),
            text: lastSegmentText,
        });
        return { ok: true, added: mr.added, total: mr.total, chars: text.length, ms, floorStart: s0, floorEnd: e0, deltaKeys: Object.keys(delta), postCalib: postCalib,
            promptChars: (guarded.info ? guarded.info.charsAfter : 0), promptTruncated: !!(guarded.info && guarded.info.truncated), filterFallback: filterFallback };
    } finally {
        extractState.activeSeg = null;
    }
}

/**
 * 把楼层区间切成段（V1：`cfg.summaryChunkSize`；**v3.23.0 起默认 3 个正文/段**，见 `core/chunk.js`）。
 * 保留为薄封装：V1 黄金/单测仍按 `(start, end, size)` 调用它；切片口径统一由内核纯函数实现。
 * @param {number} start 起始楼层
 * @param {number} end 结束楼层
 * @param {*} [chunkSize] 段长（非法/缺省 → `cfg.summaryChunkSize` → 3）
 */
export function buildSegments(start, end, chunkSize) {
    return chunkFloorRange(start, end, chunkSize, cfg.summaryChunkSize);
}

/** 当前生效的「每段正文数」（诊断 / 面板文案用；唯一事实源 = `core/chunk.js`） */
export function summaryChunkSize() {
    return normalizeChunkSize(cfg.summaryChunkSize, SUMMARY_CHUNK_DEFAULT);
}

/**
 * 批量分析（V1 `runAutoSummary` 的 V2 版）：分段 → 逐段 AI → 整段落库与记账。
 *   · `silent=false`（手动「⚡ 立即 AI 摘要」）：分析最近 `cfg.feedFloors`/`cfg.summaryFloors` 楼
 *   · `silent=true`（自动补全）：覆盖全部**未摘要** AI 楼，并跳过已处理段
 *   · **协作式中断**：`abortExtract()` 后，段与段之间停止（在途请求完成后不再继续）
 * @returns {Promise<{ok:boolean, made:number, added:number, failed:number, floors:string, segments:number, aborted:number, reason?:string}>}
 */
/**
 * **总览「⚡ 立即 AI 摘要」的全量分批分析**（v3.52.22，用户要求）：
 *   · 从**最早的未分析楼层**开始，**每批 10 条**（`o.batchSize`，默认 10；整批不足 10 条按剩余处理）；
 *   · 每批内部仍按统一分段口径（`summaryChunkSize` 个正文/段 + 字符预算）逐段请求；
 *   · 一批处理完**继续下一批**，直到未分析清单清空（或用户中断）；
 *   · **自动分析（楼层保存后自动触发）不走这里** —— 仍是一次 1 层（`autoExtractLatest` → `analyzeFloor`）。
 *   · 失败姿态：某段失败不中断整批；若一整批**没有任何进展**（清单条数不降）→ 停止并如实回报失败数，
 *     避免 AI 持续报错时无限循环重投。
 * @param {object} [opts] batchSize / chunkSize / dims / ai / trigger
 * @returns {Promise<{ok:boolean, reason?:string, floors:string, batches:number, segments:number, made:number, added:number, failed:number, aborted:number, chunks:Array}>}
 */
export async function runSummaryAllBatches(opts) {
    const o = opts || {};
    const batchN = Math.max(1, Math.min(200, Math.floor(Number(o.batchSize) || 10)));
    const out = { ok: false, reason: '', floors: '', batches: 0, segments: 0, made: 0, added: 0, failed: 0, aborted: 0, chunks: [] };
    if (extractState.busy) return Object.assign(out, { reason: 'busy' });
    extractState.busy = true;
    extractState.busySince = Date.now();
    abortRequested = false;
    extractState.segTotal = 0;
    extractState.segDone = 0;
    extractState.aborted = 0;
    try {
        const lastId = (() => { try { return Number(liveLastFloorId()); } catch (e) { return -1; } })();
        if (!Number.isFinite(lastId) || lastId < 0) return Object.assign(out, { reason: 'no-message' });
        // v3.52.22：手动「立即 AI 摘要」= **用户显式要求把未分析的都分析完** → 不套用自动分析的
        //   「跳过最近 2 楼（半成品）」窗口（自动分析仍由 `autoExtractLatest` 走 1 层/次）。
        let pending = listUnprocessedFloors({});
        if (!pending.length) return Object.assign(out, { ok: true, skipped: true, reason: 'nothing-pending', floors: '0-0' });
        const lenOf = (id) => { try { return String(floorAnalyzableText(id) || '').length; } catch (e) { return 0; } };
        const planSegs = (ids) => chunkFloorIdsByChars(ids, o.chunkSize, cfg.summaryChunkSize, cfg.summarySegMaxChars, lenOf);
        const segsTotal = (() => { let n = 0; for (let i = 0; i < pending.length; i += batchN) n += planSegs(pending.slice(i, i + batchN)).length; return n; })();
        extractState.segTotal = segsTotal;
        extractState.segChunkSize = summaryChunkSize();
        extractState.segRange = String(Math.min.apply(null, pending)) + '-' + String(Math.max.apply(null, pending));
        while (pending.length) {
            if (abortRequested) { extractState.aborted = 1; break; }
            const batch = pending.slice(0, batchN);
            out.batches += 1;
            let progressed = false;
            for (const c of planSegs(batch)) {
                if (abortRequested) { extractState.aborted = 1; break; }
                const r = await analyzeSegment(c.start, c.end, o);
                extractState.segDone += 1;
                out.chunks.push({ start: c.start, end: c.end, ok: !!(r && r.ok), added: Number(r && r.added) || 0 });
                if (r && r.ok) { out.made += 1; out.added += Number(r.added) || 0; progressed = true; }
                else { out.failed += 1; }
            }
            if (abortRequested) { extractState.aborted = 1; break; }
            const beforeN = pending.length;
            pending = listUnprocessedFloors({});
            // 整批没有任何进展（全失败）→ 停止，避免无限重投
            if (!progressed || pending.length >= beforeN) break;
        }
        const doneAll = pending.length === 0;
        out.ok = out.made > 0 || (doneAll && out.failed === 0);
        const first = out.chunks.length ? out.chunks[0].start : -1;
        const last = out.chunks.length ? out.chunks[out.chunks.length - 1].end : -1;
        out.floors = first < 0 ? '0-0' : (first + '-' + last);
        if (!out.ok && !out.reason) out.reason = out.failed ? 'ai-error' : 'no-progress';
        if (out.made > 0) {
            try { dbgLog('摘要', { action: '全量分批分析（⚡ 立即 AI 摘要）', batches: out.batches, segments: out.made, failed: out.failed, floors: out.floors, ranges: out.chunks.slice(0, 8).map((x) => x.start + '-' + x.end) }); } catch (e) { /* 忽略 */ }
        }
        return out;
    } catch (e) {
        return Object.assign(out, { ok: false, reason: 'error', error: String((e && e.message) || e) });
    } finally {
        extractState.busy = false;
        extractState.busySince = 0;
        extractState.segTotal = 0;
        extractState.segDone = 0;
        extractState.segRange = '';
    }
}

export async function runAutoSummary(opts) {
    const o = opts || {};
    if (extractState.busy) return { ok: false, reason: 'busy', made: 0, added: 0, failed: 0, floors: '', segments: 0, aborted: 0 };
    extractState.busy = true;
    extractState.busySince = Date.now();
    abortRequested = false;
    extractState.segTotal = 0;
    extractState.segDone = 0;
    extractState.aborted = 0;
    const t0 = Date.now();
    try {
        // v3.0.16 **根因修复**（用户报告「使用内置删除楼层后，无法衔接继续分析，新增正文无法分析」）：
        //   此前用内核快照 `getLastMessageId()` 算区间。删楼（官方 `deleteMessage()`，只发 `MESSAGE_DELETED`，
        //   我们不订阅）之后快照仍是旧值 → `effLast` 指向**已不存在的楼层** → 所有段都是 `missing`
        //   → 「没有可分析楼层」。改为取宿主**活值**（`ctx.getLastMessageId()` / `chat.length - 1`）。
        const lastId = (() => { try { return Number(liveLastFloorId()); } catch (e) { return -1; } })();
        if (!Number.isFinite(lastId) || lastId < 0) return { ok: false, reason: 'no-message', made: 0, added: 0, failed: 0, floors: '', segments: 0, aborted: 0 };
        // 跳过最近 2 楼（生成中的半成品楼；V1 `timelySummaryEffLast` 在及时分析下为 0）
        const skip = (cfg && cfg.timelyAnalysis === true) ? 0 : 2;
        const effLast = Math.max(0, lastId - skip);
        const feedN = Math.max(1, Number(cfg.feedFloors) || Number(cfg.summaryFloors) || 10);
        const silent = o.silent === true;
        let start = Math.max(0, effLast - feedN + 1);
        let pendingIds = listUnprocessedFloors({ endFloor: effLast });
        if (silent) {
            if (!pendingIds.length) return { ok: true, made: 0, added: 0, failed: 0, floors: '0-0', segments: 0, aborted: 0, skipped: true };
            start = Math.min.apply(null, pendingIds);
        }
        const segments = buildSegments(start, effLast, o.chunkSize);
        extractState.segTotal = segments.length;
        extractState.segRange = start + '-' + effLast;
        extractState.segChunkSize = summaryChunkSize();
        let made = 0, added = 0, failed = 0, aborted = 0;
        // v2.81.0：汇总各段的「分析后同步」（有 changed 的优先；都没有则取首个非空），供总览/调试观测
        let postCalibAgg = null;
        const mergePost = (pc) => {
            if (!pc || !pc.ok) return;
            if (pc.changed || !postCalibAgg) postCalibAgg = pc;
        };
        for (const seg of segments) {
            if (abortRequested) { aborted = segments.length - extractState.segDone; extractState.aborted = aborted; break; }
            // 静默模式：整段已完成 → 跳过（V1 同口径）
            if (silent) {
                const segIds = [];
                for (let i = seg.start; i <= seg.end; i++) if (pendingIds.indexOf(i) >= 0) segIds.push(i);
                if (!segIds.length) { extractState.segDone += 1; continue; }
            }
            const r = await analyzeSegment(seg.start, seg.end, o);
            try { mergePost(r && r.postCalib); } catch (e) { /* 忽略 */ }
            extractState.segDone += 1;
            if (r.ok && !r.empty) { made += 1; added += Number(r.added) || 0; }
            else if (!r.ok) failed += 1;
            extractState.lastAdded = added;
            if (typeof o.onProgress === 'function') { try { o.onProgress({ seg: Object.assign({}, seg), result: r, done: extractState.segDone, total: extractState.segTotal }); } catch (e) { /* 忽略 */ } }
        }
        const out = { ok: made > 0 || (failed === 0 && aborted === 0), made, added, failed, floors: start + '-' + effLast, segments: segments.length, aborted, ms: Date.now() - t0,
            // v3.23.0：如实回报本次生效的**每段正文数**（默认 3）——面板与调试桥据此说明切片口径
            chunkSize: summaryChunkSize(),
            postCalib: (postCalibAgg ? { changed: !!postCalibAgg.changed, skipped: String(postCalibAgg.skipped || ''), note: String(postCalibAgg.note || ''), clock: postCalibAgg.clock } : null) };
        extractState.lastBatch = out;
        // v2.59.0：批量汇总也记一条（总览显示「本次批量：N 段 / 新增 M 条」；正文沿用最后一段的 AI 回复）
        recordLastExtract({
            via: 'batch', trigger: String(o.trigger || (silent ? 'auto' : 'manual')), floors: out.floors,
            added: added, total: 0, chars: String(lastSegmentText || '').length, ms: out.ms,
            made: made, failed: failed, segments: segments.length, aborted: aborted,
            postCalib: (postCalibAgg ? { changed: !!postCalibAgg.changed, skipped: String(postCalibAgg.skipped || ''), note: String(postCalibAgg.note || ''), clock: postCalibAgg.clock } : null),
            keywords: (() => { try { return parallelLastKeywords(); } catch (e2) { return []; } })(), text: lastSegmentText,
        });
        if (made) extractState.ok += 1;
        if (failed) extractState.fail += 1;
        return out;
    } catch (e) {
        extractState.fail += 1;
        extractState.lastReason = String((e && e.message) || e);
        return { ok: false, reason: 'error', error: extractState.lastReason, made: 0, added: 0, failed: 0, floors: '', segments: 0, aborted: 0 };
    } finally {
        extractState.busy = false;
        extractState.busySince = 0;
        extractState.activeSeg = null;
        abortRequested = false;
        // V1 v1.206 15537（`runAutoSummary` 的 finally）：批量摘要收尾 → 情节总结检查点（4s 防抖，体量未达标内部跳过）
        try { scheduleAtomCompact(); } catch (e) { /* 忽略 */ }
    }
}

/** 清除「已处理楼层」台账（面板动作 `clearFloors`） */
export function clearFloors() { return clearProcessedFloors(); }

/** 自动提取：`GENERATION_ENDED` 后分析最后一楼（受 `cfg.autoExtract` 与忙碌状态保护） */
export async function autoExtractLatest(opts) {
    try {
        if (cfg && cfg.autoExtract === false) return { ok: false, reason: 'off' };
        if (extractState.busy) return { ok: false, reason: 'busy' };
        // v3.52.17（用户报告「不要高频次分析 / 反复提交」）：**最小间隔冷却** ——
        //   生成结束等事件可能连续多次触发（重 roll / 编辑 / 多事件），间隔内一律跳过；
        //   冷却只作用于**自动**路径；手动「⚡ 立即 AI 摘要」不受影响。
        const gap = Math.max(0, Number(cfg && cfg.autoExtractGapMs) || 0);
        if (gap > 0 && (Date.now() - lastAutoExtractAt) < gap) {
            try { dbgLog('摘要', { action: '自动提取冷却中，本次跳过', gapMs: gap, sinceMs: Date.now() - lastAutoExtractAt }); } catch (e) { /* 忽略 */ }
            return { ok: false, reason: 'cooldown' };
        }
        lastAutoExtractAt = Date.now();
        // 取**最后一个**未分析楼层（V1 自动摘要是「按未分析清单推进」，这里先取全集尾项，避免 limit 先截断取到最旧一楼）
        const ids = listUnprocessedFloors({});
        const id = ids.length ? ids[ids.length - 1] : -1;
        if (id < 0) return { ok: false, reason: 'nothing-pending' };
        if (isFloorProcessed(id)) return { ok: false, reason: 'already' };
        return await analyzeFloors(Object.assign({ ids: [id] }, opts || {}));
    } catch (e) {
        return { ok: false, reason: 'error' };
    }
}

/** 提取状态摘要（诊断面板/命令共用） */
export function extractSummary() {
    const s = extractStats();
    const st = processedStats();
    // v2.64.0：待分析清单改为「扫描结果」——额外给出**跳过明细**（用户楼/隐藏楼/无正文/已处理/已有记忆数据），
    //   便于核对「为什么这楼没被列出来」（`pendingCovered` = 已有记忆数据的楼层数）
    let scan = null;
    try { scan = scanPendingFloors({}); } catch (e) { scan = null; }
    return Object.assign({}, s, {
        processed: st,
        // v2.68.0：本次会请求的**提示词维度键**（V1 摘要键；`currentStates` 会投影成 `states`）——
        //   「某大类总是没数据」时先看这里：维度不在表里 = 提示词根本没带该维度的抽取说明
        promptDims: (() => { try { return summaryDimsForPrompt(); } catch (e) { return []; } })(),
        pending: scan ? scan.floors.length : listUnprocessedFloors({}).length,
        pendingCovered: scan ? scan.covered : 0,
        pendingSkipped: scan ? scan.skipped : null,
        pendingEnd: scan ? scan.endFloor : -1,
        floorHash: (n) => hashFloorText(n),
    });
}
