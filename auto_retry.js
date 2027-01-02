// ========================================================================
// 🔁 自动重试管理器 - Auto Retry Manager for ST-Memory-Context
// 支持：
//   1. 消息过短自动重试（自动剔除 <Memory>/<GaigaiMemory>/<think> 等隐藏标签后再计字）
//   2. 请求出错自动重试（HTTP 非 2xx、网络异常、JSON error、流式中断）
//   3. 覆盖重生成（regenerate），兼容导演便签单轮模式与记忆回滚
//   4. 可配置重试次数（默认 2 次）、重试延迟（默认 2s）、过短字数阈值（默认 50 字）
//   5. 倒计时悬浮提示弹窗（支持「立即重试」「取消重试」）
// 适配 SillyTavern 1.20.2 (ee4bd4fd7)
// ========================================================================
(function () {
    'use strict';
    /* global $, window, document, localStorage, SillyTavern */

    if (typeof window.Gaigai === 'undefined') {
        console.error('❌ [AutoRetry] 错误：window.Gaigai 未定义！请确保 index.js 先加载。');
        return;
    }

    const DEFAULTS = {
        autoRetryEnabled: true,
        autoRetryOnError: true,
        autoRetryOnShort: true,
        autoRetryMinChars: 50,
        autoRetryMaxCount: 2,
        autoRetryDelaySec: 2
    };

    let eventsBound = false;
    let sessionEpoch = 0;
    let genSeq = 0;
    let activeGen = null;
    let attemptCount = 0;
    let nextGenIsAutoRetry = false;
    let pendingRetry = null;
    let retryTimer = null;
    let countdownInterval = null;
    let fetchErrorFallbackTimer = null;
    let endSettleTimer = null;
    let toastAutoHideTimer = null;
    let viewportListenerBound = false;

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

    function clampNum(val, min, max, fallback) {
        const n = Number(val);
        if (!Number.isFinite(n)) return fallback;
        return Math.min(max, Math.max(min, n));
    }

    function ensureConfigDefaults(cfg) {
        if (!cfg || typeof cfg !== 'object') return;
        if (typeof cfg.autoRetryEnabled !== 'boolean') cfg.autoRetryEnabled = DEFAULTS.autoRetryEnabled;
        if (typeof cfg.autoRetryOnError !== 'boolean') cfg.autoRetryOnError = DEFAULTS.autoRetryOnError;
        if (typeof cfg.autoRetryOnShort !== 'boolean') cfg.autoRetryOnShort = DEFAULTS.autoRetryOnShort;
        cfg.autoRetryMinChars = Math.round(clampNum(cfg.autoRetryMinChars, 1, 5000, DEFAULTS.autoRetryMinChars));
        cfg.autoRetryMaxCount = Math.round(clampNum(cfg.autoRetryMaxCount, 1, 10, DEFAULTS.autoRetryMaxCount));
        cfg.autoRetryDelaySec = Math.round(clampNum(cfg.autoRetryDelaySec, 0.5, 30, DEFAULTS.autoRetryDelaySec) * 10) / 10;
    }

    function getConfig() {
        const cfg = window.Gaigai.config_obj || {};
        ensureConfigDefaults(cfg);
        return cfg;
    }

    function saveGlobalConfig(syncCloud = true) {
        const cfg = getConfig();
        try {
            localStorage.setItem('gg_config', JSON.stringify(cfg));
        } catch (e) {
            console.warn('⚠️ [AutoRetry] 保存本地配置失败:', e);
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

    function isIgnorableGeneration(type, options = {}, dryRun = false) {
        if (dryRun) return true;
        if (window.isSummarizing) return true;
        const t = String(type || 'normal').toLowerCase();
        if (t === 'quiet' || t === 'impersonate' || t === 'continue') return true;
        if (options && (options.quiet_prompt || options.skipWIAN || options.automatic_trigger)) return true;
        return false;
    }

    /**
     * 计算有效正文长度：剔除记忆标签、思维链标签、HTML 注释及空白符，
     * 避免正文极短但附带大段 <Memory>/<think> 标签时误判为正常长度。
     */
    function measureEffectiveLength(text) {
        let s = String(text || '');
        if (!s) return 0;

        // 1. 移除记忆插件隐藏标签（完整闭合 + 未闭合截断尾部）
        s = s.replace(/<(Memory|GaigaiMemory|memory|tableEdit|gaigaimemory|tableedit)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
        s = s.replace(/<(Memory|GaigaiMemory|memory|tableEdit|gaigaimemory|tableedit)\b[^>]*>[\s\S]*$/gi, '');

        // 2. 移除常见模型思维链标签（完整闭合 + 未闭合截断尾部）
        s = s.replace(/<(think|thinking|thought|reasoning)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
        s = s.replace(/<(think|thinking|thought|reasoning)\b[^>]*>[\s\S]*$/gi, '');

        // 3. 移除 HTML 注释
        s = s.replace(/<!--[\s\S]*?-->/g, '');

        // 4. 去除空白符
        s = s.replace(/\s+/g, '');

        // 5. 酒馆流式占位省略号视为 0 字
        if (s === '...' || s === '…' || s === '……') return 0;

        return s.length;
    }

    // ==================== 悬浮重试提示弹窗 ====================

    function positionToast($toast) {
        if (!$toast || !$toast.length || typeof window === 'undefined') return;
        const vv = window.visualViewport;
        if (vv && vv.width > 0 && vv.height > 0) {
            const topPx = Math.max(12, Math.round(vv.offsetTop + 12));
            const leftPx = Math.round(vv.offsetLeft + vv.width / 2);
            $toast.css({
                top: `${topPx}px`,
                left: `${leftPx}px`,
                maxWidth: `${Math.min(360, Math.max(240, vv.width - 24))}px`
            });
        } else {
            $toast.css({
                top: 'max(12px, env(safe-area-inset-top))',
                left: '50%',
                maxWidth: 'calc(100vw - 24px)'
            });
        }
    }

    function bindViewportSync() {
        if (viewportListenerBound || typeof window === 'undefined') return;
        const onSync = () => {
            if (typeof $ === 'undefined') return;
            const $toast = $('#gg-retry-toast');
            if ($toast.length) positionToast($toast);
        };
        if (window.visualViewport) {
            window.visualViewport.addEventListener('resize', onSync, { passive: true });
            window.visualViewport.addEventListener('scroll', onSync, { passive: true });
        }
        window.addEventListener('resize', onSync, { passive: true });
        viewportListenerBound = true;
    }

    function hideToast() {
        if (toastAutoHideTimer) {
            clearTimeout(toastAutoHideTimer);
            toastAutoHideTimer = null;
        }
        if (typeof $ !== 'undefined') {
            $('#gg-retry-toast').remove();
        }
    }

    function showToast({ kind = 'pending', title = '', detail = '', countdownText = '', progressPct = 100, showActions = false, autoHideMs = 0 }) {
        if (typeof $ === 'undefined' || typeof document === 'undefined') return;

        if (toastAutoHideTimer) {
            clearTimeout(toastAutoHideTimer);
            toastAutoHideTimer = null;
        }

        let $toast = $('#gg-retry-toast');
        const actionsHtml = showActions ? `
            <div class="gg-retry-toast-ops">
                <button type="button" id="gg-retry-toast-now" class="gg-retry-toast-btn is-primary">立即重试</button>
                <button type="button" id="gg-retry-toast-cancel" class="gg-retry-toast-btn is-danger">取消重试</button>
            </div>` : '';
        const progressHtml = kind === 'pending'
            ? `<div class="gg-retry-toast-bar"><div class="gg-retry-toast-bar-fill" style="width:${Math.max(0, Math.min(100, progressPct))}%;"></div></div>`
            : '';

        const html = `
            <div class="gg-retry-toast-hd">
                <span class="gg-retry-toast-title">${escHtml(title)}</span>
                <button type="button" class="gg-retry-toast-x" aria-label="关闭">×</button>
            </div>
            ${detail ? `<div class="gg-retry-toast-detail">${escHtml(detail)}</div>` : ''}
            ${countdownText ? `<div class="gg-retry-toast-sub" id="gg-retry-toast-sub">${escHtml(countdownText)}</div>` : ''}
            ${actionsHtml}
            ${progressHtml}
        `;

        if (!$toast.length) {
            $toast = $('<div id="gg-retry-toast" class="gg-retry-toast" role="status" aria-live="polite"></div>');
            $('body').append($toast);
            bindViewportSync();
        }

        $toast
            .removeClass('is-pending is-running is-success is-error is-cancelled')
            .addClass(`is-${kind}`)
            .html(html);

        positionToast($toast);

        $toast.find('.gg-retry-toast-x').off('click').on('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (pendingRetry) {
                cancelPendingRetry(true);
            } else {
                hideToast();
            }
        });

        $toast.find('#gg-retry-toast-cancel').off('click').on('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            cancelPendingRetry(true);
        });

        $toast.find('#gg-retry-toast-now').off('click').on('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            triggerPendingRetryNow();
        });

        if (autoHideMs > 0) {
            toastAutoHideTimer = setTimeout(() => {
                toastAutoHideTimer = null;
                hideToast();
            }, autoHideMs);
        }
    }

    // ==================== 定时器与状态清理 ====================

    function clearTimers() {
        if (retryTimer) {
            clearTimeout(retryTimer);
            retryTimer = null;
        }
        if (countdownInterval) {
            clearInterval(countdownInterval);
            countdownInterval = null;
        }
        if (fetchErrorFallbackTimer) {
            clearTimeout(fetchErrorFallbackTimer);
            fetchErrorFallbackTimer = null;
        }
        if (endSettleTimer) {
            clearTimeout(endSettleTimer);
            endSettleTimer = null;
        }
    }

    function cancelPendingRetry(showCancelToast = false) {
        const hadPending = Boolean(pendingRetry);
        pendingRetry = null;
        if (retryTimer) {
            clearTimeout(retryTimer);
            retryTimer = null;
        }
        if (countdownInterval) {
            clearInterval(countdownInterval);
            countdownInterval = null;
        }
        if (hadPending) {
            attemptCount = 0;
            nextGenIsAutoRetry = false;
            if (showCancelToast) {
                showToast({
                    kind: 'cancelled',
                    title: '⏹ 已取消自动重试',
                    detail: '已停止本次自动重生成',
                    autoHideMs: 1800
                });
            } else {
                hideToast();
            }
            refreshPanel();
        }
    }

    function resetForChatSwitch() {
        sessionEpoch++;
        clearTimers();
        activeGen = null;
        pendingRetry = null;
        attemptCount = 0;
        nextGenIsAutoRetry = false;
        hideToast();
        refreshPanel();
    }

    // ==================== 执行覆盖重生成 ====================

    function triggerPendingRetryNow() {
        if (!pendingRetry) return;
        const job = pendingRetry;
        pendingRetry = null;
        if (retryTimer) {
            clearTimeout(retryTimer);
            retryTimer = null;
        }
        if (countdownInterval) {
            clearInterval(countdownInterval);
            countdownInterval = null;
        }
        executeRetry(job);
    }

    async function executeRetry(job) {
        if (!job || job.epoch !== sessionEpoch) return;
        const cfg = getConfig();
        if (cfg.masterSwitch === false || !cfg.autoRetryEnabled) {
            attemptCount = 0;
            hideToast();
            refreshPanel();
            return;
        }

        const ctx = getCtx();
        if (!ctx) {
            attemptCount = 0;
            hideToast();
            return;
        }

        // ST 1.20.2 getContext().isGenerating()：若已有生成/工具调用正在进行，避免并发重复触发重生成
        if (typeof ctx.isGenerating === 'function' && ctx.isGenerating()) {
            attemptCount = 0;
            nextGenIsAutoRetry = false;
            hideToast();
            refreshPanel();
            return;
        }

        showToast({
            kind: 'running',
            title: `🔄 正在自动重试 (${job.attempt}/${job.maxCount})`,
            detail: job.detail,
            countdownText: '正在覆盖重生成回复…',
            autoHideMs: 0
        });

        nextGenIsAutoRetry = true;
        refreshPanel();

        try {
            // 群聊走酒馆原生重新生成按钮（自动调 regenerateGroup），单聊直接调 ctx.generate('regenerate')
            // ST 1.19.0 中 Generate('regenerate') 在末尾为 AI 消息时会删除并原地重生成，
            // 在末尾仍为用户消息（请求阶段即失败）时会保留用户消息并重新生成 AI 回复，且不触碰输入框草稿。
            if (ctx.groupId && typeof $ !== 'undefined' && $('#option_regenerate').length) {
                $('#option_regenerate').trigger('click');
            } else if (typeof ctx.generate === 'function') {
                await Promise.resolve(ctx.generate('regenerate')).catch((err) => {
                    // Generate 内部失败会再次通过 onFetchError / GENERATION_ENDED 进入下一轮判定
                    console.warn('⚠️ [AutoRetry] 重试触发返回异常:', err && err.message ? err.message : err);
                });
            } else if (typeof $ !== 'undefined' && $('#option_regenerate').length) {
                $('#option_regenerate').trigger('click');
            } else {
                nextGenIsAutoRetry = false;
                attemptCount = 0;
                showToast({
                    kind: 'error',
                    title: '❌ 无法触发自动重试',
                    detail: '当前环境缺少 SillyTavern generate 接口',
                    autoHideMs: 3500
                });
            }
        } catch (err) {
            console.warn('⚠️ [AutoRetry] 执行重试异常:', err);
        } finally {
            refreshPanel();
        }
    }

    function scheduleRetry({ reason, detail }) {
        const cfg = getConfig();
        const maxCount = cfg.autoRetryMaxCount;
        const delayMs = Math.max(500, Math.round(cfg.autoRetryDelaySec * 1000));

        if (attemptCount >= maxCount) {
            const used = attemptCount;
            attemptCount = 0;
            nextGenIsAutoRetry = false;
            showToast({
                kind: 'error',
                title: `❌ 自动重试 ${used}/${maxCount} 次仍未成功`,
                detail: `${detail}，已停止重试`,
                autoHideMs: 5000
            });
            refreshPanel();
            return { scheduled: false, exhausted: true };
        }

        attemptCount++;
        const currentAttempt = attemptCount;
        const epoch = sessionEpoch;
        const startedAt = Date.now();
        const job = {
            epoch,
            reason,
            detail,
            attempt: currentAttempt,
            maxCount,
            delayMs,
            startedAt
        };
        pendingRetry = job;

        const renderCountdown = () => {
            if (!pendingRetry || pendingRetry !== job) return;
            const elapsed = Date.now() - startedAt;
            const remainMs = Math.max(0, delayMs - elapsed);
            const remainSec = (remainMs / 1000).toFixed(1);
            const pct = delayMs > 0 ? Math.max(0, Math.min(100, (remainMs / delayMs) * 100)) : 0;

            const $toast = typeof $ !== 'undefined' ? $('#gg-retry-toast') : null;
            if ($toast && $toast.length && $toast.hasClass('is-pending')) {
                $toast.find('#gg-retry-toast-sub').text(`${remainSec}s 后自动覆盖重生成…`);
                $toast.find('.gg-retry-toast-bar-fill').css('width', `${pct}%`);
            } else {
                showToast({
                    kind: 'pending',
                    title: `🔁 即将自动重试 (${currentAttempt}/${maxCount})`,
                    detail,
                    countdownText: `${remainSec}s 后自动覆盖重生成…`,
                    progressPct: pct,
                    showActions: true
                });
            }
        };

        renderCountdown();
        refreshPanel();

        if (countdownInterval) clearInterval(countdownInterval);
        countdownInterval = setInterval(renderCountdown, 100);

        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
            retryTimer = null;
            if (countdownInterval) {
                clearInterval(countdownInterval);
                countdownInterval = null;
            }
            if (pendingRetry === job) {
                pendingRetry = null;
                executeRetry(job);
            }
        }, delayMs);

        return { scheduled: true, attempt: currentAttempt, maxCount, delayMs };
    }

    // ==================== 生成生命周期判定 ====================

    function evaluateCompletedGeneration(gen) {
        if (!gen || gen.handled) return;
        if (gen.epoch !== sessionEpoch) {
            gen.handled = true;
            return;
        }
        gen.handled = true;
        if (activeGen === gen) activeGen = null;

        if (fetchErrorFallbackTimer) {
            clearTimeout(fetchErrorFallbackTimer);
            fetchErrorFallbackTimer = null;
        }
        if (endSettleTimer) {
            clearTimeout(endSettleTimer);
            endSettleTimer = null;
        }

        // 用户手动点停止按钮 -> 绝不重试，重置计数
        if (gen.userStopped) {
            attemptCount = 0;
            nextGenIsAutoRetry = false;
            hideToast();
            refreshPanel();
            return;
        }

        const cfg = getConfig();
        if (cfg.masterSwitch === false || !cfg.autoRetryEnabled) {
            attemptCount = 0;
            refreshPanel();
            return;
        }

        const ctx = getCtx();
        const chat = (ctx && Array.isArray(ctx.chat)) ? ctx.chat : [];

        // 1. 请求错误 / 流式中断判定（优先级高于过短）
        if (cfg.autoRetryOnError) {
            if (gen.fetchFailed) {
                const detail = gen.fetchErrorReason
                    ? `请求出错（${gen.fetchErrorReason}）`
                    : '请求出错（API 未返回正常响应）';
                scheduleRetry({ reason: 'error', detail });
                return;
            }
            if (gen.streamErrored) {
                scheduleRetry({ reason: 'error', detail: '请求出错（流式响应中途中断）' });
                return;
            }
            // 未渲染新 AI 消息且末尾仍是用户发言（例如上游返回异常被酒馆静默拦截）
            const lastMsg = chat.length > 0 ? chat[chat.length - 1] : null;
            if (
                gen.renderedMsgIndex === null &&
                chat.length <= gen.chatLenBefore &&
                gen.type !== 'swipe' &&
                lastMsg && lastMsg.is_user === true
            ) {
                scheduleRetry({ reason: 'error', detail: '请求出错（未收到 AI 回复）' });
                return;
            }
        }

        // 2. 消息过短判定
        if (cfg.autoRetryOnShort) {
            const msgIdx = Number.isInteger(gen.renderedMsgIndex) ? gen.renderedMsgIndex : (chat.length - 1);
            const msg = (msgIdx >= 0 && msgIdx < chat.length) ? chat[msgIdx] : null;
            if (msg && msg.is_user === false && !msg.is_system) {
                const rawMes = typeof msg.mes === 'string' ? msg.mes : '';
                const effLen = measureEffectiveLength(rawMes);
                if (effLen < cfg.autoRetryMinChars) {
                    const detail = effLen === 0
                        ? '收到空回复（有效正文 0 字）'
                        : `消息过短（有效正文 ${effLen} 字 < ${cfg.autoRetryMinChars} 字）`;
                    scheduleRetry({ reason: 'short', detail });
                    return;
                }
            }
        }

        // 3. 本轮正常成功！
        if (gen.isAutoRetry && attemptCount > 0) {
            showToast({
                kind: 'success',
                title: `✅ 自动重试成功（第 ${attemptCount}/${cfg.autoRetryMaxCount} 次）`,
                detail: '已获得正常回复',
                autoHideMs: 2600
            });
        } else if (!pendingRetry) {
            hideToast();
        }
        attemptCount = 0;
        refreshPanel();
    }

    // ==================== 外部事件钩子 ====================

    function onGenerationStarted(type, options = {}, dryRun = false) {
        if (isIgnorableGeneration(type, options, dryRun)) return;

        const isRetry = nextGenIsAutoRetry;
        nextGenIsAutoRetry = false;

        // 用户手动发起了新的生成 -> 取消待执行倒计时并清零重试次数
        if (!isRetry) {
            cancelPendingRetry(false);
            attemptCount = 0;
        }

        if (fetchErrorFallbackTimer) {
            clearTimeout(fetchErrorFallbackTimer);
            fetchErrorFallbackTimer = null;
        }
        if (endSettleTimer) {
            clearTimeout(endSettleTimer);
            endSettleTimer = null;
        }

        const ctx = getCtx();
        const chatLen = (ctx && Array.isArray(ctx.chat)) ? ctx.chat.length : 0;

        activeGen = {
            id: ++genSeq,
            epoch: sessionEpoch,
            type: String(type || 'normal'),
            isAutoRetry: isRetry,
            userStopped: false,
            fetchFailed: false,
            fetchErrorReason: '',
            streamErrored: false,
            chatLenBefore: chatLen,
            renderedMsgIndex: null,
            handled: false
        };
        refreshPanel();
    }

    function onGenerationStopped() {
        if (activeGen) {
            activeGen.userStopped = true;
        }
        cancelPendingRetry(false);
    }

    function onUserMessageSent() {
        // 用户发送新消息时，取消任何旧轮次的待重试倒计时并清零计数
        cancelPendingRetry(false);
        attemptCount = 0;
    }

    function onFetchError(info = {}) {
        if (!activeGen || activeGen.handled || activeGen.userStopped) return;
        if (info && info.aborted) return;

        activeGen.fetchFailed = true;
        const parts = [];
        if (info && info.status) parts.push(`HTTP ${info.status}`);
        if (info && info.reason) {
            const cleanReason = String(info.reason).replace(/\s+/g, ' ').trim();
            if (cleanReason && !parts.some(p => cleanReason.includes(p))) {
                parts.push(cleanReason.length > 80 ? `${cleanReason.slice(0, 80)}…` : cleanReason);
            }
        }
        activeGen.fetchErrorReason = parts.join(' · ') || '网络或接口异常';

        // 兜底：若某些报错路径未触发 GENERATION_ENDED，则在 280ms 后直接进入判定
        const targetGen = activeGen;
        if (fetchErrorFallbackTimer) clearTimeout(fetchErrorFallbackTimer);
        fetchErrorFallbackTimer = setTimeout(() => {
            fetchErrorFallbackTimer = null;
            if (targetGen && !targetGen.handled) {
                evaluateCompletedGeneration(targetGen);
            }
        }, 280);
    }

    /**
     * 供 index.js 的 window.fetch 拦截器调用，观察文本生成请求响应是否失败（不消耗原 response 流）
     */
    function observeFetchPromise(fetchPromise, fetchInit = null) {
        if (!fetchPromise || typeof fetchPromise.then !== 'function') return fetchPromise;
        const signal = fetchInit && fetchInit.signal ? fetchInit.signal : null;

        fetchPromise.then((response) => {
            if (!response) return;
            if (!response.ok) {
                const status = response.status;
                const statusText = response.statusText || '';
                // 立即标记请求失败，避免大体积错误响应体读取慢于 GENERATION_ENDED
                onFetchError({ status, reason: statusText });
                if (typeof response.clone === 'function') {
                    response.clone().text().then((bodyText) => {
                        let detail = statusText;
                        try {
                            const parsed = JSON.parse(bodyText);
                            detail = parsed?.error?.message || parsed?.message || parsed?.error || detail;
                        } catch (_) {
                            if (!detail && bodyText) detail = bodyText.slice(0, 80);
                        }
                        if (typeof detail === 'string' && detail.trim()) {
                            onFetchError({ status, reason: detail });
                        }
                    }).catch(() => { });
                }
                return;
            }

            // 非流式 JSON 响应中返回 { error: ... }（例如酒馆部分后端 200 返回错误对象）
            const contentType = response.headers && typeof response.headers.get === 'function'
                ? String(response.headers.get('content-type') || '').toLowerCase()
                : '';
            if (contentType.includes('application/json') && typeof response.clone === 'function') {
                response.clone().json().then((data) => {
                    if (data && data.error) {
                        const msg = typeof data.error === 'string'
                            ? data.error
                            : (data.error.message || data.response || '接口返回错误');
                        onFetchError({ reason: String(msg) });
                    }
                }).catch(() => { });
            }
        }).catch((err) => {
            const isAborted = Boolean(
                (signal && signal.aborted) ||
                (err && (err.name === 'AbortError' || /abort/i.test(String(err.message || ''))))
            );
            if (!isAborted) {
                onFetchError({ reason: (err && err.message) ? String(err.message) : '网络连接失败' });
            }
        });

        return fetchPromise;
    }

    function onCharacterMessageRendered(messageId, renderType) {
        if (renderType === 'first_message') return;
        if (!activeGen || activeGen.handled) return;

        if (Number.isInteger(Number(messageId))) {
            activeGen.renderedMsgIndex = Number(messageId);
        }

        const ctx = getCtx();
        const sp = ctx && ctx.streamingProcessor;
        if (sp && sp.isStopped && !sp.isFinished && !activeGen.userStopped) {
            activeGen.streamErrored = true;
        }
    }

    function onGenerationEnded() {
        if (!activeGen || activeGen.handled) return;
        const targetGen = activeGen;
        if (endSettleTimer) clearTimeout(endSettleTimer);
        endSettleTimer = setTimeout(() => {
            endSettleTimer = null;
            evaluateCompletedGeneration(targetGen);
        }, 80);
    }

    function bindEvents() {
        if (eventsBound) return;
        const ctx = getCtx();
        if (!ctx || !ctx.eventSource) return;
        const ev = ctx.eventTypes || ctx.event_types;
        if (!ev) return;

        if (ev.GENERATION_STARTED) {
            ctx.eventSource.on(ev.GENERATION_STARTED, (type, options, dryRun) => {
                onGenerationStarted(type, options, dryRun);
            });
        }
        if (ev.GENERATION_STOPPED) {
            ctx.eventSource.on(ev.GENERATION_STOPPED, () => {
                onGenerationStopped();
            });
        }
        if (ev.CHARACTER_MESSAGE_RENDERED) {
            ctx.eventSource.on(ev.CHARACTER_MESSAGE_RENDERED, (id, renderType) => {
                onCharacterMessageRendered(id, renderType);
            });
        }
        if (ev.GENERATION_ENDED) {
            ctx.eventSource.on(ev.GENERATION_ENDED, () => {
                onGenerationEnded();
            });
        }
        if (ev.USER_MESSAGE_RENDERED) {
            ctx.eventSource.on(ev.USER_MESSAGE_RENDERED, () => {
                onUserMessageSent();
            });
        }
        if (ev.CHAT_CHANGED) {
            ctx.eventSource.on(ev.CHAT_CHANGED, () => {
                resetForChatSwitch();
            });
        }

        eventsBound = true;
    }

    // ==================== 折叠条第 4 页签「🔁 重试」UI ====================

    function renderIntoContainer($container) {
        if (typeof $ === 'undefined' || !$container || !$container.length) return;
        const cfg = getConfig();
        const enabled = Boolean(cfg.autoRetryEnabled);
        const statusText = pendingRetry
            ? `倒计时 ${pendingRetry.attempt}/${pendingRetry.maxCount}`
            : (activeGen && activeGen.isAutoRetry ? `重试中 ${attemptCount}/${cfg.autoRetryMaxCount}` : (enabled ? '已开启' : '已关闭'));
        const statusCls = pendingRetry || (activeGen && activeGen.isAutoRetry)
            ? 'is-once'
            : (enabled ? 'is-armed' : 'is-empty');

        $container.html(`
            <div class="gg-retry-top">
                <label class="gg-retry-switch-lbl">
                    <input type="checkbox" id="gg-retry-enabled" ${enabled ? 'checked' : ''} />
                    <span>启用自动重试</span>
                </label>
                <span class="gg-dir-badge ${statusCls}">${escHtml(statusText)}</span>
                <div class="gg-dir-ctrl-spacer"></div>
                ${pendingRetry ? '<button type="button" id="gg-retry-panel-cancel" class="gg-dir-mini-btn is-danger">取消本次</button>' : ''}
            </div>

            <div class="gg-retry-body ${enabled ? '' : 'is-disabled'}">
                <div class="gg-retry-rule-list">
                    <label class="gg-retry-rule-row">
                        <input type="checkbox" id="gg-retry-on-error" ${cfg.autoRetryOnError ? 'checked' : ''} ${enabled ? '' : 'disabled'} />
                        <span>请求出错自动重试</span>
                        <span class="gg-retry-hint">HTTP报错 / 断连 / 流中断</span>
                    </label>
                    <div class="gg-retry-rule-row">
                        <label class="gg-retry-rule-check">
                            <input type="checkbox" id="gg-retry-on-short" ${cfg.autoRetryOnShort ? 'checked' : ''} ${enabled ? '' : 'disabled'} />
                            <span>消息过短自动重试</span>
                        </label>
                        <div class="gg-retry-inline-num">
                            <span>少于</span>
                            <input type="number" id="gg-retry-min-chars" class="gg-retry-num-input" min="1" max="5000" step="5" value="${cfg.autoRetryMinChars}" ${enabled && cfg.autoRetryOnShort ? '' : 'disabled'} />
                            <span>字</span>
                        </div>
                    </div>
                </div>

                <div class="gg-retry-param-grid">
                    <label class="gg-retry-param-box">
                        <span class="gg-retry-param-lbl">最大重试次数</span>
                        <div class="gg-retry-inline-num">
                            <input type="number" id="gg-retry-max-count" class="gg-retry-num-input" min="1" max="10" step="1" value="${cfg.autoRetryMaxCount}" ${enabled ? '' : 'disabled'} />
                            <span>次</span>
                        </div>
                    </label>
                    <label class="gg-retry-param-box">
                        <span class="gg-retry-param-lbl">重试延迟</span>
                        <div class="gg-retry-inline-num">
                            <input type="number" id="gg-retry-delay-sec" class="gg-retry-num-input" min="0.5" max="30" step="0.5" value="${cfg.autoRetryDelaySec}" ${enabled ? '' : 'disabled'} />
                            <span>秒</span>
                        </div>
                    </label>
                </div>

                <div class="gg-retry-foot">
                    采用覆盖重生成（剔除记忆标签与思维链后计字），手动点停止不会触发。
                </div>
            </div>
        `);

        $container.find('#gg-retry-enabled').on('change', function () {
            cfg.autoRetryEnabled = $(this).prop('checked');
            if (!cfg.autoRetryEnabled) cancelPendingRetry(false);
            saveGlobalConfig(true);
            refreshPanel();
        });

        $container.find('#gg-retry-on-error').on('change', function () {
            cfg.autoRetryOnError = $(this).prop('checked');
            saveGlobalConfig(true);
        });

        $container.find('#gg-retry-on-short').on('change', function () {
            cfg.autoRetryOnShort = $(this).prop('checked');
            saveGlobalConfig(true);
            refreshPanel();
        });

        $container.find('#gg-retry-min-chars').on('change', function () {
            cfg.autoRetryMinChars = Math.round(clampNum($(this).val(), 1, 5000, DEFAULTS.autoRetryMinChars));
            $(this).val(cfg.autoRetryMinChars);
            saveGlobalConfig(true);
        });

        $container.find('#gg-retry-max-count').on('change', function () {
            cfg.autoRetryMaxCount = Math.round(clampNum($(this).val(), 1, 10, DEFAULTS.autoRetryMaxCount));
            $(this).val(cfg.autoRetryMaxCount);
            saveGlobalConfig(true);
        });

        $container.find('#gg-retry-delay-sec').on('change', function () {
            cfg.autoRetryDelaySec = Math.round(clampNum($(this).val(), 0.5, 30, DEFAULTS.autoRetryDelaySec) * 10) / 10;
            $(this).val(cfg.autoRetryDelaySec);
            saveGlobalConfig(true);
        });

        $container.find('#gg-retry-panel-cancel').on('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            cancelPendingRetry(true);
        });
    }

    function refreshPanel() {
        if (typeof $ === 'undefined') return;
        const $pane = $('#gg-dir-pane-retry');
        if (!$pane.length) return;
        renderIntoContainer($pane);
    }

    function getRuntimeState() {
        return {
            attemptCount,
            hasPendingRetry: Boolean(pendingRetry),
            pendingRetry: pendingRetry ? { ...pendingRetry } : null,
            activeGen: activeGen ? { ...activeGen } : null
        };
    }

    function init() {
        ensureConfigDefaults(window.Gaigai.config_obj);
        bindEvents();
    }

    // ==================== 挂载到 window.Gaigai.AutoRetry ====================

    window.Gaigai.AutoRetry = {
        DEFAULTS,
        init,
        ensureConfigDefaults,
        measureEffectiveLength,
        observeFetchPromise,
        onGenerationStarted,
        onGenerationStopped,
        onUserMessageSent,
        onFetchError,
        onCharacterMessageRendered,
        onGenerationEnded,
        cancelPendingRetry,
        triggerPendingRetryNow,
        resetForChatSwitch,
        renderIntoContainer,
        refreshPanel,
        getRuntimeState
    };

    console.log('🔁 [AutoRetry] 自动重试模块加载完成');
})();
