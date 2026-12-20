/* Performance Eval Agent · 工作流页脚本
 * 从 index.html 抽出来单独托管：页面是 no-store，脚本走 /static 可协商缓存。
 */
    // ══════════════════════════════════════
    //  State
    // ══════════════════════════════════════
    const API = '/api/agent';
    // 连接建立后由控制器处理心跳。重连只读当前会话，不共享同一个 Response。
    function authFetch(url, options = {}) {
        return WBApi.raw(options.method || 'GET', url, options.body, {
            headers: options.headers,
            signal: options.signal,
            timeout: WorkflowController.HEARTBEAT_TIMEOUT,
            dedupe: false,
            retries: 0,
        });
    }
    const STEPS = APP_CONFIG.steps.shortNames;
    let sessionId = null;
    function activeToolSession() { return sessionId; }
    window.addEventListener('workflow-updated', event => {
        if (sessionId === event.detail && !isRunning) pollStatus(true);
    });
    let workflowStreamController = null;
    let isRunning = false;
    let completedSteps = new Set();
    // 每个步骤的状态（pending/running/awaiting/completed/error）。
    // 以前只有 completedSteps 一个 Set，于是「正在运行」只存在于两处 DOM 补丁里，
    // pollStatus 每 5 秒全量重画一次就把它抹成未运行（用户报的就是这个）。
    let stepStates = {};
    let currentApprovalStep = null;
    let workflowStepResults = {};
    // 问卷提示不是 14 个步骤之一，但它也要活过 renderStepList()；
    // 存成 HTML 片段，由 renderStepList 补在末尾（原来直接 appendChild，一次轮询就没了）
    let questionnairePromptHtml = null;
    let questionnairePromptDone = false;
    let uploadedFiles = [];
    let pendingUploads = 0;
    let reportRevision;
    let exporting = false;

    // ── 登录校验 + 自动携带认证Token ──
    if (!WBApi.getToken()) {
        window.location.href = '/login?redirect=' + encodeURIComponent(WBApi.safeRedirect(location.pathname + location.search));
    }
    document.addEventListener('DOMContentLoaded', () => {
        if (!WBApi.getToken()) return;
        window.addEventListener('beforeunload', event => {
            if (!toolChanges()) return;
            event.preventDefault();
            event.returnValue = '';
        });
        setupUpload();
        loadModels();
        applyProfile();
        document.getElementById('start-btn').addEventListener('click', startWorkflow);
        document.getElementById('stop-btn').addEventListener('click', stopWorkflow);
        sessionId = new URLSearchParams(location.search).get('session') || sessionStorage.getItem(workflowSessionKey);
        if (sessionId && !/^[A-Za-z0-9_-]{1,100}$/.test(sessionId)) {
            clearSessionReference();
            setWorkflowStatus('not_found', { recovery_message: '会话 ID 格式无效，请从我的报告重新打开。' });
        }
        if (sessionId) {
            if (window.matchMedia?.('(max-width: 900px)').matches) document.getElementById('project-settings').open = false;
            setWorkflowStatus('created');
            pollStatus();
        }
        window.addEventListener('pagehide', stopObservation);
        window.addEventListener('pageshow', event => { if (event.persisted && sessionId) pollStatus(); });
    });

    // ══════════════════════════════════════
    //  File Upload
    // ══════════════════════════════════════
    function setupUpload() {
        const dropzone = document.getElementById('dropzone');
        const input = document.getElementById('file-input');

        dropzone.addEventListener('click', e => { if (e.target !== input) input.click(); });
        dropzone.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                input.click();
            }
        });
        input.accept = UPLOAD_TYPE_MAP.all.accept;
        dropzone.addEventListener('dragover', e => { e.preventDefault(); dropzone.classList.add('drag-over'); });
        dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag-over'));
        dropzone.addEventListener('drop', e => {
            e.preventDefault();
            dropzone.classList.remove('drag-over');
            handleFiles(e.dataTransfer.files);
        });
        input.addEventListener('change', () => {
            const files = [...input.files];
            input.value = '';
            handleFiles(files);
        });
    }

    // 分类上传标签切换
    let currentUploadTab = 'all';
    const UPLOAD_TYPE_MAP = {
        'all':   { accept: '.pdf,.doc,.docx,.xls,.xlsx,.jpg,.jpeg,.png,.bmp,.txt,.csv', hint: '拖拽文件或点击上传', types: 'PDF/Word/Excel/图片/TXT' },
        'word':  { accept: '.doc,.docx', hint: '上传Word文档', types: '.doc / .docx' },
        'excel': { accept: '.xls,.xlsx', hint: '上传Excel表格', types: '.xls / .xlsx' },
        'pdf':   { accept: '.pdf', hint: '上传PDF文件', types: '.pdf' },
        'image': { accept: '.jpg,.jpeg,.png,.bmp', hint: '上传图片文件', types: 'JPG/PNG/BMP' },
    };

    function switchUploadTab(type, btn) {
        currentUploadTab = type;
        // 更新按钮样式
        document.querySelectorAll('[id^="upload-tab-"]').forEach(b => {
            b.style.background = '';
            b.style.color = '';
        });
        btn.style.background = 'var(--accent)';
        btn.style.color = '#000';
        // 更新文件输入accept
        const input = document.getElementById('file-input');
        const cfg = UPLOAD_TYPE_MAP[type] || UPLOAD_TYPE_MAP['all'];
        input.accept = cfg.accept;
        document.getElementById('upload-hint').textContent = cfg.hint;
        document.getElementById('upload-types').textContent = cfg.types;
    }

    async function handleFiles(files) {
        if (!files.length) return;
        if (files.length > 10) {
            showToast('每批最多上传 10 个文件，请分批选择。', 'error');
            return;
        }
        const btn = document.getElementById('start-btn');
        const status = document.getElementById('upload-status');
        pendingUploads++;
        btn.disabled = true;
        status.textContent = '正在上传资料…';
        try {
            const payload = new FormData();
            for (const f of files) payload.append('files', f);
            const response = await WBApi.upload('/api/agent/upload/batch', payload);
            if (!response.success || !Array.isArray(response.data?.uploaded)) {
                throw new Error(response.detail || response.message || '未收到服务器确认');
            }
            response.data.uploaded.forEach(result => {
                const file = { ...result, file_path: result.saved_name || result.file_path };
                if (file.parse_success === false || !file.file_path) {
                    showToast(file.original_name + ' 未加入工作流，' + (file.parse_error || '未解析到文字'), 'error');
                    return;
                }
                uploadedFiles.push(file);
                addFileTag(file);
            });
            for (const failure of response.data.errors || []) {
                showToast([failure.filename, failure.error || '上传失败'].filter(Boolean).join(' · '), 'error');
            }
        } catch (error) {
            showToast('上传失败，' + error.message, 'error');
        } finally {
            pendingUploads--;
            btn.disabled = !!pendingUploads || isRunning;
            updateUploadStatus();
        }
    }

    function updateUploadStatus() {
        const status = document.getElementById('upload-status');
        status.textContent = pendingUploads ? '正在上传资料…'
            : (uploadedFiles.length ? '下次启动将使用 ' + uploadedFiles.length + ' 份资料' : '尚未选择资料');
    }

    function addFileTag(file) {
        const list = document.getElementById('file-list');
        const tag = document.createElement('span');
        tag.className = 'file-tag';
        const label = document.createElement('span');
        label.textContent = file.original_name + (file.content_length ? " · " + file.content_length + " 字" : "");
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = '✕';
        remove.setAttribute('aria-label', '从本次工作流移除 ' + file.original_name);
        remove.addEventListener('click', () => removeFile(file.file_path, tag));
        tag.append(label, remove);
        list.appendChild(tag);
    }

    function removeFile(path, el) {
        uploadedFiles = uploadedFiles.filter(f => f.file_path !== path);
        el.remove();
        updateUploadStatus();
    }

    // ══════════════════════════════════════
    //  SSE Workflow
    // ══════════════════════════════════════
    let modelsLoading = false;
    let models = [];

    async function loadModels() {
        if (modelsLoading) return;
        modelsLoading = true;
        const select = document.getElementById('model-select');
        const status = document.getElementById('model-status');
        const previous = select.value;
        status.textContent = '正在加载可用模型…';
        select.disabled = true;
        try {
            const { data } = requireSuccess(await WBApi.get('/api/client/ai/models'));
            models = (data.models || []).filter(item => !!item.model && item.configured !== false);
            if (!models.length) throw new Error('暂无可用模型，请联系管理员检查配置。');
            const choices = models.map(model => model.model);
            const value = choices.includes(previous) ? previous
                : (choices.includes(data.default_model) ? data.default_model : choices[0]);
            select.innerHTML = models.map(item =>
                `<option value="${esc(item.model)}">${esc(item.model)}${item.provider ? ' · ' + esc(item.provider) : ''}</option>`
            ).join('');
            select.value = value;
            select.disabled = false;
            status.textContent = '已加载 ' + choices.length + ' 个可用模型';
        } catch (error) {
            select.innerHTML = '<option value="">模型不可用</option>';
            models = [];
            status.textContent = error.message;
        } finally {
            modelsLoading = false;
            updateComparisonModels();
        }
    }

    function updateComparisonModels() {
        const primary = document.getElementById('model-select').value;
        const second = document.getElementById('comparison-model');
        const previous = second.value;
        const choices = models.filter(model => model.model !== primary);
        document.getElementById('compare-settings').hidden =
            document.getElementById('comparison-mode').value !== 'multi_compare';
        second.innerHTML = choices.map(item =>
            `<option value="${esc(item.model)}">${esc(item.model)}</option>`
        ).join('') || '<option value="">需要另一个可用模型</option>';
        second.disabled = !choices.length;
        if (choices.some(item => item.model === previous)) second.value = previous;
    }

    const normalParams = ['0.7', '0.9'];

    function applyProfile() {
        const profile = document.getElementById('temp-profile').value;
        const preset = { precise: ['0.3', '0.5'], creative: ['0.9', '0.95'] }[profile];
        ['temperature', 'top-p'].forEach((name, i) => {
            const field = document.getElementById(name);
            if (!field.disabled && field.value !== '') normalParams[i] = field.value;
            field.disabled = !!preset;
            field.value = (preset || normalParams)[i];
        });
    }

    function startWorkflow() {
        const nameInput = document.getElementById('project-name');
        const projectName = nameInput.value.trim();
        const modelName = document.getElementById('model-select').value;
        const tempProfile = document.getElementById('temp-profile').value;
        const compMode = document.getElementById('comparison-mode').value;
        const useRag = document.getElementById('use-rag').checked;

        if (isRunning || pendingUploads) return;
        if (!projectName || !nameInput.reportValidity()) {
            nameInput.focus();
            showToast('请填写项目名称。', 'error');
            return;
        }
        if (modelsLoading || !modelName || !models.some(item => item.model === modelName)) {
            showToast('请先加载并选择可用模型。', 'error');
            return;
        }
        const secondary = document.getElementById('comparison-model').value;
        if (compMode === 'multi_compare' && (!secondary || secondary === modelName)) {
            showToast('多模型对比需要两个不同的可用模型。', 'error');
            return;
        }
        const params = ['temperature', 'top-p'].map(name => document.getElementById(name));
        if (params.some(field => !field.disabled && !field.reportValidity())) return;
        if (!uploadedFiles.length && !confirm('尚未上传可用的项目资料，项目事实和评分依据将缺失。确定只生成待核内容吗？')) return;
        if (!discardTools(document.getElementById('approval-feedback'))) return;

        beginSessionView();
        sessionId = newWorkflowSession();
        sessionStorage.setItem(workflowSessionKey, sessionId);
        window.history?.replaceState(null, '', '/workflow?session=' + encodeURIComponent(sessionId));
        document.getElementById('active-project').textContent = projectName;
        setWorkflowStatus('created');
        renderStepList();
        updateProgressBar();
        if (window.matchMedia?.('(max-width: 900px)').matches) {
            document.getElementById('project-settings').open = false;
            document.getElementById('status-title').scrollIntoView({ block: 'start' });
        }
        const body = {
            session_id: sessionId,
            require_approval: document.getElementById('require-approval').checked,
            project_name: projectName,
            project_type: document.getElementById('project-type').value,
            perspective: document.getElementById('perspective').value,
            template: document.getElementById('report-template').value,
            file_paths: uploadedFiles.map(f => f.file_path),
            model_name: modelName,
            comparison_models: compMode === 'multi_compare' ? [modelName, secondary] : undefined,
            indicator_type: document.getElementById('indicator-type').value,
            temperature: Number(params[0].value), top_p: Number(params[1].value),
            temperature_profile: tempProfile,
            comparison_mode: compMode,
            use_rag: useRag,
            language_style: document.getElementById('language-style').value,
        };

        return observeSession(body);
    }

    let publishingQuestionnaire = false;

    function showQuestionnairePrompt() {
        if (questionnairePromptHtml) return;
        questionnairePromptHtml = `
            <span class="step-dot awaiting"></span>
            <span style="flex:1;">调查问卷</span>
            <button class="btn btn-accent btn-sm" onclick="event.stopPropagation();generateQuestionnaire()">查看或生成</button>
        `;
        renderStepList();
    }

    async function generateQuestionnaire() {
        if (!sessionId || publishingQuestionnaire) return;
        const sid = sessionId;
        publishingQuestionnaire = true;
        try {
            let data = await readProjectQuestionnaire(sid);
            const published = data.published !== false;
            if (!published) {
                if (sid !== sessionId || !confirm('当前工作流还没有问卷。要根据最新指标生成并发布吗？')) return;
                const response = await WBApi.post(API + '/workflow/questionnaire', { session_id: sid, max_questions: 30 });
                data = requireSuccess(response).data;
            }
            if (sid !== sessionId) return;
            const questions = data?.questionnaire;
            if ((data?.session_id && data.session_id !== sid) || !Array.isArray(questions) || !questions.length) {
                throw new Error('当前指标中没有可用于问卷的题目');
            }
            const version = data.questionnaire_version;
            const url = '/questionnaire?session=' + encodeURIComponent(sid)
                + (version ? '&version=' + encodeURIComponent(version) : '');
            questionnairePromptDone = true;
            questionnairePromptHtml = `
                <span class="step-dot completed"></span>
                <span>调查问卷（${questions.length} 题${data.is_submitted ? '，已提交' : ''}）</span>
                <a class="btn btn-sm" href="${esc(url)}">打开问卷</a>
            `;
            renderStepList();
            document.getElementById('questionnaire-prompt-row')?.scrollIntoView({ block: 'nearest' });
            showToast((published ? '已发布的问卷共 ' : '已生成问卷，共 ') + questions.length + ' 题');
        } catch (error) {
            if (sid === sessionId) showToast('问卷加载失败，' + error.message, 'error');
        } finally {
            publishingQuestionnaire = false;
        }
    }

    function showApprovalPanel(event) {
        if (currentApprovalStep !== event.step_number) document.getElementById('approval-feedback').value = '';
        currentApprovalStep = event.step_number;
        const panel = document.getElementById('approval-panel');
        panel.classList.remove('hidden');
        document.getElementById('approval-step-name').textContent =
            `Step ${event.step_number} — ${event.step_name}`;
        document.getElementById('approval-preview').textContent =
            event.content_preview || '(暂无预览)';
    }

    let workflowActionPending = false;

    async function doApprove(approved) {
        if (workflowActionPending || !currentApprovalStep || !approvalAvailable) return;
        const input = document.getElementById('approval-feedback');
        if (!approved && !input.value.trim()) {
            input.focus();
            showToast('请说明需要重新生成的内容。', 'error');
            return;
        }
        const step = currentApprovalStep;
        const saved = await workflowAction('approve', {
            approved, feedback: input.value.trim(), background: true, approval_step: step
        });
        if (saved && currentApprovalStep === step) {
            currentApprovalStep = null;
            input.value = '';
            document.getElementById('approval-panel').classList.add('hidden');
        }
    }

    async function workflowAction(action, fields = {}) {
        if (workflowActionPending || !sessionId) return false;
        if (!['pause','stop'].includes(action)) {
            if (activeTools.size || scoreForm?.saving || fetchingScores) {
                showToast('工具箱正在处理请求，请稍后再试。', 'error');
                return false;
            }
            if (toolChanges()) {
                showToast('请先保存或放弃工具箱中的修改，再继续工作流。', 'error');
                return false;
            }
        }
        const sid = sessionId;
        const controls = document.querySelectorAll('#approval-panel button, #approval-feedback, [data-workflow-action]');
        workflowActionPending = true;
        controls.forEach(control => { control.disabled = true; });
        try {
            const pathAction = ['pause', 'resume', 'stop'].includes(action);
            const path = API + '/workflow/' + (pathAction ? encodeURIComponent(sid) + '/' : '') + action;
            const response = await WBApi.post(path, pathAction ? null : { session_id: sid, ...fields }, { long: true });
            if (!response.success) throw new Error(response.detail || response.message || '服务器未确认请求');
            if (sid !== sessionId) return false;
            if (action === 'pause') {
                if (observing(workflowStatus)) setWorkflowStatus('pausing');
                showToast(response.message || '已申请在本步骤结束后暂停。', 'info');
                return true;
            }
            stopObservation();
            deltaRenderer.reset();
            if (action === 'retry') {
                drafts.clear();
                const step = Number(response.data?.current_step);
                if (step) stepStates[step] = 'running';
            }
            setWorkflowStatus(response.data?.status || (action === 'stop' ? 'cancelled' : 'running'));
            pollStatus();
            return true;
        } catch (error) {
            if (sid === sessionId) showToast(error.message, 'error');
            return false;
        } finally {
            workflowActionPending = false;
            controls.forEach(control => { control.disabled = false; });
        }
    }

    function retryWorkflow() {
        return workflowAction('retry');
    }

    // 列表由步骤状态驱动。每次进度更新只刷新单行，保留键盘焦点。
    function renderStepList() {
        const container = document.getElementById('step-list');
        if (container.querySelector?.('.step-row')) {
            Object.keys(STEPS).forEach(paintStepRow);
        } else {
            container.innerHTML = Object.entries(STEPS).map(([num, name]) => {
                const n = Number(num);
                const status = stepStates[n] || 'pending';
                return `<button class="step-row ${status}" id="step-${n}" onclick="showWorkflowStep(${n})"
                    aria-label="步骤 ${n} ${name} ${WorkflowSteps.stepLabel(status)}">
                    <span class="step-dot ${status}"></span>
                    <span class="step-number">${String(num).padStart(2, '0')}</span>
                    <span>${name}</span>
                    <span class="step-icon" style="margin-left:auto;">${WorkflowSteps.stepIcon(status)}</span>
                </button>`;
            }).join('');
        }
        const old = document.getElementById('questionnaire-prompt-row');
        if (!questionnairePromptHtml) old?.remove();
        else {
            const row = old || document.createElement('div');
            row.id = 'questionnaire-prompt-row';
            row.className = 'step-row ' + (questionnairePromptDone ? 'completed' : 'awaiting');
            row.style.flexWrap = 'wrap';
            if (row.innerHTML !== questionnairePromptHtml) row.innerHTML = questionnairePromptHtml;
            row.onclick = questionnairePromptDone ? null : generateQuestionnaire;
            if (!old) container.appendChild(row);
        }
        paintSelection();
    }

    /* 只改一行，不重画整表（重画会丢焦点、丢滚动位置） */
    function paintStepRow(stepNo) {
        const el = document.getElementById('step-' + stepNo);
        if (!el) return;
        const status = stepStates[stepNo] || 'pending';
        el.className = `step-row ${status}`;
        el.setAttribute('aria-label', '步骤 ' + stepNo + ' ' + STEPS[stepNo] + ' ' + WorkflowSteps.stepLabel(status));
        const dot = el.querySelector('.step-dot');
        if (dot) dot.className = `step-dot ${status}`;
        const icon = el.querySelector('.step-icon');
        if (icon) icon.textContent = WorkflowSteps.stepIcon(status);
    }

    function updateStepStatus(stepNo, status, name) {
        const next = WorkflowSteps.mergeStatus(stepStates[stepNo], status);
        stepStates[stepNo] = next;
        if (document.getElementById('step-' + stepNo)) paintStepRow(stepNo);
        else renderStepList();
    }

    function updateProgressBar() {
        const count = completedSteps.size;
        const pct = Math.round((count / 14) * 100);
        document.getElementById('progress-bar').style.width = pct + '%';
        document.getElementById('progress-track').setAttribute('aria-valuenow', String(count));
        document.getElementById('progress-text').textContent = `${count} / 14`;
    }

    // ══════════════════════════════════════
    //  Alerts
    // ══════════════════════════════════════
    function showAlert(type, messages) {
        const area = document.getElementById('alerts-area');
        messages.forEach(msg => {
            const div = document.createElement('div');
            div.className = `card ${type === 'error' ? 'btn-danger' : ''}`;
            div.style.cssText = `margin:4px 0; padding:8px 12px; font-size:0.85rem; color:${type === 'error' ? '#ef4444' : '#f59e0b'};`;
            div.textContent = (type === 'error' ? '❌ ' : '⚠️ ') + msg;
            area.appendChild(div);
            setTimeout(() => div.remove(), 8000);
        });
    }

    // ══════════════════════════════════════
    //  Export
    // ══════════════════════════════════════
    async function exportReport(format, step) {
        if (!sessionId || exporting) return;
        if (toolChanges() || activeTools.size || scoreForm?.saving) {
            showToast('请先完成工具箱操作并保存更改，再导出。', 'error');
            return;
        }
        const sid = sessionId;
        exporting = true;
        document.querySelectorAll('[data-export]').forEach(button => { button.disabled = true; });
        try {
            const name = await downloadGeneratedReport(sid, format, reportRevision, step);
            if (sessionId === sid) showToast('已开始下载 ' + name);
        } catch (error) {
            if (sessionId === sid) showToast('导出失败，' + error.message, 'error');
        } finally {
            exporting = false;
            document.querySelectorAll('[data-export]').forEach(button => { button.disabled = false; });
        }
    }

    function showToast(msg, type = 'success') {
        const container = document.getElementById('toast-container');
        const t = document.createElement('div');
        t.className = `toast toast-${type}`;
        t.textContent = msg;
        container.appendChild(t);
        setTimeout(() => t.remove(), 4000);
    }

    renderStepList();
