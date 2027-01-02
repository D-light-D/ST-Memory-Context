// ========================================================================
// 📊 状态与预估模块 - Status & Context Preview for ST-Memory-Context
// 双阶段展示：
//   1. 最新已发送（实测）：真实请求 Token、构成拆分、上轮已点亮世界书条目
//   2. 本次发送（预测）：按酒馆真实世界书设置（扫描深度/递归开关/大小写/全词/角色过滤）预扫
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

    // 内存缓存：按世界书名保存原始条目数据（编译结合当前实时全局设置，避免改设置后缓存过期）
    const bookRawCache = new Map(); // bookName -> { ts, rawEntries }
    let loadedLoreSnapshot = null; // 最近一次 WORLDINFO_ENTRIES_LOADED 捕获的真实启用书与条目
    let currentUserAvatar = '';    // 最近一次 PERSONA_CHANGED 捕获的当前人设头像 ID（ST 1.20.x getContext 未暴露 user_avatar）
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

    /**
     * 统一 Token 显示：始终以保留两位小数的 k 显示（如 2.11k、2.10k、0.05k、0.00k）
     */
    function formatTokenCount(n) {
        const val = Number(n);
        if (!Number.isFinite(val) || val <= 0) return '0.00k';
        return `${(val / 1000).toFixed(2)}k`;
    }

    function formatDeltaTokens(delta) {
        if (delta === null || delta === undefined || !Number.isFinite(delta)) return '';
        const abs = Math.abs(delta);
        const formatted = `${(abs / 1000).toFixed(2)}k`;
        if (delta === 0 || formatted === '0.00k') return '±0.00k';
        return `${delta > 0 ? '+' : '-'}${formatted}`;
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

    function resolveSimpleMacros(text, ctx) {
        let out = String(text || '');
        if (!out || !out.includes('{{')) return out;
        if (ctx && typeof ctx.substituteParams === 'function') {
            try {
                return String(ctx.substituteParams(out) || '');
            } catch (e) { }
        }
        if (ctx) {
            if (ctx.name1) out = out.replace(/\{\{user\}\}/gi, ctx.name1);
            if (ctx.name2) out = out.replace(/\{\{char\}\}/gi, ctx.name2);
        }
        return out;
    }

    /**
     * 读取 SillyTavern 实时世界书全局扫描设置（兼容 ES 模块版酒馆的 DOM 控件与测试环境全局对象）
     */
    function getWorldInfoScanSettings() {
        const readDomBool = (selector) => {
            if (typeof $ === 'undefined') return undefined;
            try {
                const $el = $(selector);
                if ($el && $el.length > 0) return Boolean($el.prop('checked'));
            } catch (e) { }
            return undefined;
        };
        const readDomNum = (selector) => {
            if (typeof $ === 'undefined') return undefined;
            try {
                const $el = $(selector);
                if ($el && $el.length > 0) {
                    const n = Number($el.val());
                    if (Number.isFinite(n)) return n;
                }
            } catch (e) { }
            return undefined;
        };

        const ctx = getCtx();
        const wiSettings = (window.world_info && typeof window.world_info === 'object') ? window.world_info : {};

        // 1. 扫描深度：优先读酒馆 UI #world_info_depth，其次全局变量，默认 2（与 SillyTavern 原生默认一致）
        let scanDepth = readDomNum('#world_info_depth');
        if (scanDepth === undefined) {
            const cands = [window.world_info_depth, wiSettings.scan_depth, ctx && ctx.worldInfoDepth];
            for (const v of cands) {
                if (Number.isFinite(Number(v))) { scanDepth = Number(v); break; }
            }
        }
        scanDepth = Number.isFinite(scanDepth) ? Math.max(0, Math.min(MAX_SCAN_DEPTH, Math.floor(scanDepth))) : 2;

        // 2. 递归扫描开关：优先读酒馆 UI #world_info_recursive，默认 false（绝不在未启用时乱做递归！）
        let recursive = readDomBool('#world_info_recursive');
        if (recursive === undefined) {
            if (typeof window.world_info_recursive === 'boolean') recursive = window.world_info_recursive;
            else if (typeof wiSettings.recursive === 'boolean') recursive = wiSettings.recursive;
            else recursive = false;
        }

        // 3. 最大递归步数（0 代表酒馆不限步数，移动端安全上限仍为 MAX_RECURSION_PASSES）
        let maxRecursionSteps = readDomNum('#world_info_max_recursion_steps');
        if (maxRecursionSteps === undefined) {
            if (Number.isFinite(Number(window.world_info_max_recursion_steps))) {
                maxRecursionSteps = Number(window.world_info_max_recursion_steps);
            } else if (Number.isFinite(Number(wiSettings.max_recursion_steps))) {
                maxRecursionSteps = Number(wiSettings.max_recursion_steps);
            } else {
                maxRecursionSteps = 0;
            }
        }
        maxRecursionSteps = Math.max(0, Math.floor(maxRecursionSteps));

        // 4. 全局大小写敏感（默认 false）
        let caseSensitive = readDomBool('#world_info_case_sensitive');
        if (caseSensitive === undefined) {
            caseSensitive = Boolean(window.world_info_case_sensitive ?? wiSettings.case_sensitive ?? false);
        }

        // 5. 全局全词匹配（SillyTavern 1.19.0 world-info.js 原生默认 false）
        let matchWholeWords = readDomBool('#world_info_match_whole_words');
        if (matchWholeWords === undefined) {
            if (typeof window.world_info_match_whole_words === 'boolean') matchWholeWords = window.world_info_match_whole_words;
            else if (typeof wiSettings.match_whole_words === 'boolean') matchWholeWords = wiSettings.match_whole_words;
            else matchWholeWords = false;
        }

        // 6. 扫描是否包含发言者名称（SillyTavern 原生默认 true）
        let includeNames = readDomBool('#world_info_include_names');
        if (includeNames === undefined) {
            if (typeof window.world_info_include_names === 'boolean') includeNames = window.world_info_include_names;
            else if (typeof wiSettings.include_names === 'boolean') includeNames = wiSettings.include_names;
            else includeNames = true;
        }

        return {
            scanDepth,
            recursive: Boolean(recursive),
            maxRecursionSteps,
            caseSensitive: Boolean(caseSensitive),
            matchWholeWords: Boolean(matchWholeWords),
            includeNames: Boolean(includeNames)
        };
    }

    function sortByTokensDesc(list) {
        return list.slice().sort((a, b) => (Number(b.tokens) || 0) - (Number(a.tokens) || 0));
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
        lastActivatedEntries = sortByTokensDesc(
            entries.map(normalizeActivatedEntry).filter(Boolean)
        );
        if (lastSentSnapshot && lastSentSnapshot.hasData) {
            attachActivatedToSnapshot(lastSentSnapshot);
        }
    }

    function attachActivatedToSnapshot(snap) {
        const list = sortByTokensDesc(lastActivatedEntries);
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
            const list = sortByTokensDesc(lastActivatedEntries);
            return {
                hasData: false,
                timestamp: 0,
                totalTokens: 0,
                exactTokens: false,
                totalChars: 0,
                messageCount: 0,
                breakdown: { systemAndWorld: 0, memory: 0, director: 0, vector: 0, history: 0 },
                activatedEntries: list,
                blueCount: list.filter(e => e.constant).length,
                greenCount: list.filter(e => !e.constant).length,
                activatedWorldTokens: list.reduce((s, e) => s + e.tokens, 0)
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

        const snap = {
            hasData: true,
            timestamp: data.timestamp || Date.now(),
            totalTokens,
            exactTokens: false,
            totalChars,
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

    // ==================== 阶段 2：已启用世界书发现 & 精确预扫 ====================

    function recordWorldInfoEntriesLoaded(lore) {
        if (!lore || typeof lore !== 'object') return;
        const now = Date.now();
        const buckets = {
            global: [],
            character: [],
            chat: [],
            persona: []
        };
        const groupedEntries = new Map(); // bookName -> entry[]

        const ingest = (arr, bucketKey) => {
            if (!Array.isArray(arr)) return;
            const seenNames = new Set();
            for (const entry of arr) {
                if (!entry || typeof entry !== 'object') continue;
                const worldName = String(entry.world || '').trim();
                if (!worldName) continue;
                if (!seenNames.has(worldName)) {
                    seenNames.add(worldName);
                    buckets[bucketKey].push(worldName);
                }
                if (!groupedEntries.has(worldName)) groupedEntries.set(worldName, []);
                groupedEntries.get(worldName).push(entry);
            }
        };

        ingest(lore.globalLore, 'global');
        ingest(lore.characterLore, 'character');
        ingest(lore.chatLore, 'chat');
        ingest(lore.personaLore, 'persona');

        for (const [bookName, entries] of groupedEntries.entries()) {
            bookRawCache.set(bookName, { ts: now, rawEntries: entries });
        }

        loadedLoreSnapshot = { ts: now, buckets };
    }

    function getActiveWorldbooks() {
        const ctx = getCtx();
        const bookMap = new Map(); // name -> { name, sources: Set<string> }
        const knownWorldNames = (ctx && typeof ctx.getWorldInfoNames === 'function')
            ? ctx.getWorldInfoNames()
            : null;

        const addBook = (name, source) => {
            const trimmed = String(name || '').trim();
            if (!trimmed) return;
            if (!bookMap.has(trimmed)) {
                bookMap.set(trimmed, { name: trimmed, sources: new Set() });
            }
            bookMap.get(trimmed).sources.add(source);
        };

        // 1. 全局启用的世界书
        // 注意：ST 1.19.0 (world-info.js:1005) 中 #world_info 的 <option value="${i}">${name}</option>
        // value 是数字索引而非书名！必须读取 option 文本或通过 ctx.getWorldInfoNames()[i] 还原真实书名。
        const globalSources = [];
        if (Array.isArray(window.selected_world_info)) {
            globalSources.push(...window.selected_world_info);
        } else if (ctx && Array.isArray(ctx.selected_world_info)) {
            globalSources.push(...ctx.selected_world_info);
        } else if (typeof $ !== 'undefined') {
            try {
                const $selectedOpts = $('#world_info option:selected');
                if ($selectedOpts && $selectedOpts.length > 0) {
                    $selectedOpts.each(function () {
                        const text = String($(this).text() || '').trim();
                        if (text) globalSources.push(text);
                    });
                } else {
                    const domVal = $('#world_info').val();
                    if (Array.isArray(domVal)) {
                        domVal.forEach((v) => {
                            const s = String(v || '').trim();
                            if (!s) return;
                            if (Array.isArray(knownWorldNames) && /^\d+$/.test(s) && knownWorldNames[Number(s)]) {
                                globalSources.push(knownWorldNames[Number(s)]);
                            } else if (!/^\d+$/.test(s)) {
                                globalSources.push(s);
                            }
                        });
                    }
                }
            } catch (e) { }
        }
        if (globalSources.length === 0 && loadedLoreSnapshot && loadedLoreSnapshot.buckets.global.length > 0) {
            globalSources.push(...loadedLoreSnapshot.buckets.global);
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

            // ST 1.19.0 ES 模块中 world_info.charLore 不挂在 window 上，通过 WORLDINFO_ENTRIES_LOADED 补全角色附加世界书
            if (loadedLoreSnapshot && loadedLoreSnapshot.buckets.character.length > 0) {
                loadedLoreSnapshot.buckets.character.forEach((b) => {
                    addBook(b, b === primaryWorld ? '角色' : '角色附加');
                });
            }
        }

        // 3. 当前聊天绑定的世界书（含本插件自动同步的 Memory_Context_xxx）
        const chatWorld = ctx && ctx.chatMetadata && ctx.chatMetadata.world_info;
        if (chatWorld && (!Array.isArray(knownWorldNames) || knownWorldNames.length === 0 || knownWorldNames.includes(chatWorld))) {
            addBook(chatWorld, '当前聊天');
        } else if (!chatWorld && loadedLoreSnapshot && loadedLoreSnapshot.buckets.chat.length > 0) {
            loadedLoreSnapshot.buckets.chat.forEach(b => addBook(b, '当前聊天'));
        }

        // 4. Persona 绑定的世界书（ST 1.20.2 world-info.js 使用 power_user.persona_description_lorebook）
        try {
            const pSettings = ctx && ctx.powerUserSettings;
            const activePersona = getActivePersonaAvatar(ctx);
            const personaLore = (pSettings && pSettings.persona_description_lorebook)
                || (activePersona && pSettings && pSettings.persona_descriptions
                    && pSettings.persona_descriptions[activePersona]
                    && pSettings.persona_descriptions[activePersona].lorebook);
            if (personaLore) addBook(personaLore, '人设');
            else if (loadedLoreSnapshot && loadedLoreSnapshot.buckets.persona.length > 0) {
                loadedLoreSnapshot.buckets.persona.forEach(b => addBook(b, '人设'));
            }
        } catch (e) { }

        return Array.from(bookMap.values()).map(item => ({
            name: item.name,
            sources: Array.from(item.sources),
            tokens: 0
        }));
    }

    /**
     * 获取当前启用的人设头像 ID（兼容 ST 1.20.2：getContext() 未直接暴露 user_avatar）
     */
    function getActivePersonaAvatar(ctx) {
        if (ctx && typeof ctx.user_avatar === 'string' && ctx.user_avatar.trim()) {
            return ctx.user_avatar.trim();
        }
        if (typeof window !== 'undefined' && typeof window.user_avatar === 'string' && window.user_avatar.trim()) {
            return window.user_avatar.trim();
        }
        if (currentUserAvatar) {
            return currentUserAvatar;
        }
        if (typeof $ !== 'undefined') {
            try {
                const $selected = $('#user_avatar_block .avatar-container.selected');
                if ($selected && $selected.length > 0) {
                    const attr = String($selected.attr('data-avatar-id') || '').trim();
                    if (attr) return attr;
                }
            } catch (e) { }
        }
        if (ctx && ctx.chatMetadata && typeof ctx.chatMetadata.persona === 'string' && ctx.chatMetadata.persona.trim()) {
            return ctx.chatMetadata.persona.trim();
        }
        const pSettings = ctx && ctx.powerUserSettings;
        if (pSettings && typeof pSettings === 'object') {
            if (ctx && ctx.name1 && pSettings.personas && typeof pSettings.personas === 'object') {
                const matches = Object.entries(pSettings.personas)
                    .filter(([, name]) => String(name || '') === String(ctx.name1))
                    .map(([avatarId]) => avatarId);
                if (matches.length === 1 && matches[0]) {
                    return matches[0];
                }
            }
            if (typeof pSettings.default_persona === 'string' && pSettings.default_persona.trim()) {
                return pSettings.default_persona.trim();
            }
        }
        return '';
    }

    /**
     * 将新旧格式的 World Info characterFilter 统一规范化为 ST 1.20.2 的数组模型：
     * [{ type: 'character' | 'tag' | 'persona', name: string, state: 'oneOf' | 'required' | 'excluded' }]
     * 与 SillyTavern public/scripts/world-info-character-filter.js 保持一致。
     */
    function normalizeCharacterFilter(cf) {
        if (!cf || typeof cf !== 'object') return [];
        const validStates = new Set(['oneOf', 'required', 'excluded']);

        if (Array.isArray(cf)) {
            const out = [];
            for (const item of cf) {
                if (!item || typeof item !== 'object') continue;
                const type = String(item.type || '');
                const name = String(item.name || '');
                if (!type || !name) continue;
                const state = validStates.has(item.state)
                    ? item.state
                    : (item.exclude ? 'excluded' : 'oneOf');
                out.push({ type, name, state });
            }
            return out;
        }

        // Legacy ST <= 1.19 对象格式：{ isExclude, names, tags }
        const names = Array.isArray(cf.names) ? cf.names.filter(Boolean) : [];
        const tags = Array.isArray(cf.tags) ? cf.tags.filter(Boolean) : [];
        if (names.length === 0 && tags.length === 0) return [];

        const out = [];
        if (cf.isExclude) {
            for (const name of names) out.push({ type: 'character', name: String(name), state: 'excluded' });
            for (const tag of tags) out.push({ type: 'tag', name: String(tag), state: 'excluded' });
        } else if (names.length > 0 && tags.length > 0) {
            // 与 ST 1.20.2 migrateCharacterFilter 一致：同时设置 names 和 tags 时保持组间 AND 关系
            for (const name of names) out.push({ type: 'character', name: String(name), state: 'oneOf' });
            for (const tag of tags) out.push({ type: 'tag', name: String(tag), state: 'required' });
        } else {
            for (const name of names) out.push({ type: 'character', name: String(name), state: 'oneOf' });
            for (const tag of tags) out.push({ type: 'tag', name: String(tag), state: 'oneOf' });
        }
        return out;
    }

    function passesCharacterFilter(entry, ctx) {
        const items = normalizeCharacterFilter(entry && entry.characterFilter);
        if (items.length === 0) return true;

        const charObj = ctx && Array.isArray(ctx.characters) ? ctx.characters[ctx.characterId] : null;
        const charAvatar = charObj ? String(charObj.avatar || '') : '';
        const charFileNoExt = charAvatar.replace(/\.[^.]+$/, '');
        const charName = charObj ? String(charObj.name || '') : String((ctx && ctx.name2) || '');

        const tagKey = charAvatar || (ctx && ctx.groupId ? String(ctx.groupId) : '');
        const rawTags = (ctx && ctx.tagMap && tagKey) ? ctx.tagMap[tagKey] : null;
        const charTags = Array.isArray(rawTags) ? rawTags : [];
        const activePersona = getActivePersonaAvatar(ctx);

        const matchesItem = (item) => {
            switch (item.type) {
                case 'character':
                    return Boolean(
                        (charFileNoExt && item.name === charFileNoExt) ||
                        (charAvatar && item.name === charAvatar) ||
                        (charName && item.name === charName)
                    );
                case 'tag':
                    return charTags.includes(item.name);
                case 'persona':
                    return Boolean(activePersona) && item.name === activePersona;
                default:
                    return false;
            }
        };

        const excludedItems = items.filter(item => item.state === 'excluded');
        const requiredItems = items.filter(item => item.state === 'required');
        const oneOfItems = items.filter(item => item.state === 'oneOf');

        if (excludedItems.some(matchesItem)) return false;
        if (!requiredItems.every(matchesItem)) return false;
        if (oneOfItems.length > 0 && !oneOfItems.some(matchesItem)) return false;
        return true;
    }

    function compileKeyMatcher(rawKey, caseSensitive, matchWholeWords, ctx) {
        const resolved = resolveSimpleMacros(String(rawKey || '').trim(), ctx).trim();
        if (!resolved) return null;

        // 支持 /pattern/flags 正则写法
        const regexMatch = resolved.match(/^\/(.+)\/([gimsuy]*)$/);
        if (regexMatch) {
            try {
                const flags = regexMatch[2].replace(/g/g, '');
                const re = new RegExp(regexMatch[1], flags);
                return { raw: resolved, test: (haystack) => re.test(haystack) };
            } catch (e) {
                return null;
            }
        }

        if (matchWholeWords) {
            const escaped = resolved.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            // 仅对纯 ASCII 单词类关键词应用词边界 \b（中文等无空格语言不适用 \b）
            const isAsciiWord = /^[A-Za-z0-9_]+(?:\s+[A-Za-z0-9_]+)*$/.test(resolved);
            if (isAsciiWord) {
                const re = new RegExp(`(?:^|\\W)${escaped}(?:$|\\W)`, caseSensitive ? '' : 'i');
                return { raw: resolved, test: (haystack) => re.test(haystack) };
            }
        }

        if (caseSensitive) {
            return { raw: resolved, test: (haystack) => haystack.includes(resolved) };
        }
        const lower = resolved.toLowerCase();
        return { raw: resolved, test: (haystack, lowerHaystack) => lowerHaystack.includes(lower) };
    }

    function compileBookEntries(bookName, rawEntriesObj, globalSettings = null, ctx = null) {
        if (!rawEntriesObj || typeof rawEntriesObj !== 'object') return [];
        const settings = globalSettings || getWorldInfoScanSettings();
        const context = ctx || getCtx();
        const entries = Array.isArray(rawEntriesObj) ? rawEntriesObj : Object.values(rawEntriesObj);
        const compiled = [];

        for (const e of entries) {
            if (!e || typeof e !== 'object') continue;
            if (e.disable === true || e.enabled === false) continue;

            // 🔗 向量灯条目走独立向量召回，不按普通绿灯关键词触发
            if (e.vectorized === true) continue;

            // 触发类型过滤：若显式限制了 triggers 且不含 normal，则正常对话不触发
            if (Array.isArray(e.triggers) && e.triggers.length > 0 && !e.triggers.includes('normal')) {
                continue;
            }

            // 角色过滤器（白名单/黑名单 + 标签）
            if (!passesCharacterFilter(e, context)) continue;

            // ST 1.19.0 装饰器支持：@@dont_activate 强制跳过，@@activate 强制激活
            const decorators = Array.isArray(e.decorators) ? e.decorators : [];
            if (decorators.includes('@@dont_activate')) continue;
            const forceActivate = decorators.includes('@@activate');

            const content = String(e.content || '');
            if (!content.trim()) continue;

            const keysRaw = Array.isArray(e.key)
                ? e.key
                : (typeof e.key === 'string' ? e.key.split(',') : []);
            const secRaw = Array.isArray(e.keysecondary)
                ? e.keysecondary
                : (typeof e.keysecondary === 'string' ? e.keysecondary.split(',') : []);

            // 条目自身设为 null/undefined 时继承酒馆全局设置
            const caseSensitive = (e.caseSensitive === null || e.caseSensitive === undefined)
                ? settings.caseSensitive
                : Boolean(e.caseSensitive);
            const matchWholeWords = (e.matchWholeWords === null || e.matchWholeWords === undefined)
                ? settings.matchWholeWords
                : Boolean(e.matchWholeWords);

            const primaryMatchers = keysRaw
                .map(k => compileKeyMatcher(k, caseSensitive, matchWholeWords, context))
                .filter(Boolean);
            const secondaryMatchers = secRaw
                .map(k => compileKeyMatcher(k, caseSensitive, matchWholeWords, context))
                .filter(Boolean);

            const title = String(e.comment || '').trim()
                || keysRaw.map(k => String(k || '').trim()).filter(Boolean).slice(0, 2).join(', ')
                || `条目 #${e.uid ?? compiled.length}`;

            const probability = (e.useProbability && Number.isFinite(Number(e.probability)))
                ? Math.max(0, Math.min(100, Number(e.probability)))
                : 100;

            const entryScanDepth = (e.scanDepth !== null && e.scanDepth !== undefined && e.scanDepth !== '' && Number.isFinite(Number(e.scanDepth)))
                ? Math.max(0, Math.min(MAX_SCAN_DEPTH, Math.floor(Number(e.scanDepth))))
                : null;

            compiled.push({
                uid: e.uid ?? compiled.length,
                world: bookName,
                title,
                content,
                chars: content.length,
                tokens: estimateTokens(content),
                constant: Boolean(e.constant) || forceActivate,
                forceActivate,
                selective: Boolean(e.selective),
                selectiveLogic: Number.isFinite(Number(e.selectiveLogic)) ? Number(e.selectiveLogic) : 0,
                probability,
                scanDepth: entryScanDepth,
                delayUntilRecursion: Boolean(e.delayUntilRecursion),
                excludeRecursion: Boolean(e.excludeRecursion),
                preventRecursion: Boolean(e.preventRecursion),
                matchCharacterDescription: Boolean(e.matchCharacterDescription),
                matchCharacterPersonality: Boolean(e.matchCharacterPersonality),
                matchScenario: Boolean(e.matchScenario),
                primaryMatchers,
                secondaryMatchers
            });
        }
        return compiled;
    }

    async function loadBookRawEntries(bookName, forceRefresh = false) {
        const now = Date.now();
        const cached = bookRawCache.get(bookName);
        if (!forceRefresh && cached && (now - cached.ts) < BOOK_CACHE_TTL_MS) {
            return cached.rawEntries;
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

        const rawEntries = (rawData && rawData.entries) ? rawData.entries : null;
        bookRawCache.set(bookName, { ts: now, rawEntries });
        return rawEntries;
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
     * 精确预扫描：严格遵循酒馆递归开关、全局/条目扫描深度、delayUntilRecursion 与 15ms 时间预算
     * @param {Array} allEntries - 已编译条目
     * @param {Object} buffers - { director, draft, recentMessages: string[], charFields?: { desc, personality, scenario } }
     * @param {Object} [scanOptions] - { scanDepth, recursive, maxRecursionSteps }
     */
    function scanWorldInfoEntries(allEntries, buffers, scanOptions = null) {
        const start = nowMs();
        const opts = scanOptions || getWorldInfoScanSettings();
        const globalDepth = Number.isFinite(Number(opts.scanDepth)) ? Math.max(0, Math.floor(Number(opts.scanDepth))) : 2;
        const allowRecursion = Boolean(opts.recursive);
        // ST 1.19.0 world-info.js:4764 / index.html:4766 语义：
        // maxRecursionSteps = 0 表示不限（移动端上限 2 轮）；
        // maxRecursionSteps = 1 表示仅初始扫描 1 轮，0 轮递归；
        // maxRecursionSteps >= 2 表示额外递归 (maxRecursionSteps - 1) 轮。
        const maxPasses = !allowRecursion
            ? 0
            : (opts.maxRecursionSteps === 0
                ? MAX_RECURSION_PASSES
                : Math.min(MAX_RECURSION_PASSES, Math.max(0, opts.maxRecursionSteps - 1)));

        const activated = [];
        const activatedKeys = new Set(); // `${world}::${uid}`
        const remaining = [];
        let truncatedByBudget = false;

        const recentMsgs = Array.isArray(buffers.recentMessages)
            ? buffers.recentMessages
            : (buffers.recent ? [buffers.recent] : []);
        const hasDraft = Boolean(buffers.draft && String(buffers.draft).trim());
        const directorText = String(buffers.director || '');
        const directorLower = directorText.toLowerCase();
        const draftText = String(buffers.draft || '');
        const draftLower = draftText.toLowerCase();
        const charFields = buffers.charFields || {};

        // 按深度缓存最近历史拼接结果，避免每条重复 slice/join
        const recentByDepthCache = new Map();
        const getRecentForDepth = (depth) => {
            if (recentByDepthCache.has(depth)) return recentByDepthCache.get(depth);
            // 当用户输入框有草稿时，该草稿发送后占 1 层，历史对话只取最近 (depth - 1) 层！
            const historyCount = hasDraft ? Math.max(0, depth - 1) : depth;
            const text = historyCount > 0 ? recentMsgs.slice(-historyCount).join('\n') : '';
            const val = { label: '最近对话', text, lower: text.toLowerCase() };
            recentByDepthCache.set(depth, val);
            return val;
        };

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

            // 标记了“延迟到递归触发”的条目在 Pass 1 绝不触发
            if (entry.delayUntilRecursion) {
                if (allowRecursion && !entry.excludeRecursion) {
                    remaining.push(entry);
                }
                continue;
            }

            const effectiveDepth = entry.scanDepth !== null ? entry.scanDepth : globalDepth;
            const sources = [];
            if (directorText) {
                sources.push({ label: '导演便签', text: directorText, lower: directorLower });
            }
            if (hasDraft && effectiveDepth > 0) {
                sources.push({ label: '输入框', text: draftText, lower: draftLower });
            }
            if (effectiveDepth > 0) {
                const recentSrc = getRecentForDepth(effectiveDepth);
                if (recentSrc.text) sources.push(recentSrc);
            }
            // 可选角色卡字段匹配
            if (entry.matchCharacterDescription && charFields.desc) {
                sources.push({ label: '角色设定', text: charFields.desc, lower: charFields.desc.toLowerCase() });
            }
            if (entry.matchCharacterPersonality && charFields.personality) {
                sources.push({ label: '角色设定', text: charFields.personality, lower: charFields.personality.toLowerCase() });
            }
            if (entry.matchScenario && charFields.scenario) {
                sources.push({ label: '角色设定', text: charFields.scenario, lower: charFields.scenario.toLowerCase() });
            }

            const hit = findPrimaryMatch(entry, sources);
            if (hit) {
                const combinedText = sources.map(s => s.text).join('\n');
                const combinedLower = combinedText.toLowerCase();
                if (matchSecondaryKeys(entry, combinedText, combinedLower)) {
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
                } else if (allowRecursion && !entry.excludeRecursion) {
                    remaining.push(entry);
                }
            } else if (allowRecursion && !entry.excludeRecursion) {
                remaining.push(entry);
            }

            if ((nowMs() - start) > SCAN_TIME_BUDGET_MS) {
                truncatedByBudget = true;
                break;
            }
        }

        // Pass 2：仅当酒馆明确开启「递归扫描」时才执行！
        if (allowRecursion && maxPasses > 0 && !truncatedByBudget) {
            const globalRecent = getRecentForDepth(globalDepth).text;
            const baseCombinedText = [directorText, hasDraft && globalDepth > 0 ? draftText : '', globalRecent].filter(Boolean).join('\n');
            let recursionSources = activated.filter(e => !e.preventRecursion).map(e => e.content);
            let pool = remaining;

            for (let pass = 0; pass < maxPasses && !truncatedByBudget; pass++) {
                if (recursionSources.length === 0 || pool.length === 0) break;
                const recText = recursionSources.join('\n');
                const recLower = recText.toLowerCase();
                const fullText = baseCombinedText ? `${baseCombinedText}\n${recText}` : recText;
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
        }

        // 按占用 Token 数从多到少排序
        const sortedEntries = sortByTokensDesc(
            activated.map(({ content, preventRecursion, ...rest }) => rest)
        );

        return {
            entries: sortedEntries,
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
            if (i < startIdx) continue;
            if (msg.is_system && !(msg.extra && msg.extra.gaigai_auto_hidden)) continue;
            visible.push(msg);
        }
        return visible;
    }

    function formatScanMessage(msg, includeNames) {
        const text = extractMessageText(msg);
        if (!text) return '';
        if (includeNames && msg && msg.name) {
            return `${msg.name}: ${text}`;
        }
        return text;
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

    function getCharacterFields(ctx) {
        const charObj = ctx && Array.isArray(ctx.characters) ? ctx.characters[ctx.characterId] : null;
        if (!charObj) return { desc: '', personality: '', scenario: '', systemPrompt: '', phi: '' };
        const d = charObj.data || {};
        return {
            desc: String(charObj.description || d.description || ''),
            personality: String(charObj.personality || d.personality || ''),
            scenario: String(charObj.scenario || d.scenario || ''),
            systemPrompt: String(d.system_prompt || ''),
            phi: String(d.post_history_instructions || '')
        };
    }

    function estimateColdBaseSystemTokens(ctx) {
        const f = getCharacterFields(ctx);
        const joined = [f.desc, f.personality, f.scenario, f.systemPrompt, f.phi].filter(Boolean).join('\n');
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
        const scanSettings = getWorldInfoScanSettings();

        // 1. 获取启用世界书并按当前实时设置编译条目
        const activeBooks = getActiveWorldbooks();
        const allEntries = [];
        for (const book of activeBooks) {
            const rawEntries = await loadBookRawEntries(book.name, forceRefreshBooks);
            if (rawEntries) {
                const compiled = compileBookEntries(book.name, rawEntries, scanSettings, ctx);
                if (compiled.length) allEntries.push(...compiled);
            }
        }

        // 2. 计算可见对话楼层 & 扫描窗口
        const visibleMsgs = getProjectedVisibleMessages(chat);
        const visibleHistoryTexts = visibleMsgs.map(extractMessageText).filter(Boolean);
        const historyJoined = visibleHistoryTexts.join('\n');
        const historyTokens = estimateTokens(historyJoined);
        const historyChars = historyJoined.length;

        const recentScanMessages = visibleMsgs
            .slice(-MAX_SCAN_DEPTH)
            .map(m => formatScanMessage(m, scanSettings.includeNames))
            .filter(Boolean);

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

        // 4. 预扫描世界书蓝灯 + 绿灯条目（严格遵循酒馆的递归开关与扫描深度）
        const charFields = getCharacterFields(ctx);
        const scanResult = scanWorldInfoEntries(allEntries, {
            director: directorFormatted || directorRaw,
            draft: draftUserText,
            recentMessages: recentScanMessages,
            charFields
        }, scanSettings);

        const predictedEntries = scanResult.entries;
        const blueCount = predictedEntries.filter(e => e.constant).length;
        const greenCount = predictedEntries.length - blueCount;
        const predictedWorldTokens = predictedEntries.reduce((sum, e) => sum + e.tokens, 0);
        const predictedWorldChars = predictedEntries.reduce((sum, e) => sum + e.chars, 0);

        // 汇总每本世界书占用的 Token，并按 Token 从多到少排序
        const bookTokensMap = new Map();
        for (const entry of predictedEntries) {
            bookTokensMap.set(entry.world, (bookTokensMap.get(entry.world) || 0) + entry.tokens);
        }
        const sortedActiveBooks = sortByTokensDesc(
            activeBooks.map(b => ({
                ...b,
                tokens: bookTokensMap.get(b.name) || 0
            }))
        );

        // 5. 计算记忆表格/总结 Token
        const memoryStat = estimateMemoryInjectionTokens();

        // 6. 基础系统/预设基线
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

        const deltaTokens = (lastSent && lastSent.hasData) ? (totalTokens - lastSent.totalTokens) : null;

        lastPrediction = {
            timestamp: Date.now(),
            totalTokens,
            totalChars,
            deltaTokens,
            hasCalibratedBaseline,
            visibleFloors: visibleMsgs.length,
            totalFloors: chat.length,
            scanSettings,
            breakdown: {
                baseSystem: baseSystemTokens,
                worldInfo: predictedWorldTokens,
                memory: memoryStat.tokens,
                history: historyTokens,
                draft: draftUserTokens + draftDirectorTokens
            },
            activeBooks: sortedActiveBooks,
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
            bookRawCache.delete(bookName);
        } else {
            bookRawCache.clear();
        }
    }

    function resetForChatSwitch() {
        lastActivatedEntries = [];
        lastSentSnapshot = null;
        lastPrediction = null;
        loadedLoreSnapshot = null;
        clearedRequestRef = window.Gaigai.lastRequestData || null;
        exactTokenJobId++;
        bookRawCache.clear();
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
        const et = ctx && (ctx.eventTypes || ctx.event_types);
        if (!ctx || !ctx.eventSource || !et) return;

        const es = ctx.eventSource;

        if (et.WORLDINFO_ENTRIES_LOADED) {
            es.on(et.WORLDINFO_ENTRIES_LOADED, (lore) => {
                recordWorldInfoEntriesLoaded(lore);
            });
        }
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
        if (et.PERSONA_CHANGED) {
            es.on(et.PERSONA_CHANGED, (avatarId) => {
                if (typeof avatarId === 'string') {
                    currentUserAvatar = avatarId.trim();
                }
                notifyUIUpdated();
            });
        }
        if (et.PERSONA_UPDATED) {
            es.on(et.PERSONA_UPDATED, () => {
                notifyUIUpdated();
            });
        }
        if (et.PERSONA_LOCK_CHANGED) {
            es.on(et.PERSONA_LOCK_CHANGED, () => {
                notifyUIUpdated();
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
        formatDeltaTokens,
        getWorldInfoScanSettings,
        getActiveWorldbooks,
        getActivePersonaAvatar,
        getLastSentSnapshot,
        getLastPrediction: () => lastPrediction,
        computePrediction,
        recordWorldInfoEntriesLoaded,
        recordWorldInfoActivated,
        onRequestCaptured,
        invalidateBookCache,
        resetForChatSwitch,
        scanWorldInfoEntries,
        compileBookEntries
    };

    console.log('📊 [StatusPreview] 双阶段状态与预估模块加载完成');
})();
