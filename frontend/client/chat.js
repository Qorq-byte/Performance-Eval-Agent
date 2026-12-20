/* AI 助手。打开会话、提交一轮和异步刷新分别检查所属视图，避免迟到的响应改写当前页面。 */
(function (global) {
    'use strict';

    const base = '/api/client/ai';
    const byId = id => document.getElementById(id);
    const input = () => byId('promptTextarea');
    const log = () => byId('chatMessages');
    const enabledVoice = () => global.SpeechRecognition || global.webkitSpeechRecognition;
    const noRetry = { retries: 0, dedupe: false };
    const guides = {
        evidence: '请核对结论与依据，逐项列出可核实的原文、出处和仍缺少的信息。',
        risk: '请按影响程度归纳主要风险，说明依据和需要进一步核实的情况。',
        action: '请围绕以下问题整理改进措施，分别列出责任方、实施步骤和可以复核的结果。'
    };

    let mounted = false, bound = false, enabled = true, ready = false;
    let owner = '', cid = null, view = 0, listVersion = 0, statusVersion = 0;
    let selected = 'none', projectLabel = '', files = [], projects = [], rows = [];
    let pendingNavigation, mountTask, pageController, detailController;
    let sending, uploading, voice, retry, renaming, search = [];
    let match = 0, follow = true, restored = false, sourceChosen = false;
    const drafts = new Map();

    function node(tag, className, text) {
        const el = document.createElement(tag);
        if (className) el.className = className;
        if (text != null) el.textContent = String(text);
        return el;
    }

    function button(text, onClick, className = 'ca-btn') {
        const el = node('button', className, text);
        el.type = 'button';
        el.addEventListener('click', onClick);
        return el;
    }

    function account() {
        const user = global.getUser?.();
        return String(user?.id ?? user?.user_id ?? user?.username ?? '');
    }

    function rememberId(value) {
        const store = global.WBStoreSession;
        if (!owner || !store) return null;
        const key = 'chat:active:' + owner;
        // 仅保留编号直到注销或标签页关闭。共享存储在刷新时会丢弃没有过期时间的裸值。
        if (value === null) store.invalidate(key);
        else if (value !== undefined) store.set(key, value, Number.MAX_SAFE_INTEGER - Date.now());
        const id = store.get(key);
        return Number.isSafeInteger(id) && id > 0 ? id : null;
    }

    function notice(text = '', kind = 'info', action, caption = '重试') {
        const box = byId('chatFeedback');
        box.dataset.kind = kind;
        box.hidden = !text;
        box.textContent = text;
        if (action) box.append(button(caption, action));
    }

    function showError(error) {
        if (error?.name === 'AbortError' || error?.code === 'abort') return;
        if (global.showApiError) global.showApiError(error);
        else global.showToast(error?.message || '操作失败', 'error');
    }

    function toggleControls() {
        const busy = !!sending || !!uploading || !!voice;
        const locked = !enabled || !ready;
        input().disabled = locked || !!sending;
        input().readOnly = !!voice;
        for (const id of ['chatProject', 'aiModelSelect', 'chatAttach', 'toggleThink', 'chatCanvasInsert']) {
            byId(id).disabled = locked || busy;
        }
        const model = byId('aiModelSelect');
        if (model.options && !Array.from(model.options).some(option => option.value)) model.disabled = true;
        byId('chatAttach').disabled ||= files.length >= 5;
        byId('chatVoice').disabled = locked || !!sending || !!uploading || !enabledVoice();
        byId('chatVoice').setAttribute('aria-pressed', String(!!voice));
        byId('chatVoice').textContent = voice ? '结束录音' : '语音';
        const send = byId('sendButton');
        send.dataset.stop = String(!!sending);
        send.textContent = sending ? '停止生成' : retry && retry.message === input().value.trim() ? '重试' : '发送';
        send.disabled = !sending && (locked || busy || !input().value.trim());
        byId('chatDisabled').hidden = enabled;
        byId('promptBox').setAttribute('aria-busy', String(!!sending || !!uploading));
        for (const el of byId('chatAttachments').children) el.disabled = locked || busy;
    }

    function handleInputChange() {
        if (retry && retry.message !== input().value.trim()) {
            retry = null;
            notice();
        }
        toggleControls();
    }

    function handleKeyDown(event) {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
            event.preventDefault();
            if (!sending) sendChatMessage();
        }
    }

    async function checkAiChatStatus() {
        if (!byId('chatDisabled')) return;
        const n = ++statusVersion;
        try {
            const response = await global.api('GET', base + '/chat-status', null, noRetry);
            if (n !== statusVersion || typeof response?.data?.enabled !== 'boolean') return;
            enabled = response.data.enabled;
            if (!enabled) {
                stopGenerating();
                endVoice(true);
                uploading?.abort();
            }
            toggleControls();
        } catch (error) {
            if (mounted && n === statusVersion && !sending) {
                notice('暂时无法检查聊天状态，请稍后重试。', 'error', checkAiChatStatus);
            }
        }
    }

    function sourceLabel(source) {
        const labels = [];
        if (source?.workflow_session_id) labels.push(source.project_name || source.workflow_session_id);
        if (source?.file_names?.length) labels.push(...source.file_names);
        return labels.join(' · ') || (source?.context_mode === 'auto' ? '最近完成的项目' : '未关联项目或附件');
    }

    function currentSource() {
        const project = selected.startsWith('project:') ? selected.slice(8) : null;
        return {
            context_mode: project ? 'project' : selected === 'auto' ? 'auto' : files.length ? 'files' : 'none',
            workflow_session_id: project,
            project_name: projectLabel,
            file_paths: files.map(file => file.path),
            file_names: files.map(file => file.name)
        };
    }

    function applySource(source) {
        selected = source.workflow_session_id ? 'project:' + source.workflow_session_id :
            source.context_mode === 'auto' ? 'auto' : 'none';
        projectLabel = source.project_name || '';
        files = (source.file_paths || []).map((path, i) => ({ path, name: source.file_names?.[i] || path }));
        drawSource();
    }

    function drawSource() {
        const select = byId('chatProject');
        function option(value, label) {
            const item = node('option', '', label);
            item.value = value;
            select.append(item);
        }
        select.replaceChildren();
        option('none', '不关联项目');
        option('auto', '最近完成的项目');
        let found = false;
        for (const project of projects) {
            const value = 'project:' + project.session_id;
            const name = project.project_name || '未命名项目';
            const current = project.session_id === global.wfSessionId ? '当前 · ' : '';
            option(value, current + name + ' · ' + project.session_id.slice(-8));
            if (value === selected) {
                projectLabel = name;
                found = true;
            }
        }
        if (selected.startsWith('project:') && !found) option(selected, projectLabel || '当前项目 · ' + selected.slice(8));
        select.value = selected;
        const attachments = byId('chatAttachments');
        attachments.replaceChildren();
        attachments.hidden = !files.length;
        files.forEach((file, i) => {
            const remove = button('', () => {
                if (uploading || voice || sending || !ready || !enabled) return;
                files.splice(i, 1);
                retry = null;
                drawSource();
                toggleControls();
                notice();
            });
            remove.append(node('span', '', file.name), node('span', '', '×'));
            remove.title = '移除 ' + file.name;
            remove.setAttribute('aria-label', remove.title);
            attachments.append(remove);
        });
        const summary = byId('chatSourceSummary');
        const source = currentSource();
        summary.textContent = sourceLabel(source) +
            (selected === 'auto' ? ' · 发送成功后固定项目' : files.length ? ' · 仅引用相关摘录' : '');
        summary.title = summary.textContent;
    }

    function changeProject() {
        if (selected === this.value) return;
        sourceChosen = true;
        selected = this.value;
        retry = null;
        const removed = files.length > 0;
        files = [];
        projectLabel = '';
        drawSource();
        toggleControls();
        notice((removed ? '已从提问中移除之前的附件。' : '') + '只引用相同项目及附件组合下的历史消息。');
    }

    async function loadProjects(signal) {
        try {
            const response = await global.api('GET', '/api/client/reports?include_review=false', null, { ...noRetry, signal });
            if (signal.aborted || owner !== account()) return;
            const list = response.data?.items ?? response.data;
            projects = Array.isArray(list) ? list.filter(p => typeof p.session_id === 'string') : [];
            if (!sourceChosen && !cid && projects.some(p => p.session_id === global.wfSessionId)) {
                selected = 'project:' + global.wfSessionId;
            }
            drawSource();
            toggleControls();
        } catch (error) {
            if (!signal.aborted) showError(error);
        }
    }

    async function handleFileUpload(event) {
        const chosen = Array.from(event.target.files || []);
        event.target.value = '';
        if (!chosen.length || !ready || sending || uploading || !enabled || owner !== account()) return;
        if (files.length + chosen.length > 5) return notice('最多关联 5 份附件，请先移除不需要的资料。', 'error');
        if (chosen.some(file => file.size > 50 * 1024 * 1024)) {
            return notice('单份附件不能超过 50 MB，请拆分后再上传。', 'error');
        }
        const job = uploading = new AbortController();
        sourceChosen = true;
        toggleControls();
        const failures = [];
        try {
            for (const file of chosen) {
                const form = new FormData();
                form.append('file', file);
                notice('正在上传 ' + file.name + '…');
                try {
                    const result = await global.WBApi.upload('/api/agent/upload', form, { ...noRetry, signal: job.signal });
                    if (job !== uploading || job.signal.aborted || owner !== account()) return;
                    const path = result?.data?.saved_name || result?.data?.file_path;
                    if (!path) throw Error('没有收到上传凭据');
                    files.push({ name: result.data.original_name || file.name, path });
                    retry = null;
                    drawSource();
                    toggleControls();
                } catch (error) {
                    if (job !== uploading || job.signal.aborted) return;
                    failures.push(file.name + '（' + (error.message || '上传失败') + '）');
                }
            }
            if (failures.length) notice('以下资料未关联。' + failures.join('、'), 'error');
            else notice('附件已关联。发送时将解析并检索相关摘录。');
        } finally {
            if (job === uploading) {
                uploading = null;
                toggleControls();
            }
        }
    }

    function scrollLatest() {
        follow = true;
        log().scrollTop = log().scrollHeight;
        byId('chatLatest').hidden = true;
    }

    function scrollIfFollowing() {
        if (follow) scrollLatest();
        else byId('chatLatest').hidden = false;
    }

    function renderEmpty() {
        const empty = node('div', 'ca-empty');
        empty.append(node('h2', '', '想了解项目的哪一部分？'),
            node('p', '', '选择项目或添加附件，核对报告依据、分析风险，或直接输入你的问题。'));
        const actions = node('div', 'ca-actions');
        for (const [key, title] of [['evidence', '核对报告依据'], ['risk', '归纳主要风险'], ['action', '整理改进措施']]) {
            actions.append(button(title, () => insertDraft(guides[key])));
        }
        empty.append(actions);
        log().replaceChildren(empty);
    }

    function appendChatReferences(container, refs) {
        if (!Array.isArray(refs) || !refs.length) return;
        const details = node('details', 'ca-references');
        details.append(node('summary', '', '查看参考资料与位置（' + refs.length + '）'));
        for (const ref of refs) {
            const p = node('p');
            const title = [ref.id, ref.label, ref.locator].filter(Boolean).join(' · ');
            p.append(node('strong', '', title), node('span', '', ref.detail || ''));
            details.append(p);
        }
        container.append(details);
    }

    function bubble(role, content, meta = {}) {
        const row = node('article', 'ca-message');
        row.dataset.role = role;
        const title = node('p', 'ca-meta', role === 'user' ? '我' : 'AI 助手');
        const text = node('div', 'ca-text', content);
        if (role === 'user' && meta.context_mode) title.textContent += ' · ' + sourceLabel(meta);
        row.append(title, text);
        return { row, title, text };
    }

    function completeBubble(item, result) {
        const content = String(result.content ?? result.reply ?? '');
        if (typeof global.renderReportMarkdown === 'function') {
            // 只在完成后渲染一次。共享渲染器转义所有原始 HTML、链接和图片。
            item.text.classList.add('ca-markdown');
            item.text.innerHTML = global.renderReportMarkdown(content);
        } else {
            item.text.textContent = content;
        }
        const usage = result.usage;
        const amount = usage?.total_tokens ? usage.total_tokens.toLocaleString() + ' Token' :
            result.model ? '未返回用量' : '';
        item.title.textContent = ['AI 助手', result.model, amount].filter(Boolean).join(' · ');
        if (usage) item.title.title = '输入 ' + usage.prompt_tokens + '，输出 ' + usage.completion_tokens;
        appendChatReferences(item.row, result.references);
        const actions = node('div', 'ca-actions');
        actions.append(button('复制回答', async () => {
            try {
                await navigator.clipboard.writeText(content);
                global.showToast('回答已复制');
            } catch { global.showToast('复制失败，请选中正文后手动复制。', 'error'); }
        }), button('添加到画布', () => {
            const editor = byId('chatCanvasText');
            editor.value += (editor.value ? '\n\n' : '') + content;
            if (byId('chatCanvas').hidden) toggleMode('canvas');
            editor.focus();
            editor.scrollTop = editor.scrollHeight;
        }));
        item.row.append(actions);
    }

    function renderChatMessages(messages) {
        if (!messages?.length) {
            renderEmpty();
        } else {
            const fragment = document.createDocumentFragment();
            for (const m of messages) {
                const item = bubble(m.role, m.content, m);
                if (m.role === 'assistant') completeBubble(item, m);
                fragment.append(item.row);
            }
            log().replaceChildren(fragment);
        }
        scrollLatest();
    }

    function requestId() {
        if (global.crypto?.randomUUID) return global.crypto.randomUUID();
        const data = new Uint8Array(16);
        if (global.crypto?.getRandomValues) global.crypto.getRandomValues(data);
        else for (let i = 0; i < data.length; i++) data[i] = Math.floor(Math.random() * 256);
        return Array.from(data, n => n.toString(16).padStart(2, '0')).join('');
    }

    function readableError(payload, fallback) {
        const detail = payload?.detail || payload?.message;
        if (Array.isArray(detail)) return detail.map(e => e.msg || '请检查输入').join('，');
        return typeof detail === 'string' && detail.trim() ? detail : fallback;
    }

    async function streamChatReply(body, onDelta, signal) {
        const response = await global.WBApi.raw('POST', base + '/chat/stream', body,
            { ...noRetry, noTimeout: true, signal });
        if (!response.ok) {
            const payload = await response.json().catch(() => null);
            throw Error(readableError(payload, '请求失败（HTTP ' + response.status + '）'));
        }
        if (!response.body?.getReader) throw Error('未收到流式响应，请检查网络后重试。');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buf = '', stopped = false, timedOut = false, timer;
        function cancel() {
            if (stopped) return;
            stopped = true;
            reader.cancel?.()?.catch?.(() => {});
        }
        signal.addEventListener('abort', cancel, { once: true });
        try {
            while (!signal.aborted) {
                timer = setTimeout(() => { timedOut = true; cancel(); }, 135000);
                const part = await reader.read();
                clearTimeout(timer);
                if (timedOut) throw Error('等待回复超时，当前回答未确认保存。');
                if (signal.aborted) break;
                buf += part.done ? decoder.decode() : decoder.decode(part.value, { stream: true });
                const blocks = buf.split(/\r?\n\r?\n/);
                buf = part.done ? '' : blocks.pop();
                for (const block of blocks) {
                    const lines = block.split(/\r?\n/);
                    const event = lines.find(s => s.startsWith('event:'))?.slice(6).trim();
                    if (!['delta', 'done', 'error'].includes(event)) continue;
                    const raw = lines.filter(s => s.startsWith('data:')).map(s => s.slice(5).trimStart()).join('\n');
                    let payload;
                    try { payload = JSON.parse(raw); }
                    catch { throw Error('收到格式异常的回复，请重试。'); }
                    if (event === 'error') throw Error(readableError(payload, '生成失败，请稍后重试。'));
                    if (event === 'delta' && typeof payload?.text === 'string') onDelta(payload.text);
                    if (event === 'done') {
                        if (!payload?.conversation_id || !payload.reply?.trim() ||
                            (body.conversation_id && body.conversation_id !== payload.conversation_id) ||
                            (payload.request_id && body.request_id !== payload.request_id)) {
                            throw Error('回复与当前请求不一致，请重新打开会话核对。');
                        }
                        return payload;
                    }
                }
                if (part.done) break;
            }
            throw Error(signal.aborted ? '已停止生成。' : '连接中断，尚未收到保存确认。');
        } finally {
            clearTimeout(timer);
            signal.removeEventListener('abort', cancel);
            cancel();
            reader.releaseLock?.();
        }
    }

    function endTurn(job) {
        clearTimeout(job.timer);
        sending = null;
        log().setAttribute('aria-busy', 'false');
        toggleControls();
    }

    function restoreQuestion(job, reason, kind) {
        job.user.row.remove();
        job.answer.row.remove();
        if (!log().children.length) renderEmpty();
        input().value = job.body.message;
        retry = job.body;
        endTurn(job);
        notice(reason + ' 提问已保留，可重试或修改后发送。', kind);
    }

    function stopGenerating() {
        const job = sending;
        if (!job) return;
        job.controller.abort();
        restoreQuestion(job, '已停止生成。', 'info');
    }

    function handleSendOrRecord() {
        if (sending) return stopGenerating();
        if (voice) return stopRecording();
        if (input().value.trim()) return sendChatMessage();
        return startRecording();
    }

    async function sendChatMessage() {
        const message = input().value.trim();
        if (!mounted || !ready || !enabled || sending || uploading || voice || !message) return;
        if (owner !== account()) return notice('登录账号已变化，请刷新页面。', 'error');
        sourceChosen = true;
        const generation = view;
        const source = currentSource();
        const body = { message, context_mode: source.context_mode, file_paths: source.file_paths };
        if (cid) body.conversation_id = cid;
        if (source.workflow_session_id) body.workflow_session_id = source.workflow_session_id;
        const model = byId('aiModelSelect').value;
        if (model) body.model = model;
        const same = retry && JSON.stringify({ ...retry, request_id: undefined }) === JSON.stringify(body);
        body.request_id = same ? retry.request_id : requestId();
        const job = sending = {
            body, user: bubble('user', message, source), answer: bubble('assistant', '正在准备回复…'),
            controller: new AbortController(), pending: [], timer: null, started: false
        };
        retry = null;
        byId('chatGuide').hidden = true;
        byId('toggleThink').setAttribute('aria-expanded', 'false');
        input().value = '';
        notice();
        toggleControls();
        if (log().firstElementChild?.classList.contains('ca-empty')) log().replaceChildren();
        log().append(job.user.row, job.answer.row);
        log().setAttribute('aria-busy', 'true');
        scrollLatest();
        function flush() {
            job.timer = null;
            if (sending !== job || owner !== account()) return;
            if (!job.started) {
                job.answer.text.textContent = '';
                job.started = true;
            }
            job.answer.text.append(document.createTextNode(job.pending.join('')));
            job.pending = [];
            scrollIfFollowing();
        }
        try {
            const result = await streamChatReply(body, piece => {
                if (sending !== job) return;
                job.pending.push(piece);
                if (job.timer === null) job.timer = setTimeout(flush, 45);
            }, job.controller.signal);
            if (sending !== job || owner !== account()) return;
            endTurn(job);
            completeBubble(job.answer, result);
            if (result.context_mode) {
                applySource(result);
                job.user.title.textContent = '我 · ' + sourceLabel(result);
            }
            drafts.delete(cid);
            cid = result.conversation_id;
            rememberId(cid);
            setTitle(result.conversation_title || byId('chatTitle').textContent);
            global.WBUI?.announce?.('AI 助手已回复。');
            scrollIfFollowing();
            loadConversations();
            global.refreshTokenDisplay?.();
        } catch (error) {
            if (sending !== job || owner !== account()) return;
            restoreQuestion(job, error.message || '暂时无法生成回复。', 'error');
        } finally {
            if (sending === job) endTurn(job);
            if (mounted && view === generation && !sending && follow && !input().disabled) {
                input().focus({ preventScroll: true });
            }
        }
    }

    function setTitle(text) {
        byId('chatTitle').textContent = text;
        byId('chatTitle').title = text;
    }

    function saveDraft() {
        if (!ready) return;
        const canvas = byId('chatCanvasText').value;
        const message = input().value;
        if (message || canvas || files.length || retry || !cid) {
            drafts.set(cid, { canvas, message, source: currentSource(), retry });
        } else {
            drafts.delete(cid);
        }
    }

    function leaveView() {
        view++;
        detailController?.abort();
        uploading?.abort();
        uploading = null;
        stopGenerating();
        endVoice(true);
        saveDraft();
        ready = false;
        for (const mode of ['search', 'think', 'canvas']) setPanel(mode, false);
        byId('chatFindInput').value = '';
        search = [];
        match = 0;
        notice();
        toggleControls();
    }

    async function selectConversation(id, projectId = null) {
        leaveView();
        const generation = view;
        cid = id;
        detailController = new AbortController();
        const signal = detailController.signal;
        renderConvList();
        applySource({});
        input().value = '';
        byId('chatCanvasText').value = '';
        retry = null;
        setTitle(id ? '正在加载…' : '新对话');
        log().replaceChildren();
        byId('chatLatest').hidden = true;
        let detail;
        if (id) {
            try {
                const result = await global.api('GET', base + '/conversations/' + id, null, { ...noRetry, signal });
                if (generation !== view || owner !== account()) return;
                detail = result.data;
                if (!detail || detail.id !== id || !Array.isArray(detail.messages)) throw Error('会话内容不完整');
                setTitle(detail.title || '未命名对话');
            } catch (error) {
                if (generation !== view || signal.aborted) return;
                if (error.status === 404) {
                    drafts.delete(id);
                    rememberId(null);
                    loadConversations();
                }
                setTitle('对话未加载');
                notice(error.message || '会话读取失败，请重新加载。', 'error', () => selectConversation(id));
                return;
            }
        }
        const draft = drafts.get(id);
        const answered = draft?.retry && detail?.messages.some(m => m.request_id === draft.retry.request_id);
        if (draft && !answered) {
            input().value = draft.message;
            retry = draft.retry;
        }
        byId('chatCanvasText').value = draft?.canvas || '';
        sourceChosen = Boolean(id || projectId || draft);
        const initial = !id && projects.some(p => p.session_id === global.wfSessionId) ?
            { workflow_session_id: global.wfSessionId } : {};
        applySource(projectId ? { workflow_session_id: projectId } :
            (draft && !answered ? draft.source : detail || initial));
        renderChatMessages(detail?.messages);
        ready = true;
        rememberId(id);
        toggleControls();
        if (retry) notice('此问题未收到保存确认，可继续重试。');
        if (!id && global.innerWidth >= 768) input().focus({ preventScroll: true });
    }

    function navigate(id, projectId = null) {
        if (!mounted) {
            pendingNavigation = { id, projectId, user: account() };
            global.switchTab('ai-chat');
            return mountTask;
        }
        if (global.isMobileOpen) global.toggleMobileSidebar?.();
        return selectConversation(id, projectId);
    }

    function startBlank(projectId) {
        const existing = drafts.get(null);
        const dirty = !cid && ready ? input().value || byId('chatCanvasText').value || files.length || sending :
            existing?.message || existing?.canvas || existing?.source.file_paths.length;
        if (dirty) {
            if (!global.confirm('新建对话会清空当前尚未保存的草稿和附件选择。确定继续吗？')) return;
        }
        if (!cid && mounted) leaveView();
        drafts.delete(null);
        return navigate(null, projectId);
    }

    function createNewConversation() {
        return startBlank(null);
    }

    function switchToConv(id) {
        return id ? navigate(Number(id)) : createNewConversation();
    }

    function openForProject(id) {
        if (id) return startBlank(String(id));
    }

    async function loadConversations() {
        const user = account();
        resetAccount(user);
        if (!user) return;
        const version = ++listVersion;
        try {
            const result = await global.api('GET', base + '/conversations', null, noRetry);
            if (version !== listVersion || user !== account()) return;
            if (!Array.isArray(result?.data)) throw Error('历史对话格式异常');
            rows = result.data;
            if (!renaming) renderConvList();
        } catch (error) {
            if (version !== listVersion || user !== account()) return;
            const item = node('li');
            item.append(button('对话列表加载失败，重试', loadConversations, 'ca-open'));
            byId('convList').replaceChildren(item);
        }
    }

    function renderConvList() {
        const list = byId('convList');
        if (!list) return;
        renaming = null;
        list.replaceChildren();
        if (!rows.length) list.append(node('li', 'no-conv', '暂无对话记录'));
        for (const row of rows) {
            const li = node('li', 'ca-row');
            const open = button('', () => switchToConv(row.id), 'ca-open');
            if (row.id === cid) {
                li.classList.add('active');
                open.setAttribute('aria-current', 'true');
            }
            open.title = row.title;
            open.append(node('span', '', row.title || '未命名对话'));
            const edit = button('改名', () => renameConv(row.id), 'ca-minor');
            const remove = button('删除', () => deleteConv(row.id), 'ca-minor ca-remove');
            edit.setAttribute('aria-label', '重命名 ' + row.title);
            remove.setAttribute('aria-label', '删除 ' + row.title);
            li.append(open, edit, remove);
            list.append(li);
        }
    }

    function renameConv(id) {
        if (owner !== account()) return;
        const index = rows.findIndex(row => row.id === id);
        if (index < 0) return;
        renderConvList();
        const li = byId('convList').children[index];
        const edit = renaming = node('form', 'ca-rename');
        const field = node('input');
        field.maxLength = 200;
        field.value = rows[index].title;
        field.setAttribute('aria-label', '新对话标题');
        function leave() { renaming = null; renderConvList(); }
        const cancel = button('取消', leave, 'ca-minor');
        const save = node('button', 'ca-minor', '保存');
        save.type = 'submit';
        edit.addEventListener('keydown', event => {
            if (event.key === 'Escape' && !save.disabled) leave();
        });
        edit.addEventListener('submit', async event => {
            event.preventDefault();
            const title = field.value.trim();
            if (!title) { field.focus(); return global.showToast('请填写对话标题', 'error'); }
            if (save.disabled) return;
            cancel.disabled = save.disabled = field.disabled = true;
            const user = account();
            try {
                const result = await global.api('PUT', base + '/conversations/' + id, { title }, noRetry);
                if (user !== account()) return;
                listVersion++;
                const row = rows.find(item => item.id === id);
                if (row) row.title = result.data.title;
                if (cid === id) setTitle(result.data.title);
                if (renaming === edit) leave();
                loadConversations();
            } catch (error) {
                cancel.disabled = save.disabled = field.disabled = false;
                showError(error);
            }
        });
        edit.append(field, save, cancel);
        li.replaceChildren(edit);
        field.focus();
        field.select();
    }

    async function deleteConv(id) {
        if (owner !== account()) return;
        const row = rows.find(item => item.id === id);
        if (!row) return;
        const user = account();
        const message = '删除“' + row.title + '”及其全部消息？删除后无法恢复。';
        const accepted = global.WBUI?.confirmDialog ? await global.WBUI.confirmDialog({
            title: '删除对话', message, danger: true, okText: '删除'
        }) : global.confirm(message);
        if (!accepted || user !== account()) return;
        try {
            if (cid === id) stopGenerating();
            await global.api('DELETE', base + '/conversations/' + id, null, noRetry);
            if (user !== account()) return;
            rows = rows.filter(item => item.id !== id);
            listVersion++;
            if (cid === id) {
                leaveView();
                cid = null;
                rememberId(null);
                if (mounted) await selectConversation(null);
            }
            drafts.delete(id);
            renderConvList();
            global.showToast('已删除对话');
        } catch (error) { showError(error); }
    }

    function initSpeechRecognition() {
        const mic = byId('chatVoice');
        if (!mic) return;
        mic.disabled = !enabledVoice();
        mic.title = enabledVoice() ? '使用浏览器的语音识别服务，识别后可先编辑再发送' :
            '当前浏览器不支持语音识别，请使用键盘输入';
        mic.setAttribute('aria-label', mic.title);
    }

    function endVoice(abort = false) {
        const job = voice;
        if (!job) return;
        voice = null;
        clearTimeout(job.timer);
        if (abort) {
            try { job.recognition.abort(); } catch { /* 浏览器可能已结束录音。 */ }
        }
        toggleControls();
    }

    function startRecording() {
        if (!ready || !enabled || uploading || sending || voice) return;
        const Speech = enabledVoice();
        if (!Speech) return notice('当前浏览器不支持语音识别，请使用键盘输入。', 'error');
        try {
            const recognition = new Speech();
            const job = voice = { recognition, original: input().value, timer: null };
            recognition.lang = 'zh-CN';
            recognition.continuous = true;
            recognition.interimResults = true;
            recognition.onresult = event => {
                if (voice !== job || owner !== account()) return;
                const transcript = Array.from(event.results, result => result[0]?.transcript || '').join('');
                input().value = (job.original + transcript).slice(0, 16000);
                retry = null;
            };
            recognition.onerror = event => {
                if (voice !== job) return;
                endVoice(true);
                const reason = {
                    'not-allowed': '未获麦克风权限，请允许访问后重试。',
                    'audio-capture': '无法访问麦克风，请检查设备。',
                    'no-speech': '没有识别到语音，请再试一次。',
                    network: '浏览器的语音识别服务暂时不可用。'
                };
                notice(reason[event.error] || '语音识别中断，请重试。', 'error');
            };
            recognition.onend = () => {
                if (voice !== job) return;
                endVoice();
                notice(input().value === job.original ? '没有新增识别内容。' : '识别已结束，请核对文字后发送。');
                input().focus({ preventScroll: true });
            };
            notice('正在使用浏览器语音识别。结束后可核对文字再发送。');
            toggleControls();
            recognition.start();
        } catch {
            endVoice(true);
            notice('无法开始录音，请检查浏览器权限。', 'error');
        }
    }

    function stopRecording() {
        const job = voice;
        if (!job || job.timer) return;
        job.timer = setTimeout(() => {
            if (voice !== job) return;
            endVoice(true);
            notice('已结束录音，请核对输入框中的识别内容。');
        }, 3000);
        try { job.recognition.stop(); }
        catch {
            endVoice(true);
            notice('录音已结束，请核对输入框。');
        }
    }

    function insertDraft(text) {
        if (!ready || !enabled || sending || voice || !text.trim()) return;
        const field = input();
        const draft = field.value ? field.value + '\n' + text : text;
        if (draft.length > 16000) return notice('内容超过 16000 字，请缩短后再插入。', 'error');
        field.value = draft;
        handleInputChange();
        setPanel('think', false);
        setPanel('canvas', false);
        field.focus();
    }

    function saveCanvas() {
        const text = byId('chatCanvasText').value;
        if (!text.trim()) return global.showToast('请先在画布中填写内容', 'error');
        const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
        const link = node('a');
        link.href = url;
        link.download = '对话画布-' + (cid || '草稿') + '.txt';
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function showMatch(direction) {
        for (const row of search) row.classList.remove('ca-match');
        const query = byId('chatFindInput').value.trim().toLocaleLowerCase();
        if (!direction) {
            search = query ? Array.from(log().querySelectorAll('.ca-message')).filter(row =>
                row.querySelector('.ca-text').textContent.toLocaleLowerCase().includes(query)) : [];
            match = 0;
        }
        const count = search.length;
        if (count) {
            match = (match + direction + count) % count;
            const row = search[match];
            row.classList.add('ca-match');
            log().scrollTop += row.getBoundingClientRect().top - log().getBoundingClientRect().top - 10;
        }
        byId('chatFindCount').textContent = query ? (count ? match + 1 : 0) + '/' + count : '';
        byId('chatFindNext').disabled = byId('chatFindPrev').disabled = !count;
    }

    const panels = {
        search: ['toggleSearch', 'chatFindPanel'],
        think: ['toggleThink', 'chatGuide'],
        canvas: ['toggleCanvas', 'chatCanvas']
    };

    function syncCanvas() {
        const panel = byId('chatCanvas');
        const thread = log().closest('.ca-thread');
        if (thread) thread.inert = !panel.hidden && byId('chatBody').clientWidth <= 780;
    }

    function setPanel(mode, active) {
        const [key, panel] = panels[mode];
        byId(key).setAttribute('aria-expanded', String(active));
        byId(panel).hidden = !active;
        if (mode === 'search') {
            if (!active) byId('chatFindInput').value = '';
            showMatch(0);
        }
        if (mode === 'canvas') syncCanvas();
    }

    function toggleMode(mode) {
        if (!Object.hasOwn(panels, mode)) return;
        const [key, panel] = panels[mode];
        const open = byId(panel).hidden;
        if (mode !== 'canvas' && open && !byId('chatCanvas').hidden) setPanel('canvas', false);
        setPanel(mode, open);
        if (!open) byId(key).focus();
        else if (mode === 'search') byId('chatFindInput').focus();
        else if (mode === 'canvas') byId('chatCanvasText').focus();
        else byId(panel).querySelector('button')?.focus();
    }

    function bind() {
        if (bound) return;
        bound = true;
        initSpeechRecognition();
        byId('chatProject').addEventListener('change', changeProject);
        byId('aiModelSelect').addEventListener('change', () => {
            retry = null;
            handleInputChange();
        });
        byId('chatVoice').addEventListener('click', () => voice ? stopRecording() : startRecording());
        byId('chatCanvasSave').addEventListener('click', saveCanvas);
        byId('chatCanvasInsert').addEventListener('click', () => insertDraft(byId('chatCanvasText').value));
        byId('chatFindInput').addEventListener('input', () => showMatch(0));
        byId('chatFindInput').addEventListener('keydown', e => {
            if (e.key === 'Enter' && !e.isComposing) showMatch(e.shiftKey ? -1 : 1);
        });
        byId('chatFindNext').addEventListener('click', () => showMatch(1));
        byId('chatFindPrev').addEventListener('click', () => showMatch(-1));
        byId('chatLatest').addEventListener('click', scrollLatest);
        log().addEventListener('scroll', () => {
            follow = log().scrollHeight - log().scrollTop - log().clientHeight <= 32;
            byId('chatLatest').hidden = follow;
        });
        for (const el of byId('chatGuide').querySelectorAll('[data-guide]')) {
            el.addEventListener('click', () => insertDraft(guides[el.dataset.guide]));
        }
        byId('ai-chat').addEventListener('keydown', e => {
            if (e.key !== 'Escape') return;
            if (voice) { endVoice(true); notice('已结束录音。'); return; }
            for (const mode of ['canvas', 'think', 'search']) {
                if (!byId(panels[mode][1]).hidden) { toggleMode(mode); return; }
            }
        });
        global.addEventListener('resize', syncCanvas);
        global.addEventListener('pagehide', unmount);
        global.addEventListener('pageshow', event => {
            if (event.persisted && byId('ai-chat').classList.contains('active')) mount();
        });
    }

    function resetAccount(next) {
        if (owner === next) return;
        unmount();
        rememberId(null);
        owner = next;
        listVersion++;
        statusVersion++;
        drafts.clear();
        projects = [];
        rows = [];
        cid = null;
        restored = false;
        ready = false;
        enabled = true;
        retry = null;
        renderConvList();
        log().replaceChildren();
        input().value = '';
        byId('chatCanvasText').value = '';
        setTitle('新对话');
        applySource({});
        notice();
        toggleControls();
    }

    global.addEventListener('storage', event => {
        if (event.key && !['token', 'access_token', 'auth_token', 'user'].includes(event.key)) return;
        const user = account();
        if (user === owner) return;
        const reopen = mounted;
        resetAccount(user);
        if (user) {
            if (reopen) mount();
            else loadConversations();
        }
    });

    function mount() {
        bind();
        resetAccount(account());
        if (!owner) return;
        if (mounted) return mountTask;
        mounted = true;
        pageController = new AbortController();
        const first = pendingNavigation?.user === owner ? pendingNavigation : { id: restored ? cid : rememberId() };
        restored = true;
        pendingNavigation = null;
        mountTask = Promise.all([
            selectConversation(first.id, first.projectId), checkAiChatStatus(), loadConversations(),
            loadProjects(pageController.signal)
        ]);
        return mountTask;
    }

    function unmount() {
        if (!mounted) return;
        mounted = false;
        statusVersion++;
        pageController.abort();
        leaveView();
    }

    global.ClientChat = { mount, unmount, openForProject, stopGenerating };
    Object.assign(global, {
        checkAiChatStatus, initSpeechRecognition, startRecording, stopRecording, handleSendOrRecord,
        handleInputChange, handleKeyDown, sendChatMessage, loadConversations, createNewConversation,
        switchToConv, deleteConv, renameConv, toggleMode, handleFileUpload
    });
})(window);
