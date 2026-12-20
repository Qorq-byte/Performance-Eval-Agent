/* 独立工作流页。游标属于连接，正文、阅读位置与版本属于各自的步骤。 */
const stepView = WorkflowController.createStepView();
const drafts = new Map();
let statusController;
let workflowStatus = 'idle';
let cursor = 0;
let approvalAvailable = true;
let currentReview = [];
let reportLoadId = 0;

function observing(status) {
    return APP_CONFIG.workflowStatus.active.includes(status);
}

function stopObservation() {
    workflowStreamController?.abort();
    statusController?.abort();
    workflowStreamController = statusController = null;
}

function clearSessionReference() {
    if (sessionStorage.getItem(workflowSessionKey) === sessionId) sessionStorage.removeItem(workflowSessionKey);
    sessionId = null;
    window.history?.replaceState(null, '', '/workflow');
    document.getElementById('project-settings').open = true;
}

function beginSessionView() {
    stopObservation();
    reportLoadId++;
    drafts.clear();
    stepView.reset();
    cursor = 0;
    deltaRenderer.reset();
    completedSteps.clear();
    stepStates = {};
    workflowStepResults = {};
    questionnairePromptHtml = null;
    questionnairePromptDone = false;
    currentApprovalStep = null;
    currentReview = [];
    document.getElementById('workflow-step-content').textContent = '';
    document.getElementById('step-detail-title').textContent = '正在初始化项目…';
    document.getElementById('workflow-step-detail').open = true;
    document.getElementById('step-evidence').hidden = true;
    document.getElementById('step-export-actions').hidden = true;
    document.getElementById('follow-current').hidden = true;
    document.getElementById('token-used').textContent = 'Token —';
    document.getElementById('report-content').textContent = '';
    document.getElementById('alerts-area').textContent = '';
    document.getElementById('report-area').classList.add('hidden');
    document.getElementById('connection-note').textContent = '';
    updateReview([]);
    document.getElementById('live-hint').textContent = '';
}

function setWorkflowStatus(status, data = {}) {
    workflowStatus = status;
    const active = observing(status);
    const waiting = status === 'awaiting_approval' || status === 'paused';
    approvalAvailable = data.resumable !== false;
    isRunning = active || (waiting && approvalAvailable);
    const unavailable = !sessionId || status === 'not_found' || status === 'idle';
    const title = workflowStatusLabels[status] || '工作流';
    const step = data.current_step_name || STEPS[stepView.active];
    document.getElementById('status-title').textContent = title + (step && active ? ' · ' + step : '');
    document.getElementById('recovery-message').textContent = data.recovery_message || '';
    document.getElementById('start-btn').disabled = isRunning || !!pendingUploads;
    document.getElementById('stop-btn').classList.toggle('hidden', !isRunning);
    document.getElementById('pause-btn').hidden = !['running', 'retrying'].includes(status);
    document.getElementById('resume-btn').hidden = status !== 'paused' || !approvalAvailable;
    document.getElementById('retry-workflow').hidden = status !== 'failed' || !data.retryable;
    document.getElementById('refresh-workflow').hidden = unavailable;
    document.getElementById('feature-toolbar').classList.toggle('hidden', unavailable);
    document.getElementById('quick-actions').classList.toggle('hidden', status !== 'completed');
    document.getElementById('approval-panel').classList.toggle('hidden', status !== 'awaiting_approval');
    document.getElementById('approval-actions').disabled = !approvalAvailable;
}

function displayUsage(data) {
    if (Number.isFinite(data.tokens_used)) {
        document.getElementById('token-used').textContent =
            'Token ' + (data.estimated ? '约 ' : '') + data.tokens_used.toLocaleString();
    }
}

function updateReview(steps) {
    currentReview = (steps || []).map(Number);
    const link = document.getElementById('review-link');
    link.hidden = !currentReview.length;
    if (currentReview.length) link.href = '/client?session=' + encodeURIComponent(sessionId) + '#performance';
    document.getElementById('review-note').textContent = currentReview.length
        ? '待复核步骤为 ' + currentReview.join('、') + '。请在工作台复核相关章节，再重新组装报告。' : '';
}

function rememberStep() {
    if (!stepView.selected || !document.getElementById('workflow-step-detail').open) return;
    stepView.remember(stepView.selected, document.getElementById('workflow-step-content'));
}

function advanceStep(step) {
    if (!STEPS[step] || step === stepView.active) return;
    const before = stepView.selected;
    const pre = document.getElementById('workflow-step-content');
    // 用户仍在阅读上一个步骤，不因新一步开始而切换。
    if (before && !stepView.pinned && !WorkflowSteps.shouldAutoFollow(pre)) stepView.select(before);
    if (!stepView.pinned) rememberStep();
    stepView.advance(step);
    if (before !== stepView.selected) drawStep();
    paintSelection();
}

function paintSelection() {
    for (const number of Object.keys(STEPS)) {
        const row = document.getElementById('step-' + number);
        if (row) row.setAttribute('aria-pressed', String(stepView.selected === Number(number)));
    }
    const follow = document.getElementById('follow-current');
    follow.hidden = !stepView.pinned || !stepView.active;
    follow.textContent = '跟随进度 · 步骤 ' + stepView.active;
}

function showWorkflowStep(step) {
    step = Number(step);
    if (!STEPS[step]) return;
    deltaRenderer.flushNow();
    rememberStep();
    if (step === stepView.active && stepStates[step] === 'running') stepView.follow();
    else stepView.select(step);
    document.getElementById('workflow-step-detail').open = true;
    drawStep();
    paintSelection();
    // 只在用户主动切换且正文完全不可见时移动页面。
    const panel = document.getElementById('step-detail-panel');
    const rect = panel.getBoundingClientRect?.();
    if (rect && (rect.bottom < 40 || rect.top > innerHeight - 40)) panel.scrollIntoView({ block: 'nearest' });
}

function followCurrentStep() {
    deltaRenderer.flushNow();
    rememberStep();
    stepView.follow();
    document.getElementById('workflow-step-detail').open = true;
    drawStep();
    paintSelection();
    const pre = document.getElementById('workflow-step-content');
    pre.scrollTop = pre.scrollHeight;
}

function drawStep() {
    const step = stepView.selected;
    if (!step) return;
    const result = workflowStepResults[step];
    const status = stepStates[step] || 'pending';
    const title = document.getElementById('step-detail-title');
    title.textContent = 'Step ' + step + ' · ' + (result?.step_name || STEPS[step]) + ' · ' + WorkflowSteps.stepLabel(status);
    const actions = document.getElementById('step-export-actions');
    actions.hidden = !result?.content;
    actions.dataset.step = String(step);
    const evidence = document.getElementById('step-evidence');
    const sources = result?.evidence || [];
    evidence.hidden = !sources.length;
    document.getElementById('step-sources').textContent = sources.map(hit =>
        '[' + hit.id + '] ' + hit.source + ' · ' + hit.locator).join('\n');
    const pre = document.getElementById('workflow-step-content');
    const content = result?.content ?? drafts.get(step);
    const hint = document.getElementById('live-hint');
    hint.textContent = !content && status === 'running' ? '等待模型输出…' : '';
    const placeholders = {
        pending: '该步骤尚未开始，暂无内容。',
        error: '该步骤执行失败，请查看错误提示或重试。',
        cancelled: '任务已停止。',
        paused: '工作流已暂停。',
        awaiting: '正在等待人工确认。',
        completed: '该步骤正文暂不可用，请刷新状态。'
    };
    pre.textContent = content || placeholders[status] || '';
    stepView.restore(step, pre, status === 'running');
}

const deltaRenderer = WorkflowController.createDeltaRenderer((step, text, replace) => {
    if (completedSteps.has(step) || !STEPS[step]) return;
    const full = (replace ? '' : drafts.get(step) || '') + text;
    drafts.set(step, full);
    if (stepView.selected !== step) return;
    const pre = document.getElementById('workflow-step-content');
    const follow = WorkflowSteps.shouldAutoFollow(pre);
    document.getElementById('live-hint').textContent = '';
    if (!replace && pre.firstChild?.nodeType === 3) pre.firstChild.appendData(text);
    else pre.textContent = full;
    if (follow) pre.scrollTop = pre.scrollHeight;
});

function acceptCompletedStep(result) {
    const step = Number(result.step_number);
    if (!STEPS[step]) return;
    const previous = workflowStepResults[step];
    if (previous && (previous.version || 1) > (result.version || 1)) return;
    deltaRenderer.reset(step);
    const content = result.content ?? previous?.content ?? drafts.get(step);
    workflowStepResults[step] = { ...previous, ...result, content };
    drafts.delete(step);
    completedSteps.add(step);
    updateStepStatus(step, 'completed');
    if (stepView.selected === step && (!previous || previous.content !== content)) {
        rememberStep();
        drawStep();
    }
}

function handleSSEEvent(event) {
    if (event.session_id && sessionId && event.session_id !== sessionId) return;
    const step = Number(event.step_number);
    const type = event.event;
    if (type === 'step_start' || type === 'token_delta') {
        if (!STEPS[step] || completedSteps.has(step) || step < stepView.active) return;
        if (stepStates[step] !== 'running' || stepView.active !== step) {
            updateStepStatus(step, 'running');
            advanceStep(step);
            if (stepView.selected === step && !drafts.has(step)) drawStep();
            if (workflowStatus !== 'pausing') setWorkflowStatus('running', { current_step_name: event.step_name });
        }
        if (type === 'token_delta') deltaRenderer.push(step, event.delta, event.replace === true);
        return;
    }
    if (type === 'step_complete') {
        if (event.content == null) deltaRenderer.flushNow();
        acceptCompletedStep(event);
        if (step > stepView.active) advanceStep(step);
        updateProgressBar();
        if (event.warnings?.length) showAlert('warning', event.warnings);
        return;
    }
    if (type === 'warning') showAlert('warning', [event.message]);
    if (type === 'token_update') displayUsage(event);
    if (type === 'questionnaire_ready') showQuestionnairePrompt();
    if (type === 'approval_required' || type === 'waiting_approval') {
        const approval = Number(event.approval_step || event.step_number);
        updateStepStatus(approval, 'awaiting');
        advanceStep(approval);
        setWorkflowStatus('awaiting_approval', event);
        showApprovalPanel({ ...event, step_number: approval, step_name: event.step_name || STEPS[approval] });
    }
    if (type === 'complete') {
        displayUsage(event);
        setWorkflowStatus('completed');
        if (event.final_report_preview) {
            document.getElementById('report-title').textContent = '报告摘要 · 正在读取全文';
            document.getElementById('report-content').textContent = event.final_report_preview;
            document.getElementById('report-area').classList.remove('hidden');
        }
        showToast('报告生成完成。');
    }
    if (type === 'error' || type === 'paused') {
        deltaRenderer.flushNow();
        const status = type === 'paused' ? 'paused' : event.status === 'cancelled' ? 'cancelled' : 'failed';
        const current = Number(event.current_step || step) || stepView.active;
        if (STEPS[current]) updateStepStatus(current, status === 'failed' ? 'error' : status);
        setWorkflowStatus(status, event);
        if (stepView.selected === current) {
            rememberStep();
            drawStep();
        }
        if (event.message) showAlert(status === 'failed' ? 'error' : 'warning', [event.message]);
    }
}

async function loadSavedReport(sid) {
    const id = ++reportLoadId;
    const base = reportRevision;
    const isCurrent = () => id === reportLoadId && sid === sessionId && workflowStatus === 'completed'
        && base === reportRevision;
    try {
        const { data } = await readTool(sid, 'report');
        if (!isCurrent()) return;
        if (!data?.content?.trim()) throw new Error('未获取到正文');
        reportRevision = data.revision;
        updateReview(data.review_steps);
        document.getElementById('report-content').textContent = data.content;
        document.getElementById('report-title').textContent = currentReview.length ? '已保存的报告 · 待复核' : '最终报告预览';
        document.getElementById('report-area').classList.remove('hidden');
        const last = workflowStepResults[14];
        if (last && last.content !== data.content) {
            last.content = data.content;
            if (stepView.selected === 14) {
                rememberStep();
                drawStep();
            }
        }
    } catch (error) {
        if (isCurrent()) {
            document.getElementById('report-title').textContent = '报告摘要 · 全文加载失败';
            showToast('读取报告失败，' + error.message, 'error');
        }
    }
}

function applyStatus(data) {
    if (data.session_id && data.session_id !== sessionId) return;
    const status = data.status;
    cursor = Number(data.event_cursor) || 0;
    document.getElementById('connection-note').textContent = '';
    setWorkflowStatus(status, data);
    if (status === 'not_found') {
        clearSessionReference();
        beginSessionView();
        resetWorkflowTools(document.getElementById('approval-feedback'));
        document.getElementById('step-detail-title').textContent = '会话不可用，请选择其他项目。';
        renderStepList();
        updateProgressBar();
        return;
    }
    if (data.project_name) document.getElementById('active-project').textContent = data.project_name;
    deltaRenderer.reset();
    rememberStep();
    const done = new Set((data.completed_steps || []).map(Number));
    const current = Number(data.current_step) || 0;
    for (const key of Object.keys(workflowStepResults)) {
        if (!done.has(Number(key))) delete workflowStepResults[key];
    }
    for (const step of drafts.keys()) {
        if (step !== current || done.has(step)) drafts.delete(step);
    }
    completedSteps = done;
    stepStates = WorkflowSteps.statesFromStatus(14, [...done], current, { status });
    const summaries = data.step_summaries || [];
    for (const result of summaries) {
        const step = Number(result.step_number);
        if (!done.has(step)) continue;
        const previous = workflowStepResults[step];
        if (previous && (previous.version || 1) > (result.version || 1)) continue;
        workflowStepResults[step] = { ...previous, ...result };
    }
    const live = data.live_step;
    if (live && STEPS[live.step_number] && !done.has(Number(live.step_number))) {
        drafts.set(Number(live.step_number), live.content || '');
    }
    const selected = Number(live?.step_number) || (STEPS[current] ? current : Math.max(0, ...done));
    if (selected) advanceStep(selected);
    drawStep();
    renderStepList();
    updateProgressBar();
    updateReview(data.review_steps);
    displayUsage(data);
    if (status === 'awaiting_approval' && data.approval_step) {
        const result = workflowStepResults[data.approval_step];
        showApprovalPanel({
            step_number: data.approval_step, step_name: data.approval_step_name || STEPS[data.approval_step],
            content_preview: result?.content_preview || result?.content
        });
    } else {
        currentApprovalStep = null;
    }
    if (done.has(6)) showQuestionnairePrompt();
    if (status === 'completed') loadSavedReport(sessionId);
    if (status === 'failed' && data.errors?.length) showAlert('error', data.errors.map(err => err.message || String(err)));
}

function showConnectionIssue(error) {
    document.getElementById('connection-note').textContent =
        '进度连接已中断，正在恢复已有任务。' + (error?.message || '');
}

async function pollStatus(once = true) {
    if (!sessionId) return;
    const sid = sessionId;
    stopObservation();
    const controller = statusController = new AbortController();
    const current = () => sid === sessionId && !controller.signal.aborted;
    const data = await watchWorkflowStatus(sid, authFetch,
        result => { if (current()) applyStatus(result); },
        error => { if (current()) showConnectionIssue(error); },
        controller.signal, { once });
    if (!current() || !once) return;
    if (!data) return pollStatus(false);
    if (observing(data.status)) return observeSession();
}

async function observeSession(body) {
    stopObservation();
    const sid = sessionId;
    const controller = workflowStreamController = new AbortController();
    const current = () => sid === sessionId && !controller.signal.aborted;
    try {
        const state = await WorkflowController.streamWorkflow({
            request: authFetch, sessionId: sid, signal: controller.signal, lastEventId: cursor,
            url: API + '/workflow/start-stream', body, resumeOnly: !body,
            onEvent: event => {
                if (!current()) return;
                document.getElementById('connection-note').textContent = '';
                handleSSEEvent(event);
            },
            onDisconnect: error => { if (current()) showConnectionIssue(error); }
        });
        if (!current()) return;
        cursor = state.lastEventId;
        if (!state.terminal) return pollStatus(false);
        // 刷新重试资格、审批检查点、人工修订和其余未在流中返回的字段。
        return pollStatus();
    } catch (error) {
        if (!current()) return;
        const message = error.message || '工作流请求失败';
        showToast(message, 'error');
        if (body && error.status && error.status < 500 && error.status !== 409) {
            clearSessionReference();
            setWorkflowStatus('failed', { recovery_message: message });
            document.getElementById('step-detail-title').textContent = '未启动，请检查设置后重试';
            return;
        }
        return pollStatus(false);
    }
}

function pauseWorkflow() {
    if (observing(workflowStatus)) return workflowAction('pause');
}

function resumeWorkflow() {
    if (workflowStatus === 'paused' && approvalAvailable) return workflowAction('resume');
}

function stopWorkflow() {
    if (!isRunning || !confirm('停止后将保留已有步骤，本次生成不能继续。确认停止吗？')) return;
    return workflowAction('stop');
}
