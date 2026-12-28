// ========================================================================
// 🎬 导演便签管理器 - Director Note Manager for ST-Memory-Context
// 支持：单轮（带 Swipe/重生成保护）/ 常驻、世界书绿灯扫描 (scan: true)、
//      {{DIRECTOR_NOTE}} 宏锚点、输入框上方折叠条 & 插件弹窗管理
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
    const MAX_HISTORY = 30;

    const DEFAULT_TEMPLATE = `【导演便签】\n{{content}}\n（仅用于引导本轮叙事走向，请自然融入剧情，勿在正文中提及此便签，勿提前写入记忆表格。）`;

    const DEFAULT_CHIPS = [
        '推进剧情',
        '制造冲突',
        '放慢节奏，细腻描写',
        '制造反转',
        '切换场景',
        '勿抢{{user}}的台词和行动'
    ];

    const DEFAULT_CONFIG = {
        directorEnabled: true,
        directorShowBar: true,
        directorBarCollapsed: true,
        directorScanWorldInfo: true,
        directorPositionMode: 'before_last_user', // 'before_last_user' | 'after_last_user' | 'custom'
        directorDepth: 1,
        directorRole: 'system', // 'system' | 'user'
        directorTemplate: DEFAULT_TEMPLATE,
        directorChips: [...DEFAULT_CHIPS]
    };

    function createEmptyState() {
        return {
            enabled: true,
            mode: 'once', // 'once' | 'persistent'
            content: '',
            armedFloor: null,
            armedUserSig: null,
            updatedAt: 0,
            history: []
        };
    }

    let state = createEmptyState();
    let currentSessionId = null;
    let eventsBound = false;
    let persistTimer = null;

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
        if (cfg.directorEnabled === undefined) cfg.directorEnabled = DEFAULT_CONFIG.directorEnabled;
        if (cfg.directorShowBar === undefined) cfg.directorShowBar = DEFAULT_CONFIG.directorShowBar;
        if (cfg.directorBarCollapsed === undefined) cfg.directorBarCollapsed = DEFAULT_CONFIG.directorBarCollapsed;
        if (cfg.directorScanWorldInfo === undefined) cfg.directorScanWorldInfo = DEFAULT_CONFIG.directorScanWorldInfo;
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
        if (!Array.isArray(cfg.directorChips)) {
            cfg.directorChips = [...DEFAULT_CHIPS];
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
        base.enabled = raw.enabled !== undefined ? Boolean(raw.enabled) : true;
        base.mode = raw.mode === 'persistent' ? 'persistent' : 'once';
        base.content = typeof raw.content === 'string' ? raw.content : '';
        base.armedFloor = Number.isInteger(raw.armedFloor) ? raw.armedFloor : null;
        base.armedUserSig = typeof raw.armedUserSig === 'string' ? raw.armedUserSig : null;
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
        currentSessionId = sid;

        if (!sid) {
            state = createEmptyState();
            syncExtensionPrompt();
            refreshUI();
            return state;
        }

        const cloudState = fromChatData ? normalizeState(fromChatData) : null;
        const localState = readLocalShadow(sid);

        if (cloudState && localState) {
            state = cloudState.updatedAt >= localState.updatedAt ? cloudState : localState;
        } else if (cloudState) {
            state = cloudState;
        } else if (localState) {
            state = localState;
        } else {
            state = createEmptyState();
        }

        // 若加载时发现楼层已回退到 armedFloor 之前，解除旧的 armed 状态
        const ctx = getCtx();
        if (state.armedFloor !== null && ctx && Array.isArray(ctx.chat)) {
            const lastUser = getLastUserInfo(ctx.chat);
            if (!lastUser || lastUser.index < state.armedFloor) {
                state.armedFloor = null;
                state.armedUserSig = null;
            }
        }

        syncExtensionPrompt();
        refreshUI();
        return state;
    }

    function resetForChatSwitch() {
        currentSessionId = null;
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

    function isActive() {
        const cfg = getConfig();
        return Boolean(
            cfg.masterSwitch !== false &&
            cfg.directorEnabled !== false &&
            state.enabled &&
            typeof state.content === 'string' &&
            state.content.trim().length > 0 &&
            hasActiveChat()
        );
    }

    // ==================== SillyTavern setExtensionPrompt（世界书绿灯核心） ====================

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

        if (!isActive() || window.isSummarizing) {
            clearExtensionPrompt();
            return;
        }

        const formatted = formatPromptText(state.content);
        if (!formatted) {
            clearExtensionPrompt();
            return;
        }

        const cfg = getConfig();
        const position = 1; // extension_prompt_types.IN_CHAT
        const depth = getEffectiveDepth();
        const scan = cfg.directorScanWorldInfo !== false; // 🔥 true => 触发世界书绿灯关键词扫描
        const role = getEffectiveRole() === 'user' ? 1 : 0; // 0=SYSTEM, 1=USER
        const filter = () => {
            const c = getConfig();
            return !window.isSummarizing && c.masterSwitch !== false && c.directorEnabled !== false && state.enabled && Boolean(state.content.trim());
        };

        try {
            ctx.setExtensionPrompt(PROMPT_KEY, formatted, position, depth, scan, role, filter);
        } catch (e) {
            console.warn('⚠️ [DirectorManager] 同步 setExtensionPrompt 失败:', e);
        }
    }

    // ==================== 单轮生命周期 & Swipe / 重生成保护 ====================

    function pushHistory(content, mode) {
        const trimmed = String(content || '').trim();
        if (!trimmed) return;
        const now = Date.now();
        // 避免与最近一条完全重复
        if (state.history.length > 0 && state.history[0].content.trim() === trimmed) {
            state.history[0].consumedAt = now;
            state.history[0].mode = mode === 'persistent' ? 'persistent' : 'once';
            return;
        }
        state.history.unshift({
            id: `${now}_${Math.random().toString(36).slice(2, 7)}`,
            content: trimmed,
            mode: mode === 'persistent' ? 'persistent' : 'once',
            createdAt: now,
            consumedAt: now
        });
        if (state.history.length > MAX_HISTORY) {
            state.history.length = MAX_HISTORY;
        }
    }

    function consumeOnceNote(reason = 'next_turn') {
        const trimmed = String(state.content || '').trim();
        if (trimmed) {
            pushHistory(trimmed, 'once');
        }
        state.content = '';
        state.armedFloor = null;
        state.armedUserSig = null;
        clearExtensionPrompt();
        persistState(true);
        refreshUI();
        console.log(`🎬 [DirectorManager] 单轮导演便签已消费并归档 (${reason})`);
    }

    function maybeConsumeBeforeNewTurn() {
        if (state.mode !== 'once' || state.armedFloor === null || !state.content.trim()) {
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
            // 新消息发出前确保最新的便签已经同步给世界书扫描
            syncExtensionPrompt();
        }
    }

    function onBeforeGenerate(type, options, dryRun) {
        if (dryRun || type === 'quiet' || window.isSummarizing) return;
        const cfg = getConfig();
        if (cfg.masterSwitch === false || cfg.directorEnabled === false) {
            clearExtensionPrompt();
            return;
        }

        if (state.mode === 'once' && state.enabled && state.content.trim()) {
            const ctx = getCtx();
            const chat = ctx && Array.isArray(ctx.chat) ? ctx.chat : [];
            const lastUser = getLastUserInfo(chat);

            if (state.armedFloor !== null) {
                if (lastUser && lastUser.index > state.armedFloor) {
                    // 用户推进到了新一轮，立即消费上一轮的单轮便签（赶在 checkWorldInfo 之前）
                    consumeOnceNote('next_turn');
                    return;
                }
                // 同一轮的 Swipe / Regenerate / Continue：继续保留单轮便签
                syncExtensionPrompt();
                refreshUI();
                return;
            }

            // 首次为本轮上膛，绑定当前最后一条用户消息楼层
            state.armedFloor = lastUser ? lastUser.index : Math.max(0, chat.length - 1);
            state.armedUserSig = lastUser ? lastUser.sig : null;
            persistState(false);
            syncExtensionPrompt();
            refreshUI();
            return;
        }

        syncExtensionPrompt();
    }

    function onCharacterMessageRendered() {
        if (window.isSummarizing) return;
        if (state.mode === 'once' && state.enabled && state.content.trim() && state.armedFloor === null) {
            const ctx = getCtx();
            const chat = ctx && Array.isArray(ctx.chat) ? ctx.chat : [];
            const lastUser = getLastUserInfo(chat);
            if (lastUser) {
                state.armedFloor = lastUser.index;
                state.armedUserSig = lastUser.sig;
                persistState(false);
            }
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

        // 1. 总结 / 追溯 / 手机小剧场 / 未启用：彻底屏蔽并清洗
        if (window.isSummarizing || phoneSignal || !isActive() || !formattedText) {
            stripDirectorMacro();
            if (formattedText) {
                removeNativeInjectedCopy(formattedText);
            }
            return;
        }

        // 若单轮便签在进入 inj(ev) 前尚未上膛，兜底检查推进与上膛
        if (state.mode === 'once') {
            if (maybeConsumeBeforeNewTurn()) {
                stripDirectorMacro();
                removeNativeInjectedCopy(formattedText);
                return;
            }
            if (state.armedFloor === null) {
                const ctx = getCtx();
                const lastUser = getLastUserInfo(ctx && Array.isArray(ctx.chat) ? ctx.chat : []);
                if (lastUser) {
                    state.armedFloor = lastUser.index;
                    state.armedUserSig = lastUser.sig;
                    persistState(false);
                }
            }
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
                // 多个锚点只保留第一个，其余去重清洗
                const cleaned = text.split(MACRO_TOKEN).join('');
                setPrimaryTextToMessage(ev.chat[i], cleaned);
            }
        }

        if (anchorIndex !== -1) {
            // 优先使用宏锚点：先移除 setExtensionPrompt 注入的副本（保留其已完成的绿灯扫描效果）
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

        // 3. 无宏锚点：检查 SillyTavern 是否已通过 setExtensionPrompt 注入
        const normTarget = formattedText.trim();
        let alreadyInjected = false;
        for (let i = 0; i < ev.chat.length; i++) {
            const msg = ev.chat[i];
            if (!msg) continue;
            const text = getPrimaryTextFromMessage(msg);
            if (text && text.includes(normTarget)) {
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
            // 用户主动修改内容，重新作为新指令上膛
            state.armedFloor = null;
            state.armedUserSig = null;
        }
        if (options.autoEnable && text.trim()) {
            state.enabled = true;
        }
        syncExtensionPrompt();
        persistState(Boolean(options.immediate));
        refreshUI(options.skipTextareaSync ? { skipBarTextarea: true, skipModalTextarea: true } : {});
    }

    function setMode(nextMode) {
        const normalized = nextMode === 'persistent' ? 'persistent' : 'once';
        if (state.mode === normalized) return;
        state.mode = normalized;
        // 切换模式时重置上膛标记，避免旧楼层残留误判
        state.armedFloor = null;
        state.armedUserSig = null;
        syncExtensionPrompt();
        persistState(true);
        refreshUI();
    }

    function setEnabled(nextEnabled) {
        state.enabled = Boolean(nextEnabled);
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
        syncExtensionPrompt();
        persistState(true);
        refreshUI();
    }

    function appendChip(chipText) {
        const chip = String(chipText || '').trim();
        if (!chip) return;
        const current = String(state.content || '').trim();
        const next = current ? `${current}；${chip}` : chip;
        setContent(next, { autoEnable: true, immediate: false });
    }

    function applyHistoryItem(id, targetMode = null) {
        const item = state.history.find(h => h.id === id);
        if (!item) return;
        state.mode = targetMode || item.mode || 'once';
        state.enabled = true;
        state.content = item.content;
        state.armedFloor = null;
        state.armedUserSig = null;
        syncExtensionPrompt();
        persistState(true);
        refreshUI();
        if (typeof toastr !== 'undefined') {
            toastr.success(`已填入为${state.mode === 'persistent' ? '常驻' : '单轮'}导演便签`, '导演便签', { timeOut: 1800 });
        }
    }

    function deleteHistoryItem(id) {
        state.history = state.history.filter(h => h.id !== id);
        persistState(true);
        refreshModalIfOpen();
    }

    function clearHistory() {
        state.history = [];
        persistState(true);
        refreshModalIfOpen();
    }

    function getStatusInfo() {
        const cfg = getConfig();
        const trimmed = String(state.content || '').trim();
        if (cfg.masterSwitch === false || cfg.directorEnabled === false) {
            return { kind: 'disabled', badge: '已关闭', hint: '导演便签总开关未开启' };
        }
        if (!trimmed) {
            return { kind: 'empty', badge: '待命', hint: '点击展开输入本轮或常驻导演指令' };
        }
        if (!state.enabled) {
            return { kind: 'paused', badge: '已暂停', hint: trimmed };
        }
        if (state.mode === 'persistent') {
            return { kind: 'persistent', badge: '常驻生效', hint: trimmed };
        }
        const ctx = getCtx();
        const replied = state.armedFloor !== null && hasAiReplyAfterFloor(ctx && ctx.chat, state.armedFloor);
        if (replied) {
            return { kind: 'armed', badge: '本轮已触发 · 下轮自动清', hint: trimmed };
        }
        return { kind: 'once', badge: '单轮生效', hint: trimmed };
    }

    // ==================== UI 1：聊天输入框上方折叠条 ====================

    function buildChipsHtml(chips, btnClass) {
        if (!Array.isArray(chips) || chips.length === 0) return '';
        return chips.map((chip, idx) =>
            `<button type="button" class="${btnClass}" data-chip-idx="${idx}" title="点击追加到便签">${escHtml(chip)}</button>`
        ).join('');
    }

    function mountQuickBar() {
        if (typeof $ === 'undefined' || typeof document === 'undefined') return;
        const cfg = getConfig();

        const shouldShow = Boolean(cfg.masterSwitch !== false && cfg.directorEnabled !== false && cfg.directorShowBar !== false && hasActiveChat());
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
            <div id="gg-director-bar" class="gg-dir-bar">
                <div class="gg-dir-bar-hd" id="gg-dir-bar-hd">
                    <div class="gg-dir-bar-left" id="gg-dir-bar-toggle-area" title="点击展开/收起导演便签">
                        <span class="gg-dir-icon"><i class="fa-solid fa-clapperboard"></i></span>
                        <span class="gg-dir-title">导演便签</span>
                        <span id="gg-dir-status-badge" class="gg-dir-badge is-empty">待命</span>
                        <span id="gg-dir-preview" class="gg-dir-preview"></span>
                    </div>
                    <div class="gg-dir-bar-actions">
                        <label class="gg-dir-switch" title="启用/暂停当前便签">
                            <input type="checkbox" id="gg-dir-bar-enable" />
                            <span class="gg-dir-switch-track"></span>
                        </label>
                        <button type="button" id="gg-dir-bar-manage" class="gg-dir-icon-btn" title="打开导演便签管理与历史">
                            <i class="fa-solid fa-sliders"></i>
                        </button>
                        <button type="button" id="gg-dir-bar-chevron" class="gg-dir-icon-btn" title="展开/折叠">
                            <i class="fa-solid fa-chevron-up"></i>
                        </button>
                    </div>
                </div>
                <div class="gg-dir-bar-bd" id="gg-dir-bar-bd">
                    <div class="gg-dir-bar-controls">
                        <div class="gg-dir-mode-group" role="group" aria-label="导演便签模式">
                            <button type="button" class="gg-dir-mode-btn" data-mode="once" title="仅指导本轮回复；重生成/Swipe保留，发送下轮新消息时自动清空并归档">
                                <i class="fa-solid fa-bolt"></i> 单轮
                            </button>
                            <button type="button" class="gg-dir-mode-btn" data-mode="persistent" title="每轮持续生效，直到手动关闭或清空">
                                <i class="fa-solid fa-thumbtack"></i> 常驻
                            </button>
                        </div>
                        <label class="gg-dir-wi-toggle" title="开启后，便签中提到的关键词可点亮世界书绿灯条目">
                            <input type="checkbox" id="gg-dir-bar-wi" />
                            <span>🟢 触发世界书</span>
                        </label>
                        <div class="gg-dir-ctrl-spacer"></div>
                        <button type="button" id="gg-dir-bar-clear" class="gg-dir-mini-btn" title="清空当前便签（自动存入历史）">
                            <i class="fa-solid fa-eraser"></i> 清空
                        </button>
                    </div>
                    <textarea id="gg-dir-bar-input" class="gg-dir-textarea" rows="2" placeholder="输入导演指令，例如：让神秘商人突然出现并递出密信；氛围紧张悬疑..."></textarea>
                    <div class="gg-dir-chips" id="gg-dir-bar-chips"></div>
                </div>
            </div>`;

            $anchor.before(html);
            $bar = $('#gg-director-bar');
            bindQuickBarEvents($bar);
        }

        $bar.show();
        refreshQuickBar();
    }

    function bindQuickBarEvents($bar) {
        const toggleCollapse = () => {
            const cfg = getConfig();
            cfg.directorBarCollapsed = !cfg.directorBarCollapsed;
            saveGlobalConfig(false);
            refreshQuickBar();
        };

        $bar.find('#gg-dir-bar-toggle-area, #gg-dir-bar-chevron').on('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            toggleCollapse();
        });

        $bar.find('#gg-dir-bar-enable').on('change', function (e) {
            e.stopPropagation();
            setEnabled($(this).is(':checked'));
        });

        $bar.find('#gg-dir-bar-manage').on('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            showModal(false);
        });

        $bar.find('.gg-dir-mode-btn').on('click', function () {
            const nextMode = $(this).data('mode');
            setMode(nextMode);
        });

        $bar.find('#gg-dir-bar-wi').on('change', function () {
            const cfg = getConfig();
            cfg.directorScanWorldInfo = $(this).is(':checked');
            saveGlobalConfig(true);
            syncExtensionPrompt();
            refreshModalIfOpen();
        });

        $bar.find('#gg-dir-bar-clear').on('click', () => {
            clearNote(true);
        });

        $bar.find('#gg-dir-bar-input').on('input', function () {
            const val = $(this).val();
            setContent(val, { autoEnable: true, skipTextareaSync: true });
        }).on('blur', function () {
            persistState(true);
        });

        $bar.find('#gg-dir-bar-chips').on('click', '.gg-dir-chip', function () {
            const idx = Number($(this).data('chip-idx'));
            const cfg = getConfig();
            if (Array.isArray(cfg.directorChips) && cfg.directorChips[idx]) {
                appendChip(cfg.directorChips[idx]);
                $bar.find('#gg-dir-bar-input').focus();
            }
        });
    }

    function refreshQuickBar(options = {}) {
        if (typeof $ === 'undefined') return;
        const cfg = getConfig();
        const $bar = $('#gg-director-bar');
        const shouldShow = Boolean(cfg.masterSwitch !== false && cfg.directorEnabled !== false && cfg.directorShowBar !== false && hasActiveChat());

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

        $bar.toggleClass('is-collapsed', isCollapsed);
        $bar.toggleClass('is-active', status.kind === 'once' || status.kind === 'persistent' || status.kind === 'armed');
        $bar.toggleClass('is-dark', Boolean(window.Gaigai.ui && window.Gaigai.ui.darkMode));

        const $badge = $bar.find('#gg-dir-status-badge');
        $badge
            .removeClass('is-empty is-once is-persistent is-armed is-paused is-disabled')
            .addClass(`is-${status.kind}`)
            .text(status.badge);

        const previewText = state.content.trim().replace(/\s+/g, ' ');
        $bar.find('#gg-dir-preview')
            .text(isCollapsed && previewText ? previewText : '')
            .toggle(isCollapsed && Boolean(previewText));

        $bar.find('#gg-dir-bar-enable').prop('checked', Boolean(state.enabled));
        $bar.find('#gg-dir-bar-wi').prop('checked', cfg.directorScanWorldInfo !== false);

        $bar.find('.gg-dir-mode-btn').each(function () {
            $(this).toggleClass('is-selected', $(this).data('mode') === state.mode);
        });

        $bar.find('#gg-dir-bar-bd').toggle(!isCollapsed);
        $bar.find('#gg-dir-bar-chevron i')
            .toggleClass('fa-chevron-up', isCollapsed)
            .toggleClass('fa-chevron-down', !isCollapsed);

        if (!options.skipBarTextarea) {
            const $input = $bar.find('#gg-dir-bar-input');
            if ($input.val() !== state.content) {
                $input.val(state.content);
            }
        }

        $bar.find('#gg-dir-bar-chips').html(buildChipsHtml(cfg.directorChips, 'gg-dir-chip'));
    }

    // ==================== UI 2：插件弹窗管理页 ====================

    function renderHistoryListHtml() {
        if (!state.history || state.history.length === 0) {
            return `<div class="gg-dir-empty-box">暂无历史导演便签记录（单轮便签触发消费或清空后会自动归档在此）</div>`;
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

    function renderChipsManagerHtml(chips) {
        if (!Array.isArray(chips) || chips.length === 0) {
            return `<div class="gg-dir-empty-box">暂无快捷芯片，可在下方添加</div>`;
        }
        return chips.map((chip, idx) => `
            <span class="gg-dir-chip-manage-pill">
                <span>${escHtml(chip)}</span>
                <button type="button" class="gg-dir-chip-del" data-chip-idx="${idx}" title="移除芯片">×</button>
            </span>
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

        const html = `
        <div id="gg-director-modal" class="gg-dir-modal">
            <!-- 1. 当前便签编辑区 -->
            <div class="gg-dir-card">
                <div class="gg-dir-card-hd">
                    <div class="gg-dir-card-title">
                        <i class="fa-solid fa-clapperboard"></i> 当前会话导演便签
                        <span id="gg-dir-modal-badge" class="gg-dir-badge is-${status.kind}">${escHtml(status.badge)}</span>
                    </div>
                    <label class="gg-dir-inline-check">
                        <input type="checkbox" id="gg-dir-modal-enable" ${state.enabled ? 'checked' : ''} />
                        <span>启用本会话便签</span>
                    </label>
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
                    <span class="gg-dir-tip-inline">
                        ${state.mode === 'once'
                            ? '单轮模式：本轮 Swipe / 重生成均保留，发送下一轮新消息前自动归档清空。'
                            : '常驻模式：每轮对话持续生效，直到手动暂停、清空或切回单轮。'}
                    </span>
                </div>

                <textarea id="gg-dir-modal-input" class="gg-dir-textarea is-large" rows="4" placeholder="在此输入指导剧情走向、角色行动、氛围节奏的导演便签...">${escHtml(state.content)}</textarea>

                <div class="gg-dir-chips" id="gg-dir-modal-chips">${buildChipsHtml(cfg.directorChips, 'gg-dir-chip')}</div>

                <div class="gg-dir-btn-row">
                    <button type="button" id="gg-dir-modal-clear" class="gg-dir-btn">
                        <i class="fa-solid fa-eraser"></i> 清空并归档到历史
                    </button>
                </div>
            </div>

            <!-- 2. 注入位置与世界书绿灯设置 -->
            <div class="gg-dir-card">
                <div class="gg-dir-card-hd">
                    <div class="gg-dir-card-title"><i class="fa-solid fa-sliders"></i> 注入与世界书设置（全局）</div>
                </div>

                <div class="gg-dir-setting-grid">
                    <label class="gg-dir-inline-check">
                        <input type="checkbox" id="gg-dir-cfg-enabled" ${cfg.directorEnabled ? 'checked' : ''} />
                        <span>启用导演便签功能</span>
                    </label>
                    <label class="gg-dir-inline-check">
                        <input type="checkbox" id="gg-dir-cfg-showbar" ${cfg.directorShowBar ? 'checked' : ''} />
                        <span>在聊天输入框上方显示快捷折叠条</span>
                    </label>
                    <label class="gg-dir-inline-check is-full">
                        <input type="checkbox" id="gg-dir-cfg-scanwi" ${cfg.directorScanWorldInfo ? 'checked' : ''} />
                        <span>🟢 允许触发世界书绿灯关键词（通过酒馆原生 <code>scan: true</code> 扫描）</span>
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
                    <span>⚓ 进阶用法：在预设或世界书中放入 <code>${MACRO_TOKEN}</code> 即可精确指定插入位置（仍保留世界书绿灯扫描）。</span>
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

            <!-- 3. 快捷标签芯片管理 -->
            <div class="gg-dir-card">
                <div class="gg-dir-card-hd">
                    <div class="gg-dir-card-title"><i class="fa-solid fa-tags"></i> 快捷指令芯片</div>
                    <button type="button" id="gg-dir-reset-chips" class="gg-dir-mini-btn">恢复默认芯片</button>
                </div>
                <div id="gg-dir-chips-manage" class="gg-dir-chips-manage">${renderChipsManagerHtml(cfg.directorChips)}</div>
                <div class="gg-dir-chip-add-row">
                    <input type="text" id="gg-dir-new-chip" class="gg-dir-input" placeholder="输入新的快捷指令，如：加快节奏 / 视角切回主角" />
                    <button type="button" id="gg-dir-add-chip" class="gg-dir-btn">添加芯片</button>
                </div>
            </div>

            <!-- 4. 本会话历史记录 -->
            <div class="gg-dir-card">
                <div class="gg-dir-card-hd">
                    <div class="gg-dir-card-title"><i class="fa-solid fa-clock-rotate-left"></i> 本会话历史便签 (${state.history.length}/${MAX_HISTORY})</div>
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

        $modal.find('#gg-dir-modal-enable').on('change', function () {
            setEnabled($(this).is(':checked'));
        });

        $modal.find('.gg-dir-mode-btn').on('click', function () {
            setMode($(this).data('mode'));
        });

        $modal.find('#gg-dir-modal-input').on('input', function () {
            setContent($(this).val(), { autoEnable: true, skipTextareaSync: true });
        }).on('blur', function () {
            persistState(true);
        });

        $modal.find('#gg-dir-modal-chips').on('click', '.gg-dir-chip', function () {
            const idx = Number($(this).data('chip-idx'));
            const cfg = getConfig();
            if (Array.isArray(cfg.directorChips) && cfg.directorChips[idx]) {
                appendChip(cfg.directorChips[idx]);
                $modal.find('#gg-dir-modal-input').focus();
            }
        });

        $modal.find('#gg-dir-modal-clear').on('click', () => {
            clearNote(true);
        });

        // 全局配置项
        $modal.find('#gg-dir-cfg-enabled').on('change', function () {
            const cfg = getConfig();
            cfg.directorEnabled = $(this).is(':checked');
            saveGlobalConfig(true);
            syncExtensionPrompt();
            refreshUI();
        });

        $modal.find('#gg-dir-cfg-showbar').on('change', function () {
            const cfg = getConfig();
            cfg.directorShowBar = $(this).is(':checked');
            saveGlobalConfig(true);
            mountQuickBar();
            refreshQuickBar();
        });

        $modal.find('#gg-dir-cfg-scanwi').on('change', function () {
            const cfg = getConfig();
            cfg.directorScanWorldInfo = $(this).is(':checked');
            saveGlobalConfig(true);
            syncExtensionPrompt();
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

        // 快捷芯片管理
        const addChipFromInput = () => {
            const $inp = $modal.find('#gg-dir-new-chip');
            const val = String($inp.val() || '').trim();
            if (!val) return;
            const cfg = getConfig();
            if (!cfg.directorChips.includes(val)) {
                cfg.directorChips.push(val);
                saveGlobalConfig(true);
            }
            $inp.val('');
            refreshUI();
        };

        $modal.find('#gg-dir-add-chip').on('click', addChipFromInput);
        $modal.find('#gg-dir-new-chip').on('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                addChipFromInput();
            }
        });

        $modal.find('#gg-dir-chips-manage').on('click', '.gg-dir-chip-del', function () {
            const idx = Number($(this).data('chip-idx'));
            const cfg = getConfig();
            if (Number.isInteger(idx) && idx >= 0 && idx < cfg.directorChips.length) {
                cfg.directorChips.splice(idx, 1);
                saveGlobalConfig(true);
                refreshUI();
            }
        });

        $modal.find('#gg-dir-reset-chips').on('click', () => {
            const cfg = getConfig();
            cfg.directorChips = [...DEFAULT_CHIPS];
            saveGlobalConfig(true);
            refreshUI();
        });

        // 历史记录操作
        $modal.find('#gg-dir-history-list')
            .on('click', '.gg-dir-hist-once', function () {
                applyHistoryItem(String($(this).data('id')), 'once');
            })
            .on('click', '.gg-dir-hist-pers', function () {
                applyHistoryItem(String($(this).data('id')), 'persistent');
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
            .removeClass('is-empty is-once is-persistent is-armed is-paused is-disabled')
            .addClass(`is-${status.kind}`)
            .text(status.badge);

        $modal.find('#gg-dir-modal-enable').prop('checked', Boolean(state.enabled));
        $modal.find('.gg-dir-mode-btn').each(function () {
            $(this).toggleClass('is-selected', $(this).data('mode') === state.mode);
        });
        $modal.find('.gg-dir-tip-inline').text(
            state.mode === 'once'
                ? '单轮模式：本轮 Swipe / 重生成均保留，发送下一轮新消息前自动归档清空。'
                : '常驻模式：每轮对话持续生效，直到手动暂停、清空或切回单轮。'
        );

        if (!options.skipModalTextarea) {
            const $inp = $modal.find('#gg-dir-modal-input');
            if ($inp.val() !== state.content) {
                $inp.val(state.content);
            }
        }

        $modal.find('#gg-dir-modal-chips').html(buildChipsHtml(cfg.directorChips, 'gg-dir-chip'));
        $modal.find('#gg-dir-chips-manage').html(renderChipsManagerHtml(cfg.directorChips));
        $modal.find('#gg-dir-history-list').html(renderHistoryListHtml());
        $modal.find('#gg-dir-cfg-scanwi').prop('checked', cfg.directorScanWorldInfo !== false);
        $modal.find('#gg-dir-cfg-enabled').prop('checked', cfg.directorEnabled !== false);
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
        if (!ctx || !ctx.eventSource || !ctx.event_types) return;

        const es = ctx.eventSource;
        const et = ctx.event_types;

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
            es.on(et.CHARACTER_MESSAGE_RENDERED, () => onCharacterMessageRendered());
        }
        if (et.MESSAGE_DELETED) {
            es.on(et.MESSAGE_DELETED, () => onHistoryMutated());
        }

        eventsBound = true;
        console.log('✅ [DirectorManager] SillyTavern 生命周期事件已绑定');
    }

    function init() {
        ensureConfigDefaults(window.Gaigai.config_obj);
        bindSillyTavernEvents();
        mountQuickBar();
        syncExtensionPrompt();
    }

    // ==================== 挂载到 window.Gaigai.Director ====================

    window.Gaigai.Director = {
        PROMPT_KEY,
        MACRO_TOKEN,
        DEFAULT_TEMPLATE,
        DEFAULT_CHIPS,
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
        setEnabled,
        clearNote,
        appendChip,
        applyHistoryItem,
        deleteHistoryItem,
        clearHistory,
        mountQuickBar,
        refreshUI,
        showModal
    };

    console.log('🎬 [DirectorManager] 导演便签模块加载完成');
})();
