/* 聊天视图回归。真实 HTML、脚本和 ReadableStream，外部服务、DOM 与语音设备使用内存桩。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const path = require('node:path');

const read = name => fs.readFileSync(path.join(__dirname, '../frontend/client', name), 'utf8');
const source = read('chat.js');
const html = read('index.html');
const tick = () => new Promise(resolve => setImmediate(resolve));
const plain = value => JSON.parse(JSON.stringify(value));
const endpoint = '/api/client/ai';
const conversations = endpoint + '/conversations';
const packet = (event, data) => 'event: ' + event + '\r\ndata: ' + JSON.stringify(data) + '\r\n\r\n';
const ok = data => ({ success: true, data });
function complete(body, extra = {}) {
    return { request_id: body.request_id, reply: '回复', conversation_id: body.conversation_id || 1,
        conversation_title: '第一份报告', model: 'mock-model', usage: { total_tokens: 10, prompt_tokens: 6, completion_tokens: 4 },
        context_mode: body.context_mode, workflow_session_id: body.workflow_session_id || null,
        file_paths: body.file_paths || [], ...extra };
}
function history(id, extra = {}) {
    return { id, title: '对话' + id, context_mode: 'none', messages: [
        { role: 'user', content: '问题' + id }, { role: 'assistant', content: '回答' + id }
    ], ...extra };
}

function client(options = {}) {
    const nodes = new Map(), requests = [], streams = [], toasts = [], storage = options.storage || new Map();
    const listeners = {};
    let nextId = 0;
    class Element {
        constructor(tag) {
            this.tag = tag;
            this.className = '';
            this.children = [];
            this.dataset = {};
            this.hidden = false;
            this.disabled = false;
            this.value = '';
            this._text = '';
            this.attrs = {};
            this.events = {};
            this.scrollHeight = 800;
            this.clientHeight = 260;
            this.clientWidth = 900;
            this.scrollTop = 0;
            this.classList = {
                contains: v => this.className.split(' ').includes(v),
                add: v => { if (!this.classList.contains(v)) this.className += ' ' + v; },
                remove: v => { this.className = this.className.split(' ').filter(s => s !== v).join(' '); }
            };
        }
        get firstElementChild() { return this.children[0]; }
        set innerHTML(html) {
            if (!options.markdown && this !== get('usageDetails')) throw Error('模型和历史内容不可当作 HTML 执行');
            assert.doesNotMatch(html, /<(?:img|script|object|iframe|a |svg)/i);
            this.markup = html;
            this.textContent = html.replace(/<[^>]+>/g, '');
        }
        set textContent(v) { this._text = String(v); this.children = []; }
        get textContent() { return this._text + this.children.map(x => x.textContent).join(''); }
        append(...nodes) {
            for (const el of nodes) {
                if (el.tag === 'fragment') this.append(...el.children);
                else { this.children.push(el); el.parent = this; }
            }
        }
        replaceChildren(...nodes) { this._text = ''; this.children = []; this.append(...nodes); }
        remove() { this.parent.children = this.parent.children.filter(x => x !== this); }
        focus() { document.activeElement = this; }
        select() { this.focus(); }
        setAttribute(k, v) { this.attrs[k] = v; }
        addEventListener(k, fn) { this.events[k] = fn; }
        fire(k, extra = {}) { return this.events[k]?.call(this, { preventDefault() {}, target: this, ...extra }); }
        click() { if (!this.disabled) return this.fire('click'); }
        closest(selector) { return this.matches(selector) ? this : this.parent?.closest(selector); }
        matches(selector) {
            if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
            if (selector === '[data-guide]') return !!this.dataset.guide;
            return this.tag === selector;
        }
        querySelectorAll(selector) {
            return this.children.flatMap(el => [...(el.matches(selector) ? [el] : []), ...el.querySelectorAll(selector)]);
        }
        querySelector(selector) { return this.querySelectorAll(selector)[0]; }
        getBoundingClientRect() { return { top: 20 }; }
    }
    for (const [element, tag, id] of html.matchAll(/<(\w+)\b[^>]*\bid="([^"]+)"[^>]*>/g)) {
        const entry = new Element(tag);
        entry.hidden = /\bhidden\b/.test(element);
        nodes.set(id, entry);
    }
    const get = id => nodes.get(id);
    assert.ok(get('chatProject') && get('chatVoice') && get('promptTextarea'), '聊天入口已接入客户端 HTML');
    const thread = new Element('div');
    thread.className = 'ca-thread';
    thread.append(get('chatMessages'));
    for (const [, key] of html.matchAll(/data-guide="([^"]+)"/g)) {
        const item = new Element('button');
        item.dataset.guide = key;
        get('chatGuide').append(item);
    }
    get('aiModelSelect').value = 'mock-model';
    const document = { createElement: tag => new Element(tag), getElementById: get, body: new Element('body'),
        createDocumentFragment: () => new Element('fragment'),
        createTextNode: text => { const item = new Element('text'); item.textContent = text; return item; } };
    const window = {
        document, innerWidth: 1200, wfSessionId: options.wfSessionId, webkitSpeechRecognition: options.voice,
        AbortController, TextDecoder, FormData, URL, Blob, setTimeout, clearTimeout,
        crypto: { randomUUID: () => 'request-' + ++nextId },
        addEventListener: (event, handler) => { listeners[event] = handler; },
        getUser: () => ({ id: options.uid || 5 }), confirm: () => true, switchTab: () => window.ClientChat.mount(),
        showToast: text => toasts.push(text), showApiError: e => toasts.push(e.message),
        refreshTokenDisplay: () => { window.refreshed = true; },
        sessionStorage: { get length() { return storage.size; }, key: i => [...storage.keys()][i] ?? null,
            getItem: key => storage.get(key) ?? null, setItem: (key, v) => storage.set(key, String(v)),
            removeItem: key => storage.delete(key) },
        async api(method, url, body, opts) {
            requests.push({ method, url, body: body ? plain(body) : body, opts });
            if (options.api) {
                const result = await options.api(method, url, body, opts);
                if (result) return result;
            }
            if (url.endsWith('/chat-status')) return ok({ enabled: options.enabled !== false });
            if (url.endsWith('/token-stats')) return ok({ total_tokens: 10 });
            if (url.endsWith('/reports?include_review=false')) return ok([{ session_id: 'owned', project_name: '已授权项目' }]);
            if (url === conversations) return ok(options.rows || [history(1), history(2)]);
            if (method === 'GET') return ok(history(Number(url.split('/').pop())));
            return ok(body || {});
        },
        WBApi: {
            async raw(method, url, body, opts) {
                streams.push({ method, url, body: plain(body), opts });
                if (options.raw) return options.raw(body, opts);
                return new Response(packet('done', complete(body)));
            },
            async upload(url, data, opts) {
                assert.equal(url, '/api/agent/upload');
                assert.equal(opts.retries, 0);
                const file = data.get('file');
                if (file.name === 'failed.txt') throw Error('网络异常');
                return ok({ original_name: file.name, saved_name: 'u5_abc_' + file.name });
            }
        }
    };
    window.window = window;
    vm.runInNewContext(read('../shared/config.js'), window);
    vm.runInNewContext(read('../shared/store.js'), window);
    if (options.sharedAuth) {
        const respond = window.api;
        window.fetch = async (url, init) => {
            assert.equal(init.headers.Authorization, 'Bearer test-session');
            return Response.json(await respond(init.method, url, init.body, init));
        };
        vm.runInNewContext(read('../shared/api.js'), window);
    }
    if (options.markdown) {
        vm.runInNewContext(read('../shared/ui.js'), window);
        vm.runInNewContext(read('../report/markdown.js'), window);
        window.WBUI.announce = () => {};
    }
    vm.runInNewContext(source, window);
    if (options.shell) {
        document.addEventListener = () => {};
        document.querySelector = () => null;
        document.querySelectorAll = () => [];
        window.location = { hash: options.hash || '#reports' };
        window.history = { pushState(_, __, hash) { window.location.hash = hash; } };
        window.localStorage = { getItem: () => null, removeItem: () => {} };
        if (!options.sharedAuth) {
            window.WBApi.request = window.api;
            window.WBApi.getUser = window.getUser;
            window.WBApi.get = name => window.api('GET', name);
        }
        window.WBUI = { announce() {}, showApiError: window.showApiError, showToast: window.showToast };
        vm.runInNewContext(read('projects.js'), window);
        vm.runInNewContext(read('app.js'), window);
        window.registerTabs();
    }
    const write = text => { get('promptTextarea').value = text; window.handleInputChange(); };
    const send = text => { if (text !== undefined) write(text); return window.sendChatMessage(); };
    const messages = () => get('chatMessages').textContent;
    return { window, get, send, write, messages, storage, requests, streams, toasts, thread,
        listeners, mount: window.ClientChat.mount };
}

test('从当前项目发送，UTF-8 与 CRLF 拆包，完成后显示引用、模型及真实用量', async () => {
    const p = client({ wfSessionId: 'owned', raw(body) {
        const data = ': ping\r\n\r\n' + packet('delta', { text: '中文' }) + packet('done', complete(body, {
            reply: '中文 <b>纯文本</b>', project_name: '已授权项目', references: [
                { id: 'R0', label: '报告正文', detail: '<img>交通预算' }
            ]
        }));
        const bytes = new TextEncoder().encode(data);
        return new Response(new ReadableStream({ start(controller) {
            for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
            controller.close();
        }}));
    }});
    await p.mount();
    p.write('我想知道');
    p.window.handleKeyDown({ key: 'Enter', isComposing: true });
    p.window.handleKeyDown({ key: 'Enter', shiftKey: true });
    assert.equal(p.streams.length, 0);
    await p.send();
    assert.equal(p.streams.length, 1);
    const sent = p.streams[0];
    assert.equal(sent.method, 'POST');
    assert.equal(sent.url, endpoint + '/chat/stream');
    assert.equal(sent.opts.retries, 0);
    assert.deepEqual(sent.body, { message: '我想知道', request_id: 'request-1', model: 'mock-model',
        context_mode: 'project', workflow_session_id: 'owned', file_paths: [] });
    assert.match(p.messages(), /中文 <b>纯文本<\/b>/);
    assert.match(p.messages(), /<img>交通预算/);
    assert.match(p.messages(), /mock-model · 10 Token/);
    assert.equal(p.window.WBStoreSession.get('chat:active:5'), 1);
    assert.equal(p.window.refreshed, true);
});

test('失败、无结束帧和 HTTP 错误不触发自动重发，手动重试复用请求标识', async () => {
    let count = 0;
    const p = client({ raw(body) {
        if (++count === 1) return new Response(packet('delta', { text: '半截' }) + packet('error', { detail: '配额不足' }));
        if (count === 2) return new Response(packet('delta', { text: '缺少结束帧' }));
        if (count === 3) return Response.json({ detail: '模型不可用' }, { status: 503 });
        return new Response(packet('done', complete(body, { reused: true })));
    }});
    await p.mount();
    await p.send('重发此题');
    assert.equal(p.streams.length, 1);
    assert.equal(p.requests.filter(r => r.method === 'POST').length, 0);
    assert.match(p.get('chatFeedback').textContent, /配额不足/);
    assert.equal(p.get('promptTextarea').value, '重发此题');
    assert.equal(p.get('sendButton').textContent, '重试');
    assert.doesNotMatch(p.messages(), /半截/);
    await p.send();
    assert.match(p.get('chatFeedback').textContent, /连接中断/);
    await p.send();
    assert.match(p.get('chatFeedback').textContent, /模型不可用/);
    await p.send();
    assert.deepEqual(p.streams.map(r => r.body.request_id), Array(4).fill('request-1'));
    assert.equal(p.get('chatMessages').querySelectorAll('.ca-message').length, 2);
    assert.equal(p.get('promptTextarea').value, '');
});

test('取消及切换不保留半截回答，迟到的模型完成帧不覆盖当前会话', async () => {
    let resolve;
    const p = client({ raw: body => new Promise(done => {
        resolve = () => done(new Response(packet('done', complete(body, { reply: '迟到的回复' }))));
    })});
    await p.mount();
    const first = p.send('旧问题');
    await p.send();
    await p.window.checkAiChatStatus();
    assert.equal(p.streams.length, 1);
    assert.equal(p.get('sendButton').textContent, '停止生成');
    assert.equal(p.get('sendButton').disabled, false);
    p.window.handleSendOrRecord();
    assert.ok(p.streams[0].opts.signal.aborted);
    assert.equal(p.get('promptTextarea').value, '旧问题');
    resolve();
    await first;
    assert.doesNotMatch(p.messages(), /迟到/);
    const second = p.send('修订问题');
    assert.notEqual(p.streams[0].body.request_id, p.streams[1].body.request_id);
    await p.window.switchToConv(2);
    assert.ok(p.streams[1].opts.signal.aborted);
    resolve();
    await second;
    assert.match(p.messages(), /回答2/);
    assert.doesNotMatch(p.messages(), /迟到/);
    assert.equal(p.get('chatTitle').textContent, '对话2');
});

test('手动上翻后收到增量和结束帧均不抢滚动，点击可恢复跟随', async () => {
    let controller, body, cancelled = false;
    const p = client({ raw(data) {
        body = data;
        return new Response(new ReadableStream({ start(c) { controller = c; }, cancel() { cancelled = true; } }));
    }});
    await p.mount();
    const result = p.send('滚动问题');
    await tick();
    const log = p.get('chatMessages');
    log.scrollTop = 20;
    log.fire('scroll');
    const push = (event, data) => controller.enqueue(new TextEncoder().encode(packet(event, data)));
    push('delta', { text: '正在生成文本' });
    await new Promise(resolve => setTimeout(resolve, 70));
    assert.match(p.messages(), /正在生成文本/);
    assert.equal(log.scrollTop, 20);
    push('done', complete(body));
    await result;
    assert.ok(cancelled);
    assert.equal(log.scrollTop, 20);
    assert.ok(!p.get('chatLatest').hidden);
    p.get('chatLatest').click();
    assert.equal(log.scrollTop, log.scrollHeight);
});

test('异步历史切换、用户隔离及刷新恢复保留各自的项目选择', async () => {
    let release;
    const state = { uid: 5, storage: new Map(), api: (_, url) => {
        if (url === conversations + '/1') return new Promise(resolve => { release = resolve; });
        if (url === conversations + '/2') return ok(history(2, { context_mode: 'project',
            workflow_session_id: 'owned', project_name: '已授权项目' }));
    }};
    const p = client(state);
    await p.mount();
    const first = p.window.switchToConv(1);
    await p.window.switchToConv(2);
    release(ok(history(1)));
    await first;
    assert.match(p.messages(), /回答2/);
    assert.equal(p.get('chatProject').value, 'project:owned');
    assert.equal(p.window.WBStoreSession.get('chat:active:5'), 2);
    p.write('二的草稿');
    p.window.ClientChat.unmount();
    await p.mount();
    assert.equal(p.get('promptTextarea').value, '二的草稿');
    const refreshed = client(state);
    await refreshed.mount();
    assert.match(refreshed.messages(), /回答2/);
    assert.equal(refreshed.get('promptTextarea').value, '');
    state.uid = 6;
    await p.mount();
    assert.equal(p.get('promptTextarea').value, '');
    assert.doesNotMatch(p.messages(), /回答2/);
    assert.equal(p.get('chatProject').value, 'none');
});

test('附件真实上传并保留成功项，切换项目移除原资料，显式无上下文可独立发送', async () => {
    const p = client();
    await p.mount();
    const file = name => new File(['测试'], name, { type: 'text/plain' });
    const upload = names => p.window.handleFileUpload({ target: { files: names.map(file), value: 'file' } });
    await upload(['资料.txt', 'failed.txt']);
    assert.match(p.get('chatFeedback').textContent, /failed\.txt/);
    assert.match(p.get('chatAttachments').textContent, /资料\.txt/);
    await p.send('请核对');
    assert.equal(p.streams[0].body.context_mode, 'files');
    assert.deepEqual(p.streams[0].body.file_paths, ['u5_abc_资料.txt']);
    const project = p.get('chatProject');
    project.value = 'project:owned';
    project.fire('change');
    assert.ok(p.get('chatAttachments').hidden);
    await p.send('项目问题');
    assert.equal(p.streams[1].body.context_mode, 'project');
    assert.deepEqual(p.streams[1].body.file_paths, []);
    assert.equal(p.streams[1].body.conversation_id, 1);
    project.value = 'none';
    project.fire('change');
    await p.send('通用问题');
    assert.equal(p.streams[2].body.context_mode, 'none');
    assert.equal(p.streams[2].body.workflow_session_id, undefined);
    await upload(Array(6).fill('资料.txt'));
    assert.match(p.get('chatFeedback').textContent, /最多/);
});

test('语音支持 webkit 前缀，合并累积片段，识别失败或离开页面均不发送', async () => {
    let mic;
    class Recognizer {
        start() { mic = this; }
        stop() { this.onend(); }
        abort() { this.aborted = true; }
    }
    const p = client({ voice: Recognizer });
    await p.mount();
    p.write('核对');
    p.get('chatVoice').click();
    assert.equal(mic.lang, 'zh-CN');
    assert.equal(p.get('promptTextarea').readOnly, true);
    mic.onresult({ results: [[{ transcript: '人工' }]] });
    mic.onresult({ results: [[{ transcript: '人工' }], [{ transcript: '报告' }]] });
    p.get('chatVoice').click();
    assert.equal(p.get('promptTextarea').value, '核对人工报告');
    assert.equal(p.get('promptTextarea').readOnly, false);
    p.get('chatVoice').click();
    mic.onerror({ error: 'not-allowed' });
    assert.match(p.get('chatFeedback').textContent, /麦克风权限/);
    p.get('chatVoice').click();
    p.window.ClientChat.unmount();
    mic.onresult({ results: [[{ transcript: '迟到语音' }]] });
    assert.ok(mic.aborted);
    assert.equal(p.get('promptTextarea').value, '核对人工报告');
    assert.equal(p.streams.length, 0);
});

test('历史对话可改名、取消删除和确认删除，列表与当前状态同步', async () => {
    const rows = [history(1), history(2)];
    const p = client({ rows, api(method, url, body) {
        if (method === 'PUT') { rows[0].title = body.title; return ok(body); }
    }});
    await p.mount();
    await p.window.switchToConv(1);
    p.window.renameConv(1);
    const form = p.get('convList').querySelector('form');
    form.querySelector('input').value = '  已更名  ';
    await form.fire('submit');
    assert.equal(p.get('chatTitle').textContent, '已更名');
    assert.deepEqual(p.requests.find(r => r.method === 'PUT').body, { title: '已更名' });
    p.window.confirm = () => false;
    await p.window.deleteConv(1);
    assert.equal(p.requests.filter(r => r.method === 'DELETE').length, 0);
    p.window.confirm = () => true;
    await p.window.deleteConv(1);
    assert.equal(p.requests.find(r => r.method === 'DELETE').url, conversations + '/1');
    assert.equal(p.get('chatTitle').textContent, '新对话');
    assert.equal(p.storage.has('wb_session:chat:active:5'), false);
    assert.doesNotMatch(p.get('convList').textContent, /已更名/);
});

test('当前对话查找、提问提纲和画布均可独立使用，草稿不会自动发给模型', async () => {
    const p = client();
    await p.mount();
    await p.window.switchToConv(1);
    p.window.toggleMode('search');
    p.get('chatFindInput').value = '回答1';
    p.get('chatFindInput').fire('input');
    assert.equal(p.get('chatFindCount').textContent, '1/1');
    assert.equal(p.get('chatMessages').querySelectorAll('.ca-match').length, 1);
    p.window.toggleMode('search');
    p.window.toggleMode('think');
    p.get('chatGuide').querySelector('button').click();
    assert.match(p.get('promptTextarea').value, /核对结论/);
    p.get('chatBody').clientWidth = 350;
    p.get('chatMessages').querySelectorAll('button').find(el => el.textContent === '添加到画布').click();
    assert.equal(p.get('chatCanvasText').value, '回答1');
    assert.equal(p.thread.inert, true);
    p.get('chatCanvasInsert').click();
    assert.equal(p.thread.inert, false);
    assert.match(p.get('promptTextarea').value, /回答1/);
    assert.equal(p.streams.length, 0);
    await p.window.switchToConv(2);
    assert.equal(p.get('chatCanvasText').value, '');
    await p.window.switchToConv(1);
    assert.equal(p.get('chatCanvasText').value, '回答1');
    assert.equal(p.storage.size, 1);
});

test('项目入口直达，管理员禁用后不发送请求，重启后恢复草稿', async () => {
    const options = { enabled: false };
    const p = client(options);
    await p.window.ClientChat.openForProject('owned');
    assert.equal(p.get('chatProject').value, 'project:owned');
    assert.ok(!p.get('chatDisabled').hidden && p.get('promptTextarea').disabled);
    await p.send('待发送');
    assert.equal(p.streams.length, 0);
    options.enabled = true;
    await p.window.checkAiChatStatus();
    assert.ok(p.get('chatDisabled').hidden && !p.get('promptTextarea').disabled);
    await p.send();
    assert.equal(p.streams[0].body.workflow_session_id, 'owned');
    assert.equal(p.streams[0].body.message, '待发送');
});

test('历史加载失败时停用输入，重试同一会话后恢复，不在旧记录上作答', async () => {
    let failed = true;
    const p = client({ api(method, url) {
        if (url.endsWith('/2') && failed) throw Error('网络已中断');
    }});
    await p.mount();
    await p.window.switchToConv(1);
    await p.window.switchToConv(2);
    assert.equal(p.messages(), '');
    assert.ok(p.get('promptTextarea').disabled);
    assert.match(p.get('chatFeedback').textContent, /网络已中断/);
    failed = false;
    await p.get('chatFeedback').querySelector('button').click();
    assert.match(p.messages(), /回答2/);
    assert.equal(p.get('promptTextarea').disabled, false);
});

test('真实共享登录和存储脚本在刷新工作台时恢复四条消息及关联项目，退出时清除记录', async () => {
    const storage = new Map();
    const state = { shell: true, sharedAuth: true, storage, hash: '#ai-chat', api: (_, url) => {
        if (url === conversations + '/2') return ok(history(2, {
            context_mode: 'project', workflow_session_id: 'owned', project_name: '已授权项目',
            messages: [...history(2).messages, ...history(3).messages]
        }));
    }};
    const original = client(state);
    original.window.WBApi.setSession({ user_id: 5, access_token: 'test-session' }, false);
    original.window.switchTab(original.window.restoreTabFromHash(), null, { fromHash: true });
    await original.mount();
    await original.window.switchToConv(2);
    assert.match(original.messages(), /回答3/);
    original.listeners.pagehide();
    assert.ok(storage.has('wb_session:chat:active:5'));
    assert.doesNotMatch([...storage.values()].join(' '), /问题2|回答2|回答3|已授权项目/);

    const restored = client(state);
    restored.window.switchTab(restored.window.restoreTabFromHash(), null, { fromHash: true });
    await restored.mount();
    assert.equal(restored.requests.filter(r => r.url === conversations + '/2').length, 1);
    assert.equal(restored.get('chatMessages').querySelectorAll('.ca-message').length, 4);
    assert.equal(restored.get('chatProject').value, 'project:owned');
    restored.window.WBApi.clearAuth();
    assert.equal(restored.window.WBStoreSession.get('chat:active:5'), undefined);
    assert.equal(storage.has('wb_session:chat:active:5'), false);
});

test('工作台项目问答接入真实应用入口，显式项目优先，离开页签时停止旧生成', async () => {
    const p = client({ shell: true, wfSessionId: 'unlisted' });
    p.window.WBStoreSession.set('chat:active:5', 2);
    assert.ok(html.indexOf('/static/client/chat.js') < html.indexOf('/static/client/app.js'));
    assert.match(read('projects.js'), /data-act="ask-project"/);
    p.window.ACTIONS['ask-project']({ dataset: { sid: 'owned' } });
    await tick();
    assert.equal(p.window.location.hash, '#ai-chat');
    assert.equal(p.get('chatProject').value, 'project:owned');
    assert.equal(p.get('chatTitle').textContent, '新对话');
    await p.send('这份报告怎么写？');
    await tick();
    assert.equal(p.get('sidebarTokenCount').textContent, '10');
    assert.equal(p.streams[0].body.workflow_session_id, 'owned');
    assert.equal(p.streams[0].body.conversation_id, undefined);
    let finish;
    p.window.WBApi.raw = (method, url, body, opts) => new Promise(resolve => {
        finish = () => {
            assert.ok(opts.signal.aborted);
            resolve(new Response(packet('done', complete(body))));
        };
    });
    const late = p.send('停止此轮');
    p.window.switchTab('help');
    finish();
    await late;
    assert.equal(p.window.location.hash, '#help');
});

test('共享 Markdown 渲染器只解释安全标记，保留模型返回的 HTML 为文本', async () => {
    const p = client({ markdown: true, raw: body => new Response(packet('done', complete(body, {
        reply: '**评价结论**\n\n<img src=x><script>alert(1)</script>'
    }))) });
    await p.mount();
    await p.send('结论');
    const rendered = p.get('chatMessages').querySelector('.ca-markdown').markup;
    assert.match(rendered, /<strong>评价结论<\/strong>/);
    assert.match(rendered, /&lt;img src=x&gt;&lt;script&gt;/);
});

test('跨标签页登录账号改变立即清空旧会话、草稿、画布和在途回复', async () => {
    let finish;
    const options = { uid: 5, wfSessionId: 'unlisted', raw: body => new Promise(resolve => {
        finish = () => resolve(new Response(packet('done', complete(body, { reply: '原账号的回答' }))));
    }) };
    const p = client(options);
    await p.mount();
    assert.equal(p.get('chatProject').value, 'none');
    await p.window.switchToConv(1);
    p.get('chatCanvasText').value = '原账号的画布';
    const result = p.send('原账号');
    options.uid = 6;
    options.rows = [history(8)];
    p.listeners.storage({ key: 'user' });
    assert.ok(p.streams[0].opts.signal.aborted);
    finish();
    await result;
    await tick();
    assert.equal(p.get('promptTextarea').value, '');
    assert.equal(p.get('chatCanvasText').value, '');
    assert.equal(p.storage.has('wb_session:chat:active:5'), false);
    assert.doesNotMatch(p.messages(), /原账号|回答1/);
    assert.match(p.get('convList').textContent, /对话8/);
});
