// ============================================================
// core/prompt-budget.js —— **分析请求的「输入字符上限」闸**（v3.52.23）
//
// 用户报告（原话）：「近期更新造成token暴增，实测发现每次发送24万token用来分析一层剧情。
//   请核对限制器是不是失效了；其次token发送上限限制呢？」
//
// 事实：`summarySegMaxChars` / `SUMMARY_SEG_HARD_MAX` 只管**本轮正文**（段内楼层文本）；
//   整份提示词还有【世界书参考】【已有条目索引】【当前货币账本】等可选段 + 全部维度模板 ——
//   没有任何一处对「最终 systemPrompt + prompt 总量」设上限（`apiMaxTokens` 只限**输出**）。
//
// 本模块补一道**总字符闸**（`cfg.aiPromptMaxChars`，默认 60000 ≈ 15k token；0 = 不限）：
//   超限时按**重要性顺序**裁剪（先丢可选参考段，再缩短本轮正文；最后才动系统提示词），
//   并如实回报「裁了什么、前后多少字符」，绝不静默。
//   · 未超限 → **逐字节原样返回**（零行为变化）；
//   · 裁剪顺序：世界书参考 → 已有条目索引 → 当前货币账本 → 本轮正文（从头部截）→ 系统提示词（从尾部截）。
// ============================================================

/** 可选段标记（顺序 = 可裁剪优先级：越前越先丢） */
const OPTIONAL_MARKS = ['【世界书参考】', '【已有条目索引', '【当前货币账本'];
/** 本轮正文标记（最后才缩短；保留**末尾**内容 = 最近楼层优先） */
const FLOORS_MARK = '【本轮对话】';

/**
 * 把「最终提示词」压到 `cap` 字符以内（纯函数；不改入参）。
 * @param {Array<{role:string, content:string}>} messages 提示词消息（system / user …）
 * @param {*} cap 字符上限（非法/≤0 → 不限制，原样返回）
 * @returns {{messages:Array, charsBefore:number, charsAfter:number, cap:number, dropped:string[], truncated:boolean}}
 */
export function fitPromptBudget(messages, cap) {
    const list = Array.isArray(messages) ? messages.map((m) => ({ role: String((m && m.role) || 'user'), content: String((m && m.content) == null ? '' : m.content) })) : [];
    const size = (arr) => arr.reduce((n, m) => n + m.content.length, 0);
    const out = { messages: list, charsBefore: size(list), charsAfter: size(list), cap: 0, dropped: [], truncated: false };
    const limit = Math.max(0, Math.floor(Number(cap) || 0));
    out.cap = limit;
    if (!limit || !list.length || out.charsBefore <= limit) return out;
    const budget = Number(cap);
    const ui = list.map((m, i) => (m.role === 'user' ? i : -1)).filter((i) => i >= 0);
    const idx = ui.length ? ui[ui.length - 1] : (list.length - 1);
    let content = list[idx].content;
    const rebuild = () => {
        let total = 0;
        for (let i = 0; i < list.length; i++) total += (i === idx ? content.length : list[i].content.length);
        return total;
    };
    // ① 按顺序丢弃可选段（各占一段；以 `\n\n` 分隔）
    for (const mark of OPTIONAL_MARKS) {
        if (rebuild() <= limit) break;
        const parts = content.split('\n\n');
        const keep = parts.filter((p) => p.indexOf(mark) !== 0);
        if (keep.length !== parts.length) { content = keep.join('\n\n'); out.dropped.push(mark); }
    }
    // ② 缩短【本轮对话】正文（保留末尾 = 最近楼层优先）
    if (rebuild() > limit) {
        const at = content.indexOf(FLOORS_MARK);
        if (at >= 0) {
            const head = content.slice(0, at + FLOORS_MARK.length);
            const body = content.slice(at + FLOORS_MARK.length);
            const rest = rebuild() - body.length;       // 其他部分已占字符
            const allow = Math.max(0, limit - rest);
            if (body.length > allow) {
                content = head + '\n' + body.slice(-allow) + '\n（正文超长，已按提示词预算截断前段）';
                out.truncated = true;
                out.dropped.push('本轮正文（保留末尾）');
            }
        }
    }
    // ③ 仍超限（系统提示词本身过大）→ 截系统提示词尾部（保留头部规范）
    if (rebuild() > limit) {
        for (let i = 0; i < list.length; i++) {
            if (i === idx) continue;
            const over = rebuild() - limit;
            if (over <= 0) break;
            const c0 = list[i].content;
            if (c0.length <= over) { list[i].content = ''; continue; }
            list[i].content = c0.slice(0, Math.max(0, c0.length - over - 20)) + '\n（系统提示词超长，已按预算截断尾部）';
            out.truncated = true;
            out.dropped.push('系统提示词（截尾部）');
        }
    }
    if (idx >= 0) list[idx].content = content;
    out.messages = list;
    out.charsAfter = rebuild();
    out.truncated = out.truncated || out.dropped.length > 0;
    return out;
}
