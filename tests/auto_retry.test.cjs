const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createTimerController() {
    let nextId = 1;
    const timeouts = new Map();
    const intervals = new Map();
    return {
        setTimeout(fn, ms) {
            const id = nextId++;
            timeouts.set(id, { fn, ms });
            return id;
        },
        clearTimeout(id) {
            timeouts.delete(id);
        },
        setInterval(fn, ms) {
            const id = nextId++;
            intervals.set(id, { fn, ms });
            return id;
        },
        clearInterval(id) {
            intervals.delete(id);
        },
        flushAllTimeouts() {
            const entries = Array.from(timeouts.entries());
            timeouts.clear();
            for (const [, item] of entries) {
                item.fn();
            }
        },
        pendingTimeouts() {
            return Array.from(timeouts.values());
        }
    };
}

function createRuntime(initialContext) {
    let context = initialContext;
    const timers = createTimerController();
    const storage = {};
    Object.defineProperties(storage, {
        getItem: { configurable: true, value(key) { return this[key] ?? null; } },
        setItem: { configurable: true, value(key, value) { this[key] = String(value); } },
        removeItem: { configurable: true, value(key) { delete this[key]; } },
    });

    const noop = () => {};
    const makeJqObj = () => {
        const obj = {
            length: 0,
            on: () => obj,
            off: () => obj,
            attr: () => obj,
            css: () => obj,
            hide: () => obj,
            show: () => obj,
            toggle: () => obj,
            toggleClass: () => obj,
            addClass: () => obj,
            removeClass: () => obj,
            hasClass: () => false,
            find: () => makeJqObj(),
            val: () => '',
            prop: () => false,
            text: () => obj,
            html: () => obj,
            before: () => obj,
            append: () => obj,
            remove: () => obj,
            trigger: () => obj,
            closest: () => makeJqObj(),
            each: () => obj
        };
        return obj;
    };
    const jquery = () => makeJqObj();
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
        setTimeout: timers.setTimeout,
        clearTimeout: timers.clearTimeout,
        setInterval: timers.setInterval,
        clearInterval: timers.clearInterval,
        addEventListener: noop,
        removeEventListener: noop,
        toastr: { warning: noop, success: noop, error: noop, info: noop },
        SillyTavern: { getContext: () => context },
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);

    const folder = path.resolve(__dirname, '..');
    vm.runInContext(fs.readFileSync(path.join(folder, 'index.js'), 'utf8'), sandbox);
    vm.runInContext(fs.readFileSync(path.join(folder, 'memory_history.js'), 'utf8'), sandbox);
    vm.runInContext(fs.readFileSync(path.join(folder, 'director_manager.js'), 'utf8'), sandbox);
    vm.runInContext(fs.readFileSync(path.join(folder, 'auto_retry.js'), 'utf8'), sandbox);

    return {
        app: sandbox.Gaigai,
        sandbox,
        timers,
        select(next) { context = next; }
    };
}

function createEventContext(chat = []) {
    const listeners = new Map();
    const generateCalls = [];
    const extPrompts = {};
    const ctx = {
        chatId: 'ChatRetry',
        chat,
        characterId: 0,
        name1: '旅人',
        name2: 'Alice',
        characters: [{ avatar: 'alice.png' }],
        chatMetadata: {},
        streamingProcessor: null,
        extensionPrompts: extPrompts,
        eventTypes: {
            GENERATION_STARTED: 'GENERATION_STARTED',
            GENERATION_STOPPED: 'GENERATION_STOPPED',
            CHARACTER_MESSAGE_RENDERED: 'CHARACTER_MESSAGE_RENDERED',
            GENERATION_ENDED: 'GENERATION_ENDED',
            USER_MESSAGE_RENDERED: 'USER_MESSAGE_RENDERED',
            CHAT_CHANGED: 'CHAT_CHANGED',
        },
        eventSource: {
            on(ev, fn) {
                if (!listeners.has(ev)) listeners.set(ev, []);
                listeners.get(ev).push(fn);
            },
            emit(ev, ...args) {
                for (const fn of (listeners.get(ev) || [])) fn(...args);
            }
        },
        setExtensionPrompt(key, value, position, depth, scan, role, filter) {
            if (!value) delete extPrompts[key];
            else extPrompts[key] = { value, position, depth, scan, role, filter };
        },
        generate(type) {
            generateCalls.push(type);
            return Promise.resolve();
        },
        saveChat() {},
        _generateCalls: generateCalls
    };
    return ctx;
}

test('measureEffectiveLength strips memory tags, think blocks, comments, whitespace, and placeholders', () => {
    const ctx = createEventContext();
    const { app } = createRuntime(ctx);
    const len = app.AutoRetry.measureEffectiveLength;

    assert.equal(len(''), 0);
    assert.equal(len('   ...  '), 0);
    assert.equal(len('<think>这里是几百字的思维链分析内容</think><Memory>insertRow(0, ["大量记忆内容"])</Memory>   你好！'), 3);
    assert.equal(len('正文十个字左右啦啦啦<Memory>未闭合的截断记忆标签内容很长很长'), 10);
    assert.equal(len('<!-- hidden comment -->正常回复内容测试'), 8);
});

test('auto-retries short replies up to default maxCount=2 with 2s delay using regenerate and preserves single-turn director note', () => {
    const chat = [
        { is_user: false, mes: '开场白' },
        { is_user: true, mes: '玩家行动' }
    ];
    const ctx = createEventContext(chat);
    const { app, timers } = createRuntime(ctx);
    app.m.load();
    app.AutoRetry.init();
    app.Director.init();

    // Verify defaults
    assert.equal(app.config_obj.autoRetryMaxCount, 2);
    assert.equal(app.config_obj.autoRetryDelaySec, 2);
    assert.equal(app.config_obj.autoRetryMinChars, 50);

    // Arm a single-turn director note to verify compatibility
    app.Director.setMode('once');
    app.Director.setContent('让神秘商人推门而入', { immediate: true });

    // Attempt 0 (initial): short reply with huge <Memory> tag
    ctx.eventSource.emit('GENERATION_STARTED', 'normal', {}, false);
    chat.push({ is_user: false, mes: '嗯。<Memory>insertRow(0, ["超长记忆数据占很多字但不是正文超长记忆数据占很多字"])</Memory>' });
    ctx.eventSource.emit('CHARACTER_MESSAGE_RENDERED', 2, 'normal');
    ctx.eventSource.emit('GENERATION_ENDED');

    // Flush 80ms settle timer -> schedules retry #1 with 2000ms delay
    timers.flushAllTimeouts();
    let rt = app.AutoRetry.getRuntimeState();
    assert.equal(rt.hasPendingRetry, true);
    assert.equal(rt.pendingRetry.attempt, 1);
    assert.equal(rt.pendingRetry.delayMs, 2000);

    // Flush 2000ms retry timer -> triggers regenerate #1
    timers.flushAllTimeouts();
    assert.deepEqual(ctx._generateCalls, ['regenerate']);
    assert.equal(app.Director.getState().content, '让神秘商人推门而入', 'single-turn director note must stay active on retry');

    // Retry #1 still short -> schedules retry #2
    ctx.eventSource.emit('GENERATION_STARTED', 'regenerate', {}, false);
    chat[2] = { is_user: false, mes: '还是太短了。' };
    ctx.eventSource.emit('CHARACTER_MESSAGE_RENDERED', 2, 'regenerate');
    ctx.eventSource.emit('GENERATION_ENDED');
    timers.flushAllTimeouts();
    rt = app.AutoRetry.getRuntimeState();
    assert.equal(rt.hasPendingRetry, true);
    assert.equal(rt.pendingRetry.attempt, 2);

    // Flush 2000ms retry timer -> triggers regenerate #2
    timers.flushAllTimeouts();
    assert.deepEqual(ctx._generateCalls, ['regenerate', 'regenerate']);

    // Retry #2 STILL short -> maxCount (2) exhausted, must NOT schedule a 3rd retry
    ctx.eventSource.emit('GENERATION_STARTED', 'regenerate', {}, false);
    chat[2] = { is_user: false, mes: '依然短。' };
    ctx.eventSource.emit('CHARACTER_MESSAGE_RENDERED', 2, 'regenerate');
    ctx.eventSource.emit('GENERATION_ENDED');
    timers.flushAllTimeouts();
    rt = app.AutoRetry.getRuntimeState();
    assert.equal(rt.hasPendingRetry, false, 'must stop after maxCount=2 retries');
    assert.equal(rt.attemptCount, 0, 'attemptCount resets after exhaustion');
    assert.equal(ctx._generateCalls.length, 2);
});

test('auto-retries HTTP/network/stream errors and resets attemptCount on recovery', async () => {
    const chat = [
        { is_user: false, mes: '开场白' },
        { is_user: true, mes: '玩家行动' }
    ];
    const ctx = createEventContext(chat);
    const { app, timers } = createRuntime(ctx);
    app.AutoRetry.init();

    // Case 1: HTTP 502 error observed via fetch promise before AI reply is created
    ctx.eventSource.emit('GENERATION_STARTED', 'normal', {}, false);
    const mock502 = Promise.resolve({
        ok: false,
        status: 502,
        statusText: 'Bad Gateway',
        clone: () => ({ text: () => Promise.resolve('{"error":{"message":"upstream overloaded"}}') })
    });
    app.AutoRetry.observeFetchPromise(mock502, {});
    await new Promise(r => setImmediate(r));
    ctx.eventSource.emit('GENERATION_ENDED');
    timers.flushAllTimeouts();

    let rt = app.AutoRetry.getRuntimeState();
    assert.equal(rt.hasPendingRetry, true);
    assert.equal(rt.pendingRetry.reason, 'error');
    assert.ok(rt.pendingRetry.detail.includes('HTTP 502'));

    // Execute retry #1 -> mid-stream error (streamingProcessor.isStopped && !isFinished)
    timers.flushAllTimeouts();
    assert.deepEqual(ctx._generateCalls, ['regenerate']);

    ctx.eventSource.emit('GENERATION_STARTED', 'regenerate', {}, false);
    ctx.streamingProcessor = { isStopped: true, isFinished: false };
    chat.push({ is_user: false, mes: '突然断开的半截回复...' });
    ctx.eventSource.emit('CHARACTER_MESSAGE_RENDERED', 2, 'regenerate');
    ctx.eventSource.emit('GENERATION_ENDED');
    timers.flushAllTimeouts();

    rt = app.AutoRetry.getRuntimeState();
    assert.equal(rt.hasPendingRetry, true);
    assert.equal(rt.pendingRetry.attempt, 2);
    assert.equal(rt.pendingRetry.reason, 'error');

    // Execute retry #2 -> succeeds with long enough reply!
    timers.flushAllTimeouts();
    ctx.streamingProcessor = { isStopped: false, isFinished: true };
    ctx.eventSource.emit('GENERATION_STARTED', 'regenerate', {}, false);
    chat[2] = { is_user: false, mes: '这是一段足够长的正常剧情回复，包含完整的动作描写、心理刻画与环境氛围细节，字数远超五十个有效中文字符。' };
    ctx.eventSource.emit('CHARACTER_MESSAGE_RENDERED', 2, 'regenerate');
    ctx.eventSource.emit('GENERATION_ENDED');
    timers.flushAllTimeouts();

    rt = app.AutoRetry.getRuntimeState();
    assert.equal(rt.hasPendingRetry, false);
    assert.equal(rt.attemptCount, 0, 'attemptCount must reset after successful recovery');
});

test('manual stop (GENERATION_STOPPED), cancelPendingRetry, quiet gen, and chat switch never trigger unwanted retries', () => {
    const chat = [
        { is_user: false, mes: '开场白' },
        { is_user: true, mes: '玩家行动' }
    ];
    const ctx = createEventContext(chat);
    const { app, timers, sandbox } = createRuntime(ctx);
    app.AutoRetry.init();

    // 1. User clicks Stop during streaming -> must NEVER auto-retry
    ctx.eventSource.emit('GENERATION_STARTED', 'normal', {}, false);
    ctx.eventSource.emit('GENERATION_STOPPED');
    chat.push({ is_user: false, mes: '被手动中断' });
    ctx.eventSource.emit('CHARACTER_MESSAGE_RENDERED', 2, 'normal');
    ctx.eventSource.emit('GENERATION_ENDED');
    timers.flushAllTimeouts();
    assert.equal(app.AutoRetry.getRuntimeState().hasPendingRetry, false, 'manual stop must not schedule retry');

    // 2. Quiet / summarizing / impersonate generations are ignored
    sandbox.window.isSummarizing = true;
    ctx.eventSource.emit('GENERATION_STARTED', 'normal', {}, false);
    ctx.eventSource.emit('GENERATION_ENDED');
    sandbox.window.isSummarizing = false;
    ctx.eventSource.emit('GENERATION_STARTED', 'quiet', { quiet_prompt: 'test' }, false);
    ctx.eventSource.emit('GENERATION_ENDED');
    ctx.eventSource.emit('GENERATION_STARTED', 'impersonate', {}, false);
    ctx.eventSource.emit('GENERATION_ENDED');
    timers.flushAllTimeouts();
    assert.equal(ctx._generateCalls.length, 0);

    // 3. Cancel pending retry during 2s countdown prevents regeneration
    ctx.eventSource.emit('GENERATION_STARTED', 'normal', {}, false);
    chat[2] = { is_user: false, mes: '短' };
    ctx.eventSource.emit('CHARACTER_MESSAGE_RENDERED', 2, 'normal');
    ctx.eventSource.emit('GENERATION_ENDED');
    timers.flushAllTimeouts();
    assert.equal(app.AutoRetry.getRuntimeState().hasPendingRetry, true);

    app.AutoRetry.cancelPendingRetry(true);
    timers.flushAllTimeouts();
    assert.equal(app.AutoRetry.getRuntimeState().hasPendingRetry, false);
    assert.equal(ctx._generateCalls.length, 0, 'cancelled retry must not call generate');
});

test('ST 1.20.2 (ee4bd4fd7) compatibility: skips triggering retry when ctx.isGenerating() is already true', () => {
    const chat = [
        { is_user: false, mes: '开场白' },
        { is_user: true, mes: '玩家行动' }
    ];
    const ctx = createEventContext(chat);
    let generating = false;
    ctx.isGenerating = () => generating;

    const { app, timers } = createRuntime(ctx);
    app.AutoRetry.init();

    // Trigger a short reply -> schedules retry #1
    ctx.eventSource.emit('GENERATION_STARTED', 'normal', {}, false);
    chat.push({ is_user: false, mes: '短' });
    ctx.eventSource.emit('CHARACTER_MESSAGE_RENDERED', 2, 'normal');
    ctx.eventSource.emit('GENERATION_ENDED');
    timers.flushAllTimeouts();
    assert.equal(app.AutoRetry.getRuntimeState().hasPendingRetry, true);

    // Another generation / tool continuation begins before the retry timer fires
    generating = true;
    timers.flushAllTimeouts();
    assert.equal(ctx._generateCalls.length, 0, 'must NOT trigger overlapping regenerate when ctx.isGenerating() is true');
    assert.equal(app.AutoRetry.getRuntimeState().attemptCount, 0);
});
