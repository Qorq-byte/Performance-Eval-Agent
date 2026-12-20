/* Performance Eval Agent · 工作流前端控制器
 * client 与 workflow 两个页面共用这一份 SSE 消费与状态观测代码。
 *
 * 能力：
 *  - 解析带 `id: {seq}` 的 SSE 帧，支持 `Last-Event-ID` 续传；
 *  - 注释帧（`: ping {ts}`）作为心跳，用于判断链路存活；
 *  - token_delta 按 50ms 合并后交给渲染回调，避免逐字触发布局；
 *  - 未知事件类型静默忽略，保证老页面不被新事件打断；
 *  - 状态观测优先 SSE，断线后以 5s 轮询兜底。
 */
(function (global) {
    'use strict';

    var CFG = global.APP_CONFIG || {};
    var SSE_CFG = CFG.sse || {};
    var RENDER_INTERVAL = SSE_CFG.renderInterval || 50;
    var HEARTBEAT_TIMEOUT = SSE_CFG.heartbeatTimeout || 45000;

    var TERMINAL = ['complete', 'error', 'waiting_approval', 'paused'];

    var workflowStatusLabels = (CFG.workflowStatus && CFG.workflowStatus.labels) || {
        running: '执行中', retrying: '重试中', awaiting_approval: '等待人工确认',
        pausing: '本步骤结束后暂停', paused: '已暂停', cancelled: '已停止', completed: '已完成', failed: '失败'
    };
    var workflowSessionKey = 'aiGradeWorkflowSession';

    function newWorkflowSession() {
        var bytes = new Uint8Array(16);
        if (global.crypto && global.crypto.getRandomValues) global.crypto.getRandomValues(bytes);
        else for (var i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
        return Array.from(bytes, function (n) { return n.toString(16).padStart(2, '0'); }).join('');
    }

    function shouldAutoFollow(el, threshold) {
        if (global.WorkflowSteps) return global.WorkflowSteps.shouldAutoFollow(el, threshold);
        return !el || el.scrollHeight - el.scrollTop - el.clientHeight <= (threshold ?? 24);
    }

    /* 执行步骤由后端驱动。用户选中的步骤保持不变，除非用户明确恢复跟随。 */
    function createStepView() {
        const positions = new Map();
        let selected = 0;
        let active = 0;
        let pinned = false;
        let followOnce = 0;
        return {
            get selected() { return selected; },
            get active() { return active; },
            get pinned() { return pinned; },
            advance(step) {
                active = Number(step) || 0;
                if (!pinned && active) selected = active;
                if (followOnce !== selected) followOnce = 0;
                return selected;
            },
            select(step) {
                selected = Number(step) || 0;
                followOnce = 0;
                pinned = !!selected;
                return selected;
            },
            follow() {
                pinned = false;
                if (active) selected = active;
                followOnce = selected;
                return selected;
            },
            remember(step, el) {
                if (step && el) positions.set(Number(step), { top: el.scrollTop, follow: shouldAutoFollow(el) });
            },
            restore(step, el, live) {
                if (!el) return;
                const key = Number(step);
                // 工作台重绘前还会记一次旧滚动位置。只在用户点击跟随后的第一次绘制跳到底部。
                if (followOnce && key === followOnce) {
                    followOnce = 0;
                    positions.delete(key);
                    el.scrollTop = el.scrollHeight;
                    return;
                }
                const position = positions.get(key);
                const follow = position ? position.follow : live;
                el.scrollTop = follow ? el.scrollHeight : position?.top || 0;
            },
            reset() {
                positions.clear();
                selected = active = followOnce = 0;
                pinned = false;
            }
        };
    }

    /* 新快照覆盖同一步尚未绘制的片段。其它步骤的缓冲区互不影响。 */
    function createDeltaRenderer(onFlush, interval) {
        const buffers = new Map();
        let timer;
        function flush() {
            clearTimeout(timer);
            timer = undefined;
            const pending = [...buffers];
            buffers.clear();
            for (const [step, batch] of pending) onFlush(step, batch.parts.join(''), batch.replace);
        }
        return {
            push(step, delta, replace = false) {
                if (!delta && !replace) return;
                step = Number(step);
                if (replace || !buffers.has(step)) buffers.set(step, { parts: [], replace });
                buffers.get(step).parts.push(delta || '');
                if (timer == null) timer = setTimeout(flush, interval || RENDER_INTERVAL);
            },
            flushNow: flush,
            reset(step) {
                if (step === undefined) buffers.clear();
                else buffers.delete(Number(step));
                if (!buffers.size) {
                    clearTimeout(timer);
                    timer = undefined;
                }
            }
        };
    }

    async function responseError(response) {
        const payload = await response.json().catch(() => null);
        const message = payload?.detail || payload?.message || 'HTTP ' + response.status;
        const error = new Error(typeof message === 'string' ? message : JSON.stringify(message));
        error.status = response.status;
        return error;
    }

    function cursor(value) {
        const id = Number(value);
        return Number.isSafeInteger(id) && id > 0 ? id : 0;
    }

    function newStreamState(options) {
        return { terminal: false, lastEventId: cursor(options.lastEventId), heartbeatAt: Date.now() };
    }

    /* 消费一条连接。每个有效帧马上更新游标，即便下一次 read 抛错也能继续。 */
    async function readWorkflowEvents(response, onEvent, options = {}) {
        if (!response.ok) throw await responseError(response);
        const state = options.state || newStreamState(options);
        const seen = options.seen || new Set();
        const completed = options.completed || new Map();
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        const signal = options.signal;
        const timeout = options.heartbeatTimeout ?? HEARTBEAT_TIMEOUT;
        let watchdog;
        let timedOut = false;
        let frameId = 0;
        let data = [];
        let partialLine = '';

        function cancel() {
            // cancel 会解除阻塞中的 read，且不能让已失效的 reader 影响下一轮连接。
            reader.cancel?.()?.catch?.(() => {});
        }
        function checkHeartbeat() {
            const left = timeout - (Date.now() - state.heartbeatAt);
            if (left > 0) watchdog = setTimeout(checkHeartbeat, left);
            else {
                timedOut = true;
                cancel();
            }
        }
        function line(value) {
            if (value.startsWith('id:')) frameId = cursor(value.slice(3).trim());
            if (value.startsWith('data:')) data.push(value.slice(5).replace(/^ /, ''));
            if (value !== '') return;
            const id = frameId;
            frameId = 0;
            if (!data.length) return;
            const payload = data.join('\n');
            data = [];
            let event;
            try { event = JSON.parse(payload); } catch (error) { return; }
            if (!event?.event || (options.sessionId && event.session_id && event.session_id !== options.sessionId)) return;
            const seq = id || cursor(event.seq);
            if (seq && seq <= state.lastEventId) return;
            if (seq) state.lastEventId = seq;
            const type = event.event;
            const step = Number(event.step_number);
            const version = Number(event.version) || 1;
            if (type === 'token_delta' && completed.has(step)) return;
            if (type === 'step_start' || type === 'step_complete') {
                if ((completed.get(step) || 0) >= version) return;
                const key = [type, step, version].join(':');
                if (seen.has(key)) return;
                seen.add(key);
                if (type === 'step_complete') completed.set(step, version);
                else completed.delete(step);
            }
            if (TERMINAL.includes(type)) state.terminal = true;
            onEvent(event);
        }

        state.heartbeatAt = Date.now();
        if (timeout > 0) watchdog = setTimeout(checkHeartbeat, timeout);
        signal?.addEventListener?.('abort', cancel, { once: true });
        try {
            while (!state.terminal && !signal?.aborted) {
                const chunk = await reader.read();
                if (timedOut) throw new Error('工作流连接心跳超时');
                if (signal?.aborted) break;
                state.heartbeatAt = Date.now();
                const text = decoder.decode(chunk.value, { stream: !chunk.done });
                const rows = text.split('\n');
                rows[0] = partialLine + rows[0];
                partialLine = chunk.done ? '' : rows.pop();
                for (const row of rows) {
                    if (state.terminal || signal?.aborted) break;
                    line(row.endsWith('\r') ? row.slice(0, -1) : row);
                }
                if (chunk.done) {
                    if (!state.terminal && !signal?.aborted) line('');
                    break;
                }
            }
        } finally {
            clearTimeout(watchdog);
            signal?.removeEventListener?.('abort', cancel);
            cancel();
            reader.releaseLock?.();
        }
        return state;
    }

    function delay(ms, signal) {
        if (!ms || signal?.aborted) return Promise.resolve();
        return new Promise(resolve => {
            const timer = setTimeout(end, ms);
            signal?.addEventListener?.('abort', end, { once: true });
            function end() {
                clearTimeout(timer);
                signal?.removeEventListener?.('abort', end);
                resolve();
            }
        });
    }

    /* 一个逻辑任务最多发起一次 POST。刷新、读流断开或 EOF 只连接 GET 续传地址。 */
    async function streamWorkflow(options) {
        const { signal, onEvent } = options;
        const request = options.request || fetch;
        const sessionId = options.sessionId || options.body?.session_id;
        if (options.resumeOnly && !sessionId) throw new Error('缺少待恢复的工作流编号');
        const state = newStreamState(options);
        const readOptions = {
            sessionId, state, signal, seen: new Set(), completed: new Map(),
            heartbeatTimeout: options.heartbeatTimeout
        };
        const attempts = options.reconnect === false || !sessionId ? 0 : options.maxReconnects ?? 2;
        for (let attempt = 0; attempt <= attempts && !signal?.aborted; attempt++) {
            if (attempt) await delay((options.reconnectDelay ?? 800) * attempt, signal);
            if (signal?.aborted) break;
            const start = !attempt && !options.resumeOnly;
            const url = start ? options.url : '/api/agent/workflow/' + encodeURIComponent(sessionId)
                + '/stream?last_event_id=' + state.lastEventId;
            const headers = { Accept: 'text/event-stream', ...options.headers };
            const init = { headers, signal, method: start ? 'POST' : 'GET', dedupe: false, retries: 0 };
            if (start) {
                headers['Content-Type'] = 'application/json';
                init.body = JSON.stringify(options.body);
            } else if (state.lastEventId) headers['Last-Event-ID'] = String(state.lastEventId);
            let callbackFailure = false;
            try {
                const response = await request(url, init);
                if (!response.ok) throw await responseError(response);
                await readWorkflowEvents(response, event => {
                    try { onEvent(event); }
                    catch (error) { callbackFailure = true; throw error; }
                }, readOptions);
                if (state.terminal || signal?.aborted) {
                    delete state.error;
                    return state;
                }
                state.error = new Error('工作流连接已断开');
            } catch (error) {
                if (signal?.aborted) break;
                if (callbackFailure || (error.status && (start || [401, 403].includes(error.status)))) throw error;
                state.error = error;
                if ([400, 404, 409, 422].includes(error.status)) break;
            }
            options.onDisconnect?.(state.error, state);
        }
        return state;
    }

    /* 状态查询只在任务实际推进时继续。等待审核、暂停和失败都留给用户决定。 */
    async function watchWorkflowStatus(sessionId, request, onStatus, onDisconnect, signal, options = {}) {
        const interval = options.interval ?? CFG.poll?.statusFallback ?? 5000;
        const base = '/api/agent/workflow/' + encodeURIComponent(sessionId) + '/status?after_step=';
        let afterStep = 0;
        while (!signal?.aborted) {
            let data;
            try {
                const response = await request(base + afterStep, { signal, dedupe: false, retries: 0 });
                if (signal?.aborted) return;
                if (!response.ok) throw await responseError(response);
                const payload = await response.json();
                if (signal?.aborted) return;
                if (payload.success === false || !payload.data?.status) throw new Error(payload.message || '工作流状态不可用');
                data = payload.data;
                if (data.session_id && data.session_id !== sessionId) throw new Error('工作流状态与当前项目不符');
            } catch (error) {
                if (signal?.aborted) return;
                if ([401, 403, 404].includes(error.status)) {
                    data = { status: 'not_found', recovery_message: error.message };
                } else {
                    onDisconnect?.(error);
                    if (options.once) return;
                    await delay(interval, signal);
                    continue;
                }
            }
            onStatus(data);
            const active = CFG.workflowStatus?.active || ['running', 'retrying', 'pausing', 'created'];
            if (options.once || !active.includes(data.status)) return data;
            afterStep = Math.max(0, ...(data.completed_steps || []));
            await delay(interval, signal);
        }
    }

    global.WorkflowController = {
        readWorkflowEvents: readWorkflowEvents,
        streamWorkflow: streamWorkflow,
        watchWorkflowStatus: watchWorkflowStatus,
        createDeltaRenderer: createDeltaRenderer,
        createStepView: createStepView,
        shouldAutoFollow: shouldAutoFollow,
        newWorkflowSession: newWorkflowSession,
        workflowStatusLabels: workflowStatusLabels,
        workflowSessionKey: workflowSessionKey,
        HEARTBEAT_TIMEOUT: HEARTBEAT_TIMEOUT
    };

    /* 兼容旧页面直接引用的全局函数 */
    global.readWorkflowEvents = function (response, onEvent, options) {
        return readWorkflowEvents(response, onEvent, options).then(function (state) {
            if (!state.terminal) throw new Error('工作流连接已断开，请在「我的报告」查看执行状态');
            return state;
        });
    };
    global.watchWorkflowStatus = watchWorkflowStatus;
    global.newWorkflowSession = newWorkflowSession;
    global.workflowStatusLabels = workflowStatusLabels;
    global.workflowSessionKey = workflowSessionKey;
})(window);
