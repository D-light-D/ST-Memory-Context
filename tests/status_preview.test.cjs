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

test('ST 1.19.0 (06bde939f) compatibility: #world_info numeric indices, persona_description_lorebook, WORLDINFO_ENTRIES_LOADED, maxRecursionSteps=1, decorators, and tag filter', async () => {
    const ctx = createChatContext({
        getWorldInfoNames: () => ['ZeroBook', 'FirstGlobalBook', 'CharBook', 'ChatMemoryBook', 'PersonaBook'],
        powerUserSettings: { persona_description_lorebook: 'PersonaBook' },
        tagMap: { 'alice.png': ['tag_fantasy'] },
        loadWorldInfo: async (name) => {
            if (name === 'FirstGlobalBook') {
                return {
                    entries: {
                        0: { uid: 1, comment: '艾莉娅条目', key: ['艾莉娅'], content: '艾莉娅提到黑市。' },
                        1: { uid: 2, comment: '黑市条目', key: ['黑市'], content: '黑市设定。' },
                        2: { uid: 3, comment: '被装饰器禁止', constant: true, decorators: ['@@dont_activate'], content: '不应激活' },
                        3: { uid: 4, comment: '被装饰器强启', constant: false, key: ['不存在词'], decorators: ['@@activate'], content: '强制激活内容' },
                        4: { uid: 5, comment: '标签白名单命中', constant: true, characterFilter: { isExclude: false, tags: ['tag_fantasy'] }, content: '奇幻标签内容' },
                        5: { uid: 6, comment: '标签黑名单排除', constant: true, characterFilter: { isExclude: true, tags: ['tag_fantasy'] }, content: '应被标签排除' }
                    }
                };
            }
            if (name === 'PersonaBook') {
                return {
                    entries: {
                        0: { uid: 99, comment: '人设世界书条目', constant: true, content: '主角出身设定。' }
                    }
                };
            }
            return { entries: {} };
        }
    });

    // Simulate ST 1.19.0 DOM where $('#world_info').val() returns numeric index ['1'] instead of book name
    const { app, sandbox } = createRuntime(ctx, {
        world_info_recursive: true,
        world_info_max_recursion_steps: 1 // ST 1.19.0: 1 = initial scan only, 0 recursion passes!
    });
    const origJquery = sandbox.$;
    sandbox.$ = (sel) => {
        if (sel === '#world_info') {
            return { length: 1, val: () => ['1'] };
        }
        return origJquery(sel);
    };
    sandbox.$.getScript = origJquery.getScript;

    app.m.load();
    app.StatusPreview.init();
    app.Director.init();

    // Simulate ST 1.19.0 WORLDINFO_ENTRIES_LOADED carrying ES-module charLore extra book
    app.StatusPreview.recordWorldInfoEntriesLoaded({
        globalLore: [],
        characterLore: [{ uid: 50, world: 'CharExtraFromEvent', constant: true, comment: '角色附加书条目', content: '附加书正文' }],
        chatLore: [],
        personaLore: []
    });

    app.Director.setContent('让艾莉娅登场', { immediate: true });
    const pred = await app.StatusPreview.computePrediction({ draftUserText: '' });

    const bookNames = Array.from(pred.activeBooks, b => b.name);
    assert.ok(bookNames.includes('FirstGlobalBook'), 'numeric index 1 must resolve to FirstGlobalBook via getWorldInfoNames');
    assert.ok(bookNames.includes('PersonaBook'), 'must read persona_description_lorebook');
    assert.ok(bookNames.includes('CharExtraFromEvent'), 'must include character extra book captured from WORLDINFO_ENTRIES_LOADED');
    assert.equal(bookNames.includes('1'), false, 'raw numeric index string must never appear as book name');

    const titles = new Set(pred.predictedEntries.map(e => e.title));
    assert.ok(titles.has('艾莉娅条目'));
    assert.equal(titles.has('黑市条目'), false, 'maxRecursionSteps=1 must perform 0 recursion passes');
    assert.equal(titles.has('被装饰器禁止'), false, '@@dont_activate must suppress entry');
    assert.ok(titles.has('被装饰器强启'), '@@activate must activate entry');
    assert.ok(titles.has('标签白名单命中'), 'characterFilter.tags include must pass');
    assert.equal(titles.has('标签黑名单排除'), false, 'characterFilter.tags exclude must filter out');
    assert.ok(titles.has('人设世界书条目'));
    assert.ok(titles.has('角色附加书条目'));
});

test('ST 1.20.2 (ee4bd4fd7) compatibility: array characterFilter (oneOf/required/excluded + persona), PERSONA_CHANGED event & DOM fallback, intermediate exclude format, and group tags', async () => {
    const listeners = new Map();
    const ctx = createChatContext({
        tagMap: { 'alice.png': ['tag_fantasy', 'tag_magic'] },
        powerUserSettings: {
            personas: { 'hero.png': '旅人', 'villain.png': '反派' },
            persona_descriptions: {
                'hero.png': { lorebook: 'HeroPersonaBook' },
                'villain.png': { lorebook: 'VillainPersonaBook' }
            }
        },
        eventTypes: {
            PERSONA_CHANGED: 'persona_changed',
            PERSONA_UPDATED: 'persona_updated',
            PERSONA_LOCK_CHANGED: 'persona_lock_changed',
            WORLDINFO_ENTRIES_LOADED: 'worldinfo_entries_loaded',
            WORLD_INFO_ACTIVATED: 'world_info_activated',
            WORLDINFO_UPDATED: 'worldinfo_updated',
            WORLDINFO_SETTINGS_UPDATED: 'worldinfo_settings_updated'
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
        loadWorldInfo: async (name) => {
            if (name === 'ST120Book') {
                return {
                    entries: {
                        0: {
                            uid: 1,
                            comment: '角色+标签+人设三态通过',
                            constant: true,
                            characterFilter: [
                                { type: 'character', name: 'alice', state: 'oneOf' },
                                { type: 'character', name: 'bob', state: 'oneOf' },
                                { type: 'tag', name: 'tag_fantasy', state: 'required' },
                                { type: 'persona', name: 'hero.png', state: 'required' }
                            ],
                            content: '命中内容'
                        },
                        1: {
                            uid: 2,
                            comment: '被excluded排除的条目',
                            constant: true,
                            characterFilter: [
                                { type: 'character', name: 'alice', state: 'oneOf' },
                                { type: 'persona', name: 'hero.png', state: 'excluded' }
                            ],
                            content: '应被 excluded 排除'
                        },
                        2: {
                            uid: 3,
                            comment: '缺少required标签的条目',
                            constant: true,
                            characterFilter: [
                                { type: 'character', name: 'alice', state: 'oneOf' },
                                { type: 'tag', name: 'tag_scifi', state: 'required' }
                            ],
                            content: '应被 required 排除'
                        },
                        3: {
                            uid: 4,
                            comment: '人设不匹配条目',
                            constant: true,
                            characterFilter: [
                                { type: 'persona', name: 'villain.png', state: 'oneOf' }
                            ],
                            content: '仅 villain.png 触发'
                        },
                        4: {
                            uid: 5,
                            comment: '中间态exclude布尔兼容',
                            constant: true,
                            characterFilter: [
                                { type: 'character', name: 'alice', exclude: true }
                            ],
                            content: '应被 exclude:true 排除'
                        },
                        5: {
                            uid: 6,
                            comment: '旧格式names与tags同时存在保持AND',
                            constant: true,
                            characterFilter: { isExclude: false, names: ['alice'], tags: ['tag_missing'] },
                            content: '缺少 tag_missing 不应激活'
                        }
                    }
                };
            }
            if (name === 'HeroPersonaBook') {
                return { entries: { 0: { uid: 20, comment: '勇者人设书条目', constant: true, content: '勇者设定' } } };
            }
            if (name === 'VillainPersonaBook') {
                return { entries: { 0: { uid: 21, comment: '反派人设书条目', constant: true, content: '反派设定' } } };
            }
            return { entries: {} };
        }
    });

    const { app } = createRuntime(ctx, { selected_world_info: ['ST120Book'] });
    app.m.load();
    app.StatusPreview.init();

    // 初始通过 powerUserSettings.personas 唯一匹配 name1='旅人' 识别出 hero.png（即使 getContext() 未暴露 user_avatar）
    assert.equal(app.StatusPreview.getActivePersonaAvatar(ctx), 'hero.png');

    const predHero = await app.StatusPreview.computePrediction({ draftUserText: '' });
    const heroTitles = new Set(predHero.predictedEntries.map(e => e.title));
    assert.ok(heroTitles.has('角色+标签+人设三态通过'), 'matching oneOf+required character/tag/persona should activate');
    assert.equal(heroTitles.has('被excluded排除的条目'), false, 'excluded persona item must filter out entry');
    assert.equal(heroTitles.has('缺少required标签的条目'), false, 'unmatched required tag must filter out entry');
    assert.equal(heroTitles.has('人设不匹配条目'), false, 'unmatched oneOf persona must filter out entry');
    assert.equal(heroTitles.has('中间态exclude布尔兼容'), false, 'intermediate exclude:true format must exclude');
    assert.equal(heroTitles.has('旧格式names与tags同时存在保持AND'), false, 'legacy names+tags include must require tags too');
    assert.ok(heroTitles.has('勇者人设书条目'), 'persona lorebook should resolve via active persona');

    // 触发 ST 1.20.2 PERSONA_CHANGED 切换到 villain.png -> 预测结果随之切换
    ctx.eventSource.emit('persona_changed', 'villain.png');
    assert.equal(app.StatusPreview.getActivePersonaAvatar(ctx), 'villain.png');

    const predVillain = await app.StatusPreview.computePrediction({ draftUserText: '' });
    const villainTitles = new Set(predVillain.predictedEntries.map(e => e.title));
    assert.equal(villainTitles.has('角色+标签+人设三态通过'), false, 'required hero.png must fail after switching to villain.png');
    assert.ok(villainTitles.has('被excluded排除的条目'), 'excluded hero.png must pass after switching to villain.png');
    assert.ok(villainTitles.has('人设不匹配条目'), 'oneOf villain.png must pass after switching to villain.png');
    assert.ok(villainTitles.has('反派人设书条目'), 'villain persona lorebook should activate after PERSONA_CHANGED');
});
