const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { join } = require('node:path');

const source = fs.readFileSync(join(__dirname, '../frontend/shared/workflow-controller.js'), 'utf8');
const sandbox = {
    TextDecoder, TextEncoder, Set, Map, Array, Object, JSON, Math, Promise, String, Number, Date,
    setTimeout, clearTimeout, console, fetch: () => Promise.reject(new Error('no network')),
    crypto: { getRandomValues: arr => arr.fill(1) },
    URL, encodeURIComponent,
};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(source, sandbox);
const readWorkflowEvents = sandbox.readWorkflowEvents;
const controller = sandbox.WorkflowController;

function response(data) {
    const bytes = new TextEncoder().encode(data);
    const body = new ReadableStream({
        start(controller) {
            for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
            controller.close();
        },
    });
    return new Response(body);
}

test('decodes split UTF-8 and dispatches the terminal event once', async () => {
    const events = [];
    await readWorkflowEvents(response('data: {"event":"step_complete","content":"指标"}\n\ndata: {"event":"complete"}\n\n'),
        event => events.push(event));
    assert.deepEqual(events.map(event => event.event), ['step_complete', 'complete']);
    assert.equal(events[0].content, '指标');
});

test('EOF without a terminal event is a disconnect', async () => {
    await assert.rejects(readWorkflowEvents(response('data: {"event":"step_start"}\n\n'), () => {}), /断开/);
});

test('preserves HTTP errors and accepts approval and failure as terminal', async () => {
    const denied = Response.json({ detail: '无权限' }, { status: 403 });
    await assert.rejects(readWorkflowEvents(denied, () => {}), /无权限/);
    for (const type of ['waiting_approval', 'error']) {
        const seen = [];
        await readWorkflowEvents(response('data: ' + JSON.stringify({ event: type }) + '\n\n'),
            event => seen.push(event.event));
        assert.deepEqual(seen, [type]);
    }
});

test('ignores heartbeats and repeated step events across chunks', async () => {
    const events = [];
    const step = 'data: {"event":"step_start","step_number":2}\r\n\r\n';
    await readWorkflowEvents(response(': connected\r\n\r\n' + step + ': heartbeat\n\n' + step
        + 'data: {"event":"step_complete","step_number":2}\n\ndata: {"event":"complete"}\n\n'),
    event => events.push(event.event));
    assert.deepEqual(events, ['step_start', 'step_complete', 'complete']);
});

test('CSV cells escape quotes and prevent formula interpretation', () => {
    // 脚本已从 index.html 抽离到 app.js
    const inline = fs.readFileSync(join(__dirname, '../frontend/questionnaire/app.js'), 'utf8');
    const start = inline.indexOf('    function csvCell');
    const end = inline.indexOf('    function exportAsCSV', start);
    const cell = vm.runInNewContext(inline.slice(start, end) + '\ncsvCell');
    assert.equal(cell('含"引号",\n和换行'), '"含""引号"",\n和换行"');
    assert.equal(cell('=1+1'), `"'=1+1"`);
    assert.equal(cell(0), '"0"');
});

test('按 id 去重乱序补发帧，并原样透传 token_delta', async () => {
    const events = [];
    const body = [
        'id: 1\ndata: {"event":"step_start","step_number":1}\n\n',
        'id: 2\ndata: {"event":"token_delta","step_number":1,"delta":"指标"}\n\n',
        'id: 2\ndata: {"event":"token_delta","step_number":1,"delta":"重复"}\n\n',
        'id: 3\ndata: {"event":"complete"}\n\n',
    ].join('');
    await readWorkflowEvents(response(body), event => events.push(event));
    assert.deepEqual(events.map(e => e.event), ['step_start', 'token_delta', 'complete']);
    assert.equal(events[1].delta, '指标');
});

test('token_delta 按步骤合并，flush 时才触达渲染', async () => {
    const flushes = [];
    const renderer = controller.createDeltaRenderer((step, text) => flushes.push([step, text]), 1000);
    renderer.push(3, '构建');
    renderer.push(3, '指标');
    renderer.push(5, '体系');
    assert.equal(flushes.length, 0, '未到 flush 间隔不应渲染');
    renderer.flushNow();
    assert.deepEqual(flushes.sort((a, b) => a[0] - b[0]), [[3, '构建指标'], [5, '体系']]);
});

test('断线后用 Last-Event-ID 续传缺失事件', async () => {
    const calls = [];
    const originalFetch = sandbox.fetch;
    sandbox.fetch = async (url, init) => {
        calls.push({ url, headers: init.headers || {} });
        if (calls.length === 1) {
            return response('id: 1\ndata: {"event":"step_start","step_number":1}\n\n');
        }
        return response('id: 9\ndata: {"event":"complete"}\n\n');
    };
    const seen = [];
    await controller.streamWorkflow({
        url: '/api/agent/workflow/start-stream',
        body: { session_id: 'abc' },
        sessionId: 'abc',
        onEvent: e => seen.push(e.event),
        signal: { aborted: false },
        reconnect: true,
    });
    sandbox.fetch = originalFetch;
    assert.deepEqual(seen, ['step_start', 'complete']);
    assert.equal(calls.length, 2);
    assert.ok(calls[1].url.indexOf('last_event_id=1') > 0, '续传请求应带上最后收到的 id');
    assert.equal(calls[1].headers['Last-Event-ID'], '1');
});

function sseFrame(id, event, extra = {}) {
    return 'id: ' + id + '\ndata: ' + JSON.stringify({ event, session_id: 'one', ...extra }) + '\n\n';
}

test('读流抛错时保留最后已递交游标，续传只 GET，过滤重复帧和迟到增量', async () => {
    const calls = [], events = [];
    const first = sseFrame(1, 'step_start', { step_number: 2 }) +
        sseFrame(2, 'token_delta', { step_number: 2, delta: '已读' });
    const state = await controller.streamWorkflow({
        url: '/start', sessionId: 'one', body: { session_id: 'one' }, reconnectDelay: 0,
        request: async (url, init) => {
            calls.push({ url, ...init });
            if (calls.length === 1) {
                let read = false;
                return new Response(new ReadableStream({
                    pull(c) {
                        if (read) c.error(new Error('模拟断开'));
                        else c.enqueue(new TextEncoder().encode(first));
                        read = true;
                    }
                }));
            }
            return response(sseFrame(2, 'token_delta', { step_number: 2, delta: '重播' }) +
                sseFrame(3, 'step_complete', { step_number: 2, content: '终稿' }) +
                sseFrame(4, 'token_delta', { step_number: 2, delta: '迟到' }) +
                sseFrame(5, 'complete') + sseFrame(6, 'error'));
        },
        onEvent: e => events.push(e)
    });
    assert.deepEqual(calls.map(c => c.method), ['POST', 'GET']);
    assert.equal(calls[1].headers['Last-Event-ID'], '2');
    assert.match(calls[1].url, /last_event_id=2/);
    assert.equal(calls[1].body, undefined);
    assert.deepEqual(events.map(e => e.event), ['step_start', 'token_delta', 'step_complete', 'complete']);
    assert.equal(state.terminal, true);
    assert.equal(state.lastEventId, 5);
});

test('恢复只读已有任务，跨会话帧不推进游标，暂停立即结束读流', async () => {
    const calls = [], seen = [];
    const state = await controller.streamWorkflow({
        resumeOnly: true, sessionId: 'one', lastEventId: 6,
        request: async (url, init) => {
            calls.push({ url, ...init });
            return response(sseFrame(90, 'complete', { session_id: 'other' }) +
                sseFrame(7, 'token_delta', { step_number: 3, delta: '当前草稿', replace: true }) +
                sseFrame(8, 'paused'));
        },
        onEvent: event => seen.push(event)
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].headers['Last-Event-ID'], '6');
    assert.deepEqual(seen.map(e => e.event), ['token_delta', 'paused']);
    assert.equal(seen[0].replace, true);
    assert.equal(state.lastEventId, 8);
    assert.equal(state.terminal, true);
});

test('心跳超时取消旧 reader，再按最新游标恢复；不重复启动工作流', async () => {
    let closed = false;
    const calls = [];
    const state = await controller.streamWorkflow({
        url: '/start', sessionId: 'one', body: {}, heartbeatTimeout: 20, reconnectDelay: 0,
        request: async (url, init) => {
            calls.push({ url, ...init });
            if (calls.length > 1) return response(sseFrame(8, 'complete'));
            return new Response(new ReadableStream({
                start(c) { c.enqueue(new TextEncoder().encode(': ping\n\n' + sseFrame(7, 'warning'))); },
                cancel() { closed = true; }
            }));
        },
        onEvent() {}
    });
    assert.equal(closed, true);
    assert.equal(state.terminal, true);
    assert.equal(calls[1].headers['Last-Event-ID'], '7');
    assert.deepEqual(calls.map(c => c.method), ['POST', 'GET']);
});

test('网络失败只给一次启动请求机会，续传耗尽后交给状态查询', async () => {
    const methods = [];
    const state = await controller.streamWorkflow({
        url: '/start', sessionId: 'one', body: {}, reconnectDelay: 0,
        request: async (_, init) => { methods.push(init.method); throw new Error('offline'); },
        onEvent() {}
    });
    assert.equal(state.terminal, false);
    assert.deepEqual(methods, ['POST', 'GET', 'GET']);
});

test('启动参数错误和业务回调异常均不重发', async () => {
    let calls = 0;
    await assert.rejects(controller.streamWorkflow({
        url: '/start', sessionId: 'one', body: {},
        request: async () => { calls++; return Response.json({ detail: '参数无效' }, { status: 422 }); },
        onEvent() {}
    }), /参数无效/);
    await assert.rejects(controller.streamWorkflow({
        url: '/start', sessionId: 'one', body: {},
        request: async () => { calls++; return response(sseFrame(1, 'complete')); },
        onEvent() { throw new Error('界面回调失败'); }
    }), /界面回调失败/);
    assert.equal(calls, 2);
});

test('接收同一步多个用量更新，重放旧 seq 无效，已完成步骤不能回到生成中', async () => {
    const events = [];
    const raw = [
        { event: 'token_update', tokens_used: 2, seq: 1 },
        { event: 'token_update', tokens_used: 7, seq: 2 },
        { event: 'token_update', tokens_used: 5, seq: 1 },
        { event: 'step_complete', step_number: 1, seq: 3 },
        { event: 'step_start', step_number: 1, seq: 4 },
        { event: 'error', status: 'cancelled', seq: 5 }
    ].map(d => 'data: ' + JSON.stringify(d) + '\r\n\r\n').join('');
    const result = await readWorkflowEvents(response(raw), event => events.push(event));
    assert.deepEqual(events.map(event => event.event), ['token_update', 'token_update', 'step_complete', 'error']);
    assert.equal(events[1].tokens_used, 7);
    assert.equal(result.lastEventId, 5);
});

test('合并器支持重连替换草稿，再追加增量，按步清空且能恢复为空', () => {
    const flushes = [];
    const renderer = controller.createDeltaRenderer((step, text, replace) => flushes.push([step, text, replace]), 1000);
    renderer.push(3, '之前的内容');
    renderer.push(3, '完整快照', true);
    renderer.push(3, '追加');
    renderer.push(4, '不属于 3');
    renderer.reset(4);
    renderer.flushNow();
    renderer.push(3, '', true);
    renderer.flushNow();
    assert.deepEqual(flushes, [[3, '完整快照追加', true], [3, '', true]]);
});

test('选择与执行步骤隔离，上翻后按步恢复原位置，重新跟随仅滚动容器', () => {
    const view = controller.createStepView();
    const el = { scrollTop: 410, scrollHeight: 1000, clientHeight: 400 };
    assert.equal(view.advance(2), 2);
    view.remember(2, el);
    view.select(1);
    assert.equal(view.advance(3), 1);
    assert.equal(view.active, 3);
    assert.equal(view.pinned, true);
    view.remember(1, { scrollTop: 0, scrollHeight: 900, clientHeight: 360 });
    el.scrollTop = 0;
    el.scrollHeight = 1500;
    view.restore(2, el, true);
    assert.equal(el.scrollTop, 410);
    view.select(4);
    assert.equal(view.advance(4), 4);
    assert.equal(view.advance(5), 4);
    assert.equal(view.follow(), 5);
    assert.equal(view.advance(6), 6);
    view.restore(6, el, true);
    assert.equal(el.scrollTop, 1500);
    view.reset();
    assert.equal(view.active, 0);
    assert.equal(view.selected, 0);
    view.restore(2, el, false);
    assert.equal(el.scrollTop, 0);
});

test('状态查询遇到 pausing 继续，人工暂停后停止，可单次恢复游标', async () => {
    const calls = [], seen = [];
    const statuses = ['pausing', 'paused', 'running'];
    async function request(url) {
        const status = statuses[calls.length];
        calls.push(url);
        return Response.json({ success: true, data: { status, session_id: 'one',
            completed_steps: [1], event_cursor: 8, step_summaries: [] } });
    }
    const signal = new AbortController().signal;
    await controller.watchWorkflowStatus('one', request, v => seen.push(v.status), () => {}, signal, { interval: 1 });
    const once = await controller.watchWorkflowStatus('one', request, v => seen.push(v.status), () => {}, signal, { once: true });
    assert.deepEqual(seen, ['pausing', 'paused', 'running']);
    assert.equal(once.event_cursor, 8);
    assert.ok(calls[0].endsWith('after_step=0'));
    assert.ok(calls[1].endsWith('after_step=1'));
    assert.ok(calls[2].endsWith('after_step=0'));
});

test('主动恢复跟随覆盖同一步重绘前的旧位置，下一次上翻仍能恢复', () => {
    const view = controller.createStepView();
    const body = { scrollTop: 115, clientHeight: 400, scrollHeight: 1300 };
    view.advance(7);
    view.select(7);
    view.remember(7, body);
    assert.equal(view.follow(), 7);
    view.remember(7, body);
    view.restore(7, body, true);
    assert.equal(body.scrollTop, 1300);
    body.scrollTop = 247;
    view.remember(7, body);
    view.select(8);
    view.restore(8, body, false);
    assert.equal(body.scrollTop, 0);
    view.select(7);
    view.restore(7, body, true);
    assert.equal(body.scrollTop, 247);
});
