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

test('formatTokenCount and formatDeltaTokens always display two-decimal k format', () => {
    const ctx = createChatContext();
    const { app } = createRuntime(ctx);
    const sp = app.StatusPreview;

    assert.equal(sp.formatTokenCount(2110), '2.11k');
    assert.equal(sp.formatTokenCount(2100), '2.10k');
    assert.equal(sp.formatTokenCount(50), '0.05k');
    assert.equal(sp.formatTokenCount(0), '0.00k');
    assert.equal(sp.formatDeltaTokens(320), '+0.32k');
    assert.equal(sp.formatDeltaTokens(-1200), '-1.20k');
    assert.equal(sp.formatDeltaTokens(0), '±0.00k');
});

test('Stage 1 captures last sent Token breakdown, async exact calibration, and sorts activated entries descending by tokens', async () => {
    const ctx = createChatContext({
        getTokenCountAsync: async () => 2100
    });
    const { app } = createRuntime(ctx);
    app.m.load();
    app.StatusPreview.init();

    app.StatusPreview.recordWorldInfoActivated([
        { uid: 1, world: 'GlobalBook', comment: '短条目', constant: true, content: '短内容。' },
        { uid: 2, world: 'CharBook', comment: '长条目', key: ['酒馆'], constant: false, content: '这是一段很长的世界书设定内容。'.repeat(30) }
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

    await new Promise(resolve => setImmediate(resolve));

    const snap = app.StatusPreview.getLastSentSnapshot();
    assert.equal(snap.hasData, true);
    assert.equal(snap.totalTokens, 2100);
    assert.equal(snap.exactTokens, true);
    assert.equal(snap.activatedEntries[0].title, '长条目', 'activated entries must be sorted descending by tokens');
    assert.equal(snap.activatedEntries[1].title, '短条目');
});

test('Stage 2 respects recursive=false by default, exact scanDepth with draft, vectorized/delay/characterFilter, and sorts books & entries descending by tokens', async () => {
    const worldBooks = {
        GlobalBook: {
            entries: {
                0: { uid: 0, comment: '常驻世界观', constant: true, content: '旧大陆由三大帝国统治。'.repeat(5) },
                1: { uid: 1, comment: '神秘商人艾莉娅', key: ['艾莉娅'], content: '艾莉娅常年在黑市交易古老遗物。'.repeat(25), constant: false },
                2: { uid: 2, comment: '黑市规则', key: ['黑市'], content: '黑市只在午夜开放，禁止携带火器。'.repeat(10), constant: false },
                3: { uid: 3, comment: '向量灯条目', key: ['艾莉娅'], vectorized: true, content: '不应被普通绿灯扫描触发' },
                4: { uid: 4, comment: '延迟递归条目', key: ['艾莉娅'], delayUntilRecursion: true, content: '非递归不应触发' },
                5: { uid: 5, comment: '他角色专属条目', key: ['艾莉娅'], characterFilter: { isExclude: false, names: ['bob.png'] }, content: '仅Bob触发' },
                6: { uid: 6, comment: '旧楼层雾都条目', key: ['雾都'], content: '第0层出现过雾都，超出 scanDepth=2（含草稿）不应触发' }
            }
        },
        CharBook: {
            entries: {
                0: { uid: 10, comment: '酒保设定', key: ['酒保'], content: '酒保是个退役骑士。'.repeat(40) }
            }
        },
        ExtraBook: {
            entries: {}
        },
        ChatMemoryBook: {
            entries: {
                0: { uid: 20, comment: '聊天总结1', constant: true, content: '前情提要：抵达。' }
            }
        }
    };

    const ctx = createChatContext();
    const { app, sandbox } = createRuntime(ctx, {
        selected_world_info: ['GlobalBook'],
        world_info_depth: 2,
        world_info_recursive: false, // 明确未开启递归！
        world_info: {
            ...worldBooks,
            charLore: [{ name: 'alice.png', extraBooks: ['ExtraBook'] }]
        }
    });

    app.m.load();
    app.StatusPreview.init();
    app.Director.init();

    // 导演便签提到 "艾莉娅"；聊天输入框草稿非空 -> scanDepth=2 仅扫 [草稿, #2 酒保]，不扫 #1 木门 和 #0 雾都！
    app.Director.setContent('让神秘商人艾莉娅突然出现', { immediate: true });
    const pred = await app.StatusPreview.computePrediction({ draftUserText: '我环顾四周' });

    const byTitle = new Map(pred.predictedEntries.map(e => [e.title, e]));
    assert.ok(byTitle.has('常驻世界观'));
    assert.ok(byTitle.has('聊天总结1'));
    assert.equal(byTitle.get('神秘商人艾莉娅')?.source, '导演便签');
    assert.equal(byTitle.get('酒保设定')?.source, '最近对话');

    // 关键验证：未开启递归时，黑市规则绝对不能被递归误触发！
    assert.equal(byTitle.has('黑市规则'), false, 'must NOT recursively trigger when world_info_recursive is false');
    assert.equal(byTitle.has('向量灯条目'), false, 'must NOT trigger vectorized entries as normal green-light');
    assert.equal(byTitle.has('延迟递归条目'), false, 'must NOT trigger delayUntilRecursion when recursion is off');
    assert.equal(byTitle.has('他角色专属条目'), false, 'must respect characterFilter');
    assert.equal(byTitle.has('旧楼层雾都条目'), false, 'must respect scanDepth=2 including draft message');

    // 验证条目按 Token 降序排列
    for (let i = 1; i < pred.predictedEntries.length; i++) {
        assert.ok(
            pred.predictedEntries[i - 1].tokens >= pred.predictedEntries[i].tokens,
            'predictedEntries must be sorted descending by tokens'
        );
    }

    // 验证已启用世界书按占用 Token 降序排列（GlobalBook(430字) > CharBook(360字) > ChatMemoryBook > ExtraBook(0)）
    for (let i = 1; i < pred.activeBooks.length; i++) {
        assert.ok(
            pred.activeBooks[i - 1].tokens >= pred.activeBooks[i].tokens,
            'activeBooks must be sorted descending by tokens'
        );
    }
    assert.equal(pred.activeBooks[0].name, 'GlobalBook');
    assert.equal(pred.activeBooks[1].name, 'CharBook');
    assert.equal(pred.activeBooks[pred.activeBooks.length - 1].name, 'ExtraBook');
    assert.equal(pred.activeBooks[pred.activeBooks.length - 1].tokens, 0);

    // 当酒馆确实开启 world_info_recursive = true 时，才触发递归条目！
    sandbox.window.world_info_recursive = true;
    const predRec = await app.StatusPreview.computePrediction({ draftUserText: '我环顾四周' });
    const recMap = new Map(predRec.predictedEntries.map(e => [e.title, e]));
    assert.equal(recMap.get('黑市规则')?.source, '递归触发', 'should trigger recursively ONLY when world_info_recursive is true');
});

test('Stage 2 calibrates static baseline from Stage 1 and computes accurate token delta', async () => {
    const ctx = createChatContext();
    const { app } = createRuntime(ctx, {
        selected_world_info: ['BookA'],
        world_info_recursive: false,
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

    app.Director.setContent('天空突然掠过一条巨龙', { immediate: true });
    const pred = await app.StatusPreview.computePrediction({ draftUserText: '我抬头看向天空' });

    assert.equal(pred.hasCalibratedBaseline, true);
    assert.ok(pred.breakdown.baseSystem > 500);
    assert.ok(pred.deltaTokens > 0);

    app.StatusPreview.resetForChatSwitch();
    assert.equal(app.StatusPreview.getLastSentSnapshot().hasData, false);
});
