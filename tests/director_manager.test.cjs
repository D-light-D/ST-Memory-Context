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
        setTimeout: (fn) => { return 1; },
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
    vm.runInContext(fs.readFileSync(path.join(folder, 'director_manager.js'), 'utf8'), sandbox);
    sandbox.Gaigai.PromptManager = {
        get: (key) => {
            if (key === 'tablePrompt') return 'test table rules';
            if (key === 'tablePromptPos') return 'system';
            if (key === 'tablePromptPosType') return 'system_end';
            if (key === 'tablePromptDepth') return 0;
            return '';
        },
        resolveVariables: (text, ctx) => String(text || '')
            .replace(/\{\{user\}\}/gi, ctx?.name1 || '{{user}}')
            .replace(/\{\{char\}\}/gi, ctx?.name2 || '{{char}}')
    };

    return {
        app: sandbox.Gaigai,
        sandbox,
        storage,
        select(next) { context = next; },
    };
}

function createChatContext(chatId = 'ChatA', chat = [], avatar = 'alice.png') {
    const extPrompts = {};
    const calls = [];
    const ctx = {
        chatId,
        chat,
        characterId: 0,
        name1: '旅人',
        name2: 'Alice',
        characters: [{ avatar }],
        chatMetadata: {},
        extensionPrompts: extPrompts,
        setExtensionPrompt(key, value, position, depth, scan, role, filter) {
            calls.push({ key, value, position, depth, scan, role, filter });
            if (!value) {
                delete extPrompts[key];
            } else {
                extPrompts[key] = { value, position, depth, scan, role, filter };
            }
        },
        saveChat() {},
        _extPromptCalls: calls,
    };
    return ctx;
}

test('setExtensionPrompt always enables World Info green-light scan and activates strictly based on non-empty input', () => {
    const ctx = createChatContext('ChatA', [{ is_user: false, mes: '开场白' }]);
    const { app } = createRuntime(ctx);
    app.m.load();
    app.Director.init();

    // Empty input -> inactive
    assert.equal(app.Director.isActive(), false);
    assert.equal(ctx.extensionPrompts.gg_director_note, undefined);

    // Non-empty input -> immediately active with scan=true
    app.Director.setContent('让神秘商人艾莉娅推门进来，勿抢{{user}}的台词', { immediate: true });
    assert.equal(app.Director.isActive(), true);

    const entry = ctx.extensionPrompts.gg_director_note;
    assert.ok(entry, 'extension prompt should be registered');
    assert.equal(entry.position, 1, 'should use IN_CHAT position');
    assert.equal(entry.depth, 1, 'default depth should be 1 (before last user)');
    assert.equal(entry.scan, true, 'World Info green-light scan must always be true');
    assert.equal(entry.role, 0, 'default role should be SYSTEM (0)');
    assert.ok(entry.value.includes('让神秘商人艾莉娅推门进来'), 'should contain director text');
    assert.ok(entry.value.includes('勿抢旅人的台词'), 'should resolve {{user}} placeholder');

    // Switch to Depth 0 + USER role -> scan stays true
    app.config_obj.directorPositionMode = 'after_last_user';
    app.config_obj.directorRole = 'user';
    app.Director.syncExtensionPrompt();

    const updated = ctx.extensionPrompts.gg_director_note;
    assert.equal(updated.depth, 0);
    assert.equal(updated.role, 1);
    assert.equal(updated.scan, true, 'World Info scan must remain always true');

    // Whitespace / empty input -> immediately inactive & cleared
    app.Director.setContent('   ', { immediate: true });
    assert.equal(app.Director.isActive(), false);
    assert.equal(ctx.extensionPrompts.gg_director_note, undefined);
});

test('history keeps at most 10 deduplicated MRU items with short chip previews and click-to-reuse', () => {
    const ctx = createChatContext('ChatA', [{ is_user: false, mes: '开场白' }]);
    const { app } = createRuntime(ctx);
    app.m.load();
    app.Director.init();

    assert.equal(app.Director.MAX_HISTORY, 10);
    assert.equal(app.Director.truncateChipLabel('推进剧情'), '推进剧情');
    assert.equal(app.Director.truncateChipLabel('让神秘商人艾莉娅推门进来并递出密信'), '让神秘商人艾莉娅…');

    for (let i = 1; i <= 12; i++) {
        app.Director.setContent(`第${i}条非常长的导演测试指令内容`, { immediate: true });
        app.Director.clearNote(true);
    }

    const hist = app.Director.getState().history;
    assert.equal(hist.length, 10, 'history must cap at 10 items');
    assert.equal(hist[0].content, '第12条非常长的导演测试指令内容', 'most recent item first');
    assert.equal(hist[9].content, '第3条非常长的导演测试指令内容', 'oldest beyond 10 dropped');

    // Clicking an older history item fills it cleanly
    app.Director.applyHistoryItem(hist[5].id);
    assert.equal(app.Director.getState().content, hist[5].content);
    assert.equal(app.Director.isActive(), true);
});

test('single-turn (once) note survives Swipe/Regenerate and auto-consumes on next user turn before World Info scan', () => {
    const ctx = createChatContext('ChatA', [{ is_user: false, mes: '开场白' }]);
    const { app } = createRuntime(ctx);
    app.m.load();
    app.Director.init();

    // User writes single-turn note before sending message #1
    app.Director.setMode('once');
    app.Director.setContent('突降暴雨，门外传来敲门声', { immediate: true });
    assert.ok(ctx.extensionPrompts.gg_director_note, 'ready before turn #1');

    // Turn 1: User sends message #1
    ctx.chat.push({ is_user: true, mes: '我走到窗边看风景' });
    app.Director.onUserMessageSent();
    app.Director.onBeforeGenerate('normal', {}, false);
    assert.equal(app.Director.getState().armedFloor, 1, 'should arm on user floor #1');
    assert.ok(ctx.extensionPrompts.gg_director_note, 'should stay active during turn #1');

    // AI replies at #2
    ctx.chat.push({ is_user: false, mes: '窗外突然下起大雨，门外响起敲门声。' });
    app.Director.onCharacterMessageRendered();
    assert.equal(app.Director.getState().content, '突降暴雨，门外传来敲门声');
    assert.ok(ctx.extensionPrompts.gg_director_note, 'should remain armed for potential Swipe/Regenerate');

    // User swipes AI reply #2 (last user is STILL floor #1)
    app.Director.onBeforeGenerate('swipe', {}, false);
    assert.equal(app.Director.getState().content, '突降暴雨，门外传来敲门声', 'Swipe must NOT consume once note');
    assert.ok(ctx.extensionPrompts.gg_director_note, 'Swipe must keep World Info scan active');

    // User regenerates AI reply #2 (last user is STILL floor #1)
    app.Director.onBeforeGenerate('regenerate', {}, false);
    assert.equal(app.Director.getState().content, '突降暴雨，门外传来敲门声', 'Regenerate must NOT consume once note');

    // Turn 2: User accepts reply and sends new message #3
    ctx.chat.push({ is_user: true, mes: '我去开门看看是谁' });
    app.Director.onUserMessageSent();
    assert.equal(app.Director.getState().content, '', 'next user turn must consume once note immediately');
    assert.equal(app.Director.getState().armedFloor, null);
    assert.equal(ctx.extensionPrompts.gg_director_note, undefined, 'extension prompt must be cleared BEFORE World Info scans turn #2');
    assert.equal(app.Director.getState().history.length, 1, 'consumed note should be archived in history');
    assert.equal(app.Director.getState().history[0].content, '突降暴雨，门外传来敲门声');
});

test('persistent mode remains active across multiple turns', () => {
    const ctx = createChatContext('ChatA', [{ is_user: false, mes: '开场白' }]);
    const { app } = createRuntime(ctx);
    app.m.load();
    app.Director.init();

    app.Director.setMode('persistent');
    app.Director.setContent('保持悬疑克制的叙事节奏', { immediate: true });

    ctx.chat.push({ is_user: true, mes: '第一轮发言' });
    app.Director.onUserMessageSent();
    app.Director.onBeforeGenerate('normal', {}, false);
    ctx.chat.push({ is_user: false, mes: '第一轮回复' });
    app.Director.onCharacterMessageRendered();

    ctx.chat.push({ is_user: true, mes: '第二轮发言' });
    app.Director.onUserMessageSent();
    app.Director.onBeforeGenerate('normal', {}, false);

    assert.equal(app.Director.getState().content, '保持悬疑克制的叙事节奏');
    assert.ok(ctx.extensionPrompts.gg_director_note, 'persistent note stays active');
});

test('opmt handles {{DIRECTOR_NOTE}} macro deduplication, fallback injection with Prefill protection, and summarizing guard', async () => {
    const ctx = createChatContext('ChatA', [
        { is_user: false, mes: '开场白' },
        { is_user: true, mes: '玩家行动' }
    ]);
    const { app, sandbox } = createRuntime(ctx);
    app.m.load();
    app.Director.init();

    app.Director.setMode('persistent');
    app.Director.setContent('安排旧友突然现身', { immediate: true });
    const formatted = app.Director.formatPromptText('安排旧友突然现身');

    // Case 1: Preset has {{DIRECTOR_NOTE}} AND setExtensionPrompt already injected an IN_CHAT copy -> deduplicate!
    const evMacro = {
        chat: [
            { role: 'system', content: '基础人设' },
            { role: 'system', content: '这里是预设锚点：{{DIRECTOR_NOTE}}' },
            { role: 'system', content: formatted }, // simulated native setExtensionPrompt IN_CHAT copy
            { role: 'user', content: '玩家行动' }
        ]
    };
    await app.opmt(evMacro);
    const matchesMacro = evMacro.chat.filter(m => String(m.content || '').includes('安排旧友突然现身'));
    assert.equal(matchesMacro.length, 1, 'must deduplicate IN_CHAT copy when {{DIRECTOR_NOTE}} anchor is used');
    assert.equal(matchesMacro[0].isGaigaiDirector, true);
    assert.ok(evMacro.chat.every(m => !String(m.content || '').includes('{{DIRECTOR_NOTE}}')));

    // Case 1.5: No macro anchor, native setExtensionPrompt already injected -> no duplicate!
    const evNativeOnly = {
        chat: [
            { role: 'system', content: '基础人设' },
            { role: 'system', content: formatted },
            { role: 'user', content: '玩家行动' }
        ]
    };
    await app.opmt(evNativeOnly);
    const matchesNative = evNativeOnly.chat.filter(m => String(m.content || '').includes('安排旧友突然现身'));
    assert.equal(matchesNative.length, 1, 'must NOT double-inject when setExtensionPrompt already injected');
    assert.equal(matchesNative[0].isGaigaiDirector, true);

    // Case 2: No macro anchor & no native copy -> fallback injects at Depth 0 before trailing Assistant Prefill
    app.config_obj.directorPositionMode = 'after_last_user';
    const evFallback = {
        chat: [
            { role: 'system', content: '基础人设' },
            { role: 'user', content: '玩家行动' },
            { role: 'assistant', content: '（Prefill开头）' }
        ]
    };
    await app.opmt(evFallback);
    const dirIdx = evFallback.chat.findIndex(m => m.isGaigaiDirector);
    const prefillIdx = evFallback.chat.findIndex(m => m.content === '（Prefill开头）');
    const userIdx = evFallback.chat.findIndex(m => m.role === 'user');
    assert.ok(dirIdx > userIdx && dirIdx < prefillIdx, 'Depth 0 fallback must insert after last user and before Assistant Prefill');

    // Case 3: Summarizing guard strips both macro and native-injected director note
    sandbox.window.isSummarizing = true;
    const evSum = {
        chat: [
            { role: 'system', content: '总结提示词 {{DIRECTOR_NOTE}}' },
            { role: 'system', content: formatted },
            { role: 'user', content: '历史对话' }
        ]
    };
    await app.opmt(evSum);
    // Note: opmt returns early when window.isSummarizing is true; test inj directly via opmt bypass check:
    sandbox.window.isSummarizing = false;
    // Also verify handlePromptInjection directly under isSummarizing=true
    sandbox.window.isSummarizing = true;
    app.Director.handlePromptInjection(evSum, {
        getPrimaryTextFromMessage: m => m.content || '',
        setPrimaryTextToMessage: (m, t) => { m.content = t; },
        cloneSplitMessage: (m, t) => ({ ...m, content: t }),
        isAnchorMessageAllowed: () => true,
        phoneSignal: null
    });
    sandbox.window.isSummarizing = false;
    assert.ok(evSum.chat.every(m => !String(m.content || '').includes('安排旧友突然现身')), 'summarizing must strip director note');
    assert.ok(evSum.chat.every(m => !String(m.content || '').includes('{{DIRECTOR_NOTE}}')), 'summarizing must strip macro');
});

test('director notes are isolated per chat and survive page reload', () => {
    const sharedStorage = {};
    const ctxA = createChatContext('ChatA', [{ is_user: false, mes: 'A开场' }]);
    const ctxB = createChatContext('ChatB', [{ is_user: false, mes: 'B开场' }]);

    const rt1 = createRuntime(ctxA, sharedStorage);
    rt1.app.m.load();
    rt1.app.Director.init();
    rt1.app.Director.setMode('persistent');
    rt1.app.Director.setContent('聊天A专属导演便签', { immediate: true });
    rt1.app.m.save(true, true);

    // Switch to ChatB
    rt1.select(ctxB);
    rt1.app.Director.resetForChatSwitch();
    rt1.app.m.load();
    assert.equal(rt1.app.Director.getState().content, '', 'ChatB should start with empty director note');
    assert.equal(ctxB.extensionPrompts.gg_director_note, undefined);

    rt1.app.Director.setContent('聊天B专属导演便签', { immediate: true });
    rt1.app.m.save(true, true);

    // Reload ChatA in a brand-new runtime (simulating page refresh)
    const rt2 = createRuntime(ctxA, sharedStorage);
    rt2.app.m.load();
    rt2.app.Director.init();
    assert.equal(rt2.app.Director.getState().content, '聊天A专属导演便签');
    assert.equal(rt2.app.Director.getState().mode, 'persistent');
    assert.ok(ctxA.extensionPrompts.gg_director_note, 'extension prompt restored on reload');
});

test('scenario: at floor 10 (#9 user, #10 AI), entering a once note and clicking Regenerate/Swipe takes effect and clears on floor 11', () => {
    const chat = [];
    for (let i = 0; i <= 10; i++) {
        chat.push({ is_user: i % 2 === 1, mes: `floor ${i}` });
    }
    // #9 is user, #10 is AI
    assert.equal(chat[9].is_user, true);
    assert.equal(chat[10].is_user, false);

    const ctx = createChatContext('Chat10', chat);
    const { app } = createRuntime(ctx);
    app.m.load();
    app.Director.init();

    // User enters a once director note AFTER floor 10 is already rendered
    app.Director.setMode('once');
    app.Director.setContent('让神秘商人艾莉娅突然推门而入', { immediate: true });
    assert.equal(app.Director.isActive(), true);
    assert.equal(ctx.extensionPrompts.gg_director_note.scan, true);

    // Regenerate: ST pops #10 AI first, fires MESSAGE_DELETED, then GENERATION_STARTED('regenerate')
    ctx.chat.pop();
    app.Director.onHistoryMutated();
    app.Director.onBeforeGenerate('regenerate', {}, false);

    assert.equal(app.Director.getState().armedFloor, 9);
    assert.equal(app.Director.getState().armedCompleted, false);
    assert.ok(ctx.extensionPrompts.gg_director_note, 'director note must be active during Regenerate');

    // AI outputs new #10
    ctx.chat.push({ is_user: false, mes: '门突然被推开，艾莉娅走了进来。' });
    app.Director.onCharacterMessageRendered(10);
    assert.equal(app.Director.getState().armedCompleted, true);
    assert.equal(app.Director.getState().armedReplyIndex, 10);

    // User clicks Swipe on #10 -> STILL active
    app.Director.onBeforeGenerate('swipe', {}, false);
    assert.ok(ctx.extensionPrompts.gg_director_note, 'director note must stay active on Swipe');
    app.Director.onCharacterMessageRendered(10);

    // User sends #11 user -> automatically consumed BEFORE World Info scan
    ctx.chat.push({ is_user: true, mes: '我惊讶地看向来人' });
    app.Director.onUserMessageSent();
    assert.equal(app.Director.getState().content, '');
    assert.equal(ctx.extensionPrompts.gg_director_note, undefined);
});

test('scenario: empty-send / group next-character consumes once note, while manual delete or API abort preserves it', () => {
    const ctx = createChatContext('ChatEdge', [
        { is_user: false, mes: '开场白' },
        { is_user: true, mes: '玩家发言' }
    ]);
    const { app } = createRuntime(ctx);
    app.m.load();
    app.Director.init();

    // 1. API failure / Stop generation (AI never renders) -> empty-send retry keeps note
    app.Director.setMode('once');
    app.Director.setContent('发生突发停电', { immediate: true });
    app.Director.onBeforeGenerate('normal', {}, false);
    assert.equal(app.Director.getState().armedCompleted, false);
    // Retry via empty send after failure
    app.Director.onBeforeGenerate('normal', {}, false);
    assert.equal(app.Director.getState().content, '发生突发停电', 'failed generation must preserve once note');

    // 2. AI completes reply #2
    ctx.chat.push({ is_user: false, mes: '灯光瞬间熄灭。' });
    app.Director.onCharacterMessageRendered(2);
    assert.equal(app.Director.getState().armedCompleted, true);

    // 3. User manually deletes AI reply #2 and hits empty send -> note preserved!
    ctx.chat.pop();
    app.Director.onHistoryMutated();
    assert.equal(app.Director.getState().armedCompleted, false);
    app.Director.onBeforeGenerate('normal', {}, false);
    assert.equal(app.Director.getState().content, '发生突发停电', 'manual delete + regenerate must preserve once note');

    // 4. AI completes reply #2 again, then user hits empty send (new AI floor #3) -> consumed!
    ctx.chat.push({ is_user: false, mes: '灯光再次熄灭。' });
    app.Director.onCharacterMessageRendered(2);
    app.Director.onBeforeGenerate('normal', {}, false);
    assert.equal(app.Director.getState().content, '', 'empty-send next AI turn must consume once note');
    assert.equal(ctx.extensionPrompts.gg_director_note, undefined);
});

test('scenario: impersonate does not arm or consume once note, and dynamic ST macros do not double-inject', async () => {
    const ctx = createChatContext('ChatImp', [
        { is_user: false, mes: '开场白' },
        { is_user: true, mes: '上一轮用户发言' },
        { is_user: false, mes: '上一轮AI回复' }
    ]);
    const { app } = createRuntime(ctx);
    app.m.load();
    app.Director.init();

    // User types a once note, then clicks Impersonate to help draft next user message
    app.Director.setMode('once');
    app.Director.setContent('天气变为{{random::暴雨::大雪}}', { immediate: true });
    app.Director.onBeforeGenerate('impersonate', {}, false);
    assert.equal(app.Director.getState().armedFloor, null, 'impersonate must NOT arm on previous user floor');

    // Now user actually sends the new user message #3
    ctx.chat.push({ is_user: true, mes: '代写后的用户消息' });
    app.Director.onUserMessageSent();
    assert.equal(app.Director.getState().content, '天气变为{{random::暴雨::大雪}}', 'once note must survive impersonate');

    // ST expands {{random::暴雨::大雪}} -> "暴雨" when injecting setExtensionPrompt into ev.chat
    const evDynamic = {
        chat: [
            { role: 'system', content: '基础人设' },
            { role: 'system', content: '【导演便签】\n天气变为暴雨\n（仅用于引导本轮叙事走向，请自然融入剧情，勿在正文中提及此便签，勿提前写入记忆表格。）' },
            { role: 'user', content: '代写后的用户消息' }
        ]
    };
    await app.opmt(evDynamic);
    const dirMsgs = evDynamic.chat.filter(m => String(m.content || '').includes('【导演便签】'));
    assert.equal(dirMsgs.length, 1, 'expanded dynamic macro from setExtensionPrompt must NOT trigger duplicate fallback injection');
});

test('regression: typing a once note while previous AI reply finishes rendering or background quiet gen runs must NOT drop the note on next send', async () => {
    const ctx = createChatContext('ChatRegress', [
        { is_user: false, mes: '开场白' },
        { is_user: true, mes: '第1轮用户消息' }
    ]);
    const { app, sandbox } = createRuntime(ctx);
    app.m.load();
    app.Director.init();

    // 1. User types a brand-new single-turn note for the NEXT turn while AI #2 is still finishing/re-rendering
    app.Director.setMode('once');
    app.Director.setContent('下一轮让神秘商人推门而入', { immediate: true });
    assert.equal(app.Director.getState().armedFloor, null);

    // Previous AI reply #2 finishes rendering (or re-renders via regex/DOM redraw)
    ctx.chat.push({ is_user: false, mes: '第1轮AI回复' });
    app.Director.onCharacterMessageRendered(2);
    assert.equal(app.Director.getState().armedFloor, null, 'stale CHARACTER_MESSAGE_RENDERED must NOT arm a brand-new note');
    assert.equal(app.Director.getState().armedCompleted, false);

    // 2. A background extension fires GENERATION_STARTED with quiet_prompt / skipWIAN / automatic_trigger
    app.Director.onBeforeGenerate('normal', { quiet_prompt: 'summarize', skipWIAN: true }, false);
    app.Director.onBeforeGenerate('normal', { automatic_trigger: true }, false);
    assert.equal(app.Director.getState().armedFloor, null, 'background/quiet generation must NOT arm note');

    // 3. User now sends their real Turn 2 message #3 -> note MUST survive and be injected into AI prompt!
    ctx.chat.push({ is_user: true, mes: '第2轮用户消息' });
    app.Director.onUserMessageSent();
    assert.equal(app.Director.getState().content, '下一轮让神秘商人推门而入', 'note must NOT be consumed before AI sees it');
    assert.ok(ctx.extensionPrompts.gg_director_note, 'extensionPrompt must still be active for Turn 2');

    app.Director.onBeforeGenerate('normal', {}, false);
    const ev = {
        chat: [
            { role: 'system', content: '基础人设' },
            { role: 'user', content: '第2轮用户消息' }
        ]
    };
    await app.opmt(ev);
    assert.ok(
        ev.chat.some(m => String(m.content || '').includes('下一轮让神秘商人推门而入')),
        'AI prompt MUST receive the director note'
    );

    // 4. Turn 2 AI reply #4 finishes -> NOW note turns completed (green badge)
    ctx.chat.push({ is_user: false, mes: '神秘商人推门走了进来。' });
    app.Director.onCharacterMessageRendered(4);
    assert.equal(app.Director.getState().armedCompleted, true, 'note should show green completed badge after Turn 2 AI finishes');
    assert.equal(app.Director.getState().content, '下一轮让神秘商人推门而入');

    // 5. Same-session reload (e.g. omsg delayed m.load) with stale cloud data must NOT overwrite newer in-memory state
    app.Director.setContent('第3轮新便签', { immediate: false });
    app.Director.loadState({ mode: 'once', content: '', updatedAt: 1, history: [] });
    assert.equal(app.Director.getState().content, '第3轮新便签', 'stale cloud reload must not wipe newer in-memory note');

    // 6. Typing while window.isSummarizing is true still registers setExtensionPrompt for next real turn
    sandbox.window.isSummarizing = true;
    app.Director.setContent('总结期间输入的新便签', { immediate: true });
    assert.ok(ctx.extensionPrompts.gg_director_note, 'setExtensionPrompt should stay registered even while background summary runs');
    sandbox.window.isSummarizing = false;
});

test('regression: out-of-order USER_MESSAGE_RENDERED after GENERATION_STARTED must not consume in-flight note', () => {
    const ctx = createChatContext('ChatOrder', [
        { is_user: false, mes: '开场白' },
        { is_user: true, mes: '旧用户消息' },
        { is_user: false, mes: '旧AI回复' }
    ]);
    const { app } = createRuntime(ctx);
    app.m.load();
    app.Director.init();

    app.Director.setMode('once');
    app.Director.setContent('安排暴雨来袭', { immediate: true });

    // Suppose GENERATION_STARTED fires before chat.push(newUser) completes
    app.Director.onBeforeGenerate('normal', {}, false);
    assert.equal(app.Director.getState().armedFloor, 1);
    assert.equal(app.Director.getState().armedCompleted, false);

    // Then new user message #3 is pushed and USER_MESSAGE_RENDERED fires
    ctx.chat.push({ is_user: true, mes: '新用户消息' });
    app.Director.onUserMessageSent();

    assert.equal(app.Director.getState().content, '安排暴雨来袭', 'in-flight note must NOT be consumed');
    assert.equal(app.Director.getState().armedFloor, 3, 'armedFloor should sync to new user floor #3');
    assert.ok(ctx.extensionPrompts.gg_director_note, 'extensionPrompt must stay active');
});
