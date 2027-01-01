// ========================================================================
// 🎬 导演便签管理器 - Director Note Manager for ST-Memory-Context
// 支持：单轮（带 Swipe/重生成保护）/ 常驻、默认触发世界书绿灯扫描 (scan: true)、
//      {{DIRECTOR_NOTE}} 宏锚点、历史指令快捷复用（最多10条）、
//      有输入即生效（无独立启用开关）、输入框上方折叠条 & 插件弹窗管理
// ========================================================================
(function () {
    'use strict';
    /* global $, window, document, localStorage, SillyTavern, toastr, navigator */

    if (typeof window.Gaigai === 'undefined') {
        console.error('❌ [DirectorManager] 错误：window.Gaigai 未定义！请确保 index.js 先加载。');
        return;
    }

    const PROMPT_KEY = 'gg_director_note';
    const MACRO_TOKEN = '{{DIRECTOR_NOTE}}';
    const STORAGE_PREFIX = 'gg_director_';
    const MAX_HISTORY = 10;
    const CHIP_PREVIEW_LEN = 8;

    const DEFAULT_TEMPLATE = `【导演便签】\n{{content}}\n（仅用于引导本轮叙事走向，请自然融入剧情，勿在正文中提及此便签，勿提前写入记忆表格。）`;

    const DEFAULT_CONFIG = {
        directorShowBar: true,
        directorBarCollapsed: true,
        directorPositionMode: 'before_last_user', // 'before_last_user' | 'after_last_user' | 'custom'
        directorDepth: 1,
        directorRole: 'system', // 'system' | 'user'
        directorTemplate: DEFAULT_TEMPLATE
    };

    function createEmptyState() {
        return {
            mode: 'once', // 'once' | 'persistent'
            content: '',
            armedFloor: null,
            armedUserSig: null,
            armedCompleted: false,
            armedReplyIndex: null,
            updatedAt: 0,
            history: []
        };
    }

    let state = createEmptyState();
    let currentSessionId = null;
    let eventsBound = false;
    let outsideClickBound = false;
    let persistTimer = null;
    let inFlightGen = false; // 标记当前单轮便签是否已在本次真实生成中上膛发送
    let activeBarTab = 'director'; // 'director' | 'preview'
    let previewEntriesTab = 'predicted'; // 'predicted' | 'sent'
    let previewRefreshSeq = 0;
    let previewDebounceTimer = null;
    let sendTextareaBound = false;

    // ==================== 基础工具函数 ====================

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

    function getSessionId() {
        try {
            if (window.Gaigai.m && typeof window.Gaigai.m.gid === 'function') {
                return window.Gaigai.m.gid();
            }
        } catch (e) { }
        const ctx = getCtx();
        return ctx && ctx.chatId ? String(ctx.chatId) : null;
    }

    function hasActiveChat() {
        const ctx = getCtx();
        return Boolean(ctx && ctx.chatId && Array.isArray(ctx.chat));
    }

    function getConfig() {
        const cfg = window.Gaigai.config_obj || {};
        ensureConfigDefaults(cfg);
        return cfg;
    }

    function ensureConfigDefaults(cfg) {
        if (!cfg || typeof cfg !== 'object') return;
        if (cfg.directorShowBar === undefined) cfg.directorShowBar = DEFAULT_CONFIG.directorShowBar;
        if (cfg.directorBarCollapsed === undefined) cfg.directorBarCollapsed = DEFAULT_CONFIG.directorBarCollapsed;
        if (!['before_last_user', 'after_last_user', 'custom'].includes(cfg.directorPositionMode)) {
            cfg.directorPositionMode = DEFAULT_CONFIG.directorPositionMode;
        }
        const depthNum = Number(cfg.directorDepth);
        if (!Number.isFinite(depthNum) || depthNum < 0) {
            cfg.directorDepth = DEFAULT_CONFIG.directorDepth;
        } else {
            cfg.directorDepth = Math.floor(depthNum);
        }
        if (cfg.directorRole !== 'system' && cfg.directorRole !== 'user') {
            cfg.directorRole = DEFAULT_CONFIG.directorRole;
        }
        if (typeof cfg.directorTemplate !== 'string' || !cfg.directorTemplate.trim()) {
            cfg.directorTemplate = DEFAULT_TEMPLATE;
        }
    }

    function saveGlobalConfig(syncCloud = true) {
        const cfg = getConfig();
        try {
            localStorage.setItem('gg_config', JSON.stringify(cfg));
        } catch (e) {
            console.warn('⚠️ [DirectorManager] 保存本地配置失败:', e);
        }
        if (syncCloud && typeof window.Gaigai.saveAllSettingsToCloud === 'function') {
            window.Gaigai.saveAllSettingsToCloud();
        }
    }

    function escHtml(str) {
        if (typeof window.Gaigai.esc === 'function') return window.Gaigai.esc(str);
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function truncateChipLabel(text, maxLen = CHIP_PREVIEW_LEN) {
        const singleLine = String(text || '').trim().replace(/\s+/g, ' ');
        const chars = Array.from(singleLine);
        if (chars.length <= maxLen) return singleLine;
        return chars.slice(0, maxLen).join('') + '…';
    }

    function cloneState(src) {
        try {
            return JSON.parse(JSON.stringify(src));
        } catch (e) {
            return createEmptyState();
        }
    }

    function normalizeState(raw) {
        const base = createEmptyState();
        if (!raw || typeof raw !== 'object') return base;
        base.mode = raw.mode === 'persistent' ? 'persistent' : 'once';
        base.content = typeof raw.content === 'string' ? raw.content : '';
        base.armedFloor = Number.isInteger(raw.armedFloor) ? raw.armedFloor : null;
        base.armedUserSig = typeof raw.armedUserSig === 'string' ? raw.armedUserSig : null;
        base.armedCompleted = Boolean(raw.armedCompleted);
        base.armedReplyIndex = Number.isInteger(raw.armedReplyIndex) ? raw.armedReplyIndex : null;
        base.updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0;
        if (Array.isArray(raw.history)) {
            base.history = raw.history
                .filter(item => item && typeof item.content === 'string' && item.content.trim())
                .slice(0, MAX_HISTORY)
                .map(item => ({
                    id: String(item.id || `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`),
                    content: item.content,
                    mode: item.mode === 'persistent' ? 'persistent' : 'once',
                    createdAt: Number(item.createdAt) || Date.now(),
                    consumedAt: Number(item.consumedAt) || Date.now()
                }));
        }
        if (!base.content.trim()) {
            base.armedFloor = null;
            base.armedUserSig = null;
            base.armedCompleted = false;
            base.armedReplyIndex = null;
        }
        return base;
    }

    function getLastUserInfo(chat) {
        if (!Array.isArray(chat) || chat.length === 0) return null;
        for (let i = chat.length - 1; i >= 0; i--) {
            const msg = chat[i];
            if (msg && msg.is_user === true) {
                const text = typeof msg.mes === 'string' ? msg.mes : (typeof msg.content === 'string' ? msg.content : '');
                return {
                    index: i,
                    sig: `${i}:${text.slice(0, 120)}:${msg.send_date || ''}`
                };
            }
        }
        return null;
    }

    function hasAiReplyAfterFloor(chat, floorIndex) {
        if (!Array.isArray(chat) || !Number.isInteger(floorIndex)) return false;
        for (let i = floorIndex + 1; i < chat.length; i++) {
            const msg = chat[i];
            if (msg && msg.is_user === false && !msg.is_system) {
                return true;
            }
        }
        return false;
    }

    function formatTime(ts) {
        if (!ts) return '';
        try {
            const d = new Date(ts);
            const mm = String(d.getMonth() + 1).padStart(2, '0');
            const dd = String(d.getDate()).padStart(2, '0');
            const hh = String(d.getHours()).padStart(2, '0');
            const mi = String(d.getMinutes()).padStart(2, '0');
            return `${mm}-${dd} ${hh}:${mi}`;
        } catch (e) {
            return '';
        }
    }

    // ==================== 状态读写与会话隔离 ====================

    function exportState() {
        return cloneState(state);
    }

    function readLocalShadow(sessionId) {
        if (!sessionId) return null;
        try {
            const raw = localStorage.getItem(`${STORAGE_PREFIX}${sessionId}`);
            if (!raw) return null;
            return normalizeState(JSON.parse(raw));
        } catch (e) {
            return null;
        }
    }

    function writeLocalShadow(sessionId, nextState) {
        if (!sessionId) return;
        try {
            localStorage.setItem(`${STORAGE_PREFIX}${sessionId}`, JSON.stringify(nextState));
        } catch (e) {
            console.warn('⚠️ [DirectorManager] 写入本地会话缓存失败:', e);
        }
    }

    function loadState(fromChatData = null, sessionOverride = null) {
        const sid = sessionOverride || getSessionId();
        const isSameSession = Boolean(sid && currentSessionId === sid);
        currentSessionId = sid;

        if (!sid) {
            state = createEmptyState();
            inFlightGen = false;
            syncExtensionPrompt();
            refreshUI();
            return state;
        }

        const cloudState = fromChatData ? normalizeState(fromChatData) : null;
        const localState = readLocalShadow(sid);
        const memoryState = isSameSession ? state : null;

        // 同一会话内重载（例如 omsg 延迟 500ms 调用 m.load()）时，绝不能用旧存档覆盖内存里更新的输入
        const candidates = [memoryState, cloudState, localState].filter(Boolean);
        if (candidates.length > 0) {
            candidates.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
            state = candidates[0] === memoryState ? state : candidates[0];
        } else {
            state = createEmptyState();
        }

        if (!isSameSession) {
            inFlightGen = false;
        }

        // 若加载时发现楼层已回退到 armedFloor 之前，解除旧的 armed 状态
        const ctx = getCtx();
        if (state.armedFloor !== null && ctx && Array.isArray(ctx.chat)) {
            const lastUser = getLastUserInfo(ctx.chat);
            if (!lastUser || lastUser.index < state.armedFloor) {
                state.armedFloor = null;
                state.armedUserSig = null;
                state.armedCompleted = false;
                state.armedReplyIndex = null;
                inFlightGen = false;
            } else if (state.armedReplyIndex !== null && ctx.chat.length <= state.armedReplyIndex) {
                state.armedCompleted = false;
                state.armedReplyIndex = null;
            }
        }

        syncExtensionPrompt();
        refreshUI();
        return state;
    }

    function resetForChatSwitch() {
        currentSessionId = null;
        inFlightGen = false;
        state = createEmptyState();
        clearExtensionPrompt();
        refreshUI();
    }

    function cleanupSession(sessionId) {
        if (!sessionId) return;
        try {
            localStorage.removeItem(`${STORAGE_PREFIX}${sessionId}`);
        } catch (e) { }
    }

    function persistState(immediate = false) {
        const sid = getSessionId();
        if (!sid) return;
        currentSessionId = sid;
        state.updatedAt = Math.max(Date.now(), (state.updatedAt || 0) + 1);
        writeLocalShadow(sid, state);

        const saveToMemory = () => {
            try {
                if (window.Gaigai.m && typeof window.Gaigai.m.save === 'function' && window.Gaigai.m.id === sid) {
                    window.Gaigai.m.save(false, immediate);
                }
            } catch (e) {
                console.warn('⚠️ [DirectorManager] 同步到聊天存档失败:', e);
            }
        };

        if (persistTimer) {
            clearTimeout(persistTimer);
            persistTimer = null;
        }

        if (immediate) {
            saveToMemory();
        } else {
            persistTimer = setTimeout(() => {
                persistTimer = null;
                saveToMemory();
            }, 300);
        }
    }

    // ==================== 注入文本与参数计算 ====================

    function getEffectiveDepth() {
        const cfg = getConfig();
        if (cfg.directorPositionMode === 'after_last_user') return 0;
        if (cfg.directorPositionMode === 'custom') {
            return Math.max(0, Math.floor(Number(cfg.directorDepth) || 0));
        }
        return 1; // 'before_last_user' 默认
    }

    function getEffectiveRole() {
        const cfg = getConfig();
        return cfg.directorRole === 'user' ? 'user' : 'system';
    }

    function resolvePlaceholders(text) {
        let out = String(text || '');
        const ctx = getCtx();
        if (window.Gaigai.PromptManager && typeof window.Gaigai.PromptManager.resolveVariables === 'function') {
            try {
                out = window.Gaigai.PromptManager.resolveVariables(out, ctx);
            } catch (e) { }
        } else if (ctx) {
            if (ctx.name1) out = out.replace(/\{\{user\}\}/gi, ctx.name1);
            if (ctx.name2) out = out.replace(/\{\{char\}\}/gi, ctx.name2);
        }
        return out;
    }

    function formatPromptText(rawContent) {
        const trimmed = String(rawContent || '').trim();
        if (!trimmed) return '';
        const cfg = getConfig();
        const tpl = (typeof cfg.directorTemplate === 'string' && cfg.directorTemplate.trim())
            ? cfg.directorTemplate
            : DEFAULT_TEMPLATE;
        const assembled = tpl.includes('{{content}}')
            ? tpl.replace(/\{\{content\}\}/g, trimmed)
            : `${tpl}\n${trimmed}`;
        return resolvePlaceholders(assembled).trim();
    }

    // 只要有非空输入即启用，无输入即不启用（仍遵循插件全局主开关）
    function isActive() {
        const cfg = getConfig();
        return Boolean(
            cfg.masterSwitch !== false &&
            typeof state.content === 'string' &&
            state.content.trim().length > 0 &&
            hasActiveChat()
        );
    }

    // ==================== SillyTavern setExtensionPrompt（默认触发世界书绿灯） ====================

    function clearExtensionPrompt() {
        const ctx = getCtx();
        if (!ctx || typeof ctx.setExtensionPrompt !== 'function') return;
        try {
            // position = -1 (NONE), scan = false
            ctx.setExtensionPrompt(PROMPT_KEY, '', -1, 0, false, 0);
        } catch (e) {
            console.warn('⚠️ [DirectorManager] 清理 extensionPrompt 失败:', e);
        }
    }

    function syncExtensionPrompt() {
        const ctx = getCtx();
        if (!ctx || typeof ctx.setExtensionPrompt !== 'function') return;

        // 注意：后台自动总结/批量填表期间（window.isSummarizing）仍保持注册，由 filter 与 inj(ev) 在总结请求中动态屏蔽，
        // 避免用户在后台总结期间输入导演便签后 extensionPrompt 被清空、总结结束也未恢复。
        if (!isActive()) {
            clearExtensionPrompt();
            return;
        }

        const formatted = formatPromptText(state.content);
        if (!formatted) {
            clearExtensionPrompt();
            return;
        }

        const position = 1; // extension_prompt_types.IN_CHAT
        const depth = getEffectiveDepth();
        const scan = true; // 始终开启世界书绿灯关键词扫描
        const role = getEffectiveRole() === 'user' ? 1 : 0; // 0=SYSTEM, 1=USER
        const filter = () => {
            const c = getConfig();
            return !window.isSummarizing && c.masterSwitch !== false && Boolean(state.content.trim());
        };

        try {
            ctx.setExtensionPrompt(PROMPT_KEY, formatted, position, depth, scan, role, filter);
        } catch (e) {
            console.warn('⚠️ [DirectorManager] 同步 setExtensionPrompt 失败:', e);
        }
    }

    // ==================== 历史指令记录（最多10条，去重MRU） ====================

    function pushHistory(content, mode) {
        const trimmed = String(content || '').trim();
        if (!trimmed) return;
        const now = Date.now();
        const normalizedMode = mode === 'persistent' ? 'persistent' : 'once';

        // 去重：若历史中已存在相同指令，将其移至最前并更新时间
        const existingIdx = state.history.findIndex(item => item && item.content.trim() === trimmed);
        if (existingIdx !== -1) {
            const existing = state.history.splice(existingIdx, 1)[0];
            existing.mode = normalizedMode;
            existing.consumedAt = now;
            state.history.unshift(existing);
            return;
        }

        state.history.unshift({
            id: `${now}_${Math.random().toString(36).slice(2, 7)}`,
            content: trimmed,
            mode: normalizedMode,
            createdAt: now,
            consumedAt: now
        });
        if (state.history.length > MAX_HISTORY) {
            state.history.length = MAX_HISTORY;
        }
    }

    // ==================== 单轮生命周期 & Swipe / 重生成保护 ====================

    function consumeOnceNote(reason = 'next_turn') {
        const trimmed = String(state.content || '').trim();
        if (trimmed) {
            pushHistory(trimmed, 'once');
        }
        state.content = '';
        state.armedFloor = null;
        state.armedUserSig = null;
        state.armedCompleted = false;
        state.armedReplyIndex = null;
        inFlightGen = false;
        clearExtensionPrompt();
        persistState(true);
        refreshUI();
        console.log(`🎬 [DirectorManager] 单轮导演便签已消费并归档 (${reason})`);
    }

    function maybeConsumeBeforeNewTurn() {
        // 只有「已经由 AI 真实完成过至少一次回复（armedCompleted === true）」的单轮便签，
        // 才允许在进入下一轮新消息时自动消费；尚未真正发给 AI 的便签绝对不允许被提前清空！
        if (state.mode !== 'once' || state.armedFloor === null || !state.armedCompleted || !state.content.trim()) {
            return false;
        }
        const ctx = getCtx();
        if (!ctx || !Array.isArray(ctx.chat)) return false;
        const lastUser = getLastUserInfo(ctx.chat);
        if (lastUser && lastUser.index > state.armedFloor) {
            consumeOnceNote('next_turn');
            return true;
        }
        return false;
    }

    function onUserMessageSent() {
        if (window.isSummarizing) return;
        const consumed = maybeConsumeBeforeNewTurn();
        if (!consumed) {
            // 若本轮刚上膛尚未完成 AI 回复且 USER_MESSAGE_RENDERED 晚于 GENERATION_STARTED 到达，同步更新 armedFloor 到新楼层
            if (state.mode === 'once' && state.armedFloor !== null && !state.armedCompleted && inFlightGen) {
                const ctx = getCtx();
                const lastUser = getLastUserInfo(ctx && Array.isArray(ctx.chat) ? ctx.chat : []);
                if (lastUser && lastUser.index > state.armedFloor) {
                    state.armedFloor = lastUser.index;
                    state.armedUserSig = lastUser.sig;
                    persistState(false);
                }
            }
            syncExtensionPrompt();
        }
    }

    function isNonDialogueGeneration(type, options, dryRun) {
        if (dryRun || window.isSummarizing) return true;
        if (type === 'quiet' || type === 'impersonate') return true;
        if (options && typeof options === 'object') {
            if (options.quiet_prompt || options.skipWIAN || options.automatic_trigger) return true;
        }
        return false;
    }

    function onBeforeGenerate(type, options, dryRun) {
        // 忽略演练、后台静默生成、总结任务、代写用户输入(impersonate)及第三方 quiet/skipWIAN 触发，避免误上膛或误消费
        if (isNonDialogueGeneration(type, options, dryRun)) return;
        const cfg = getConfig();
        if (cfg.masterSwitch === false) {
            clearExtensionPrompt();
            return;
        }

        const trimmed = String(state.content || '').trim();
        if (!trimmed) {
            inFlightGen = false;
            clearExtensionPrompt();
            return;
        }

        if (state.mode === 'once') {
            const ctx = getCtx();
            const chat = ctx && Array.isArray(ctx.chat) ? ctx.chat : [];
            const lastUser = getLastUserInfo(chat);
            const isSameTurnRetry = type === 'swipe' || type === 'regenerate' || type === 'continue';

            if (state.armedFloor !== null) {
                // 1. 已完成过上一轮回复，且用户发了新楼层消息 -> 立刻消费上一轮单轮便签（赶在世界书扫描前）
                if (state.armedCompleted && lastUser && lastUser.index > state.armedFloor) {
                    consumeOnceNote('next_turn');
                    return;
                }
                // 2. 已完成过上一轮回复，且本次不是重试/Swipe/继续，而是空发送让 AI 续演新楼层或群聊下一角色发言 -> 消费
                if (!isSameTurnRetry && state.armedCompleted) {
                    consumeOnceNote('next_ai_turn');
                    return;
                }
                // 3. 同一轮的 Swipe / Regenerate / Continue，或上一轮 API 报错未完成后的重试 -> 保留并标记本轮在途
                if (lastUser && !state.armedCompleted && lastUser.index > state.armedFloor) {
                    state.armedFloor = lastUser.index;
                    state.armedUserSig = lastUser.sig;
                }
                inFlightGen = true;
                syncExtensionPrompt();
                refreshUI();
                return;
            }

            // 首次为本轮上膛：绑定当前最后一条用户消息楼层，标记为在途真实生成，并记录到历史指令
            state.armedFloor = lastUser ? lastUser.index : Math.max(0, chat.length - 1);
            state.armedUserSig = lastUser ? lastUser.sig : null;
            state.armedCompleted = false;
            state.armedReplyIndex = null;
            inFlightGen = true;
            pushHistory(trimmed, 'once');
            persistState(false);
            syncExtensionPrompt();
            refreshUI();
            return;
        }

        // 常驻模式：记录到历史指令（MRU 去重）并同步
        pushHistory(trimmed, 'persistent');
        persistState(false);
        syncExtensionPrompt();
        refreshUI();
    }

    function onCharacterMessageRendered(messageId, type) {
        if (window.isSummarizing || type === 'first_message') return;
        const trimmed = String(state.content || '').trim();
        // 严格防误触：绝不把“上一轮 AI 正在流式输出/重绘时用户刚敲的新便签”错误标记为已完成！
        // 只有本轮真实经过 onBeforeGenerate / handlePromptInjection 上膛发送过的便签（inFlightGen === true）才可转为已完成。
        if (state.mode === 'once' && trimmed && inFlightGen && state.armedFloor !== null) {
            const ctx = getCtx();
            const chat = ctx && Array.isArray(ctx.chat) ? ctx.chat : [];
            inFlightGen = false;
            state.armedCompleted = true;
            state.armedReplyIndex = Number.isInteger(messageId) ? messageId : Math.max(0, chat.length - 1);
            persistState(false);
        }
        refreshUI();
    }

    function onHistoryMutated() {
        const ctx = getCtx();
        if (!ctx || !Array.isArray(ctx.chat)) return;
        if (state.armedFloor !== null) {
            const lastUser = getLastUserInfo(ctx.chat);
            if (!lastUser || lastUser.index < state.armedFloor) {
                state.armedFloor = null;
                state.armedUserSig = null;
                state.armedCompleted = false;
                state.armedReplyIndex = null;
                inFlightGen = false;
                persistState(false);
                syncExtensionPrompt();
            } else if (state.armedReplyIndex !== null && ctx.chat.length <= state.armedReplyIndex) {
                // 用户手动删掉了刚生成的 AI 回复楼层：解除 completed，使后续重发/重试仍能触发便签
                state.armedCompleted = false;
                state.armedReplyIndex = null;
                persistState(false);
                syncExtensionPrompt();
            }
        }
        refreshUI();
    }

    // ==================== inj(ev) 宏锚点、去重与兜底注入 ====================

    function computeFallbackInsertIndex(chat, depth) {
        if (!Array.isArray(chat) || chat.length === 0) return 0;

        // 保护末尾 Assistant Prefill：永远不要插在 Prefill 后面
        let effectiveEnd = chat.length;
        if (effectiveEnd > 0 && chat[effectiveEnd - 1] && chat[effectiveEnd - 1].role === 'assistant') {
            effectiveEnd = effectiveEnd - 1;
        }

        if (depth === 0) {
            // Depth 0：紧贴最后一条 user 消息之后（Prefill 之前）
            for (let i = effectiveEnd - 1; i >= 0; i--) {
                if (chat[i] && chat[i].role === 'user') {
                    return Math.min(effectiveEnd, i + 1);
                }
            }
            return effectiveEnd;
        }

        if (depth === 1) {
            // Depth 1（默认）：紧贴最后一条 user 消息之前
            for (let i = effectiveEnd - 1; i >= 0; i--) {
                if (chat[i] && chat[i].role === 'user') {
                    return i;
                }
            }
            return effectiveEnd;
        }

        // 自定义深度 N：从末尾倒数 N 条消息（不超过 effectiveEnd）
        return Math.max(0, effectiveEnd - depth);
    }

    function handlePromptInjection(ev, helpers) {
        if (!ev || !Array.isArray(ev.chat)) return;

        const {
            getPrimaryTextFromMessage,
            setPrimaryTextToMessage,
            cloneSplitMessage,
            isAnchorMessageAllowed,
            phoneSignal
        } = helpers;

        const stripDirectorMacro = () => {
            for (let i = ev.chat.length - 1; i >= 0; i--) {
                const text = getPrimaryTextFromMessage(ev.chat[i]);
                if (!text || !text.includes(MACRO_TOKEN)) continue;
                const cleaned = text.split(MACRO_TOKEN).join('');
                setPrimaryTextToMessage(ev.chat[i], cleaned);
                if (cleaned.trim() === '') {
                    ev.chat.splice(i, 1);
                }
            }
        };

        const removeNativeInjectedCopy = (formattedText) => {
            if (!formattedText) return false;
            const normTarget = formattedText.trim();
            let removed = false;
            for (let i = ev.chat.length - 1; i >= 0; i--) {
                const msg = ev.chat[i];
                if (!msg || msg.isGaigaiDirector) continue;
                const text = getPrimaryTextFromMessage(msg);
                if (!text) continue;
                if (text.trim() === normTarget) {
                    ev.chat.splice(i, 1);
                    removed = true;
                } else if (text.includes(normTarget)) {
                    const stripped = text.split(normTarget).join('').replace(/\n{3,}/g, '\n\n').trim();
                    if (stripped) {
                        setPrimaryTextToMessage(msg, stripped);
                    } else {
                        ev.chat.splice(i, 1);
                    }
                    removed = true;
                }
            }
            return removed;
        };

        const formattedText = formatPromptText(state.content);

        // 1. 总结 / 追溯 / 手机小剧场 / 无输入：彻底屏蔽并清洗
        if (window.isSummarizing || phoneSignal || !isActive() || !formattedText) {
            stripDirectorMacro();
            if (formattedText) {
                removeNativeInjectedCopy(formattedText);
            }
            return;
        }

        // 若单轮便签在进入 inj(ev) 前尚未上膛，兜底检查推进与上膛（并标记本轮在途）
        if (state.mode === 'once') {
            if (maybeConsumeBeforeNewTurn()) {
                stripDirectorMacro();
                removeNativeInjectedCopy(formattedText);
                return;
            }
            const ctx = getCtx();
            const lastUser = getLastUserInfo(ctx && Array.isArray(ctx.chat) ? ctx.chat : []);
            if (state.armedFloor === null) {
                state.armedFloor = lastUser ? lastUser.index : Math.max(0, ((ctx && ctx.chat) ? ctx.chat.length : 1) - 1);
                state.armedUserSig = lastUser ? lastUser.sig : null;
                state.armedCompleted = false;
                state.armedReplyIndex = null;
                pushHistory(state.content, 'once');
                persistState(false);
            } else if (!state.armedCompleted && lastUser && lastUser.index > state.armedFloor) {
                state.armedFloor = lastUser.index;
                state.armedUserSig = lastUser.sig;
                persistState(false);
            }
            inFlightGen = true;
        }

        // 2. 扫描是否存在允许替换的 {{DIRECTOR_NOTE}} 宏锚点
        let anchorIndex = -1;
        for (let i = 0; i < ev.chat.length; i++) {
            const text = getPrimaryTextFromMessage(ev.chat[i]);
            if (!text || !text.includes(MACRO_TOKEN)) continue;

            const allowed = typeof isAnchorMessageAllowed === 'function'
                ? isAnchorMessageAllowed(ev.chat[i], text)
                : true;

            if (!allowed) {
                const cleaned = text.split(MACRO_TOKEN).join('');
                setPrimaryTextToMessage(ev.chat[i], cleaned);
                if (cleaned.trim() === '') ev.chat[i]._toDelete = true;
                continue;
            }

            if (anchorIndex === -1) {
                anchorIndex = i;
            } else {
                const cleaned = text.split(MACRO_TOKEN).join('');
                setPrimaryTextToMessage(ev.chat[i], cleaned);
            }
        }

        if (anchorIndex !== -1) {
            const targetMsg = ev.chat[anchorIndex];
            removeNativeInjectedCopy(formattedText);
            const newAnchorIdx = ev.chat.indexOf(targetMsg);
            if (newAnchorIdx !== -1) {
                const rawText = getPrimaryTextFromMessage(ev.chat[newAnchorIdx]);
                const pos = rawText.indexOf(MACRO_TOKEN);
                const preText = rawText.substring(0, pos).trim();
                const postText = rawText.substring(pos + MACRO_TOKEN.length).trim();
                const originalMsg = ev.chat[newAnchorIdx];
                const newMessages = [];

                if (preText && typeof cloneSplitMessage === 'function') {
                    newMessages.push(cloneSplitMessage(originalMsg, preText));
                }
                newMessages.push({
                    role: originalMsg.role || getEffectiveRole(),
                    name: 'SYSTEM (导演便签)',
                    content: formattedText,
                    isGaigaiDirector: true
                });
                if (postText && typeof cloneSplitMessage === 'function') {
                    newMessages.push(cloneSplitMessage(originalMsg, postText));
                }

                ev.chat.splice(newAnchorIdx, 1, ...newMessages);
                console.log('🎬 [DirectorManager] 已通过 {{DIRECTOR_NOTE}} 宏锚点注入导演便签');
            }
            return;
        }

        // 3. 无宏锚点：检查 SillyTavern 是否已通过 setExtensionPrompt 注入（兼容酒馆宏展开如 {{random}} / {{getvar}}）
        const normTarget = formattedText.trim();
        const ctxForSub = getCtx();
        const subTarget = (ctxForSub && typeof ctxForSub.substituteParams === 'function')
            ? String(ctxForSub.substituteParams(formattedText) || '').trim()
            : '';
        const hasDynamicMacro = /\{\{[^}]+\}\}/.test(state.content);
        const tplHead = String(getConfig().directorTemplate || DEFAULT_TEMPLATE).split('{{content}}')[0].trim();

        let alreadyInjected = false;
        for (let i = 0; i < ev.chat.length; i++) {
            const msg = ev.chat[i];
            if (!msg) continue;
            if (msg.identifier === PROMPT_KEY) {
                msg.isGaigaiDirector = true;
                alreadyInjected = true;
                break;
            }
            const text = getPrimaryTextFromMessage(msg);
            if (!text) continue;
            if (
                text.includes(normTarget) ||
                (subTarget && text.includes(subTarget)) ||
                (hasDynamicMacro && tplHead && text.includes(tplHead))
            ) {
                msg.isGaigaiDirector = true;
                alreadyInjected = true;
                break;
            }
        }

        if (alreadyInjected) {
            console.log('🎬 [DirectorManager] 导演便签已由 setExtensionPrompt 原生注入（支持世界书绿灯）');
            return;
        }

        // 4. 兜底注入（兼容旧版酒馆或直接 Fetch 链路）
        const insertIdx = computeFallbackInsertIndex(ev.chat, getEffectiveDepth());
        ev.chat.splice(insertIdx, 0, {
            role: getEffectiveRole(),
            name: 'SYSTEM (导演便签)',
            content: formattedText,
            isGaigaiDirector: true
        });
        console.log(`🎬 [DirectorManager] 已执行兜底注入 (位置 #${insertIdx}, Depth=${getEffectiveDepth()})`);
    }

    // ==================== 用户操作 API ====================

    function setContent(nextContent, options = {}) {
        const text = String(nextContent || '');
        const changed = text !== state.content;
        state.content = text;
        if (options.resetArmed !== false && changed) {
            state.armedFloor = null;
            state.armedUserSig = null;
            state.armedCompleted = false;
            state.armedReplyIndex = null;
            inFlightGen = false;
        }
        syncExtensionPrompt();
        persistState(Boolean(options.immediate));
        refreshUI(options.skipTextareaSync ? { skipBarTextarea: true, skipModalTextarea: true } : {});
    }

    function setMode(nextMode) {
        const normalized = nextMode === 'persistent' ? 'persistent' : 'once';
        if (state.mode === normalized) return;
        state.mode = normalized;
        state.armedFloor = null;
        state.armedUserSig = null;
        state.armedCompleted = false;
        state.armedReplyIndex = null;
        inFlightGen = false;
        syncExtensionPrompt();
        persistState(true);
        refreshUI();
    }

    function clearNote(archive = true) {
        const trimmed = String(state.content || '').trim();
        if (archive && trimmed) {
            pushHistory(trimmed, state.mode);
        }
        state.content = '';
        state.armedFloor = null;
        state.armedUserSig = null;
        state.armedCompleted = false;
        state.armedReplyIndex = null;
        inFlightGen = false;
        syncExtensionPrompt();
        persistState(true);
        refreshUI();
    }

    // 点击历史快捷条项：直接填入（若当前是空或上一轮已触发待清则直接替换；若正在编辑其他内容则替换并保留旧内容到历史）
    function applyHistoryItem(id, targetMode = null) {
        const item = state.history.find(h => h.id === id);
        if (!item) return;
        const prev = String(state.content || '').trim();
        if (prev && prev !== item.content.trim()) {
            pushHistory(prev, state.mode);
        }
        if (targetMode) {
            state.mode = targetMode === 'persistent' ? 'persistent' : 'once';
        }
        state.content = item.content;
        state.armedFloor = null;
        state.armedUserSig = null;
        state.armedCompleted = false;
        state.armedReplyIndex = null;
        inFlightGen = false;
        syncExtensionPrompt();
        persistState(true);
        refreshUI();
    }

    function deleteHistoryItem(id) {
        state.history = state.history.filter(h => h.id !== id);
        persistState(true);
        refreshUI();
    }

    function clearHistory() {
        state.history = [];
        persistState(true);
        refreshUI();
    }

    function getStatusInfo() {
        const cfg = getConfig();
        const trimmed = String(state.content || '').trim();
        if (cfg.masterSwitch === false) {
            return { kind: 'disabled', badge: '已休眠', hint: '记忆插件主开关已休眠' };
        }
        if (!trimmed) {
            return { kind: 'empty', badge: '未启用', hint: '输入指令即生效' };
        }
        if (state.mode === 'persistent') {
            return { kind: 'persistent', badge: '常驻生效', hint: trimmed };
        }
        if (state.armedFloor !== null && state.armedCompleted) {
            return { kind: 'armed', badge: '本轮已触发 · 下轮自动清', hint: trimmed };
        }
        return { kind: 'once', badge: '单轮生效', hint: trimmed };
    }

    // ==================== UI 1：聊天输入框上方折叠条 ====================

    function buildHistoryChipsHtml(historyList) {
        if (!Array.isArray(historyList) || historyList.length === 0) {
            return '';
        }
        return historyList.slice(0, MAX_HISTORY).map(item => {
            const label = truncateChipLabel(item.content, CHIP_PREVIEW_LEN);
            return `<button type="button" class="gg-dir-chip" data-hist-id="${escHtml(item.id)}" title="${escHtml(item.content)}">${escHtml(label)}</button>`;
        }).join('');
    }

    const scrollHideTimers = new WeakMap();

    function clearAllScrollIndicators($bar) {
        if (!$bar || !$bar.length) return;
        $bar.find('.gg-dir-pane, #gg-dir-bar-input').each(function () {
            const timer = scrollHideTimers.get(this);
            if (timer) {
                clearTimeout(timer);
                scrollHideTimers.delete(this);
            }
            if (this && this.classList) {
                this.classList.remove('gg-is-scrolling');
            }
        });
    }

    function bindAutoHideScrollbar($bar) {
        if (!$bar || !$bar.length) return;
        $bar.find('.gg-dir-pane, #gg-dir-bar-input').each(function () {
            const el = this;
            if (!el || typeof el.addEventListener !== 'function') return;
            el.addEventListener('scroll', () => {
                if (el.scrollHeight <= el.clientHeight + 1) {
                    el.classList.remove('gg-is-scrolling');
                    return;
                }
                el.classList.add('gg-is-scrolling');
                const prevTimer = scrollHideTimers.get(el);
                if (prevTimer) clearTimeout(prevTimer);
                const nextTimer = setTimeout(() => {
                    el.classList.remove('gg-is-scrolling');
                    scrollHideTimers.delete(el);
                }, 700);
                scrollHideTimers.set(el, nextTimer);
            }, { passive: true });
        });
    }

    function setBarCollapsed(collapsed) {
        const cfg = getConfig();
        const next = Boolean(collapsed);
        if (Boolean(cfg.directorBarCollapsed) === next) return;
        cfg.directorBarCollapsed = next;
        saveGlobalConfig(false);
        if (next && typeof $ !== 'undefined') {
            clearAllScrollIndicators($('#gg-director-bar'));
            if (typeof document !== 'undefined' && document.activeElement) {
                const $drawer = $('#gg-dir-bar-drawer');
                if ($drawer.length && $drawer[0] && $drawer[0].contains(document.activeElement)) {
                    document.activeElement.blur();
                }
            }
        }
        refreshQuickBar();
        if (!next && activeBarTab === 'preview') {
            refreshPreviewPanel(false);
        } else if (!next && activeBarTab === 'api') {
            window.Gaigai.ApiSwitcher?.refreshPanel?.();
        } else if (!next && activeBarTab === 'retry') {
            window.Gaigai.AutoRetry?.refreshPanel?.();
        }
    }

    function setActiveBarTab(tabName) {
        const nextTab = (tabName === 'preview' || tabName === 'api' || tabName === 'retry') ? tabName : 'director';
        activeBarTab = nextTab;
        if (typeof $ !== 'undefined') {
            clearAllScrollIndicators($('#gg-director-bar'));
        }
        refreshQuickBar();
        if (nextTab === 'preview') {
            refreshPreviewPanel(false);
        } else if (nextTab === 'api') {
            window.Gaigai.ApiSwitcher?.refreshPanel?.();
        } else if (nextTab === 'retry') {
            window.Gaigai.AutoRetry?.refreshPanel?.();
        }
    }

    function schedulePreviewRefreshIfVisible() {
        const cfg = getConfig();
        if (cfg.directorBarCollapsed || activeBarTab !== 'preview') return;
        if (previewDebounceTimer) clearTimeout(previewDebounceTimer);
        previewDebounceTimer = setTimeout(() => {
            previewDebounceTimer = null;
            const c = getConfig();
            if (!c.directorBarCollapsed && activeBarTab === 'preview') {
                refreshPreviewPanel(false);
            }
        }, 450);
    }

    function bindSendTextareaPreviewHook() {
        if (sendTextareaBound || typeof $ === 'undefined') return;
        const $ta = $('#send_textarea');
        if (!$ta.length) return;
        // 仅当预览页签展开时才触发防抖预测，折叠态或导演页签下完全 0 消耗
        $ta.off('input.ggStatusPreview').on('input.ggStatusPreview', () => {
            schedulePreviewRefreshIfVisible();
        });
        sendTextareaBound = true;
    }

    function buildEntriesListHtml(entries, isPredicted) {
        const sp = window.Gaigai.StatusPreview;
        if (!Array.isArray(entries) || entries.length === 0) {
            return `<div class="gg-stat-empty">${isPredicted ? '当前输入与最近对话未命中任何世界书条目' : '上一轮未记录到激活的世界书条目'}</div>`;
        }
        return entries.map(item => {
            const lamp = item.constant ? '🔵' : '🟢';
            const srcClass = item.source === '导演便签'
                ? 'is-director'
                : (item.source === '输入框' ? 'is-draft' : (item.constant ? 'is-blue' : ''));
            const probBadge = (isPredicted && item.probability !== undefined && item.probability < 100)
                ? `<span class="gg-stat-pill is-warn">概率${item.probability}%</span>`
                : '';
            const keyHint = item.matchedKey ? ` title="命中关键词: ${escHtml(item.matchedKey)}"` : '';
            return `
            <div class="gg-stat-entry"${keyHint}>
                <span class="gg-stat-entry-lamp">${lamp}</span>
                <span class="gg-stat-entry-title">${escHtml(item.title)}</span>
                <span class="gg-stat-entry-book">${escHtml(item.world)}</span>
                <span class="gg-stat-pill ${srcClass}">${escHtml(item.source)}</span>
                ${probBadge}
                <span class="gg-stat-entry-tk">${sp.formatTokenCount(item.tokens)}</span>
            </div>`;
        }).join('');
    }

    async function refreshPreviewPanel(forceRefreshBooks = false) {
        if (typeof $ === 'undefined') return;
        const sp = window.Gaigai.StatusPreview;
        const $pane = $('#gg-dir-pane-preview');
        if (!sp || !$pane.length) return;

        const cfg = getConfig();
        if (cfg.directorBarCollapsed || activeBarTab !== 'preview') return;

        const seq = ++previewRefreshSeq;
        const lastSent = sp.getLastSentSnapshot();
        const pred = await sp.computePrediction({ forceRefreshBooks });
        if (seq !== previewRefreshSeq) return;

        const fmtTk = sp.formatTokenCount;
        const fmtDelta = sp.formatDeltaTokens;

        // 卡片1：最新已发送（实测）
        let sentBodyHtml = '';
        if (lastSent && lastSent.hasData) {
            const bd = lastSent.breakdown;
            const parts = [
                `系统/书 ${fmtTk(bd.systemAndWorld)}`,
                `记忆 ${fmtTk(bd.memory)}`,
                `对话 ${fmtTk(bd.history)}`
            ];
            if (bd.director > 0) parts.push(`导演 ${fmtTk(bd.director)}`);
            if (bd.vector > 0) parts.push(`向量 ${fmtTk(bd.vector)}`);
            sentBodyHtml = `
                <div class="gg-stat-card-num-row">
                    <span class="gg-stat-big-num">${fmtTk(lastSent.totalTokens)}</span>
                    <span class="gg-stat-tag">${lastSent.exactTokens ? '实测精确' : '实测估算'}</span>
                </div>
                <div class="gg-stat-sub">${parts.join(' · ')}</div>
                <div class="gg-stat-card-ft">
                    <span>🔵 ${lastSent.blueCount} · 🟢 ${lastSent.greenCount}</span>
                    <button type="button" id="gg-stat-open-probe" class="gg-dir-mini-btn" title="查看上一轮完整请求探针">
                        <i class="fa-solid fa-magnifying-glass"></i> 探针
                    </button>
                </div>`;
        } else {
            sentBodyHtml = `
                <div class="gg-stat-card-num-row">
                    <span class="gg-stat-big-num is-muted">尚未发送</span>
                </div>
                <div class="gg-stat-sub">发出第一条消息后自动记录实测 Token 与世界书触发明细</div>`;
        }

        // 卡片2：本次发送（预测）
        const pbd = pred.breakdown;
        const deltaStr = fmtDelta(pred.deltaTokens);
        const deltaClass = pred.deltaTokens > 0 ? 'is-up' : (pred.deltaTokens < 0 ? 'is-down' : '');
        const predParts = [
            `${pred.hasCalibratedBaseline ? '基线' : '角色'} ${fmtTk(pbd.baseSystem)}`,
            `世界书 ${fmtTk(pbd.worldInfo)}`,
            `记忆 ${fmtTk(pbd.memory)}`,
            `对话 ${fmtTk(pbd.history)}`
        ];
        if (pbd.draft > 0) predParts.push(`草稿/导演 ${fmtTk(pbd.draft)}`);

        const predBodyHtml = `
            <div class="gg-stat-card-num-row">
                <span class="gg-stat-big-num">~${fmtTk(pred.totalTokens)}</span>
                ${deltaStr ? `<span class="gg-stat-delta ${deltaClass}">${escHtml(deltaStr)}</span>` : ''}
                ${!pred.hasCalibratedBaseline ? '<span class="gg-stat-tag" title="首轮尚未发送过，不含预设模板静态Token">不含预设基线</span>' : ''}
            </div>
            <div class="gg-stat-sub">${predParts.join(' · ')}</div>
            <div class="gg-stat-card-ft">
                <span>🔵 ${pred.blueCount} · 🟢 ${pred.greenCount}${pred.truncatedByBudget ? ' · ⚡已限流' : ''}</span>
                <span>留 ${pred.visibleFloors}/${pred.totalFloors} 楼</span>
            </div>`;

        // 已启用世界书列表（已按占用 Token 从多到少排序）
        const booksHtml = pred.activeBooks.length > 0
            ? pred.activeBooks.map(b =>
                `<span class="gg-stat-book-pill"><span class="gg-stat-book-src">${escHtml(b.sources.join('/'))}</span><span class="gg-stat-book-name">${escHtml(b.name)}</span><span class="gg-stat-book-tk">${fmtTk(b.tokens)}</span></span>`
            ).join('')
            : '<span class="gg-stat-empty-inline">当前未启用世界书</span>';

        const showingPredicted = previewEntriesTab !== 'sent';
        const activeList = showingPredicted ? pred.predictedEntries : (lastSent ? lastSent.activatedEntries : []);

        $pane.html(`
            <div class="gg-stat-grid">
                <div class="gg-stat-card">
                    <div class="gg-stat-card-hd">📤 最新已发送（实测）</div>
                    ${sentBodyHtml}
                </div>
                <div class="gg-stat-card is-predict">
                    <div class="gg-stat-card-hd">🔮 本次发送（预测）</div>
                    ${predBodyHtml}
                </div>
            </div>
            <div class="gg-stat-section">
                <div class="gg-stat-section-hd">📚 启用世界书 (${pred.activeBooks.length})</div>
                <div class="gg-stat-books">${booksHtml}</div>
            </div>
            <div class="gg-stat-section">
                <div class="gg-stat-section-hd">
                    <div class="gg-stat-subtabs">
                        <button type="button" class="gg-stat-subtab ${showingPredicted ? 'is-selected' : ''}" data-entries-tab="predicted">
                            🔮 预计点亮 (${pred.predictedEntries.length})
                        </button>
                        <button type="button" class="gg-stat-subtab ${!showingPredicted ? 'is-selected' : ''}" data-entries-tab="sent">
                            📤 上轮实测 (${lastSent ? lastSent.activatedEntries.length : 0})
                        </button>
                    </div>
                </div>
                <div class="gg-stat-entries">${buildEntriesListHtml(activeList, showingPredicted)}</div>
            </div>
        `);

        $pane.find('#gg-stat-open-probe').on('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            setBarCollapsed(true);
            if (window.Gaigai.DebugManager && typeof window.Gaigai.DebugManager.showLastRequest === 'function') {
                window.Gaigai.DebugManager.showLastRequest();
            }
        });

        $pane.find('.gg-stat-subtab').on('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            previewEntriesTab = $(this).data('entries-tab') === 'sent' ? 'sent' : 'predicted';
            refreshPreviewPanel(false);
        });
    }

    function bindOutsideClickAutoCollapse() {
        if (outsideClickBound || typeof $ === 'undefined' || typeof document === 'undefined') return;
        try {
            $(document).off('pointerdown.ggDirectorOutside').on('pointerdown.ggDirectorOutside', (e) => {
                const cfg = getConfig();
                if (cfg.directorBarCollapsed) return;
                const $bar = $('#gg-director-bar');
                if (!$bar.length || !$bar.is(':visible')) return;
                const target = e.target;
                if (target && $(target).closest('#gg-director-bar, #gg-api-dialog-ov, #gg-retry-toast, .g-ov').length > 0) return;
                setBarCollapsed(true);
            });
            outsideClickBound = true;
        } catch (e) { }
    }

    function mountQuickBar() {
        if (typeof $ === 'undefined' || typeof document === 'undefined') return;
        const cfg = getConfig();

        const shouldShow = Boolean(cfg.masterSwitch !== false && cfg.directorShowBar !== false && hasActiveChat());
        let $bar = $('#gg-director-bar');

        if (!shouldShow) {
            if ($bar.length) $bar.hide();
            return;
        }

        if ($bar.length === 0) {
            const $sendForm = $('#send_form');
            const $anchor = $sendForm.length ? $sendForm : $('#send_textarea').closest('form');
            if (!$anchor.length) return;

            const html = `
            <div id="gg-director-bar" class="gg-dir-bar is-collapsed">
                <button type="button" class="gg-dir-bar-hd" id="gg-dir-bar-hd" title="点击展开/折叠导演便签与状态预览" aria-expanded="false">
                    <span class="gg-dir-hd-center">
                        <i id="gg-dir-bar-chevron-icon" class="fa-solid fa-chevron-up gg-dir-hd-chevron"></i>
                        <span id="gg-dir-hd-badge" class="gg-dir-badge is-empty" style="display:none;"></span>
                        <span id="gg-dir-preview" class="gg-dir-preview" style="display:none;"></span>
                        <span id="gg-dir-hd-token" class="gg-dir-hd-token" style="display:none;"></span>
                    </span>
                </button>
                <div class="gg-dir-bar-drawer" id="gg-dir-bar-drawer" aria-hidden="true">
                <div class="gg-dir-bar-bd" id="gg-dir-bar-bd">
                    <div class="gg-dir-bar-tabs">
                        <button type="button" class="gg-dir-bar-tab is-active" data-tab="director" title="导演便签">
                            <i class="fa-solid fa-clapperboard"></i> 导演
                        </button>
                        <button type="button" class="gg-dir-bar-tab" data-tab="preview" title="Token 与世界书状态">
                            <i class="fa-solid fa-chart-simple"></i> 状态
                        </button>
                        <button type="button" class="gg-dir-bar-tab" data-tab="api" title="API 快切">
                            <i class="fa-solid fa-bolt"></i> API
                        </button>
                        <button type="button" class="gg-dir-bar-tab" data-tab="retry" title="自动重试设置">
                            <i class="fa-solid fa-rotate-right"></i> 重试
                        </button>
                        <div class="gg-dir-ctrl-spacer"></div>
                        <button type="button" id="gg-dir-preview-refresh" class="gg-dir-mini-btn" style="display:none;" title="重新读取世界书并刷新预测">
                            <i class="fa-solid fa-rotate"></i> 刷新
                        </button>
                    </div>
                    <div id="gg-dir-pane-director" class="gg-dir-pane">
                        <div class="gg-dir-bar-controls">
                            <div class="gg-dir-mode-group" role="group" aria-label="导演便签模式">
                                <button type="button" class="gg-dir-mode-btn" data-mode="once" title="仅指导本轮回复；重生成/Swipe保留，发送下轮新消息时自动清空并归档">
                                    <i class="fa-solid fa-bolt"></i> 单轮
                                </button>
                                <button type="button" class="gg-dir-mode-btn" data-mode="persistent" title="每轮持续生效，直到手动清空">
                                    <i class="fa-solid fa-thumbtack"></i> 常驻
                                </button>
                            </div>
                            <span id="gg-dir-status-badge" class="gg-dir-badge is-empty">未启用</span>
                            <div class="gg-dir-ctrl-spacer"></div>
                            <button type="button" id="gg-dir-bar-clear" class="gg-dir-mini-btn" title="清空当前便签（自动存入历史）">
                                <i class="fa-solid fa-eraser"></i> 清空
                            </button>
                        </div>
                        <textarea id="gg-dir-bar-input" class="gg-dir-textarea" rows="2" placeholder="输入导演指令即自动生效（留空则不生效），例如：让神秘商人突然出现并递出密信..."></textarea>
                        <div class="gg-dir-bar-ft">
                            <div class="gg-dir-chips" id="gg-dir-bar-chips"></div>
                            <button type="button" id="gg-dir-bar-manage" class="gg-dir-mini-btn gg-dir-manage-btn" title="打开导演便签管理与历史">
                                <i class="fa-solid fa-sliders"></i> 导演管理
                            </button>
                        </div>
                    </div>
                    <div id="gg-dir-pane-preview" class="gg-dir-pane gg-stat-pane" style="display:none;"></div>
                    <div id="gg-dir-pane-api" class="gg-dir-pane gg-api-pane" style="display:none;"></div>
                    <div id="gg-dir-pane-retry" class="gg-dir-pane gg-retry-pane" style="display:none;"></div>
                </div>
                </div>
            </div>`;

            $anchor.before(html);
            $bar = $('#gg-director-bar');
            bindQuickBarEvents($bar);
            bindOutsideClickAutoCollapse();
            bindSendTextareaPreviewHook();
        }

        $bar.show();
        refreshQuickBar();
    }

    function bindQuickBarEvents($bar) {
        $bar.find('#gg-dir-bar-hd').on('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const cfg = getConfig();
            setBarCollapsed(!cfg.directorBarCollapsed);
            const ctx = getCtx();
            const isMobileView = Boolean(
                (ctx && typeof ctx.isMobile === 'function' && ctx.isMobile()) ||
                (typeof window !== 'undefined' && window.innerWidth <= 768)
            );
            if (!cfg.directorBarCollapsed && activeBarTab === 'director' && !isMobileView) {
                setTimeout(() => {
                    const inputEl = $bar.find('#gg-dir-bar-input')[0];
                    if (inputEl && typeof inputEl.focus === 'function') {
                        try { inputEl.focus({ preventScroll: true }); } catch (_) { inputEl.focus(); }
                    }
                }, 220);
            }
        });

        $bar.find('.gg-dir-bar-tab').on('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            setActiveBarTab($(this).data('tab'));
        });

        $bar.find('#gg-dir-preview-refresh').on('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            refreshPreviewPanel(true);
        });

        $bar.find('#gg-dir-bar-manage').on('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            setBarCollapsed(true);
            showModal(false);
        });

        $bar.find('.gg-dir-mode-btn').on('click', function () {
            setMode($(this).data('mode'));
        });

        $bar.find('#gg-dir-bar-clear').on('click', () => {
            clearNote(true);
        });

        $bar.find('#gg-dir-bar-input').on('input', function () {
            setContent($(this).val(), { skipTextareaSync: true });
        }).on('blur', function () {
            persistState(true);
        });

        $bar.find('#gg-dir-bar-chips').on('click', '.gg-dir-chip', function () {
            const id = String($(this).data('hist-id') || '');
            if (id) {
                applyHistoryItem(id);
                $bar.find('#gg-dir-bar-input').focus();
            }
        });

        bindAutoHideScrollbar($bar);
    }

    function refreshQuickBar(options = {}) {
        if (typeof $ === 'undefined') return;
        const cfg = getConfig();
        const $bar = $('#gg-director-bar');
        const shouldShow = Boolean(cfg.masterSwitch !== false && cfg.directorShowBar !== false && hasActiveChat());

        if (!shouldShow) {
            if ($bar.length) $bar.hide();
            return;
        }
        if (!$bar.length) {
            mountQuickBar();
            return;
        }

        $bar.show();
        const status = getStatusInfo();
        const isCollapsed = Boolean(cfg.directorBarCollapsed);
        const isActiveStatus = status.kind === 'once' || status.kind === 'persistent' || status.kind === 'armed';

        $bar.toggleClass('is-collapsed', isCollapsed);
        $bar.toggleClass('is-active', isActiveStatus);
        $bar.toggleClass('is-dark', Boolean(window.Gaigai.ui && window.Gaigai.ui.darkMode));

        $bar.find('#gg-dir-bar-hd').attr('aria-expanded', isCollapsed ? 'false' : 'true');

        // 展开态内嵌状态徽章
        $bar.find('#gg-dir-status-badge')
            .removeClass('is-empty is-once is-persistent is-armed is-disabled')
            .addClass(`is-${status.kind}`)
            .text(status.badge);

        // 顶部整块手柄：折叠且有内容时顺带显示紧凑状态与预览，空内容时保持极简居中箭头
        const previewText = state.content.trim().replace(/\s+/g, ' ');
        $bar.find('#gg-dir-hd-badge')
            .removeClass('is-empty is-once is-persistent is-armed is-disabled')
            .addClass(`is-${status.kind}`)
            .text(status.badge)
            .toggle(isCollapsed && isActiveStatus);

        $bar.find('#gg-dir-preview')
            .text(isCollapsed && previewText ? previewText : '')
            .toggle(isCollapsed && Boolean(previewText));

        // 顶部折叠条右侧轻量展示最新已发送 Token（纯读缓存，0 实时计算）
        const sp = window.Gaigai.StatusPreview;
        const lastSent = sp && typeof sp.getLastSentSnapshot === 'function' ? sp.getLastSentSnapshot() : null;
        const $hdToken = $bar.find('#gg-dir-hd-token');
        if (isCollapsed && lastSent && lastSent.hasData) {
            $hdToken
                .removeClass('is-warn is-danger')
                .text(sp.formatTokenCount(lastSent.totalTokens))
                .show();
        } else {
            $hdToken.hide();
        }

        // 四页签切换状态
        const isDirectorTab = activeBarTab === 'director';
        const isPreviewTab = activeBarTab === 'preview';
        const isApiTab = activeBarTab === 'api';
        const isRetryTab = activeBarTab === 'retry';
        $bar.find('.gg-dir-bar-tab').each(function () {
            $(this).toggleClass('is-active', $(this).data('tab') === activeBarTab);
        });
        $bar.find('#gg-dir-pane-director').toggle(isDirectorTab);
        $bar.find('#gg-dir-pane-preview').toggle(isPreviewTab);
        $bar.find('#gg-dir-pane-api').toggle(isApiTab);
        $bar.find('#gg-dir-pane-retry').toggle(isRetryTab);
        $bar.find('#gg-dir-preview-refresh').toggle(isPreviewTab);

        $bar.find('.gg-dir-mode-btn').each(function () {
            $(this).toggleClass('is-selected', $(this).data('mode') === state.mode);
        });

        $bar.find('#gg-dir-bar-drawer').attr('aria-hidden', isCollapsed ? 'true' : 'false');

        if (!options.skipBarTextarea) {
            const $input = $bar.find('#gg-dir-bar-input');
            if ($input.val() !== state.content) {
                $input.val(state.content);
            }
        }

        const chipsHtml = buildHistoryChipsHtml(state.history);
        const $chips = $bar.find('#gg-dir-bar-chips');
        $chips.html(chipsHtml);
    }

    // ==================== UI 2：插件弹窗管理页 ====================

    function renderHistoryListHtml() {
        if (!state.history || state.history.length === 0) {
            return `<div class="gg-dir-empty-box">暂无历史导演指令（使用过或清空的指令会自动记录在此，最多保留 ${MAX_HISTORY} 条，同时会显示在快捷条下方方便一键复用）</div>`;
        }
        return state.history.map(item => `
            <div class="gg-dir-history-item" data-id="${escHtml(item.id)}">
                <div class="gg-dir-history-meta">
                    <span class="gg-dir-history-tag ${item.mode === 'persistent' ? 'is-persistent' : 'is-once'}">
                        ${item.mode === 'persistent' ? '📌 常驻' : '⚡ 单轮'}
                    </span>
                    <span class="gg-dir-history-time">${escHtml(formatTime(item.consumedAt || item.createdAt))}</span>
                    <div class="gg-dir-history-ops">
                        <button type="button" class="gg-dir-mini-btn gg-dir-hist-once" data-id="${escHtml(item.id)}" title="填入为单轮便签">单轮复用</button>
                        <button type="button" class="gg-dir-mini-btn gg-dir-hist-pers" data-id="${escHtml(item.id)}" title="填入为常驻便签">常驻复用</button>
                        <button type="button" class="gg-dir-mini-btn is-danger gg-dir-hist-del" data-id="${escHtml(item.id)}" title="删除此条">×</button>
                    </div>
                </div>
                <div class="gg-dir-history-text">${escHtml(item.content)}</div>
            </div>
        `).join('');
    }

    function showModal(showBack = false) {
        if (typeof $ === 'undefined' || typeof window.Gaigai.pop !== 'function') return;

        if (!hasActiveChat()) {
            if (typeof window.Gaigai.customAlert === 'function') {
                window.Gaigai.customAlert('⚠️ 请先进入一个聊天会话，再打开导演便签管理。', '未检测到会话');
            }
            return;
        }

        const cfg = getConfig();
        const status = getStatusInfo();
        const chipsHtml = buildHistoryChipsHtml(state.history);

        const html = `
        <div id="gg-director-modal" class="gg-dir-modal">
            <!-- 1. 当前便签编辑区 -->
            <div class="gg-dir-card">
                <div class="gg-dir-card-hd">
                    <div class="gg-dir-card-title">
                        <i class="fa-solid fa-clapperboard"></i> 当前会话导演便签
                        <span id="gg-dir-modal-badge" class="gg-dir-badge is-${status.kind}">${escHtml(status.badge)}</span>
                    </div>
                    <span class="gg-dir-tip-inline">有内容即自动启用，留空则不生效</span>
                </div>

                <div class="gg-dir-modal-mode-row">
                    <div class="gg-dir-mode-group">
                        <button type="button" class="gg-dir-mode-btn ${state.mode === 'once' ? 'is-selected' : ''}" data-mode="once">
                            <i class="fa-solid fa-bolt"></i> 单轮生效
                        </button>
                        <button type="button" class="gg-dir-mode-btn ${state.mode === 'persistent' ? 'is-selected' : ''}" data-mode="persistent">
                            <i class="fa-solid fa-thumbtack"></i> 常驻生效
                        </button>
                    </div>
                    <span class="gg-dir-tip-inline gg-dir-mode-tip">
                        ${state.mode === 'once'
                            ? '单轮模式：本轮 Swipe / 重生成均保留，发送下一轮新消息前自动归档清空。'
                            : '常驻模式：每轮对话持续生效，直到手动清空或切回单轮。'}
                    </span>
                </div>

                <textarea id="gg-dir-modal-input" class="gg-dir-textarea is-large" rows="4" placeholder="在此输入指导剧情走向、角色行动、氛围节奏的导演便签（留空即停用）...">${escHtml(state.content)}</textarea>

                <div class="gg-dir-chips" id="gg-dir-modal-chips" style="${chipsHtml ? '' : 'display:none;'}">${chipsHtml}</div>

                <div class="gg-dir-btn-row">
                    <button type="button" id="gg-dir-modal-clear" class="gg-dir-btn">
                        <i class="fa-solid fa-eraser"></i> 清空并存入历史
                    </button>
                </div>
            </div>

            <!-- 2. 注入与显示设置 -->
            <div class="gg-dir-card">
                <div class="gg-dir-card-hd">
                    <div class="gg-dir-card-title"><i class="fa-solid fa-sliders"></i> 注入与显示设置（全局）</div>
                </div>

                <div class="gg-dir-setting-grid">
                    <label class="gg-dir-inline-check is-full">
                        <input type="checkbox" id="gg-dir-cfg-showbar" ${cfg.directorShowBar ? 'checked' : ''} />
                        <span>在聊天输入框上方显示快捷折叠条</span>
                    </label>
                </div>

                <div class="gg-dir-form-row">
                    <div class="gg-dir-field">
                        <label for="gg-dir-cfg-pos">默认注入位置（未检测到宏锚点时生效）</label>
                        <select id="gg-dir-cfg-pos" class="gg-dir-select">
                            <option value="before_last_user" ${cfg.directorPositionMode === 'before_last_user' ? 'selected' : ''}>最后一条用户消息前 (Depth 1 · 默认推荐，不破缓存)</option>
                            <option value="after_last_user" ${cfg.directorPositionMode === 'after_last_user' ? 'selected' : ''}>最后一条用户消息后、Prefill 前 (Depth 0 · 强控)</option>
                            <option value="custom" ${cfg.directorPositionMode === 'custom' ? 'selected' : ''}>自定义深度 (Depth N)</option>
                        </select>
                    </div>
                    <div class="gg-dir-field gg-dir-field-sm" id="gg-dir-cfg-depth-wrap" style="${cfg.directorPositionMode === 'custom' ? '' : 'display:none;'}">
                        <label for="gg-dir-cfg-depth">深度 (Depth)</label>
                        <input type="number" id="gg-dir-cfg-depth" class="gg-dir-input" min="0" max="99" value="${cfg.directorDepth}" />
                    </div>
                    <div class="gg-dir-field gg-dir-field-sm">
                        <label for="gg-dir-cfg-role">消息角色</label>
                        <select id="gg-dir-cfg-role" class="gg-dir-select">
                            <option value="system" ${cfg.directorRole === 'system' ? 'selected' : ''}>System (推荐)</option>
                            <option value="user" ${cfg.directorRole === 'user' ? 'selected' : ''}>User</option>
                        </select>
                    </div>
                </div>

                <div class="gg-dir-macro-hint">
                    <span>⚓ 进阶用法：在预设或世界书中放入 <code>${MACRO_TOKEN}</code> 可精确指定插入位置；便签默认参与世界书绿灯关键词扫描。</span>
                    <button type="button" id="gg-dir-copy-macro" class="gg-dir-mini-btn">复制宏变量</button>
                </div>

                <div class="gg-dir-field" style="margin-top:10px;">
                    <div class="gg-dir-field-hd">
                        <label for="gg-dir-cfg-tpl">指令包装模板（使用 <code>{{content}}</code> 代表便签正文）</label>
                        <button type="button" id="gg-dir-reset-tpl" class="gg-dir-mini-btn">恢复默认</button>
                    </div>
                    <textarea id="gg-dir-cfg-tpl" class="gg-dir-textarea" rows="3">${escHtml(cfg.directorTemplate)}</textarea>
                </div>
            </div>

            <!-- 3. 本会话历史指令（最多10条） -->
            <div class="gg-dir-card">
                <div class="gg-dir-card-hd">
                    <div class="gg-dir-card-title" id="gg-dir-history-title">
                        <i class="fa-solid fa-clock-rotate-left"></i> 历史指令记录 (${state.history.length}/${MAX_HISTORY})
                    </div>
                    <button type="button" id="gg-dir-clear-history" class="gg-dir-mini-btn is-danger">清空历史</button>
                </div>
                <div id="gg-dir-history-list" class="gg-dir-history-list">${renderHistoryListHtml()}</div>
            </div>
        </div>`;

        window.Gaigai.pop('🎬 导演便签', html, showBack);
        setTimeout(bindModalEvents, 30);
    }

    function bindModalEvents() {
        const $modal = $('#gg-director-modal');
        if (!$modal.length) return;

        $modal.find('.gg-dir-mode-btn').on('click', function () {
            setMode($(this).data('mode'));
        });

        $modal.find('#gg-dir-modal-input').on('input', function () {
            setContent($(this).val(), { skipTextareaSync: true });
        }).on('blur', function () {
            persistState(true);
        });

        $modal.find('#gg-dir-modal-chips').on('click', '.gg-dir-chip', function () {
            const id = String($(this).data('hist-id') || '');
            if (id) {
                applyHistoryItem(id);
                $modal.find('#gg-dir-modal-input').focus();
            }
        });

        $modal.find('#gg-dir-modal-clear').on('click', () => {
            clearNote(true);
        });

        // 全局配置项
        $modal.find('#gg-dir-cfg-showbar').on('change', function () {
            const cfg = getConfig();
            cfg.directorShowBar = $(this).is(':checked');
            saveGlobalConfig(true);
            mountQuickBar();
            refreshQuickBar();
        });

        $modal.find('#gg-dir-cfg-pos').on('change', function () {
            const cfg = getConfig();
            cfg.directorPositionMode = $(this).val();
            $modal.find('#gg-dir-cfg-depth-wrap').toggle(cfg.directorPositionMode === 'custom');
            saveGlobalConfig(true);
            syncExtensionPrompt();
        });

        $modal.find('#gg-dir-cfg-depth').on('change input', function () {
            const cfg = getConfig();
            const v = Math.max(0, Math.min(99, Math.floor(Number($(this).val()) || 0)));
            cfg.directorDepth = v;
            saveGlobalConfig(true);
            syncExtensionPrompt();
        });

        $modal.find('#gg-dir-cfg-role').on('change', function () {
            const cfg = getConfig();
            cfg.directorRole = $(this).val() === 'user' ? 'user' : 'system';
            saveGlobalConfig(true);
            syncExtensionPrompt();
        });

        $modal.find('#gg-dir-copy-macro').on('click', () => {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(MACRO_TOKEN).then(() => {
                    if (typeof toastr !== 'undefined') toastr.success(`已复制 ${MACRO_TOKEN}`, '导演便签', { timeOut: 1500 });
                }).catch(() => { });
            }
        });

        $modal.find('#gg-dir-cfg-tpl').on('change blur', function () {
            const cfg = getConfig();
            const val = String($(this).val() || '').trim();
            cfg.directorTemplate = val || DEFAULT_TEMPLATE;
            $(this).val(cfg.directorTemplate);
            saveGlobalConfig(true);
            syncExtensionPrompt();
        });

        $modal.find('#gg-dir-reset-tpl').on('click', () => {
            const cfg = getConfig();
            cfg.directorTemplate = DEFAULT_TEMPLATE;
            $modal.find('#gg-dir-cfg-tpl').val(DEFAULT_TEMPLATE);
            saveGlobalConfig(true);
            syncExtensionPrompt();
            if (typeof toastr !== 'undefined') toastr.info('已恢复默认指令模板', '导演便签', { timeOut: 1500 });
        });

        // 历史记录操作
        $modal.find('#gg-dir-history-list')
            .on('click', '.gg-dir-hist-once', function () {
                applyHistoryItem(String($(this).data('id')), 'once');
                if (typeof toastr !== 'undefined') toastr.success('已填入为单轮导演便签', '导演便签', { timeOut: 1500 });
            })
            .on('click', '.gg-dir-hist-pers', function () {
                applyHistoryItem(String($(this).data('id')), 'persistent');
                if (typeof toastr !== 'undefined') toastr.success('已填入为常驻导演便签', '导演便签', { timeOut: 1500 });
            })
            .on('click', '.gg-dir-hist-del', function () {
                deleteHistoryItem(String($(this).data('id')));
            });

        $modal.find('#gg-dir-clear-history').on('click', () => {
            clearHistory();
        });
    }

    function refreshModalIfOpen(options = {}) {
        if (typeof $ === 'undefined') return;
        const $modal = $('#gg-director-modal');
        if (!$modal.length) return;

        const cfg = getConfig();
        const status = getStatusInfo();

        $modal.find('#gg-dir-modal-badge')
            .removeClass('is-empty is-once is-persistent is-armed is-disabled')
            .addClass(`is-${status.kind}`)
            .text(status.badge);

        $modal.find('.gg-dir-mode-btn').each(function () {
            $(this).toggleClass('is-selected', $(this).data('mode') === state.mode);
        });
        $modal.find('.gg-dir-mode-tip').text(
            state.mode === 'once'
                ? '单轮模式：本轮 Swipe / 重生成均保留，发送下一轮新消息前自动归档清空。'
                : '常驻模式：每轮对话持续生效，直到手动清空或切回单轮。'
        );

        if (!options.skipModalTextarea) {
            const $inp = $modal.find('#gg-dir-modal-input');
            if ($inp.val() !== state.content) {
                $inp.val(state.content);
            }
        }

        const chipsHtml = buildHistoryChipsHtml(state.history);
        $modal.find('#gg-dir-modal-chips').html(chipsHtml).toggle(Boolean(chipsHtml));
        $modal.find('#gg-dir-history-title').html(
            `<i class="fa-solid fa-clock-rotate-left"></i> 历史指令记录 (${state.history.length}/${MAX_HISTORY})`
        );
        $modal.find('#gg-dir-history-list').html(renderHistoryListHtml());
        $modal.find('#gg-dir-cfg-showbar').prop('checked', cfg.directorShowBar !== false);
    }

    function refreshUI(options = {}) {
        refreshQuickBar(options);
        refreshModalIfOpen(options);
    }

    // ==================== 事件注册与初始化 ====================

    function bindSillyTavernEvents() {
        if (eventsBound) return;
        const ctx = getCtx();
        const et = ctx && (ctx.eventTypes || ctx.event_types);
        if (!ctx || !ctx.eventSource || !et) return;

        const es = ctx.eventSource;

        if (et.MESSAGE_SENT) {
            es.on(et.MESSAGE_SENT, () => onUserMessageSent());
        }
        if (et.USER_MESSAGE_RENDERED) {
            es.on(et.USER_MESSAGE_RENDERED, () => onUserMessageSent());
        }
        if (et.GENERATION_STARTED) {
            es.on(et.GENERATION_STARTED, (type, options, dryRun) => onBeforeGenerate(type, options, dryRun));
        }
        if (et.CHARACTER_MESSAGE_RENDERED) {
            es.on(et.CHARACTER_MESSAGE_RENDERED, (id, type) => onCharacterMessageRendered(id, type));
        }
        if (et.MESSAGE_DELETED) {
            es.on(et.MESSAGE_DELETED, () => onHistoryMutated());
        }

        eventsBound = true;
        console.log('✅ [DirectorManager] SillyTavern 生命周期事件已绑定');
    }

    function init() {
        ensureConfigDefaults(window.Gaigai.config_obj);
        // 默认折叠，避免初次打开时占用输入区域空间
        getConfig().directorBarCollapsed = true;
        bindSillyTavernEvents();
        mountQuickBar();
        syncExtensionPrompt();
    }

    // ==================== 挂载到 window.Gaigai.Director ====================

    window.Gaigai.Director = {
        PROMPT_KEY,
        MACRO_TOKEN,
        MAX_HISTORY,
        CHIP_PREVIEW_LEN,
        DEFAULT_TEMPLATE,
        DEFAULT_CONFIG,
        init,
        ensureConfigDefaults,
        exportState,
        loadState,
        resetForChatSwitch,
        cleanupSession,
        getState: () => cloneState(state),
        isActive,
        formatPromptText,
        truncateChipLabel,
        getEffectiveDepth,
        getEffectiveRole,
        syncExtensionPrompt,
        clearExtensionPrompt,
        handlePromptInjection,
        onUserMessageSent,
        onBeforeGenerate,
        onCharacterMessageRendered,
        onHistoryMutated,
        setContent,
        setMode,
        clearNote,
        applyHistoryItem,
        deleteHistoryItem,
        clearHistory,
        setBarCollapsed,
        setActiveBarTab,
        refreshPreviewPanel,
        mountQuickBar,
        refreshUI,
        showModal
    };

    console.log('🎬 [DirectorManager] 导演便签模块加载完成');
})();
