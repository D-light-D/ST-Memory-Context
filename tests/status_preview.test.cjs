const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createRuntime(initialContext, extraGlobals = {}) {
    let context = initialContext;
    const storage = {};
    Object.defineProperties(storage, {
        getItem: { configurable: true, value(key) { return this[key] ?? null; } },
        setItem: { configurable: true, value(key, value) { this[key] = String(value); } },
        removeItem: { configurable: true, value(key) { delete this[key]; } },
    });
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
        ...extraGlobals
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);

    const folder = path.resolve(__dirname, '..');
    vm.runInContext(fs.readFileSync(path.join(folder, 'index.js'), 'utf8'), sandbox);
    vm.runInContext(fs.readFileSync(path.join(folder, 'memory_history.js'), 'utf8'), sandbox);
    vm.runInContext(fs.readFileSync(path.join(folder, 'status_preview.js'), 'utf8'), sandbox);
    vm.runInContext(fs.readFileSync(path.join(folder, 'director_manager.js'), 'utf8'), sandbox);
    sandbox.Gaigai.PromptManager = {
        get: (key) => (key === 'tablePrompt' ? 'table rules' : ''),
        resolveVariables: (text) => String(text || '')
    };

    return {
        app: sandbox.Gaigai,
        sandbox,
        select(next) { context = next; }
    };
}

function createChatContext(overrides = {}) {
    return {
        chatId: 'ChatPreview',
        chat: [
            { is_user: false, mes: '开场白：雾都的夜晚下着细雨。' },
            { is_user: true, mes: '我推开了酒馆的木门。' },
            { is_user: false, mes: '柜台后的酒保抬起头看了你一眼。' }
        ],
        characterId: 0,
        name1: '旅人',
        name2: 'Alice',
        maxContext: 32000,
        characters: [{
            avatar: 'alice.png',
            name: 'Alice',
            description: '一位神秘的旅馆老板娘。',
            data: { extensions: { world: 'CharBook' } }
        }],
        chatMetadata: { world_info: 'ChatMemoryBook' },
        setExtensionPrompt() {},
        saveChat() {},
        ...overrides
    };
}

test('Stage 1 captures last sent Token breakdown, async exact calibration, and activated World Info', async () => {
    const ctx = createChatContext({
        getTokenCountAsync: async () => 1234
    });
    const { app } = createRuntime(ctx);
    app.m.load();
    app.StatusPreview.init();

    app.StatusPreview.recordWorldInfoActivated([
        { uid: 1, world: 'GlobalBook', comment: '世界观总纲', constant: true, content: '这里是魔法与蒸汽交织的旧大陆。' },
        { uid: 2, world: 'CharBook', comment: '酒馆老板娘', key: ['酒馆'], constant: false, content: '酒馆位于旧城区角落。' }
    ]);

    const req = {
        timestamp: 1000,
        chat: [
            { role: 'system', content: '系统提示词和预设规则内容'.repeat(20) },
            { role: 'system', content: '记忆表格内容', isGaigaiData: true },
            { role: 'system', content: '【导演便签】\n让艾莉娅登场', isGaigaiDirector: true },
            { role: 'user', content: '我推开了酒馆的木门。' }
        ]
    };
    app.lastRequestData = req;
    app.StatusPreview.onRequestCaptured(req);

    // Wait one microtask for async exact token calibration
    await new Promise(resolve => setImmediate(resolve));

    const snap = app.StatusPreview.getLastSentSnapshot();
    assert.equal(snap.hasData, true);
    assert.equal(snap.totalTokens, 1234, 'should adopt exact tokenizer count when available');
    assert.equal(snap.exactTokens, true);
    assert.equal(snap.blueCount, 1);
    assert.equal(snap.greenCount, 1);
    assert.ok(snap.breakdown.systemAndWorld > 0);
    assert.ok(snap.breakdown.memory > 0);
    assert.ok(snap.breakdown.director > 0);
    assert.ok(snap.breakdown.history > 0);
    assert.equal(snap.usagePct, 3.9);
});

test('Stage 2 predicts active books, blue/green/recursive World Info hits from director note & draft, and calibrated Token delta', async () => {
    const worldBooks = {
        GlobalBook: {
            entries: {
                0: { uid: 0, comment: '常驻世界观', constant: true, content: '旧大陆由三大帝国统治。' },
                1: { uid: 1, comment: '神秘商人艾莉娅', key: ['艾莉娅'], content: '艾莉娅常年在黑市交易古老遗物。', constant: false },
                2: { uid: 2, comment: '黑市规则', key: ['黑市'], content: '黑市只在午夜开放，禁止携带火器。', constant: false },
                3: { uid: 3, comment: '被禁用条目', key: ['艾莉娅'], disable: true, content: '不应被触发' },
                4: { uid: 4, comment: '概率触发事件', key: ['密信'], useProbability: true, probability: 50, content: '密信中夹着一枚银徽章。' }
            }
        },
        CharBook: {
            entries: {
                0: { uid: 10, comment: '酒馆设定', key: ['/酒馆|木门/'], content: '酒馆地下室藏着通往港口的密道。' }
            }
        },
        ExtraBook: {
            entries: {}
        },
        ChatMemoryBook: {
            entries: {
                0: { uid: 20, comment: '聊天总结1', constant: true, content: '前情提要：主角抵达雾都。' }
            }
        }
    };

    const ctx = createChatContext();
    const { app } = createRuntime(ctx, {
        selected_world_info: ['GlobalBook'],
        world_info: {
            ...worldBooks,
            charLore: [{ name: 'alice.png', extraBooks: ['ExtraBook'] }]
        }
    });

    app.m.load();
    app.StatusPreview.init();
    app.Director.init();

    // Director note mentions "艾莉娅" -> should trigger "神秘商人艾莉娅" (导演便签) AND recursively trigger "黑市规则" (递归触发)!
    app.Director.setContent('让神秘商人艾莉娅突然出现', { immediate: true });

    // Draft user input mentions "密信" -> should trigger "概率触发事件" (输入框, probability=50)
    const pred = await app.StatusPreview.computePrediction({ draftUserText: '我从口袋掏出一封密信' });

    const bookNames = Array.from(pred.activeBooks, b => b.name).sort();
    assert.deepEqual(bookNames, ['CharBook', 'ChatMemoryBook', 'ExtraBook', 'GlobalBook']);

    // Check predicted entries
    const byTitle = new Map(pred.predictedEntries.map(e => [e.title, e]));
    assert.ok(byTitle.has('常驻世界观') && byTitle.get('常驻世界观').constant === true);
    assert.ok(byTitle.has('聊天总结1') && byTitle.get('聊天总结1').constant === true);
    assert.equal(byTitle.get('神秘商人艾莉娅')?.source, '导演便签');
    assert.equal(byTitle.get('黑市规则')?.source, '递归触发');
    assert.equal(byTitle.get('概率触发事件')?.source, '输入框');
    assert.equal(byTitle.get('概率触发事件')?.probability, 50);
    assert.equal(byTitle.get('酒馆设定')?.source, '最近对话');
    assert.equal(byTitle.has('被禁用条目'), false, 'disabled entry must not trigger');

    assert.equal(pred.blueCount, 2);
    assert.equal(pred.greenCount, 4);
    assert.ok(pred.totalTokens > 0);
    assert.equal(pred.visibleFloors, 3);
    assert.equal(pred.totalFloors, 3);

    // Verify contextLimit projection reduces visible floors accurately
    app.config_obj.contextLimit = true;
    app.config_obj.contextLimitCount = 2;
    const limitedPred = await app.StatusPreview.computePrediction({ draftUserText: '' });
    assert.equal(limitedPred.visibleFloors, 2);
    assert.equal(limitedPred.totalFloors, 3);
});

test('Stage 2 calibrates static baseline from Stage 1 and computes accurate token delta', async () => {
    const ctx = createChatContext();
    const { app } = createRuntime(ctx, {
        selected_world_info: ['BookA'],
        world_info: {
            BookA: {
                entries: {
                    0: { uid: 1, comment: '常驻书', constant: true, content: '一段常驻背景设定。'.repeat(10) },
                    1: { uid: 2, comment: '新触发绿灯', key: ['巨龙'], content: '一条古老的红龙盘踞在火山口。'.repeat(20) }
                }
            }
        }
    });
    app.m.load();
    app.StatusPreview.init();
    app.Director.init();

    // Simulate Stage 1 already sent with static system prompt + 1 blue entry
    const blueContent = '一段常驻背景设定。'.repeat(10);
    app.StatusPreview.recordWorldInfoActivated([
        { uid: 1, world: 'BookA', comment: '常驻书', constant: true, content: blueContent }
    ]);
    app.lastRequestData = {
        timestamp: 2000,
        chat: [
            { role: 'system', content: '超长系统预设提示词。'.repeat(100) + blueContent },
            { role: 'user', content: '我推开了酒馆的木门。' },
            { role: 'assistant', content: '柜台后的酒保抬起头看了你一眼。' }
        ]
    };
    app.StatusPreview.onRequestCaptured(app.lastRequestData);

    // Now write a director note triggering the green-light entry "巨龙"
    app.Director.setContent('天空突然掠过一条巨龙', { immediate: true });
    const pred = await app.StatusPreview.computePrediction({ draftUserText: '我抬头看向天空' });

    assert.equal(pred.hasCalibratedBaseline, true);
    assert.ok(pred.breakdown.baseSystem > 500, 'should preserve static preset baseline from Stage 1');
    assert.ok(pred.deltaTokens > 0, 'adding director note + green-light entry should produce positive delta');

    // Chat switch resets cleanly
    app.StatusPreview.resetForChatSwitch();
    assert.equal(app.StatusPreview.getLastSentSnapshot().hasData, false);
});
