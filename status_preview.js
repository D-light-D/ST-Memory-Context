// ========================================================================
// 📊 状态与预估模块 - Status & Context Preview for ST-Memory-Context
// 双阶段展示：
//   1. 最新已发送（实测）：真实请求 Token、构成拆分、上轮已点亮世界书条目
//   2. 本次发送（预测）：零卡顿按需预估 Token、已启用世界书列表、蓝/绿灯条目预扫
// 移动端防卡原则：折叠态 0 后台扫描、不跑重分词器、书库缓存 + 防抖 + 15ms 时间预算
// ========================================================================
(function () {
    'use strict';
    /* global $, window, document, SillyTavern, fetch, performance */

    if (typeof window.Gaigai === 'undefined') {
        console.error('❌ [StatusPreview] 错误：window.Gaigai 未定义！请确保 index.js 先加载。');
        return;
    }

    const BOOK_CACHE_TTL_MS = 60 * 1000;
    const MAX_RECURSION_PASSES = 2;
    const SCAN_TIME_BUDGET_MS = 15;
    const MAX_SCAN_DEPTH = 20;

    // 内存缓存：按世界书名保存已加载并预编译的条目
    const bookCache = new Map(); // bookName -> { ts, entries: CompiledEntry[] }
    let lastActivatedEntries = []; // 上轮 WORLD_INFO_ACTIVATED 实测条目
    let lastSentSnapshot = null;   // 上轮已发送实测统计缓存
    let lastPrediction = null;     // 最近一次预测结果缓存
    let clearedRequestRef = null;  // 切换会话时记录旧请求引用，防止误读未清空的旧探针
    let eventsBound = false;
    let exactTokenJobId = 0;

    // ==================== 轻量工具函数 ====================

    function getCtx() {
        try {
            if (window.Gaigai.m && typeof window.Gaigai.m.ctx === 'function') {
                return window.Gaigai.m.ctx();
            }
            if (typeof SillyTavern !== 'undefined' && typeof SillyTavern.getContext === 'function') {
                return SillyTavern.getContext();
            }
        } catch (e) { }
        return null;
    }

    function nowMs() {
        if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
            return performance.now();
        }
        return Date.now();
    }

    /**
     * 极轻量中英混排 Token 估算（5万字 < 0.5ms，不阻塞手机主线程）
     * CJK 字符按 ~0.72 TK，其他字符（英文/标点/数字）按 ~0.28 TK
     */
    function estimateTokens(text) {
        const str = String(text || '');
        if (!str) return 0;
        let cjk = 0;
        for (let i = 0; i < str.length; i++) {
            const code = str.charCodeAt(i);
            if (
                (code >= 0x4e00 && code <= 0x9fff) ||
                (code >= 0x3400 && code <= 0x4dbf) ||
                (code >= 0x3000 && code <= 0x303f) ||
                (code >= 0xff00 && code <= 0xffef)
            ) {
                cjk++;
            }
        }
        const other = str.length - cjk;
        return Math.max(1, Math.ceil(cjk * 0.72 + other * 0.28));
    }

    function formatTokenCount(n) {
        const val = Number(n) || 0;
        if (val >= 10000) return `${(val / 1000).toFixed(1)}k`;
        if (val >= 1000) return `${(val / 1000).toFixed(2)}k`;
        return String(Math.round(val));
    }

    function formatCharCount(n) {
        const val = Number(n) || 0;
        if (val >= 10000) return `${(val / 10000).toFixed(1)}万字`;
        return `${Math.round(val)}字`;
    }

    function formatDeltaTokens(delta) {
        if (delta === null || delta === undefined || !Number.isFinite(delta)) return '';
        if (delta === 0) return '±0';
        const sign = delta > 0 ? '+' : '-';
        const abs = Math.abs(delta);
        return `${sign}${formatTokenCount(abs)}`;
    }

    function getMaxContext() {
        const ctx = getCtx();
        const candidates = [
            ctx && ctx.maxContext,
            window.max_context,
            window.oai_settings && window.oai_settings.openai_max_context,
            ctx && ctx.chatCompletionSettings && ctx.chatCompletionSettings.openai_max_context
        ];
        for (const v of candidates) {
            const num = Number(v);
            if (Number.isFinite(num) && num > 0) return Math.floor(num);
        }
        return 0;
    }

    function extractMessageText(msg) {
        if (!msg || typeof msg !== 'object') return '';
        if (typeof msg.content === 'string') return msg.content;
        if (typeof msg.mes === 'string') return msg.mes;
        if (Array.isArray(msg.content)) {
            return msg.content.map(p => (p && typeof p.text === 'string' ? p.text : '')).join('\n');
        }
        if (Array.isArray(msg.parts)) {
            return msg.parts.map(p => (p && typeof p.text === 'string' ? p.text : '')).join('\n');
        }
        return '';
    }

    function getScanDepth() {
        const candidates = [
            window.world_info_depth,
            window.world_info && window.world_info.scan_depth,
            getCtx() && getCtx().worldInfoDepth
        ];
        for (const v of candidates) {
            const n = Number(v);
            if (Number.isFinite(n) && n >= 0) {
                return Math.min(MAX_SCAN_DEPTH, Math.floor(n));
            }
        }
        return 4;
    }

    // ==================== 阶段 1：最新已发送（实测） ====================

    function normalizeActivatedEntry(entry) {
        if (!entry || typeof entry !== 'object') return null;
        const content = String(entry.content || '');
        const keys = Array.isArray(entry.key) ? entry.key.filter(Boolean) : [];
        const title = String(entry.comment || '').trim() || keys.slice(0, 2).join(', ') || `条目 #${entry.uid ?? '?'}`;
        return {
            uid: entry.uid,
            world: String(entry.world || '世界书'),
            title,
            constant: Boolean(entry.constant),
            chars: content.length,
            tokens: estimateTokens(content),
            source: entry.constant ? '常驻' : '关键词触发'
        };
    }

    function recordWorldInfoActivated(entries) {
        if (!Array.isArray(entries)) {
            lastActivatedEntries = [];
            return;
        }
        lastActivatedEntries = entries
            .map(normalizeActivatedEntry)
            .filter(Boolean);
        // 若已有最近一次请求快照，刷新其中的世界书统计
        if (lastSentSnapshot && lastSentSnapshot.hasData) {
            attachActivatedToSnapshot(lastSentSnapshot);
        }
    }

    function attachActivatedToSnapshot(snap) {
        const list = lastActivatedEntries.slice();
        const blueCount = list.filter(e => e.constant).length;
        const greenCount = list.length - blueCount;
        const worldTokens = list.reduce((sum, e) => sum + e.tokens, 0);
        snap.activatedEntries = list;
        snap.blueCount = blueCount;
        snap.greenCount = greenCount;
        snap.activatedWorldTokens = worldTokens;
    }

    function computeLastSentSnapshot(requestData) {
        const data = requestData === undefined ? window.Gaigai.lastRequestData : requestData;
        if (!data || data === clearedRequestRef || !Array.isArray(data.chat) || data.chat.length === 0) {
            return {
                hasData: false,
                timestamp: 0,
                totalTokens: 0,
                exactTokens: false,
                totalChars: 0,
                maxContext: getMaxContext(),
                usagePct: null,
                messageCount: 0,
                breakdown: { systemAndWorld: 0, memory: 0, director: 0, vector: 0, history: 0 },
                activatedEntries: lastActivatedEntries.slice(),
                blueCount: lastActivatedEntries.filter(e => e.constant).length,
                greenCount: lastActivatedEntries.filter(e => !e.constant).length,
                activatedWorldTokens: lastActivatedEntries.reduce((s, e) => s + e.tokens, 0)
            };
        }

        const breakdown = { systemAndWorld: 0, memory: 0, director: 0, vector: 0, history: 0 };
        let totalTokens = 0;
        let totalChars = 0;
        const joinedParts = [];

        for (const msg of data.chat) {
            if (!msg) continue;
            const text = extractMessageText(msg);
            if (!text) continue;
            const tk = estimateTokens(text);
            totalChars += text.length;
            totalTokens += tk;
            joinedParts.push(text);

            if (msg.isGaigaiDirector) {
                breakdown.director += tk;
            } else if (msg.isGaigaiVector) {
                breakdown.vector += tk;
            } else if (msg.isGaigaiData || msg.isGaigaiPrompt) {
                breakdown.memory += tk;
            } else if (msg.role === 'system') {
                breakdown.systemAndWorld += tk;
            } else {
                breakdown.history += tk;
            }
        }

        const maxContext = getMaxContext();
        const snap = {
            hasData: true,
            timestamp: data.timestamp || Date.now(),
            totalTokens,
            exactTokens: false,
            totalChars,
            maxContext,
            usagePct: maxContext > 0 ? Math.round((totalTokens / maxContext) * 1000) / 10 : null,
            messageCount: data.chat.length,
            breakdown,
            activatedEntries: [],
            blueCount: 0,
            greenCount: 0,
            activatedWorldTokens: 0
        };
        attachActivatedToSnapshot(snap);
        lastSentSnapshot = snap;

        // 仅在刚发完消息时异步尝试一次酒馆原生精确分词校准（不影响打字与滑动）
        const ctx = getCtx();
        if (ctx && typeof ctx.getTokenCountAsync === 'function') {
            const jobId = ++exactTokenJobId;
            const combined = joinedParts.join('\n');
            Promise.resolve()
                .then(() => ctx.getTokenCountAsync(combined))
                .then((exact) => {
                    if (jobId !== exactTokenJobId || !lastSentSnapshot || lastSentSnapshot.timestamp !== snap.timestamp) return;
                    const num = Number(exact);
                    if (Number.isFinite(num) && num > 0) {
                        lastSentSnapshot.totalTokens = Math.round(num);
                        lastSentSnapshot.exactTokens = true;
                        lastSentSnapshot.usagePct = lastSentSnapshot.maxContext > 0
                            ? Math.round((lastSentSnapshot.totalTokens / lastSentSnapshot.maxContext) * 1000) / 10
                            : null;
                        notifyUIUpdated();
                    }
                })
                .catch(() => { });
        }

        return snap;
    }

    function getLastSentSnapshot() {
        const data = window.Gaigai.lastRequestData;
        if (!data || data === clearedRequestRef || !Array.isArray(data.chat) || data.chat.length === 0) {
            return computeLastSentSnapshot(null);
        }
        if (lastSentSnapshot && lastSentSnapshot.hasData && lastSentSnapshot.timestamp === data.timestamp) {
            attachActivatedToSnapshot(lastSentSnapshot);
            return lastSentSnapshot;
        }
        return computeLastSentSnapshot(data);
    }

    // ==================== 阶段 2：已启用世界书发现 & 缓存预扫 ====================

    function getActiveWorldbooks() {
        const ctx = getCtx();
        const bookMap = new Map(); // name -> { name, sources: Set<string> }

        const addBook = (name, source) => {
            const trimmed = String(name || '').trim();
            if (!trimmed) return;
            if (!bookMap.has(trimmed)) {
                bookMap.set(trimmed, { name: trimmed, sources: new Set() });
            }
            bookMap.get(trimmed).sources.add(source);
        };

        // 1. 全局启用的世界书
        const globalSources = [];
        if (Array.isArray(window.selected_world_info)) {
            globalSources.push(...window.selected_world_info);
        } else if (ctx && Array.isArray(ctx.selected_world_info)) {
            globalSources.push(...ctx.selected_world_info);
        } else if (typeof $ !== 'undefined') {
            try {
                const domVal = $('#world_info').val();
                if (Array.isArray(domVal)) globalSources.push(...domVal);
            } catch (e) { }
        }
        globalSources.forEach(name => addBook(name, '全局'));

        // 2. 角色卡主世界书 & 角色附加世界书 (charLore)
        const charObj = ctx && Array.isArray(ctx.characters) ? ctx.characters[ctx.characterId] : null;
        if (charObj) {
            const primaryWorld = charObj.data && charObj.data.extensions && charObj.data.extensions.world;
            if (primaryWorld) addBook(primaryWorld, '角色');

            const charLore = (window.world_info && Array.isArray(window.world_info.charLore))
                ? window.world_info.charLore
                : (ctx && ctx.worldInfo && Array.isArray(ctx.worldInfo.charLore) ? ctx.worldInfo.charLore : []);

            const charAvatar = String(charObj.avatar || '').replace(/\.[^.]+$/, '');
            const charName = String(charObj.name || '');
            for (const item of charLore) {
                if (!item || !Array.isArray(item.extraBooks)) continue;
                const itemName = String(item.name || '').replace(/\.[^.]+$/, '');
                if (itemName && (itemName === charAvatar || itemName === charName || item.name === charObj.avatar)) {
                    item.extraBooks.forEach(b => addBook(b, '角色附加'));
                }
            }
        }

        // 3. 当前聊天绑定的世界书（含本插件自动同步的 Memory_Context_xxx）
        const chatWorld = ctx && ctx.chatMetadata && ctx.chatMetadata.world_info;
        if (chatWorld) addBook(chatWorld, '当前聊天');

        // 4. Persona 绑定的世界书（如开启）
        try {
            const personaAvatar = ctx && ctx.user_avatar;
            const personaLore = personaAvatar && ctx.powerUserSettings && ctx.powerUserSettings.persona_descriptions
                && ctx.powerUserSettings.persona_descriptions[personaAvatar]
                && ctx.powerUserSettings.persona_descriptions[personaAvatar].lorebook;
            if (personaLore) addBook(personaLore, '人设');
        } catch (e) { }

        return Array.from(bookMap.values()).map(item => ({
            name: item.name,
            sources: Array.from(item.sources)
        }));
    }

    function compileKeyMatcher(rawKey, caseSensitive, matchWholeWords) {
        const key = String(rawKey || '').trim();
        if (!key) return null;

        // 支持 /pattern/flags 正则写法
        const regexMatch = key.match(/^\/(.+)\/([gimsuy]*)$/);
        if (regexMatch) {
            try {
                const flags = regexMatch[2].replace(/g/g, '');
                const re = new RegExp(regexMatch[1], flags);
                return { raw: key, test: (haystack) => re.test(haystack) };
            } catch (e) {
                return null;
            }
        }

        if (matchWholeWords) {
            const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const isAsciiWord = /^[A-Za-z0-9_]+$/.test(key);
            if (isAsciiWord) {
                const re = new RegExp(`\\b${escaped}\\b`, caseSensitive ? '' : 'i');
                return { raw: key, test: (haystack) => re.test(haystack) };
            }
        }

        if (caseSensitive) {
            return { raw: key, test: (haystack) => haystack.includes(key) };
        }
        const lower = key.toLowerCase();
        return { raw: key, test: (haystack, lowerHaystack) => lowerHaystack.includes(lower) };
    }

    function compileBookEntries(bookName, rawEntriesObj) {
        if (!rawEntriesObj || typeof rawEntriesObj !== 'object') return [];
        const entries = Array.isArray(rawEntriesObj) ? rawEntriesObj : Object.values(rawEntriesObj);
        const compiled = [];

        for (const e of entries) {
            if (!e || typeof e !== 'object') continue;
            if (e.disable === true || e.enabled === false) continue;

            const content = String(e.content || '');
            if (!content.trim()) continue;

            const keysRaw = Array.isArray(e.key)
                ? e.key
                : (typeof e.key === 'string' ? e.key.split(',') : []);
            const secRaw = Array.isArray(e.keysecondary)
                ? e.keysecondary
                : (typeof e.keysecondary === 'string' ? e.keysecondary.split(',') : []);

            const caseSensitive = Boolean(e.caseSensitive);
            const matchWholeWords = Boolean(e.matchWholeWords);

            const primaryMatchers = keysRaw
                .map(k => compileKeyMatcher(k, caseSensitive, matchWholeWords))
                .filter(Boolean);
            const secondaryMatchers = secRaw
                .map(k => compileKeyMatcher(k, caseSensitive, matchWholeWords))
                .filter(Boolean);

            const title = String(e.comment || '').trim()
                || keysRaw.map(k => String(k || '').trim()).filter(Boolean).slice(0, 2).join(', ')
                || `条目 #${e.uid ?? compiled.length}`;

            const probability = (e.useProbability && Number.isFinite(Number(e.probability)))
                ? Math.max(0, Math.min(100, Number(e.probability)))
                : 100;

            compiled.push({
                uid: e.uid ?? compiled.length,
                world: bookName,
                title,
                content,
                chars: content.length,
                tokens: estimateTokens(content),
                constant: Boolean(e.constant),
                selective: Boolean(e.selective),
                selectiveLogic: Number.isFinite(Number(e.selectiveLogic)) ? Number(e.selectiveLogic) : 0,
                probability,
                excludeRecursion: Boolean(e.excludeRecursion),
                preventRecursion: Boolean(e.preventRecursion),
                primaryMatchers,
                secondaryMatchers
            });
        }
        return compiled;
    }

    async function loadBookEntries(bookName, forceRefresh = false) {
        const now = Date.now();
        const cached = bookCache.get(bookName);
        if (!forceRefresh && cached && (now - cached.ts) < BOOK_CACHE_TTL_MS) {
            return cached.entries;
        }

        let rawData = null;

        // 1. 优先读内存中的 window.world_info（零网络开销）
        try {
            if (window.world_info && window.world_info[bookName] && window.world_info[bookName].entries) {
                rawData = window.world_info[bookName];
            }
        } catch (e) { }

        // 2. 尝试调用 SillyTavern 上下文 loadWorldInfo
        if (!rawData) {
            const ctx = getCtx();
            if (ctx && typeof ctx.loadWorldInfo === 'function') {
                try {
                    rawData = await ctx.loadWorldInfo(bookName);
                } catch (e) { }
            }
        }

        // 3. 兜底通过 SillyTavern API 获取（带 CSRF Token）
        if (!rawData && typeof fetch === 'function') {
            try {
                const csrf = typeof window.Gaigai.getCsrfToken === 'function' ? await window.Gaigai.getCsrfToken() : '';
                const headers = { 'Content-Type': 'application/json' };
                if (csrf) headers['X-CSRF-Token'] = csrf;
                const res = await fetch('/api/worldinfo/get', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ name: bookName }),
                    credentials: 'include'
                });
                if (res && res.ok) {
                    rawData = await res.json();
                }
            } catch (e) { }
        }

        const compiled = rawData && rawData.entries ? compileBookEntries(bookName, rawData.entries) : [];
        bookCache.set(bookName, { ts: now, entries: compiled });
        return compiled;
    }

    function matchSecondaryKeys(entry, haystack, lowerHaystack) {
        if (!entry.selective || entry.secondaryMatchers.length === 0) return true;
        const logic = entry.selectiveLogic;
        // 0 = AND_ANY, 1 = NOT_ALL, 2 = NOT_ANY, 3 = AND_ALL
        if (logic === 3) {
            return entry.secondaryMatchers.every(m => m.test(haystack, lowerHaystack));
        }
        if (logic === 2) {
            return !entry.secondaryMatchers.some(m => m.test(haystack, lowerHaystack));
        }
        if (logic === 1) {
            return !entry.secondaryMatchers.every(m => m.test(haystack, lowerHaystack));
        }
        return entry.secondaryMatchers.some(m => m.test(haystack, lowerHaystack));
    }

    function findPrimaryMatch(entry, sources) {
        for (const src of sources) {
            if (!src.text) continue;
            for (const m of entry.primaryMatchers) {
                if (m.test(src.text, src.lower)) {
                    return { source: src.label, key: m.raw };
                }
            }
        }
        return null;
    }

    /**
     * 移动端安全预扫描：支持蓝灯 + 绿灯关键词 + 最多2轮递归 + 15ms 时间预算
     */
    function scanWorldInfoEntries(allEntries, buffers) {
        const start = nowMs();
        const activated = [];
        const activatedKeys = new Set(); // `${world}::${uid}`
        const remaining = [];
        let truncatedByBudget = false;

        const taggedSources = [
            { label: '导演便签', text: buffers.director || '', lower: (buffers.director || '').toLowerCase() },
            { label: '输入框', text: buffers.draft || '', lower: (buffers.draft || '').toLowerCase() },
            { label: '最近对话', text: buffers.recent || '', lower: (buffers.recent || '').toLowerCase() }
        ];
        const combinedText = taggedSources.map(s => s.text).filter(Boolean).join('\n');
        const combinedLower = combinedText.toLowerCase();

        // Pass 1：蓝灯 + 绿灯直接命中
        for (const entry of allEntries) {
            const idKey = `${entry.world}::${entry.uid}`;
            if (activatedKeys.has(idKey)) continue;

            if (entry.constant) {
                activatedKeys.add(idKey);
                activated.push({
                    uid: entry.uid,
                    world: entry.world,
                    title: entry.title,
                    constant: true,
                    tokens: entry.tokens,
                    chars: entry.chars,
                    source: '常驻',
                    matchedKey: '',
                    probability: entry.probability,
                    preventRecursion: entry.preventRecursion,
                    content: entry.content
                });
                continue;
            }

            if (entry.primaryMatchers.length === 0) continue;

            const hit = findPrimaryMatch(entry, taggedSources);
            if (hit && matchSecondaryKeys(entry, combinedText, combinedLower)) {
                activatedKeys.add(idKey);
                activated.push({
                    uid: entry.uid,
                    world: entry.world,
                    title: entry.title,
                    constant: false,
                    tokens: entry.tokens,
                    chars: entry.chars,
                    source: hit.source,
                    matchedKey: hit.key,
                    probability: entry.probability,
                    preventRecursion: entry.preventRecursion,
                    content: entry.content
                });
            } else if (!entry.excludeRecursion) {
                remaining.push(entry);
            }

            if ((nowMs() - start) > SCAN_TIME_BUDGET_MS) {
                truncatedByBudget = true;
                break;
            }
        }

        // Pass 2：轻量递归扫描（最多 2 轮，受 15ms 时间预算硬保护）
        let recursionSources = activated.filter(e => !e.preventRecursion).map(e => e.content);
        let pool = remaining;

        for (let pass = 0; pass < MAX_RECURSION_PASSES && !truncatedByBudget; pass++) {
            if (recursionSources.length === 0 || pool.length === 0) break;
            const recText = recursionSources.join('\n');
            const recLower = recText.toLowerCase();
            const fullText = combinedText ? `${combinedText}\n${recText}` : recText;
            const fullLower = fullText.toLowerCase();
            const nextRecursionSources = [];
            const nextPool = [];

            for (const entry of pool) {
                if ((nowMs() - start) > SCAN_TIME_BUDGET_MS) {
                    truncatedByBudget = true;
                    break;
                }
                const hit = findPrimaryMatch(entry, [{ label: '递归触发', text: recText, lower: recLower }]);
                if (hit && matchSecondaryKeys(entry, fullText, fullLower)) {
                    const idKey = `${entry.world}::${entry.uid}`;
                    if (!activatedKeys.has(idKey)) {
                        activatedKeys.add(idKey);
                        activated.push({
                            uid: entry.uid,
                            world: entry.world,
                            title: entry.title,
                            constant: false,
                            tokens: entry.tokens,
                            chars: entry.chars,
                            source: '递归触发',
                            matchedKey: hit.key,
                            probability: entry.probability,
                            preventRecursion: entry.preventRecursion,
                            content: entry.content
                        });
                        if (!entry.preventRecursion) {
                            nextRecursionSources.push(entry.content);
                        }
                    }
                } else {
                    nextPool.push(entry);
                }
            }

            recursionSources = nextRecursionSources;
            pool = nextPool;
        }

        return {
            entries: activated.map(({ content, preventRecursion, ...rest }) => rest),
            truncatedByBudget
        };
    }

    function getProjectedVisibleMessages(chat) {
        if (!Array.isArray(chat) || chat.length === 0) return [];
        const cfg = window.Gaigai.config_obj || {};
        const keepCount = (cfg.masterSwitch !== false && cfg.contextLimit)
            ? Math.max(1, parseInt(cfg.contextLimitCount, 10) || 30)
            : chat.length;

        const startIdx = Math.max(0, chat.length - keepCount);
        const visible = [];
        for (let i = 0; i < chat.length; i++) {
            const msg = chat[i];
            if (!msg) continue;
            // 超出保留窗口的旧楼层按隐藏计算；保留窗口内跳过非插件手动隐藏的 is_system
            if (i < startIdx) continue;
            if (msg.is_system && !(msg.extra && msg.extra.gaigai_auto_hidden)) continue;
            visible.push(msg);
        }
        return visible;
    }

    function estimateMemoryInjectionTokens() {
        const cfg = window.Gaigai.config_obj || {};
        const m = window.Gaigai.m;
        if (!m || cfg.masterSwitch === false) return { tokens: 0, chars: 0 };

        let text = '';
        const suppressSummary = Boolean(cfg.syncWorldInfo || cfg.autoVectorizeSummary);
        if (!suppressSummary && m.sm && typeof m.sm.has === 'function' && m.sm.has()) {
            text += String(m.sm.load() || '') + '\n';
        }
        if (cfg.tableInj && typeof m.getTableText === 'function') {
            text += String(m.getTableText() || '') + '\n';
        }
        if (cfg.enabled && !cfg.autoBackfill && window.Gaigai.PromptManager && typeof window.Gaigai.PromptManager.get === 'function') {
            const p = window.Gaigai.PromptManager.get('tablePrompt');
            if (p) text += String(p) + '\n';
        }
        return { tokens: estimateTokens(text), chars: text.length };
    }

    function estimateColdBaseSystemTokens(ctx) {
        const charObj = ctx && Array.isArray(ctx.characters) ? ctx.characters[ctx.characterId] : null;
        if (!charObj) return { tokens: 0, chars: 0 };
        const d = charObj.data || {};
        const parts = [
            charObj.description || d.description || '',
            charObj.personality || d.personality || '',
            charObj.scenario || d.scenario || '',
            d.system_prompt || '',
            d.post_history_instructions || ''
        ].filter(Boolean);
        const joined = parts.join('\n');
        return { tokens: estimateTokens(joined), chars: joined.length };
    }

    function getDraftUserText() {
        if (typeof $ === 'undefined') return '';
        try {
            return String($('#send_textarea').val() || '');
        } catch (e) {
            return '';
        }
    }

    /**
     * 核心预测函数（按需调用，不常驻后台）
     */
    async function computePrediction(options = {}) {
        const forceRefreshBooks = Boolean(options.forceRefreshBooks);
        const ctx = getCtx();
        const chat = ctx && Array.isArray(ctx.chat) ? ctx.chat : [];
        const lastSent = getLastSentSnapshot();

        // 1. 获取启用世界书并加载缓存条目
        const activeBooks = getActiveWorldbooks();
        const allEntries = [];
        for (const book of activeBooks) {
            const entries = await loadBookEntries(book.name, forceRefreshBooks);
            if (entries.length) allEntries.push(...entries);
        }

        // 2. 计算可见对话楼层 & 扫描窗口
        const visibleMsgs = getProjectedVisibleMessages(chat);
        const visibleHistoryTexts = visibleMsgs.map(extractMessageText).filter(Boolean);
        const historyJoined = visibleHistoryTexts.join('\n');
        const historyTokens = estimateTokens(historyJoined);
        const historyChars = historyJoined.length;

        const scanDepth = getScanDepth();
        const recentForScan = scanDepth > 0
            ? visibleHistoryTexts.slice(-scanDepth).join('\n')
            : '';

        // 3. 读取输入框草稿 & 导演便签草稿
        const draftUserText = options.draftUserText !== undefined
            ? String(options.draftUserText || '')
            : getDraftUserText();
        const directorApi = window.Gaigai.Director;
        const directorActive = Boolean(directorApi && typeof directorApi.isActive === 'function' && directorApi.isActive());
        const directorRaw = directorActive ? String(directorApi.getState().content || '') : '';
        const directorFormatted = directorActive && typeof directorApi.formatPromptText === 'function'
            ? directorApi.formatPromptText(directorRaw)
            : '';

        const draftUserTokens = estimateTokens(draftUserText);
        const draftDirectorTokens = estimateTokens(directorFormatted);

        // 4. 预扫描世界书蓝灯 + 绿灯条目
        const scanResult = scanWorldInfoEntries(allEntries, {
            director: directorFormatted || directorRaw,
            draft: draftUserText,
            recent: recentForScan
        });
        const predictedEntries = scanResult.entries;
        const blueCount = predictedEntries.filter(e => e.constant).length;
        const greenCount = predictedEntries.length - blueCount;
        const predictedWorldTokens = predictedEntries.reduce((sum, e) => sum + e.tokens, 0);
        const predictedWorldChars = predictedEntries.reduce((sum, e) => sum + e.chars, 0);

        // 5. 计算记忆表格/总结 Token
        const memoryStat = estimateMemoryInjectionTokens();

        // 6. 基础系统/预设基线：有实测时用实测反推静态基线（极准），首轮未发过则按角色卡估算
        let baseSystemTokens = 0;
        let baseSystemChars = 0;
        let hasCalibratedBaseline = false;
        if (lastSent && lastSent.hasData) {
            baseSystemTokens = Math.max(0, lastSent.breakdown.systemAndWorld - lastSent.activatedWorldTokens);
            hasCalibratedBaseline = true;
        } else {
            const cold = estimateColdBaseSystemTokens(ctx);
            baseSystemTokens = cold.tokens;
            baseSystemChars = cold.chars;
        }

        const totalTokens = baseSystemTokens
            + predictedWorldTokens
            + memoryStat.tokens
            + historyTokens
            + draftUserTokens
            + draftDirectorTokens;

        const totalChars = baseSystemChars
            + predictedWorldChars
            + memoryStat.chars
            + historyChars
            + draftUserText.length
            + directorFormatted.length;

        const maxContext = getMaxContext();
        const deltaTokens = (lastSent && lastSent.hasData) ? (totalTokens - lastSent.totalTokens) : null;

        lastPrediction = {
            timestamp: Date.now(),
            totalTokens,
            totalChars,
            maxContext,
            usagePct: maxContext > 0 ? Math.round((totalTokens / maxContext) * 1000) / 10 : null,
            deltaTokens,
            hasCalibratedBaseline,
            visibleFloors: visibleMsgs.length,
            totalFloors: chat.length,
            breakdown: {
                baseSystem: baseSystemTokens,
                worldInfo: predictedWorldTokens,
                memory: memoryStat.tokens,
                history: historyTokens,
                draft: draftUserTokens + draftDirectorTokens
            },
            activeBooks,
            predictedEntries,
            blueCount,
            greenCount,
            truncatedByBudget: scanResult.truncatedByBudget
        };

        return lastPrediction;
    }

    // ==================== 缓存失效与事件绑定 ====================

    function invalidateBookCache(bookName = null) {
        if (bookName) {
            bookCache.delete(bookName);
        } else {
            bookCache.clear();
        }
    }

    function resetForChatSwitch() {
        lastActivatedEntries = [];
        lastSentSnapshot = null;
        lastPrediction = null;
        clearedRequestRef = window.Gaigai.lastRequestData || null;
        exactTokenJobId++;
        bookCache.clear();
    }

    function notifyUIUpdated() {
        if (window.Gaigai.Director && typeof window.Gaigai.Director.refreshPreviewPanel === 'function') {
            window.Gaigai.Director.refreshPreviewPanel();
        }
        if (window.Gaigai.Director && typeof window.Gaigai.Director.refreshUI === 'function') {
            window.Gaigai.Director.refreshUI();
        }
    }

    function onRequestCaptured(requestData) {
        computeLastSentSnapshot(requestData || window.Gaigai.lastRequestData);
        notifyUIUpdated();
    }

    function bindEvents() {
        if (eventsBound) return;
        const ctx = getCtx();
        if (!ctx || !ctx.eventSource || !ctx.event_types) return;

        const es = ctx.eventSource;
        const et = ctx.event_types;

        if (et.WORLD_INFO_ACTIVATED) {
            es.on(et.WORLD_INFO_ACTIVATED, (entries) => {
                recordWorldInfoActivated(entries);
                notifyUIUpdated();
            });
        }
        if (et.WORLDINFO_UPDATED) {
            es.on(et.WORLDINFO_UPDATED, (bookName) => {
                invalidateBookCache(typeof bookName === 'string' ? bookName : null);
            });
        }
        if (et.WORLDINFO_SETTINGS_UPDATED) {
            es.on(et.WORLDINFO_SETTINGS_UPDATED, () => {
                invalidateBookCache();
            });
        }

        eventsBound = true;
        console.log('✅ [StatusPreview] 世界书与上下文监控事件已绑定');
    }

    function init() {
        bindEvents();
    }

    // ==================== 挂载到 window.Gaigai.StatusPreview ====================

    window.Gaigai.StatusPreview = {
        init,
        estimateTokens,
        formatTokenCount,
        formatCharCount,
        formatDeltaTokens,
        getMaxContext,
        getActiveWorldbooks,
        getLastSentSnapshot,
        getLastPrediction: () => lastPrediction,
        computePrediction,
        recordWorldInfoActivated,
        onRequestCaptured,
        invalidateBookCache,
        resetForChatSwitch,
        scanWorldInfoEntries,
        compileBookEntries
    };

    console.log('📊 [StatusPreview] 双阶段状态与预估模块加载完成');
})();
