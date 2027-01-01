const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createRuntime(initialContext, sharedStorage = null) {
    let context = initialContext;
    const storage = sharedStorage || {};
    if (!storage.getItem) {
        Object.defineProperties(storage, {
            getItem: { configurable: true, value(key) { return this[key] ?? null; } },
            setItem: { configurable: true, value(key, value) { this[key] = String(value); } },
            removeItem: { configurable: true, value(key) { delete this[key]; } },
        });
    }
    const noop = () => {};
    const jquery = () => ({
        length: 0, on: noop, off: noop, attr: noop,
        hide: noop, show: noop, toggle: noop, toggleClass: noop,
        find: () => jquery(), val: () => '', prop: noop, text: noop, html: noop,
        before: noop, remove: noop, appendTo: noop, closest: () => jquery(), each: noop
    });
    const deferred = { done() { return this; }, fail() { return this; } };
    jquery.getScript = () => deferred;

    const sandbox = {
        console: { log: noop, warn: noop, error: noop },
        localStorage: storage,
        structuredClone,
        $: jquery,
        document: {
            getElementsByTagName: () => [{ getAttribute: () => '/extensions/ST-Memory-Context/index.js' }],
            documentElement: { style: { setProperty: noop } },
            querySelector: () => null,
        },
        setTimeout: () => 1,
        clearTimeout: noop,
        setInterval: () => 1,
        clearInterval: noop,
        toastr: { warning: noop, success: noop, error: noop, info: noop },
        SillyTavern: { getContext: () => context },
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);

    const folder = path.resolve(__dirname, '..');
    vm.runInContext(fs.readFileSync(path.join(folder, 'index.js'), 'utf8'), sandbox);
    vm.runInContext(fs.readFileSync(path.join(folder, 'memory_history.js'), 'utf8'), sandbox);
    vm.runInContext(fs.readFileSync(path.join(folder, 'api_switcher.js'), 'utf8'), sandbox);

    return {
        app: sandbox.Gaigai,
        sandbox,
        storage,
        select(next) { context = next; }
    };
}

function createStApiContext() {
    const state = {
        api: 'claude',
        apiUrl: '',
        model: 'claude-sonnet-5',
        proxy: 'MyProxy',
        secretId: 'sec-claude-1',
        ppp: 'semi',
        preset: 'MyBelovedPreset'
    };
    const oaiSettings = {
        reverse_proxy: 'https://proxy.example.com/v1',
        proxy_password: 'pw123',
        custom_url: '',
        custom_prompt_post_processing: 'semi'
    };
    const callLog = [];
    let savedSettingsCount = 0;

    const makeCmd = (key, name) => ({
        callback: async (args, value) => {
            const v = String(value || '').trim();
            callLog.push({ name, args, value: v });
            if (!v) return state[key];
            state[key] = v;
            return state[key];
        }
    });

    return {
        chatId: 'Chat1',
        chat: [{ is_user: false, mes: 'hello' }],
        characterId: 0,
        characters: [{ avatar: 'alice.png', name: 'Alice' }],
        chatMetadata: {},
        mainApi: 'openai',
        chatCompletionSettings: oaiSettings,
        SlashCommandParser: {
            commands: {
                'api': makeCmd('api', 'api'),
                'api-url': makeCmd('apiUrl', 'api-url'),
                'model': makeCmd('model', 'model'),
                'proxy': makeCmd('proxy', 'proxy'),
                'secret-id': makeCmd('secretId', 'secret-id'),
                'prompt-post-processing': makeCmd('ppp', 'prompt-post-processing'),
                'preset': makeCmd('preset', 'preset'),
            }
        },
        saveSettingsDebounced() { savedSettingsCount++; },
        saveChat() {},
        _state: state,
        _oai: oaiSettings,
        _callLog: callLog,
        _getSaveCount: () => savedSettingsCount
    };
}

test('captures current ST API settings without preset and supports create, overwrite, and delete', async () => {
    const ctx = createStApiContext();
    const { app } = createRuntime(ctx);
    app.ApiSwitcher.init();

    const snap1 = await app.ApiSwitcher.captureCurrentApiSettings();
    assert.equal(snap1.mode, 'cc');
    assert.equal(snap1.api, 'claude');
    assert.equal(snap1.model, 'claude-sonnet-5');
    assert.equal(snap1.proxy, 'MyProxy');
    assert.equal(snap1.secretId, 'sec-claude-1');
    assert.equal(snap1.promptPostProcessing, 'semi');
    assert.equal('preset' in snap1, false, 'must NOT capture preset');
    assert.equal(ctx._callLog.some(c => c.name === 'preset'), false, 'must NOT invoke /preset command');

    // Create profile
    const created = app.ApiSwitcher.createProfileFromSnapshot('主力 Claude', snap1);
    assert.equal(created.ok, true);
    assert.equal(app.ApiSwitcher.getProfiles().length, 1);

    // Reject duplicate and empty names
    assert.equal(app.ApiSwitcher.createProfileFromSnapshot('主力 Claude', snap1).ok, false);
    assert.equal(app.ApiSwitcher.createProfileFromSnapshot('   ', snap1).ok, false);

    // Change ST API and overwrite existing profile
    ctx._state.api = 'custom';
    ctx._state.apiUrl = 'https://api.relay.test/v1';
    ctx._state.model = 'gpt-5.6-terra';
    ctx._state.proxy = '';
    ctx._oai.reverse_proxy = '';
    ctx._oai.proxy_password = '';
    ctx._state.secretId = 'sec-custom-2';

    const snap2 = await app.ApiSwitcher.captureCurrentApiSettings();
    const overwritten = app.ApiSwitcher.overwriteProfileWithSnapshot(created.profile.id, snap2);
    assert.equal(overwritten.ok, true);
    assert.equal(overwritten.profile.name, '主力 Claude');
    assert.equal(overwritten.profile.api, 'custom');
    assert.equal(overwritten.profile.apiUrl, 'https://api.relay.test/v1');
    assert.equal(overwritten.profile.model, 'gpt-5.6-terra');

    // Delete profile
    const deleted = app.ApiSwitcher.deleteProfileById(created.profile.id);
    assert.equal(deleted.ok, true);
    assert.equal(app.ApiSwitcher.getProfiles().length, 0);
    assert.equal(app.ApiSwitcher.getActiveProfileId(), '');
});

test('applyProfile switches API in safe order, clears stale reverse proxy on direct profile, and never touches preset', async () => {
    const ctx = createStApiContext();
    const { app } = createRuntime(ctx);
    app.ApiSwitcher.init();

    // Save Profile A (Claude via proxy)
    const snapA = await app.ApiSwitcher.captureCurrentApiSettings();
    const profA = app.ApiSwitcher.createProfileFromSnapshot('Claude反代', snapA).profile;

    // Save Profile B (Direct DeepSeek without proxy)
    const profB = app.ApiSwitcher.createProfileFromSnapshot('DeepSeek直连', {
        mode: 'cc',
        api: 'deepseek',
        apiUrl: '',
        model: 'deepseek-v4-flash',
        proxy: '',
        reverseProxy: '',
        proxyPassword: '',
        secretId: 'sec-ds-1',
        promptPostProcessing: 'merge'
    }).profile;

    ctx._callLog.length = 0;

    // Switch to Profile B (direct)
    const resB = await app.ApiSwitcher.applyProfile(profB.id);
    assert.equal(resB.ok, true);
    assert.equal(ctx._state.api, 'deepseek');
    assert.equal(ctx._state.model, 'deepseek-v4-flash');
    assert.equal(ctx._state.secretId, 'sec-ds-1');
    assert.equal(ctx._state.ppp, 'merge');
    assert.equal(ctx._state.preset, 'MyBelovedPreset', 'preset must remain untouched');
    assert.equal(ctx._oai.reverse_proxy, '', 'stale reverse_proxy must be cleared when switching to direct profile');
    assert.equal(ctx._oai.proxy_password, '', 'stale proxy_password must be cleared');
    assert.equal(ctx._callLog.some(c => c.name === 'preset'), false, 'must NEVER call /preset');

    const cmdOrder = ctx._callLog.map(c => c.name);
    assert.ok(cmdOrder.indexOf('api') < cmdOrder.indexOf('secret-id'), 'api must switch before secret-id');
    assert.ok(cmdOrder.indexOf('secret-id') < cmdOrder.indexOf('model'), 'secret-id must switch before model');
    assert.ok(ctx._getSaveCount() >= 1, 'should call saveSettingsDebounced');

    // Switch back to Profile A (proxied)
    const resA = await app.ApiSwitcher.applyProfile(profA.id);
    assert.equal(resA.ok, true);
    assert.equal(ctx._state.api, 'claude');
    assert.equal(ctx._state.proxy, 'MyProxy');
    assert.equal(ctx._state.model, 'claude-sonnet-5');
    assert.equal(ctx._state.preset, 'MyBelovedPreset', 'preset must still remain untouched');
    assert.equal(app.ApiSwitcher.getActiveProfileId(), profA.id);
});

test('supports renaming API profile, adding/editing/clearing notes, and preserving notes across overwrite', async () => {
    const ctx = createStApiContext();
    const { app } = createRuntime(ctx);
    app.ApiSwitcher.init();

    const snap = await app.ApiSwitcher.captureCurrentApiSettings();
    const res1 = app.ApiSwitcher.createProfileFromSnapshot('主力线路', snap, '适合长文，晚高峰稳定');
    assert.equal(res1.ok, true);
    assert.equal(res1.profile.note, '适合长文，晚高峰稳定');

    const res2 = app.ApiSwitcher.createProfileFromSnapshot('备用线路', snap);
    assert.equal(res2.ok, true);
    assert.equal(res2.profile.note, '');

    // Reject duplicate name with another profile
    const dup = app.ApiSwitcher.updateProfileMeta(res2.profile.id, { name: '主力线路', note: '重复名' });
    assert.equal(dup.ok, false);

    // Reject empty name
    const emptyName = app.ApiSwitcher.updateProfileMeta(res2.profile.id, { name: '   ', note: '空名' });
    assert.equal(emptyName.ok, false);

    // Allow updating note while keeping same name
    const sameName = app.ApiSwitcher.updateProfileMeta(res1.profile.id, { name: '主力线路', note: '已更新备注' });
    assert.equal(sameName.ok, true);
    assert.equal(sameName.profile.name, '主力线路');
    assert.equal(sameName.profile.note, '已更新备注');

    // Rename + clear note
    const renamed = app.ApiSwitcher.updateProfileMeta(res2.profile.id, { name: '备用低价线路', note: '便宜日常用' });
    assert.equal(renamed.ok, true);
    assert.equal(renamed.profile.name, '备用低价线路');
    assert.equal(renamed.profile.note, '便宜日常用');

    const clearedNote = app.ApiSwitcher.updateProfileMeta(res2.profile.id, { name: '备用低价线路', note: '   ' });
    assert.equal(clearedNote.ok, true);
    assert.equal(clearedNote.profile.note, '');

    // Overwriting technical API settings preserves both name and note
    const overwritten = app.ApiSwitcher.overwriteProfileWithSnapshot(res1.profile.id, { ...snap, model: 'claude-opus-5' });
    assert.equal(overwritten.ok, true);
    assert.equal(overwritten.profile.name, '主力线路');
    assert.equal(overwritten.profile.note, '已更新备注');
    assert.equal(overwritten.profile.model, 'claude-opus-5');
    assert.ok(app.ApiSwitcher.formatProfileSummaryLines(overwritten.profile).some(l => l.includes('已更新备注')));
});

test('cloud sync updates ST ctx.extensionSettings (preventing saveSettings clobber), queues concurrent saves, and syncs to desktop even under clock skew', async () => {
    let serverSettingsFile = { extension_settings: {} };
    const ctxMobile = createStApiContext();
    ctxMobile.extensionSettings = {};
    ctxMobile.getRequestHeaders = () => ({ 'X-CSRF-Token': 'test-csrf' });

    const mobileRt = createRuntime(ctxMobile);
    mobileRt.sandbox.fetch = async (url, init) => {
        const u = String(url);
        if (u.startsWith('/api/settings/get')) {
            return {
                ok: true,
                text: async () => JSON.stringify({ settings: JSON.stringify(serverSettingsFile) }),
                json: async () => ({ settings: JSON.stringify(serverSettingsFile) })
            };
        }
        if (u.startsWith('/api/settings/save')) {
            serverSettingsFile = JSON.parse(init.body);
            return { ok: true, json: async () => ({ result: 'ok' }) };
        }
        throw new Error(`unexpected fetch: ${u}`);
    };
    mobileRt.app.ApiSwitcher.init();

    // 1. Mobile saves profile A, then immediately renames it (testing concurrent save queue!)
    const snap = await mobileRt.app.ApiSwitcher.captureCurrentApiSettings();
    const created = mobileRt.app.ApiSwitcher.createProfileFromSnapshot('手机端API', snap, '手机保存的');
    assert.equal(created.ok, true);
    mobileRt.app.ApiSwitcher.updateProfileMeta(created.profile.id, { name: '手机端API-重命名', note: '已同步备注' });

    // Wait for queued async cloud save to finish
    await new Promise(r => setTimeout(r, 20));

    // Verify ST's in-memory ctx.extensionSettings was updated (so ST's own saveSettings() will NOT wipe it!)
    assert.ok(ctxMobile.extensionSettings.st_memory_table, 'ctx.extensionSettings.st_memory_table must be updated');
    assert.equal(ctxMobile.extensionSettings.st_memory_table.config.apiQuickProfiles.length, 1);
    assert.equal(ctxMobile.extensionSettings.st_memory_table.config.apiQuickProfiles[0].name, '手机端API-重命名');

    // Simulate ST's own saveSettings() running afterward on mobile using ctxMobile.extensionSettings
    serverSettingsFile.extension_settings = structuredClone(ctxMobile.extensionSettings);

    // 2. Desktop opens with a slightly AHEAD local gg_timestamp (clock skew) and empty apiQuickProfiles
    const ctxDesktop = createStApiContext();
    ctxDesktop.extensionSettings = {};
    ctxDesktop.getRequestHeaders = () => ({ 'X-CSRF-Token': 'desk-csrf' });
    const desktopStorage = {
        gg_timestamp: String(Date.now() + 60000),
        gg_config: JSON.stringify({ apiQuickProfiles: [], apiQuickUpdatedAt: 0 })
    };
    const desktopRt = createRuntime(ctxDesktop, desktopStorage);
    desktopRt.sandbox.fetch = mobileRt.sandbox.fetch;
    desktopRt.app.ApiSwitcher.init();

    await desktopRt.app.loadConfig();

    const deskProfiles = desktopRt.app.ApiSwitcher.getProfiles();
    assert.equal(deskProfiles.length, 1, 'desktop must load mobile-saved API profiles even when local timestamp is ahead');
    assert.equal(deskProfiles[0].name, '手机端API-重命名');
    assert.equal(deskProfiles[0].note, '已同步备注');

    // 3. Switching to another character/chat with stale per-chat config must NEVER overwrite global API profiles
    const ctxOtherChar = createStApiContext();
    ctxOtherChar.chatId = 'OtherChat';
    ctxOtherChar.characters = [{ avatar: 'bob.png', name: 'Bob' }];
    ctxOtherChar.chatMetadata = {
        gaigai_memory: {
            v: '2.0',
            ts: Date.now() + 999999,
            d: [],
            config: { enabled: true, apiQuickProfiles: [], apiQuickActiveId: '' }
        }
    };
    desktopRt.select(ctxOtherChar);
    desktopRt.app.m.load();

    assert.equal(desktopRt.app.ApiSwitcher.getProfiles().length, 1, 'global API profiles must remain identical across every character card and chat');
    assert.equal(desktopRt.app.ApiSwitcher.getProfiles()[0].name, '手机端API-重命名');
});
