/* 工作台的会话生命周期。页面重连只传游标，启动请求只发一次。 */
const API = '/api/agent';
const wfView = WorkflowController.createStepView();
const wfActiveStates = APP_CONFIG.workflowStatus.active;
const wfControls = id => document.getElementById(id);
const wfValue = (id, fallback = '') => wfControls(id)?.value || fallback;
let wfCursor = 0, wfPendingUploads = 0, workflowActionPending = false;
let reportRevision, exporting = false;
let wfRecoverable = false, wfRetryable = false;
let wfModels = [];
var wfSessionId = null, wfRunning = false, wfCurrentStep = 0, wfStatus = '', wfStatusController;
var wfCoverage, wfConsistency, wfDispo, wfCritique, wfCritiqueSwitches = {};
var wfVersions = {}, wfEvidence = {}, wfComparisons = {}, wfReviewSteps = [];
var wfCompletedSteps = [], wfStepContents = {}, wfApprovalStep = null, wfUploadedFiles = [];
var wfSelectedStep = 0, wfEditMode = 'ai', wfDrafts = {}, wfValidation = {};
// 独立页的评分、组装、模板等工具也使用此入口读取当前会话。
function activeToolSession() { return wfSessionId; }

function updateWfOptions() {
    const ordinary = wfValue('wfTemperature','normal') === 'normal';
    wfControls('wfTempNumber').disabled = !ordinary;
    wfControls('wfTopP').disabled = !ordinary;
    const preset = wfValue('wfTemperature') === 'tight' ? '0.3 / 0.5' : '0.9 / 0.95';
    setLabel('wfPreset', ordinary ? '使用自定义参数' : '固定温度 / Top-P 为 ' + preset);
    const multi = wfValue('wfMode') === 'multi_compare';
    wfControls('wfSecondaryLabel').hidden = !multi;
    const selector = wfControls('wfSecondary');
    const saved = selector.value;
    selector.replaceChildren();
    wfModels.filter(m => m.model !== wfValue('wfModel')).forEach(m =>
        selector.add(new Option(m.provider + ' · ' + m.model, m.model)));
    if ([...selector.options].some(o => o.value === saved)) selector.value = saved;
    if (multi && !selector.options.length) selector.add(new Option('需要另一可用模型', ''));
    updateWorkflowControls();
}

async function loadAiModels() {
    try {
        const {data} = await WBApi.get('/api/client/ai/models');
        wfModels = data.models || [];
        const stored = localStorage.getItem('ai_selected_model');
        const selected = wfModels.some(m => m.model === stored) ? stored : data.default_model;
        for (const id of ['wfModel', 'aiModelSelect']) {
            const select = wfControls(id);
            if (!select) continue;
            select.replaceChildren();
            wfModels.forEach(m => select.add(new Option(m.provider + ' · ' + m.model, m.model)));
            if (selected) select.value = selected;
            if (!wfModels.length) select.add(new Option('暂无可用模型', ''));
            select.disabled = !wfModels.length;
        }
        setLabel('aiModelStatus', selected || '请联系管理员配置模型');
        updateWfOptions();
    } catch (error) {
        setLabel('aiModelStatus', '模型加载失败');
        if (error.code !== 'password_change_required') showApiError(error);
    }
}

function onModelChange(name) {
    if (!wfModels.some(m => m.model === name)) return;
    localStorage.setItem('ai_selected_model', name);
    setLabel('aiModelStatus', name);
    if (!wfRunning) wfControls('wfModel').value = name;
    if (wfControls('aiModelSelect')) wfControls('aiModelSelect').value = name;
    updateWfOptions();
    showToast('已选择 ' + name);
}

function onWfModelChange(name) { onModelChange(name); }

function handleWfDrop(event, type) {
    event.preventDefault();
    event.currentTarget.classList.remove('dragover');
    return addWorkflowFiles(Array.from(event.dataTransfer.files), type);
}

function handleWfFilesByType(event, type) {
    const files = Array.from(event.target.files);
    event.target.value = '';
    return addWorkflowFiles(files, type);
}

async function addWorkflowFiles(files, type) {
    if (!files.length || wfRunning) return;
    const allowed = {img:/\.(png|jpe?g|bmp)$/i, pdf:/\.pdf$/i, doc:/\.(docx?|xlsx?|txt|csv)$/i};
    if (files.length > 10 || files.length + wfUploadedFiles.length > 100) {
        return showToast('每次最多 10 份，每个项目最多 100 份资料。', 'error');
    }
    const payload = new FormData();
    for (const file of files) {
        if (!allowed[type]?.test(file.name) || file.size > 50 * 1024 * 1024) {
            return showToast(file.name + ' 类型不符或超过 50 MB，请调整后重试。', 'error');
        }
        payload.append('files', file);
    }
    wfPendingUploads++;
    updateWorkflowControls();
    try {
        const response = await WBApi.upload(API + '/upload/batch', payload, {timeout: 180000});
        if (!response.success) throw new Error(response.message || '未确认上传结果');
        for (const file of response.data.uploaded) wfUploadedFiles.push({...file, type});
        for (const file of response.data.errors) {
            wfUploadedFiles.push({type, original_name: file.filename, parse_success:false, parse_error:file.error});
        }
        renderWfFilesByType(type);
    } catch (error) {
        showApiError(error, {action:'上传资料'});
    } finally {
        wfPendingUploads--;
        updateWorkflowControls();
    }
}

function renderWfFilesByType(type) {
    const list = wfControls(type + 'FileList');
    if (!list) return;
    list.innerHTML = wfUploadedFiles.map((file, idx) => {
        if (file.type !== type) return '';
        const name = esc(file.original_name);
        const parsed = file.parse_success ? Number(file.content_length).toLocaleString() + ' 字' : file.parse_error;
        return `<div class="material-row ${file.parse_success ? '' : 'invalid'}">
            <span>${name}<small>${esc(parsed || '无法读取')}</small></span>
            <button type="button" class="link-button" data-act="wf-file-remove" data-type="${type}" data-idx="${idx}"
                aria-label="从本次评价移除 ${name}">移除</button></div>`;
    }).join('');
}

function removeWfFileByType(type, idx) {
    if (wfRunning || wfUploadedFiles[idx]?.type !== type) return;
    wfUploadedFiles.splice(idx, 1);
    ['img','pdf','doc'].forEach(renderWfFilesByType);
    updateWorkflowControls();
}

function updateWorkflowControls() {
    const blocked = wfRunning || ['paused','awaiting_approval'].includes(wfStatus);
    const readable = wfCompletedSteps.includes(14) || wfStatus === 'completed';
    const disabled = blocked || workflowActionPending || wfPendingUploads > 0 || !wfModels.length;
    const start = wfControls('wfStartBtn');
    if (start) {
        start.disabled = disabled;
        start.textContent = wfPendingUploads ? '资料解析中…' : blocked ? '项目进行中' : wfSessionId ? '开始新评价' : '开始评价';
    }
    const show = (id, visible) => { const el = wfControls(id); if (el) el.hidden = !visible; };
    show('wfPauseBtn', wfRunning && wfStatus !== 'pausing');
    show('wfStopBtn', blocked);
    show('wfResumeBtn', wfStatus === 'paused' && wfRecoverable);
    show('wfRetryBtn', wfStatus === 'failed' && wfRetryable);
    show('wfApprovalBtn', wfStatus === 'awaiting_approval' && wfRecoverable);
    show('wfApprovalModal', wfStatus === 'awaiting_approval' && wfRecoverable);
    show('wfFollowBtn', wfView.pinned);
    show('wfRefresh', !!wfSessionId);
    show('wfResetBtn', !!wfSessionId && !wfRunning);
    show('wfTools', !!wfSessionId && !wfRunning && !!wfCompletedSteps.length);
    show('wfExports', readable && !wfRunning);
    show('wfStartBtn', !wfSessionId);
    show('wfSetup', !wfSessionId);
    const style = wfControls('wfLanguage');
    const parent = wfControls(wfSessionId ? 'quick-actions' : 'wfSettings');
    if (style && parent && style.parentElement !== parent) parent.appendChild(style);
    show('wfLayout', !!wfSessionId);
    show('wfProgress', !!wfSessionId);
    const valid = wfUploadedFiles.filter(f => f.parse_success).length;
    const invalid = wfUploadedFiles.length - valid;
    setLabel('wfFilesStatus', wfPendingUploads ? '资料正在上传和解析，请稍候…' :
        `已解析 ${valid} 份资料` + (invalid ? `，${invalid} 份不可用，请检查提示。` : ''));
    document.querySelectorAll('[data-workflow-action]').forEach(el => { el.disabled = workflowActionPending; });
    if (wfControls('wfOpenReport')) wfControls('wfOpenReport').href = '/report?session=' + encodeURIComponent(wfSessionId);
}

function workflowPath(sid) { return API + '/workflow/' + encodeURIComponent(sid); }

function setWorkflowLocation(id) {
    wfSessionId = id;
    if (id) sessionStorage.setItem(workflowSessionKey, id);
    else sessionStorage.removeItem(workflowSessionKey);
    if (location.href && history.replaceState) {
        const url = new URL(location.href);
        if (id) url.searchParams.set('session', id);
        else url.searchParams.delete('session');
        history.replaceState(history.state, '', url);
    }
}

function clearWorkflowView() {
    wfStatusController?.abort();
    wfView.reset();
    wfDeltaRenderer.reset();
    wfCursor = wfCurrentStep = wfSelectedStep = 0;
    wfStatus = '';
    wfRunning = wfRetryable = wfRecoverable = false;
    wfStepContents = {}; wfVersions = {}; wfEvidence = {}; wfComparisons = {}; wfDrafts = {}; wfValidation = {};
    wfApprovalStep = wfCoverage = wfDispo = wfConsistency = wfCritique = null;
    wfCompletedSteps = []; wfReviewSteps = []; wfCritiqueSwitches = {};
    wfEditMode = 'ai';
    setLabel('wfConnection', '');
    setLabel('wfWarnings', '');
    setLabel('wfSessionTitle', '配置评价任务，按步骤审阅项目资料与分析。');
    setLabel('wfUsage', '');
    setLabel('wfApprovalPreview', '');
    if (wfControls('wfApprovalFeedback')) wfControls('wfApprovalFeedback').value = '';
    wfControls('report-area')?.classList.add('hidden');
    if (wfControls('report-content')) wfControls('report-content').textContent = '';
    if (wfControls('wfContent')) wfControls('wfContent').innerHTML = '';
    window.WF_STREAM_ACTIVE = false;
}

function forgetWorkflow() {
    clearWorkflowView();
    setWorkflowLocation(null);
    if (wfControls('wfSetup')) wfControls('wfSetup').open = true;
    if (wfControls('wfProjectName')) wfControls('wfProjectName').value = '';
    wfUploadedFiles = [];
    ['img','pdf','doc'].forEach(renderWfFilesByType);
    updateWorkflowControls();
}

function prepareNewWorkflow() {
    if (wfRunning || workflowActionPending || stepChanges.size) return;
    if (['paused','awaiting_approval'].includes(wfStatus) &&
        !confirm('当前项目仍将保持暂停，可从“我的报告”重新打开。要开始其他评价吗？')) return;
    if (!discardWorkflowDrafts()) return;
    forgetWorkflow();
    wfControls('wfProjectName').focus();
}

function discardWorkflowDrafts() {
    rememberManualDraft();
    if (Object.keys(wfDrafts).length && !confirm('将丢弃尚未保存的步骤修改，确定继续吗？')) return false;
    return discardTools(wfControls('wfApprovalFeedback'));
}

function startWorkflow() {
    if (!getToken()) return showToast('请先登录', 'error');
    if (wfRunning || wfPendingUploads || workflowActionPending || ['paused','awaiting_approval'].includes(wfStatus)) return;
    const name = wfValue('wfProjectName').trim();
    const model = wfValue('wfModel');
    const mode = wfValue('wfMode', 'single');
    if (!name) { wfControls('wfProjectName').focus(); return showToast('请填写项目名称', 'error'); }
    if (!wfModels.some(m => m.model === model)) return showToast('请先选择可用模型', 'error');
    const secondary = wfValue('wfSecondary');
    if (mode !== 'single' && (!secondary || secondary === model)) return showToast('请选择另一个对比模型', 'error');
    if (['wfTempNumber','wfTopP'].some(key => {
        const field = wfControls(key);
        return field && !field.disabled && !field.reportValidity();
    })) return;
    const files = wfUploadedFiles.filter(file => file.parse_success);
    if (wfUploadedFiles.length && !files.length) return showToast('资料均无法读取，请更换后再启动。', 'error');
    if (wfUploadedFiles.length !== files.length && !confirm('将跳过未解析成功的材料。仅使用已解析的 ' + files.length + ' 份资料继续吗？')) return;
    if (!files.length && !confirm('尚未上传项目资料，项目事实和评分依据将缺失。确定只生成待核内容吗？')) return;
    if (!discardWorkflowDrafts()) return;
    clearWorkflowView();
    setWorkflowLocation(newWorkflowSession());
    wfRunning = true;
    wfStatus = 'created';
    const body = {
        session_id:wfSessionId, project_name:name, model_name:model, comparison_mode:mode,
        comparison_models:mode === 'single' ? [] : [secondary],
        project_type:wfValue('wfProjectType', '部门评价'), indicator_type:wfValue('wfIndicatorType', '项目支出指标体系'),
        perspective:wfValue('wfPerspective', 'management'), template:wfValue('wfTemplate', 'standard'),
        temperature_profile:wfValue('wfTemperature','normal'), temperature:Number(wfValue('wfTempNumber', '0.7')),
        top_p:Number(wfValue('wfTopP','0.9')), language_style:wfValue('language-style','中立'),
        use_rag:wfControls('wfUseRag').checked, require_approval:wfControls('wfRequireApproval').checked,
        file_paths:files.map(file => file.saved_name)
    };
    setLabel('wfSessionTitle', name);
    initWfStepper();
    updateWfStepper();
    updateWorkflowControls();
    wfControls('wfContent').innerHTML = '<div class="wf-empty"><h3>正在启动…</h3><p>正在准备本次评价资料</p></div>';
    invalidateProjectData();
    return observeWorkflow(body);
}

function initWfStepper() {
    const list = wfControls('wfStepperList');
    if (!list || list.children.length) return;
    for (let sn = 1; sn <= 14; sn++) {
        const row = document.createElement('button');
        row.type = 'button';
        row.id = 'wfStep' + sn;
        row.className = 'wf-step';
        row.innerHTML = `<span class="wf-step-dot">${sn}</span><span class="wf-step-name">${esc(C.STEP_NAMES[sn])}</span>`;
        row.onclick = () => selectWfStep(sn);
        list.appendChild(row);
    }
}

function wfStepStatus(sn) {
    if (wfCompletedSteps.includes(sn)) return 'done';
    if (sn !== wfCurrentStep) return 'pending';
    if (wfStatus === 'failed') return 'error';
    if (wfRunning) return 'doing';
    if (wfStatus === 'cancelled') return 'cancelled';
    return 'awaiting';
}

function revealReadingStep(force = false) {
    if (!wfSelectedStep) return;
    const list = wfControls('wfStepperList'), item = wfControls('wfStep' + wfSelectedStep);
    if (!list?.clientHeight || !item || (!force && list.dataset.visibleStep === String(wfSelectedStep))) return;
    list.dataset.visibleStep = String(wfSelectedStep);
    const bounds = list.getBoundingClientRect(), row = item.getBoundingClientRect();
    if (row.bottom > bounds.bottom || row.top < bounds.top) list.scrollTop += row.top - bounds.top - 8;
    if (row.right > bounds.right || row.left < bounds.left) list.scrollLeft += row.left - bounds.left - 8;
}

window.addEventListener('resize', () => revealReadingStep(true));

function updateWfStepper() {
    for (let n = 1; n <= 14; n++) {
        const el = wfControls('wfStep' + n);
        if (!el) continue;
        const status = wfStepStatus(n);
        const label = {pending:'未开始', doing:'正在生成', done:'已完成', awaiting:'暂停', error:'失败', cancelled:'已停止'};
        el.className = 'wf-step';
        el.classList.add(status);
        if (n === wfApprovalStep || wfReviewSteps.includes(n)) el.classList.add('approval');
        if (n === wfSelectedStep) el.classList.add('active');
        el.setAttribute('aria-pressed', String(n === wfSelectedStep));
        el.setAttribute('aria-label', '第 ' + n + ' 步 ' + C.STEP_NAMES[n] + ' ' + label[status]);
    }
    revealReadingStep();
    const done = wfCompletedSteps.length;
    const status = workflowStatusLabels[wfStatus] || wfStatus || '准备中';
    setLabel('wfProgressText', `完成 ${done} / 14 步 · ${status}` + (wfCurrentStep ? ' · ' + C.STEP_NAMES[wfCurrentStep] : ''));
    const bar = wfControls('wfProgressFill');
    if (bar) bar.style.width = Math.round(done / 14 * 100) + '%';
    if (wfControls('wfFollowBtn')) wfControls('wfFollowBtn').hidden = !wfView.pinned;
}

function wfBody() { return wfControls('wfContent')?.querySelector('.wf-content-body'); }

function selectWfStep(sn) {
    if (!Number.isInteger(Number(sn)) || sn < 1 || sn > 14) return;
    wfView.select(sn);
    drawEvaluation(Number(sn));
}

function followWorkflow() {
    const selected = wfView.follow();
    if (selected) drawEvaluation(selected);
}

// SSE 推进和断线恢复都要尊重用户上翻后正在阅读的步骤。
function advanceReadingView(step) {
    if (wfSelectedStep && step !== wfSelectedStep && !wfView.pinned &&
        !WorkflowController.shouldAutoFollow(wfBody())) {
        wfView.select(wfSelectedStep);
    }
    return wfView.advance(step);
}

function advanceWorkflow(step) {
    if (!step || step < wfCurrentStep || step > 14) return;
    const changed = step !== wfCurrentStep;
    wfCurrentStep = step;
    const target = advanceReadingView(step);
    if (target !== wfSelectedStep || (changed && target === step)) drawEvaluation(target);
    else updateWfStepper();
}

// 收到片段即写到相应步骤。只绘制当前阅读区未显示的新后缀，避免整篇重复写入。
let drawnLength = 0;
var wfDeltaRenderer = WorkflowController.createDeltaRenderer((sn, delta, replace) => {
    if (sn !== wfSelectedStep || wfStepStatus(sn) !== 'doing') return;
    const body = wfBody(), stream = body?.querySelector('.wf-stream-body');
    if (!stream) return;
    const follow = WorkflowController.shouldAutoFollow(body), top = body.scrollTop;
    body.querySelector('#wfStreamHint')?.remove();
    const content = wfStepContents[sn] || '';
    if (replace || !stream.append || content.length < drawnLength) stream.textContent = content;
    else if (drawnLength < content.length) stream.append(content.slice(drawnLength));
    drawnLength = content.length;
    body.scrollTop = follow ? body.scrollHeight : top;
});

function acceptWorkflowStep(data) {
    const sn = Number(data.step_number);
    if (!C.STEP_NAMES[sn] || (wfVersions[sn] || 0) > (data.version || 1)) return;
    wfDeltaRenderer.reset(sn);
    if (!wfCompletedSteps.includes(sn)) wfCompletedSteps.push(sn);
    if (typeof data.content === 'string') wfStepContents[sn] = data.content;
    wfVersions[sn] = data.version || 1;
    if (data.evidence) wfEvidence[sn] = data.evidence;
    if (data.comparison) wfComparisons[sn] = data.comparison;
    if (data.structured_status) wfValidation[sn] = data.structured_errors || [];
}

function handleSSEEvent(event) {
    if (!wfRunning || (event.session_id && event.session_id !== wfSessionId)) return;
    const sn = Number(event.step_number);
    switch (event.event) {
        case 'step_start':
        case 'token_delta':
            if (!C.STEP_NAMES[sn] || wfCompletedSteps.includes(sn) || sn < wfCurrentStep) return;
            if (wfStatus !== 'pausing') wfStatus = 'running';
            if (wfCurrentStep !== sn || !wfSelectedStep) advanceWorkflow(sn);
            if (event.event === 'token_delta') {
                const delta = event.delta || '';
                wfStepContents[sn] = (event.replace ? '' : wfStepContents[sn] || '') + delta;
                wfDeltaRenderer.push(sn, delta, !!event.replace);
            }
            return;
        case 'step_complete':
            if (!C.STEP_NAMES[sn] || (wfCompletedSteps.includes(sn) && (event.version || 1) <= (wfVersions[sn] || 1))) return;
            acceptWorkflowStep(event);
            if (sn > wfCurrentStep) advanceWorkflow(sn);
            if (sn === wfSelectedStep) drawEvaluation(sn);
            WBUI.announce('步骤' + sn + '已完成');
            break;
        case 'token_update':
            setLabel('wfUsage', (event.estimated ? '预计 ' : '') + Number(event.tokens_used || 0).toLocaleString() + ' Token');
            return;
        case 'warning':
            setLabel('wfWarnings', event.message);
            return;
        case 'questionnaire_ready':
            WBStore.invalidatePrefix('questionnaires');
            setLabel('wfWarnings', '指标已生成，可在问卷调查中查看或发布。');
            return;
        case 'approval_required':
        case 'waiting_approval':
            wfApprovalStep = Number(event.approval_step || sn);
            wfStatus = 'awaiting_approval';
            wfRecoverable = true;
            wfRunning = false;
            renderApproval(event.content_preview);
            break;
        case 'paused':
            wfRunning = false;
            wfStatus = 'paused';
            wfRecoverable = true;
            break;
        case 'complete':
            wfStatus = 'completed';
            wfRunning = false;
            showToast('本次评价已完成');
            break;
        case 'error':
            wfRunning = false;
            wfStatus = event.status === 'cancelled' ? 'cancelled' : 'failed';
            setLabel('wfConnection', event.message || '工作流未完成，请查看当前步骤。');
            break;
        default:
            return;
    }
    if (!wfRunning) {
        if (wfSelectedStep) drawEvaluation(wfSelectedStep);
        invalidateProjectData();
        window.WF_STREAM_ACTIVE = false;
        refreshTokenDisplay();
    }
    updateWorkflowControls();
    updateWfStepper();
}

function renderApproval(preview) {
    if (!wfApprovalStep) return;
    setLabel('wfApprovalTitle', '请审核第 ' + wfApprovalStep + ' 步 · ' + C.STEP_NAMES[wfApprovalStep]);
    setLabel('wfApprovalPreview', preview || wfStepContents[wfApprovalStep]?.slice(0, 300) || '请查看本步骤正文。');
}

function applyWorkflowStatus(data) {
    if (data.session_id && wfSessionId !== data.session_id) return;
    if (data.status === 'not_found') {
        forgetWorkflow();
        return showToast(data.recovery_message || '该项目不存在或当前账号无权查看。', 'error');
    }
    const signature = () => [wfSelectedStep, wfStepStatus(wfSelectedStep), wfStepContents[wfSelectedStep],
        wfVersions[wfSelectedStep], wfRunning, wfReviewSteps.join(','), wfApprovalStep,
        JSON.stringify(wfComparisons[wfSelectedStep]), JSON.stringify(wfEvidence[wfSelectedStep]),
        JSON.stringify([wfValidation[wfSelectedStep],wfCritique, wfDispo, wfCoverage, wfConsistency])].join('|');
    const previous = signature();
    const wasRunning = wfRunning;
    wfStatus = data.status;
    wfRunning = wfActiveStates.includes(wfStatus);
    wfRecoverable = !!data.resumable;
    wfRetryable = !!data.retryable;
    wfCursor = Number(data.event_cursor) || 0;
    wfCompletedSteps = (data.completed_steps || []).map(Number);
    for (const step of data.step_summaries || []) acceptWorkflowStep(step);
    const live = data.live_step;
    if (live && !wfCompletedSteps.includes(Number(live.step_number))) {
        wfStepContents[Number(live.step_number)] = live.content || '';
    }
    wfCurrentStep = Number(live?.step_number || data.current_step || wfCompletedSteps.at(-1)) || 0;
    wfReviewSteps = data.review_steps || [];
    wfCoverage = data.document_coverage?.total_chars ? data.document_coverage : null;
    wfConsistency = data.consistency?.checked ? data.consistency : null;
    wfDispo = data.score_disposition?.total ? data.score_disposition : null;
    wfCritique = data.critique || (data.step9_critique ? {'9':data.step9_critique} : null);
    wfCritiqueSwitches = data.critique_switches || {};
    wfApprovalStep = data.requires_approval ? Number(data.approval_step) : null;
    if (wfApprovalStep) renderApproval();
    if (data.project_name) setLabel('wfSessionTitle', data.project_name);
    if (wasRunning && !wfRunning) {
        invalidateProjectData();
        refreshTokenDisplay();
    }
    if (data.recovery_message || wfStatus !== 'failed') setLabel('wfConnection', data.recovery_message || '');
    const notes = [...(data.errors || []), ...(data.warnings || [])].slice(-4);
    if (wfReviewSteps.length) notes.push('待复核步骤 ' + wfReviewSteps.join('、'));
    setLabel('wfWarnings', notes.join('。'));
    const target = advanceReadingView(wfCurrentStep);
    if (target && (target !== wfSelectedStep || signature() !== previous)) drawEvaluation(target);
    if (Number.isFinite(data.tokens_used)) {
        setLabel('wfUsage', '已记录 ' + data.tokens_used.toLocaleString() + ' Token');
    } else if (!wfRunning) {
        setLabel('wfUsage', '暂无上报用量');
    }
    if (!target && !wfRunning) setLabel('wfContent', data.recovery_message || '当前没有已完成的步骤。');
    updateWorkflowControls();
    updateWfStepper();
}

function workflowFetch(url, options) {
    return WBApi.raw(options.method || 'GET', url, options.body, {
        signal:options.signal, headers:options.headers, retries:0, dedupe:false, timeout:60000
    });
}

function monitorWorkflow() {
    wfStatusController?.abort();
    const sid = wfSessionId, controller = wfStatusController = new AbortController();
    const current = () => !controller.signal.aborted && wfSessionId === sid;
    return {sid, current, signal:controller.signal, disconnect(error) {
        if (current()) setLabel('wfConnection', '连接中断，正在恢复进度。' + (error?.message || ''));
    }};
}

async function restoreWorkflow(once = true) {
    if (!wfSessionId) return;
    const {sid, signal, current, disconnect} = monitorWorkflow();
    window.WF_STREAM_ACTIVE = false;
    let failed = false;
    const data = await watchWorkflowStatus(sid, workflowFetch, status => {
        if (current()) applyWorkflowStatus(status);
    }, error => { failed = true; disconnect(error); }, signal, {once});
    if (!current() || !once) return;
    if (failed) return restoreWorkflow(false);
    if (data && wfActiveStates.includes(data.status)) return observeWorkflow();
}

async function observeWorkflow(body) {
    const {sid, signal, current, disconnect} = monitorWorkflow();
    window.WF_STREAM_ACTIVE = true;
    try {
        const state = await WorkflowController.streamWorkflow({
            request:workflowFetch, url:API + '/workflow/start-stream', body, resumeOnly:!body,
            sessionId:sid, signal, lastEventId:wfCursor, onDisconnect:disconnect,
            onEvent(event) {
                if (!current()) return;
                setLabel('wfConnection', '');
                handleSSEEvent(event);
            }
        });
        if (!current()) return;
        wfCursor = state.lastEventId;
        return restoreWorkflow(!!state.terminal);
    } catch (error) {
        if (!current()) return;
        window.WF_STREAM_ACTIVE = false;
        if (body && error.status >= 400 && error.status < 500 && error.status !== 409) {
            clearWorkflowView();
            setWorkflowLocation(null);
            updateWorkflowControls();
            return showApiError(error, {action:'启动工作流'});
        }
        disconnect(error);
        return restoreWorkflow(false);
    }
}

function showWorkflowApproval() {
    if (wfApprovalStep) {
        selectWfStep(wfApprovalStep);
        const body = wfBody();
        if (body) body.scrollTop = 0;
    }
    wfControls('wfApprovalFeedback')?.focus();
}

function approveWorkflow(approved) {
    const feedback = wfValue('wfApprovalFeedback').trim();
    if (!approved && !feedback) return showToast('请说明需要重新生成的内容。', 'error');
    return runWorkflowAction('approve', {approved, feedback, approval_step:wfApprovalStep, background:true});
}

async function runWorkflowAction(action, fields = {}) {
    if (!wfSessionId || workflowActionPending) return;
    if (stepChanges.size || activeTools.size || fetchingScores || scoreForm?.saving) return showToast('请等待当前操作完成。','error');
    if (action === 'stop' && !confirm('确定停止当前工作流吗？停止后保留已完成的内容。')) return;
    rememberManualDraft();
    if (action !== 'stop' && (Object.keys(wfDrafts).length || toolChanges())) {
        return showToast('请先保存或放弃本地修改，再继续工作流。', 'error');
    }
    const sid = wfSessionId;
    workflowActionPending = true;
    updateWorkflowControls();
    try {
        const pathAction = ['stop','resume','pause'].includes(action);
        const path = pathAction ? workflowPath(sid) + '/' + action : API + '/workflow/' + action;
        const result = await WBApi.post(path, pathAction ? null : {session_id:sid, ...fields}, {long:true});
        if (sid !== wfSessionId) return;
        if (!result.success) throw new Error(result.message || '当前操作未被确认');
        if (action === 'pause') {
            wfStatus = 'pausing';
            showToast('已请求暂停，当前步骤结束后生效。');
            return;
        }
        if (action === 'approve') wfControls('wfApprovalFeedback').value = '';
        invalidateProjectData();
    } catch (error) {
        if (sid === wfSessionId) showApiError(error);
    } finally {
        workflowActionPending = false;
        updateWorkflowControls();
        updateWfStepper();
    }
    if (sid === wfSessionId) return restoreWorkflow();
}

function stopWorkflow() { return runWorkflowAction('stop'); }

function exportStep(step, format, button) {
    if (wfSessionId && wfStepContents[step]) return exportExistingReport(wfSessionId, format, button, step);
    showToast('此步骤没有可导出的正文。', 'error');
}

async function exportReport(format, button) {
    if (exporting || !wfSessionId) return;
    exporting = true;
    try { await exportExistingReport(wfSessionId, format, button); }
    finally { exporting = false; }
}
