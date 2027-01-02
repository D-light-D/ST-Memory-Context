// ========================================================================
// ⚡ API 快切管理器 - API Quick Switcher for ST-Memory-Context
// 读取并保存 SillyTavern 当前 API 连接设置（不含预设 Preset），
// 支持新增（带确认）、删除（带确认）、覆盖（带确认）及一键切换。
// 适配 SillyTavern 1.20.2 (ee4bd4fd7) SlashCommandParser + oai_settings + customProviders。
// ========================================================================
(function () {
    'use strict';
    /* global $, window, document, localStorage, SillyTavern, toastr */

    if (typeof window.Gaigai === 'undefined') {
        console.error('❌ [ApiSwitcher] 错误：window.Gaigai 未定义！请确保 index.js 先加载。');
        return;
    }

    let isSwitching = false;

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

    function getConfig() {
        const cfg = window.Gaigai.config_obj || {};
        ensureConfigDefaults(cfg);
        return cfg;
    }

    function ensureConfigDefaults(cfg) {
        if (!cfg || typeof cfg !== 'object') return;
        if (!Array.isArray(cfg.apiQuickProfiles)) {
            cfg.apiQuickProfiles = [];
        }
        if (typeof cfg.apiQuickActiveId !== 'string') {
            cfg.apiQuickActiveId = '';
        }
        if (!Number.isFinite(Number(cfg.apiQuickUpdatedAt))) {
            cfg.apiQuickUpdatedAt = 0;
        }
    }

    function saveGlobalConfig(syncCloud = true) {
        const cfg = getConfig();
        if (syncCloud) {
            cfg.apiQuickUpdatedAt = Math.max(Date.now(), (Number(cfg.apiQuickUpdatedAt) || 0) + 1);
        }
        try {
            localStorage.setItem('gg_config', JSON.stringify(cfg));
        } catch (e) {
            console.warn('⚠️ [ApiSwitcher] 保存本地配置失败:', e);
        }
        if (syncCloud && typeof window.Gaigai.saveAllSettingsToCloud === 'function') {
            Promise.resolve(window.Gaigai.saveAllSettingsToCloud()).catch((err) => {
                console.warn('⚠️ [ApiSwitcher] 云端同步 API 配置失败:', err);
            });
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

    function generateId() {
        return `api_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    }

    function getProfiles() {
        const cfg = getConfig();
        return cfg.apiQuickProfiles;
    }

    function getActiveProfileId() {
        return getConfig().apiQuickActiveId || '';
    }

    // ==================== SillyTavern API 读写封装 ====================

    async function runSlashCmd(name, value = '', extraArgs = {}) {
        const ctx = getCtx();
        const commands = ctx && ctx.SlashCommandParser && ctx.SlashCommandParser.commands;
        const cmd = commands && commands[name];
        if (!cmd || typeof cmd.callback !== 'function') {
            return null;
        }
        const namedArgs = Object.assign({ quiet: 'true' }, extraArgs);
        try {
            const res = await cmd.callback(namedArgs, value);
            return res !== undefined && res !== null ? String(res) : '';
        } catch (e) {
            console.warn(`⚠️ [ApiSwitcher] 执行命令 /${name} 失败:`, e);
            return null;
        }
    }

    /**
     * 读取 SillyTavern 当前正在使用的 API 设置（严格不含 Preset 预设）
     */
    async function captureCurrentApiSettings() {
        const ctx = getCtx();
        const mainApi = ctx && ctx.mainApi ? String(ctx.mainApi) : 'openai';
        const mode = mainApi === 'openai' ? 'cc' : 'tc';
        const oai = (ctx && ctx.chatCompletionSettings && typeof ctx.chatCompletionSettings === 'object')
            ? ctx.chatCompletionSettings
            : null;

        const api = (await runSlashCmd('api', '')) || '';
        const apiUrl = (await runSlashCmd('api-url', '', { connect: 'false' })) || '';
        const model = (await runSlashCmd('model', '')) || '';
        const secretId = (await runSlashCmd('secret-id', '')) || '';

        let proxy = '';
        let reverseProxy = '';
        let proxyPassword = '';
        let promptPostProcessing = '';
        let customProviderId = '';
        let additionalParameters;
        let openrouterProviders;

        if (mode === 'cc') {
            proxy = (await runSlashCmd('proxy', '')) || '';
            if (oai) {
                reverseProxy = typeof oai.reverse_proxy === 'string' ? oai.reverse_proxy : '';
                proxyPassword = typeof oai.proxy_password === 'string' ? oai.proxy_password : '';
            }
            const ppp = await runSlashCmd('prompt-post-processing', '');
            if (ppp !== null) {
                promptPostProcessing = ppp || 'none';
            } else if (oai && typeof oai.custom_prompt_post_processing === 'string') {
                promptPostProcessing = oai.custom_prompt_post_processing || 'none';
            }
            // ST 1.20.x：记录扩展注册的 Custom Provider ID
            if (api.trim() === 'custom' && ctx && ctx.customProviders && typeof ctx.customProviders.active === 'function') {
                try {
                    customProviderId = String(ctx.customProviders.active() || '').trim();
                } catch (e) { }
            }
            // ST 1.20.x：记录所有 Chat Completion 源的 Additional Parameters（JSON 或空串）
            const addParams = await runSlashCmd('additional-parameters', '');
            if (addParams !== null) {
                additionalParameters = addParams.trim();
            }
            // ST 1.20.x：记录 OpenRouter 路由提供方选择
            if (api.trim() === 'openrouter') {
                const orProviders = await runSlashCmd('openrouter-providers', '');
                if (orProviders !== null) {
                    openrouterProviders = orProviders.trim();
                }
            }
        }

        const snapshot = {
            mode,
            api: api.trim(),
            apiUrl: apiUrl.trim(),
            model: model.trim(),
            proxy: proxy.trim(),
            reverseProxy: reverseProxy.trim(),
            proxyPassword,
            secretId: secretId.trim(),
            promptPostProcessing: promptPostProcessing.trim(),
            customProviderId
        };
        if (typeof additionalParameters === 'string') {
            snapshot.additionalParameters = additionalParameters;
        }
        if (typeof openrouterProviders === 'string') {
            snapshot.openrouterProviders = openrouterProviders;
        }
        return snapshot;
    }

    function buildSuggestedName(snapshot) {
        const apiPart = snapshot.api || (snapshot.mode === 'cc' ? 'ChatAPI' : 'TextAPI');
        const modelPart = snapshot.model || '';
        const raw = modelPart ? `${apiPart} · ${modelPart}` : apiPart;
        const base = raw.length > 36 ? raw.slice(0, 36) : raw;
        const existing = new Set(getProfiles().map(p => p.name));
        if (!existing.has(base)) return base;
        let idx = 2;
        while (existing.has(`${base} (${idx})`)) idx++;
        return `${base} (${idx})`;
    }

    function formatProfileSummaryLines(snapshot) {
        const lines = [];
        if (snapshot.api) lines.push(`API 源：${snapshot.api}`);
        if (snapshot.model) lines.push(`模型：${snapshot.model}`);
        if (snapshot.apiUrl) lines.push(`接口地址：${snapshot.apiUrl}`);
        if (snapshot.proxy) {
            lines.push(`反代预设：${snapshot.proxy}`);
        } else if (snapshot.reverseProxy) {
            lines.push(`反代地址：${snapshot.reverseProxy}`);
        }
        if (snapshot.secretId) {
            const shortSec = snapshot.secretId.length > 16 ? `${snapshot.secretId.slice(0, 12)}…` : snapshot.secretId;
            lines.push(`密钥槽位：${shortSec}`);
        }
        if (snapshot.mode === 'cc' && snapshot.customProviderId) {
            lines.push(`扩展提供方：${snapshot.customProviderId}`);
        }
        if (snapshot.mode === 'cc' && snapshot.promptPostProcessing) {
            lines.push(`后处理：${snapshot.promptPostProcessing}`);
        }
        if (snapshot.mode === 'cc' && snapshot.additionalParameters) {
            lines.push('附加参数：已配置');
        }
        if (snapshot.mode === 'cc' && snapshot.api === 'openrouter' && snapshot.openrouterProviders && snapshot.openrouterProviders !== '[]') {
            lines.push(`OR 路由：${snapshot.openrouterProviders}`);
        }
        if (snapshot.note && String(snapshot.note).trim()) {
            lines.push(`备注：${String(snapshot.note).trim()}`);
        }
        return lines;
    }

    function formatProfileSubtitle(profile) {
        const parts = [];
        if (profile.api) parts.push(profile.api);
        if (profile.model) parts.push(profile.model);
        if (profile.proxy) parts.push(`代理:${profile.proxy}`);
        else if (profile.reverseProxy) parts.push(profile.reverseProxy);
        else if (profile.apiUrl) parts.push(profile.apiUrl);
        return parts.join(' · ') || '空配置';
    }

    /**
     * 将选中的配置应用到 SillyTavern（不碰任何聊天/采样预设 Preset）
     */
    async function applyProfile(id) {
        if (isSwitching) return { ok: false, reason: 'busy' };
        const profile = getProfiles().find(p => p.id === id);
        if (!profile) return { ok: false, reason: 'not_found' };

        const ctx = getCtx();
        const oai = (ctx && ctx.chatCompletionSettings && typeof ctx.chatCompletionSettings === 'object')
            ? ctx.chatCompletionSettings
            : null;

        isSwitching = true;
        refreshPanel();

        try {
            const hasCustomProvidersApi = Boolean(ctx && ctx.customProviders && typeof ctx.customProviders.select === 'function');
            const activeCustomProviderBefore = (hasCustomProvidersApi && typeof ctx.customProviders.active === 'function')
                ? String(ctx.customProviders.active() || '').trim()
                : '';
            const targetCustomProvider = String(profile.customProviderId || '').trim();

            // 0. 仅当当前未激活扩展 Custom Provider 且目标为手动 Custom 时，切到 custom 源前预写 custom_url，
            //    避免 /api custom 用旧地址或空地址触发连接卡等 5 秒，同时避免污染旧扩展提供方的草稿
            if (profile.mode === 'cc' && profile.api === 'custom' && oai && !activeCustomProviderBefore && !targetCustomProvider) {
                oai.custom_url = profile.apiUrl || '';
                if (typeof $ !== 'undefined') $('#custom_api_url_text').val(oai.custom_url);
            }

            // 1. 切换 API 源
            if (profile.api) {
                await runSlashCmd('api', profile.api);
            }

            // 1.5 ST 1.20.x：处理扩展注册的 Custom Provider 切换或切回手动 Custom（null）
            if (profile.mode === 'cc' && profile.api === 'custom' && hasCustomProvidersApi) {
                const currentCustomProvider = (typeof ctx.customProviders.active === 'function')
                    ? String(ctx.customProviders.active() || '').trim()
                    : '';
                if (targetCustomProvider) {
                    if (currentCustomProvider !== targetCustomProvider) {
                        try {
                            await ctx.customProviders.select(targetCustomProvider);
                        } catch (e) {
                            console.warn(`⚠️ [ApiSwitcher] 切换扩展 Custom Provider「${targetCustomProvider}」失败，已回退手动字段:`, e);
                        }
                    }
                } else if (currentCustomProvider) {
                    try {
                        await ctx.customProviders.select(null);
                    } catch (e) {
                        console.warn('⚠️ [ApiSwitcher] 退出扩展 Custom Provider 失败:', e);
                    }
                }
            }

            // 2. 切换自定义/服务器接口地址
            if (profile.apiUrl) {
                await runSlashCmd('api-url', profile.apiUrl, { connect: 'false' });
            } else if (profile.mode === 'cc' && oai && profile.api === 'custom' && !targetCustomProvider) {
                oai.custom_url = '';
                if (typeof $ !== 'undefined') {
                    const $customUrl = $('#custom_api_url_text');
                    if ($customUrl.length) $customUrl.val('').trigger('input');
                }
            }

            // 3. 切换反代预设或原始反代字段（切回直连时清理残留反代并同步 DOM 状态）
            if (profile.mode === 'cc') {
                if (profile.proxy) {
                    await runSlashCmd('proxy', profile.proxy);
                } else if (oai) {
                    oai.reverse_proxy = profile.reverseProxy || '';
                    oai.proxy_password = profile.proxyPassword || '';
                    if (typeof $ !== 'undefined') {
                        const $proxyPreset = $('#openai_proxy_preset');
                        const $revProxy = $('#openai_reverse_proxy');
                        const $proxyPw = $('#openai_proxy_access_key');
                        if ($proxyPreset.length) $proxyPreset.val('');
                        if ($revProxy.length) $revProxy.val(oai.reverse_proxy).trigger('input');
                        if ($proxyPw.length) $proxyPw.val(oai.proxy_password).trigger('input');
                    }
                }
            }

            // 4. 切换服务端保存的 API 密钥槽位（安全无明文）
            if (profile.secretId) {
                await runSlashCmd('secret-id', profile.secretId);
            }

            // 5. 切换模型 ID
            if (profile.model) {
                await runSlashCmd('model', profile.model);
            }

            // 5.5 ST 1.20.x：恢复 OpenRouter 路由提供方选择
            if (profile.mode === 'cc' && profile.api === 'openrouter' && typeof profile.openrouterProviders === 'string' && profile.openrouterProviders) {
                await runSlashCmd('openrouter-providers', profile.openrouterProviders);
            }

            // 6. 恢复提示词后处理模式（仅 Chat Completion；ST 1.20.2 支持空值/none 清理）
            if (profile.mode === 'cc' && typeof profile.promptPostProcessing === 'string') {
                const pppVal = profile.promptPostProcessing.trim();
                if (pppVal && pppVal !== 'none') {
                    await runSlashCmd('prompt-post-processing', pppVal);
                } else if (pppVal === 'none' || profile.promptPostProcessing === '') {
                    await runSlashCmd('prompt-post-processing', 'none', { force: 'true' });
                }
            }

            // 7. ST 1.20.x：恢复或清空当前 Chat Completion 源的 Additional Parameters
            if (profile.mode === 'cc' && typeof profile.additionalParameters === 'string') {
                if (profile.additionalParameters) {
                    await runSlashCmd('additional-parameters', profile.additionalParameters);
                } else {
                    await runSlashCmd('additional-parameters', '', { force: 'true' });
                }
            }

            if (ctx && typeof ctx.saveSettingsDebounced === 'function') {
                ctx.saveSettingsDebounced();
            }

            const cfg = getConfig();
            cfg.apiQuickActiveId = profile.id;
            saveGlobalConfig(false);

            if (typeof toastr !== 'undefined') {
                toastr.success(`已切换到「${profile.name}」`, 'API 快切', { timeOut: 1800 });
            }
            return { ok: true, profile };
        } catch (err) {
            console.error('❌ [ApiSwitcher] 切换 API 失败:', err);
            if (typeof toastr !== 'undefined') {
                toastr.error(`切换失败: ${err.message || err}`, 'API 快切');
            }
            return { ok: false, reason: 'error', error: err };
        } finally {
            isSwitching = false;
            refreshPanel();
        }
    }

    // ==================== 增 / 改 / 覆 / 删 数据操作 ====================

    function createProfileFromSnapshot(name, snapshot, note = '') {
        const cleanName = String(name || '').trim();
        if (!cleanName) return { ok: false, error: '配置名称不能为空' };

        const profiles = getProfiles();
        if (profiles.some(p => p.name === cleanName)) {
            return { ok: false, error: `已存在同名配置「${cleanName}」` };
        }

        const cleanNote = String(note !== undefined && note !== null ? note : (snapshot && snapshot.note ? snapshot.note : '')).trim();
        const now = Date.now();
        const item = {
            id: generateId(),
            name: cleanName,
            note: cleanNote,
            mode: snapshot.mode === 'tc' ? 'tc' : 'cc',
            api: String(snapshot.api || ''),
            apiUrl: String(snapshot.apiUrl || ''),
            model: String(snapshot.model || ''),
            proxy: String(snapshot.proxy || ''),
            reverseProxy: String(snapshot.reverseProxy || ''),
            proxyPassword: String(snapshot.proxyPassword || ''),
            secretId: String(snapshot.secretId || ''),
            promptPostProcessing: String(snapshot.promptPostProcessing || ''),
            customProviderId: String(snapshot.customProviderId || ''),
            ...(typeof snapshot.additionalParameters === 'string' ? { additionalParameters: snapshot.additionalParameters } : {}),
            ...(typeof snapshot.openrouterProviders === 'string' ? { openrouterProviders: snapshot.openrouterProviders } : {}),
            createdAt: now,
            updatedAt: now
        };

        profiles.push(item);
        const cfg = getConfig();
        cfg.apiQuickActiveId = item.id;
        saveGlobalConfig(true);
        refreshPanel();
        return { ok: true, profile: item };
    }

    function updateProfileMeta(id, { name, note } = {}) {
        const profiles = getProfiles();
        const idx = profiles.findIndex(p => p.id === id);
        if (idx === -1) return { ok: false, error: '未找到目标配置' };

        const old = profiles[idx];
        const cleanName = name !== undefined ? String(name || '').trim() : old.name;
        if (!cleanName) return { ok: false, error: '配置名称不能为空' };

        if (profiles.some(p => p.id !== id && p.name === cleanName)) {
            return { ok: false, error: `已存在同名配置「${cleanName}」` };
        }

        const cleanNote = note !== undefined ? String(note || '').trim() : String(old.note || '').trim();
        const updated = {
            ...old,
            name: cleanName,
            note: cleanNote,
            updatedAt: Date.now()
        };

        profiles[idx] = updated;
        saveGlobalConfig(true);
        refreshPanel();
        return { ok: true, profile: updated };
    }

    function overwriteProfileWithSnapshot(id, snapshot) {
        const profiles = getProfiles();
        const idx = profiles.findIndex(p => p.id === id);
        if (idx === -1) return { ok: false, error: '未找到目标配置' };

        const old = profiles[idx];
        const updated = {
            ...old,
            note: String(old.note || ''),
            mode: snapshot.mode === 'tc' ? 'tc' : 'cc',
            api: String(snapshot.api || ''),
            apiUrl: String(snapshot.apiUrl || ''),
            model: String(snapshot.model || ''),
            proxy: String(snapshot.proxy || ''),
            reverseProxy: String(snapshot.reverseProxy || ''),
            proxyPassword: String(snapshot.proxyPassword || ''),
            secretId: String(snapshot.secretId || ''),
            promptPostProcessing: String(snapshot.promptPostProcessing || ''),
            customProviderId: String(snapshot.customProviderId || ''),
            updatedAt: Date.now()
        };
        if (updated.mode === 'cc' && typeof snapshot.additionalParameters === 'string') {
            updated.additionalParameters = snapshot.additionalParameters;
        } else {
            delete updated.additionalParameters;
        }
        if (updated.mode === 'cc' && updated.api === 'openrouter' && typeof snapshot.openrouterProviders === 'string') {
            updated.openrouterProviders = snapshot.openrouterProviders;
        } else {
            delete updated.openrouterProviders;
        }

        profiles[idx] = updated;
        saveGlobalConfig(true);
        refreshPanel();
        return { ok: true, profile: updated };
    }

    function deleteProfileById(id) {
        const profiles = getProfiles();
        const idx = profiles.findIndex(p => p.id === id);
        if (idx === -1) return { ok: false, error: '未找到目标配置' };

        const [removed] = profiles.splice(idx, 1);
        const cfg = getConfig();
        if (cfg.apiQuickActiveId === id) {
            cfg.apiQuickActiveId = '';
        }
        saveGlobalConfig(true);
        refreshPanel();
        return { ok: true, removed };
    }

    // ==================== 确认弹窗（新增 / 编辑 / 覆盖 / 删除 均带确认） ====================

    function openConfirmDialog({
        title,
        messageHtml,
        inputValue = null,
        inputLabel = '',
        inputPlaceholder = '',
        noteValue = null,
        noteLabel = '备注（选填）',
        notePlaceholder = '可填写用途、线路特点、价格等备注…',
        confirmText = '确认',
        danger = false,
        validate = null
    }) {
        return new Promise((resolve) => {
            if (typeof $ === 'undefined' || typeof document === 'undefined') {
                resolve({ confirmed: false, value: '', note: '' });
                return;
            }

            $('#gg-api-dialog-ov').remove();

            const hasInput = inputValue !== null;
            const hasNote = noteValue !== null;
            const nameFieldHtml = hasInput ? `
                <div class="gg-api-dialog-field">
                    ${inputLabel ? `<label class="gg-api-dialog-label" for="gg-api-dialog-input">${escHtml(inputLabel)}</label>` : ''}
                    <input type="text" id="gg-api-dialog-input" class="gg-api-dialog-input" placeholder="${escHtml(inputPlaceholder)}" value="${escHtml(inputValue)}" />
                </div>` : '';
            const noteFieldHtml = hasNote ? `
                <div class="gg-api-dialog-field">
                    ${noteLabel ? `<label class="gg-api-dialog-label" for="gg-api-dialog-note">${escHtml(noteLabel)}</label>` : ''}
                    <textarea id="gg-api-dialog-note" class="gg-api-dialog-input gg-api-dialog-textarea" rows="2" maxlength="200" placeholder="${escHtml(notePlaceholder)}">${escHtml(noteValue)}</textarea>
                </div>` : '';

            const $ov = $(`
                <div id="gg-api-dialog-ov" class="gg-api-dialog-ov">
                    <div class="gg-api-dialog-box" role="dialog" aria-modal="true">
                        <div class="gg-api-dialog-hd">
                            <span class="gg-api-dialog-title">${escHtml(title)}</span>
                            <button type="button" class="gg-api-dialog-x" aria-label="关闭">×</button>
                        </div>
                        <div class="gg-api-dialog-bd">
                            <div class="gg-api-dialog-msg">${messageHtml}</div>
                            ${nameFieldHtml}
                            ${noteFieldHtml}
                            <div id="gg-api-dialog-err" class="gg-api-dialog-err" style="display:none;"></div>
                        </div>
                        <div class="gg-api-dialog-ft">
                            <button type="button" class="gg-api-dialog-btn" id="gg-api-dialog-cancel">取消</button>
                            <button type="button" class="gg-api-dialog-btn ${danger ? 'is-danger' : 'is-primary'}" id="gg-api-dialog-ok">${escHtml(confirmText)}</button>
                        </div>
                    </div>
                </div>
            `);

            // 📱 手机浏览器可视区域自适应定位（兼容软键盘弹起、地址栏伸缩、iOS/Android WebView）
            const positionOverlay = () => {
                const vv = window.visualViewport;
                if (vv && vv.width > 0 && vv.height > 0) {
                    $ov.css({
                        top: `${Math.max(0, vv.offsetTop)}px`,
                        left: `${Math.max(0, vv.offsetLeft)}px`,
                        width: `${vv.width}px`,
                        height: `${vv.height}px`,
                        right: 'auto',
                        bottom: 'auto'
                    });
                } else {
                    $ov.css({
                        top: '0px',
                        left: '0px',
                        width: '100vw',
                        height: '100dvh',
                        right: 'auto',
                        bottom: 'auto'
                    });
                }
            };

            let settled = false;
            const close = (result) => {
                if (settled) return;
                settled = true;
                $(document).off('keydown.ggApiDialog');
                $(window).off('resize.ggApiDialog');
                if (window.visualViewport) {
                    window.visualViewport.removeEventListener('resize', positionOverlay);
                    window.visualViewport.removeEventListener('scroll', positionOverlay);
                }
                $ov.remove();
                resolve(result);
            };

            $ov.on('click', (e) => {
                if (e.target === $ov[0]) close({ confirmed: false, value: '', note: '' });
            });
            $ov.find('.gg-api-dialog-x, #gg-api-dialog-cancel').on('click', () => {
                close({ confirmed: false, value: '', note: '' });
            });

            const submit = () => {
                const val = hasInput ? String($ov.find('#gg-api-dialog-input').val() || '').trim() : '';
                const note = hasNote ? String($ov.find('#gg-api-dialog-note').val() || '').trim() : '';
                if (hasInput && !val) {
                    $ov.find('#gg-api-dialog-err').text('名称不能为空').show();
                    $ov.find('#gg-api-dialog-input').focus();
                    return;
                }
                if (typeof validate === 'function') {
                    const errMsg = validate(val, note);
                    if (errMsg) {
                        $ov.find('#gg-api-dialog-err').text(errMsg).show();
                        if (hasInput) $ov.find('#gg-api-dialog-input').focus();
                        return;
                    }
                }
                close({ confirmed: true, value: val, note });
            };

            $ov.find('#gg-api-dialog-ok').on('click', submit);
            $ov.find('#gg-api-dialog-input').on('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    submit();
                }
            });

            $(document).off('keydown.ggApiDialog').on('keydown.ggApiDialog', (e) => {
                if (e.key === 'Escape') {
                    e.preventDefault();
                    close({ confirmed: false, value: '', note: '' });
                }
            });

            $('body').append($ov);
            positionOverlay();
            $(window).on('resize.ggApiDialog', positionOverlay);
            if (window.visualViewport) {
                window.visualViewport.addEventListener('resize', positionOverlay, { passive: true });
                window.visualViewport.addEventListener('scroll', positionOverlay, { passive: true });
            }

            // 仅在桌面端自动聚焦输入框；手机端避免刚打开弹窗就强制弹软键盘顶飞弹窗
            const ctx = getCtx();
            const isMobileView = Boolean(
                (ctx && typeof ctx.isMobile === 'function' && ctx.isMobile()) ||
                (typeof window !== 'undefined' && window.innerWidth <= 768)
            );
            if (hasInput && !isMobileView) {
                const $inp = $ov.find('#gg-api-dialog-input');
                $inp.focus();
                if ($inp[0] && typeof $inp[0].select === 'function') $inp[0].select();
            }
        });
    }

    function buildSnapshotPreviewHtml(snapshot) {
        const lines = formatProfileSummaryLines(snapshot);
        if (lines.length === 0) {
            return `<div class="gg-api-dialog-preview">未检测到已填写的 API 字段</div>`;
        }
        return `<div class="gg-api-dialog-preview">${lines.map(l => `<div>${escHtml(l)}</div>`).join('')}</div>`;
    }

    async function promptCreateCurrentProfile() {
        const snapshot = await captureCurrentApiSettings();
        const suggested = buildSuggestedName(snapshot);
        const res = await openConfirmDialog({
            title: '➕ 保存当前 API 设置',
            messageHtml: `<div>确认将 SillyTavern 当前 API 设置保存为新配置？（不含聊天预设）</div>${buildSnapshotPreviewHtml(snapshot)}`,
            inputValue: suggested,
            inputLabel: '配置名称',
            inputPlaceholder: '请输入配置名称',
            noteValue: '',
            confirmText: '确认新增',
            validate: (name) => {
                if (getProfiles().some(p => p.name === name)) {
                    return `已存在同名配置「${name}」`;
                }
                return '';
            }
        });
        if (!res.confirmed) return { ok: false, cancelled: true };

        const result = createProfileFromSnapshot(res.value, snapshot, res.note);
        if (!result.ok) {
            if (typeof toastr !== 'undefined') toastr.warning(result.error, 'API 快切');
            return result;
        }
        if (typeof toastr !== 'undefined') {
            toastr.success(`已新增配置「${result.profile.name}」`, 'API 快切', { timeOut: 1800 });
        }
        return result;
    }

    async function promptEditProfile(id) {
        const target = getProfiles().find(p => p.id === id);
        if (!target) return { ok: false, error: '未找到目标配置' };

        const res = await openConfirmDialog({
            title: '✏️ 重命名与备注',
            messageHtml: `<div>修改该 API 条目的显示名称与备注信息（留空备注即可清除）。</div>${buildSnapshotPreviewHtml({ ...target, note: '' })}`,
            inputValue: target.name,
            inputLabel: '配置名称',
            inputPlaceholder: '请输入新的配置名称',
            noteValue: String(target.note || ''),
            confirmText: '保存修改',
            validate: (name) => {
                if (getProfiles().some(p => p.id !== id && p.name === name)) {
                    return `已存在同名配置「${name}」`;
                }
                return '';
            }
        });
        if (!res.confirmed) return { ok: false, cancelled: true };

        const result = updateProfileMeta(id, { name: res.value, note: res.note });
        if (!result.ok) {
            if (typeof toastr !== 'undefined') toastr.warning(result.error, 'API 快切');
            return result;
        }
        if (typeof toastr !== 'undefined') {
            toastr.success(`已更新配置「${result.profile.name}」`, 'API 快切', { timeOut: 1800 });
        }
        return result;
    }

    async function promptOverwriteProfile(id) {
        const target = getProfiles().find(p => p.id === id);
        if (!target) return { ok: false, error: '未找到目标配置' };

        const snapshot = await captureCurrentApiSettings();
        const res = await openConfirmDialog({
            title: '🔄 覆盖 API 配置',
            messageHtml: `<div>确定用 SillyTavern 当前 API 设置覆盖 <strong>${escHtml(target.name)}</strong> 吗？</div>${buildSnapshotPreviewHtml(snapshot)}`,
            confirmText: '确认覆盖'
        });
        if (!res.confirmed) return { ok: false, cancelled: true };

        const result = overwriteProfileWithSnapshot(id, snapshot);
        if (result.ok && typeof toastr !== 'undefined') {
            toastr.success(`已覆盖配置「${target.name}」`, 'API 快切', { timeOut: 1800 });
        }
        return result;
    }

    async function promptDeleteProfile(id) {
        const target = getProfiles().find(p => p.id === id);
        if (!target) return { ok: false, error: '未找到目标配置' };

        const res = await openConfirmDialog({
            title: '🗑️ 删除 API 配置',
            messageHtml: `<div>确定删除配置 <strong>${escHtml(target.name)}</strong> 吗？此操作不可撤销。</div>${buildSnapshotPreviewHtml(target)}`,
            confirmText: '确认删除',
            danger: true
        });
        if (!res.confirmed) return { ok: false, cancelled: true };

        const result = deleteProfileById(id);
        if (result.ok && typeof toastr !== 'undefined') {
            toastr.info(`已删除配置「${target.name}」`, 'API 快切', { timeOut: 1800 });
        }
        return result;
    }

    // ==================== 折叠条内「API 快切」页签渲染 ====================

    function renderIntoContainer($container) {
        if (typeof $ === 'undefined' || !$container || !$container.length) return;
        const profiles = getProfiles();
        const activeId = getActiveProfileId();

        let listHtml = '';
        if (profiles.length === 0) {
            listHtml = `<div class="gg-api-empty">暂无已保存的 API 配置，点击下方「保存当前」即可新增</div>`;
        } else {
            listHtml = profiles.map(p => {
                const isActive = p.id === activeId;
                const subtitle = formatProfileSubtitle(p);
                const noteText = String(p.note || '').trim();
                const noteHtml = noteText
                    ? `<span class="gg-api-item-note" title="${escHtml(noteText)}">📝 ${escHtml(noteText)}</span>`
                    : '';
                return `
                <div class="gg-api-item ${isActive ? 'is-active' : ''}" data-id="${escHtml(p.id)}">
                    <button type="button" class="gg-api-item-main" data-id="${escHtml(p.id)}" ${isSwitching ? 'disabled' : ''} title="点击切换到此 API 配置">
                        <span class="gg-api-item-name">${isActive ? '● ' : ''}${escHtml(p.name)}</span>
                        <span class="gg-api-item-sub">${escHtml(subtitle)}</span>
                        ${noteHtml}
                    </button>
                    <div class="gg-api-item-ops">
                        <button type="button" class="gg-dir-mini-btn gg-api-btn-edit" data-id="${escHtml(p.id)}" ${isSwitching ? 'disabled' : ''} title="重命名或编辑备注">编辑</button>
                        <button type="button" class="gg-dir-mini-btn gg-api-btn-overwrite" data-id="${escHtml(p.id)}" ${isSwitching ? 'disabled' : ''} title="用当前酒馆 API 设置覆盖此项">覆盖</button>
                        <button type="button" class="gg-dir-mini-btn is-danger gg-api-btn-delete" data-id="${escHtml(p.id)}" ${isSwitching ? 'disabled' : ''} title="删除此配置">删除</button>
                    </div>
                </div>`;
            }).join('');
        }

        $container.html(`
            <div class="gg-api-list">${listHtml}</div>
            <div class="gg-api-ft">
                <button type="button" id="gg-api-btn-add" class="gg-dir-mini-btn gg-api-add-btn" ${isSwitching ? 'disabled' : ''} title="读取酒馆当前 API 设置并保存为新配置">
                    <i class="fa-solid fa-plus"></i> 保存当前 API
                </button>
            </div>
        `);

        $container.find('.gg-api-item-main').on('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            const id = String($(this).data('id') || '');
            if (id) applyProfile(id);
        });

        $container.find('.gg-api-btn-edit').on('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            const id = String($(this).data('id') || '');
            if (id) promptEditProfile(id);
        });

        $container.find('.gg-api-btn-overwrite').on('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            const id = String($(this).data('id') || '');
            if (id) promptOverwriteProfile(id);
        });

        $container.find('.gg-api-btn-delete').on('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            const id = String($(this).data('id') || '');
            if (id) promptDeleteProfile(id);
        });

        $container.find('#gg-api-btn-add').on('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            promptCreateCurrentProfile();
        });
    }

    function refreshPanel() {
        if (typeof $ === 'undefined') return;
        const $pane = $('#gg-dir-pane-api');
        if (!$pane.length) return;
        renderIntoContainer($pane);
    }

    function hydrateFromHostExtensionSettings() {
        const ctx = getCtx();
        const cloudCfg = ctx && ctx.extensionSettings && ctx.extensionSettings.st_memory_table && ctx.extensionSettings.st_memory_table.config;
        if (!cloudCfg || !Array.isArray(cloudCfg.apiQuickProfiles)) return;

        const cfg = getConfig();
        const cloudTs = Number(cloudCfg.apiQuickUpdatedAt) || Number(ctx.extensionSettings.st_memory_table.lastModified) || 0;
        const localTs = Number(cfg.apiQuickUpdatedAt) || 0;
        if ((cloudCfg.apiQuickProfiles.length > 0 && cfg.apiQuickProfiles.length === 0) || cloudTs > localTs) {
            cfg.apiQuickProfiles = JSON.parse(JSON.stringify(cloudCfg.apiQuickProfiles));
            if (typeof cloudCfg.apiQuickActiveId === 'string') {
                cfg.apiQuickActiveId = cloudCfg.apiQuickActiveId;
            }
            cfg.apiQuickUpdatedAt = Math.max(cloudTs, localTs);
            try { localStorage.setItem('gg_config', JSON.stringify(cfg)); } catch (e) { }
        }
    }

    function init() {
        ensureConfigDefaults(window.Gaigai.config_obj);
        hydrateFromHostExtensionSettings();
    }

    // ==================== 挂载到 window.Gaigai.ApiSwitcher ====================

    window.Gaigai.ApiSwitcher = {
        init,
        ensureConfigDefaults,
        getProfiles,
        getActiveProfileId,
        captureCurrentApiSettings,
        buildSuggestedName,
        formatProfileSummaryLines,
        formatProfileSubtitle,
        createProfileFromSnapshot,
        updateProfileMeta,
        overwriteProfileWithSnapshot,
        deleteProfileById,
        applyProfile,
        promptCreateCurrentProfile,
        promptEditProfile,
        promptOverwriteProfile,
        promptDeleteProfile,
        renderIntoContainer,
        refreshPanel
    };

    console.log('⚡ [ApiSwitcher] API 快切模块加载完成');
})();
