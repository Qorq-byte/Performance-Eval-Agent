/* 工具箱操作与当前会话绑定，重复点击不会重复提交。 */
const activeTools = new Set();
let templateContext = null;
let indicatorVersion;
let deductionVersion;
let manualProblems = [];
let deductionPoints = [];
let deductionsDirty = false;
let styleDirty = false;

function showTool(id) {
    const panel = document.getElementById(id);
    panel.classList.remove('hidden');
    panel.scrollIntoView({ block: 'nearest' });
}

function toolChanges() {
    return hasScoreChanges() || sectionsDirty || moduleChanged() || deductionsDirty || styleDirty;
}

function discardTools(feedback) {
    if (activeTools.size || scoreForm?.saving || fetchingScores || exporting || workflowActionPending) {
        showToast('当前操作尚未结束，请稍后再启动。', 'error');
        return false;
    }
    if (toolChanges() && !confirm('新工作流会丢弃工具箱中未保存的更改。确定继续吗？')) return false;
    resetWorkflowTools(feedback);
    return true;
}

function resetWorkflowTools(feedback) {
    resetScoreForm();
    sectionsDirty = deductionsDirty = styleDirty = false;
    moduleState = sectionSource = null;
    indicatorVersion = deductionVersion = reportRevision = undefined;
    manualProblems = [];
    deductionPoints = [];
    templateContext = null;
    document.getElementById('template-name').value = '';
    document.getElementById('template-type').value = '';
    reportSections = [];
    showAssemblyDraft('');
    document.getElementById('manual-problem-input').value = '';
    if (feedback) feedback.value = '';
    document.getElementById('report-title').textContent = '最终报告预览';
    document.querySelectorAll('[data-tool-panel]').forEach(panel => panel.classList.add('hidden'));
}

async function runTool(group, operation, task, { replacingIndicators = false } = {}) {
    if (!activeToolSession() || activeTools.has(group)) return;
    const sid = activeToolSession();
    let selector = '[data-tool="' + group + '"]';
    if (replacingIndicators) {
        if (['templates', 'reorder', 'deductions'].some(key => activeTools.has(key))) {
            showToast('请先等待指标或扣分点操作完成。', 'error');
            return;
        }
        selector += ', [data-tool="templates"], [data-tool="reorder"], [data-tool="deductions"]';
    }
    const controls = [...document.querySelectorAll(selector)].filter(control => !control.disabled);
    if (replacingIndicators) controls.push(document.getElementById('score-rows'));
    activeTools.add(group);
    controls.forEach(control => { control.disabled = true; });
    try {
        await task(sid);
    } catch (error) {
        if (sid === activeToolSession()) {
            let message = operation + '失败，' + error.message;
            if (group === 'templates' && error.status === 409) message += '。请核对评分并重新打开模板库。';
            showToast(message, 'error');
            if (group === 'assembly' || group === 'modules') {
                const status = document.getElementById(group === 'assembly' ? 'order-status' : 'module-status');
                status.textContent = message + (error.status === 409 ? '。请保留本地修改，再重新加载。' : '');
            }
        }
    } finally {
        activeTools.delete(group);
        controls.forEach(control => { control.disabled = false; });
    }
}

function notifyToolChange(sid) {
    if (sid !== activeToolSession() || !window.dispatchEvent) return;
    window.dispatchEvent(new CustomEvent('workflow-updated', { detail: sid }));
}

function refreshToolUsage(sid) {
    if (sid !== activeToolSession()) return;
    notifyToolChange(sid);
    if (typeof refreshTokenDisplay === 'function') refreshTokenDisplay();
}

function requireSuccess(response) {
    if (!response?.success) throw new Error(response?.detail || response?.message || '服务器未确认操作');
    return response;
}

async function readTool(sid, method) {
    return requireSuccess(await WBApi.get(API + '/workflow/' + encodeURIComponent(sid) + '/' + method));
}

// 仅项目端可探测是否允许首次发布。公开填写页始终读取指定的已发布版本。
async function readProjectQuestionnaire(sid, signal) {
    const url = '/api/agent/workflow/' + encodeURIComponent(sid) + '/questionnaire?allow_unpublished=true';
    try {
        const {data} = requireSuccess(await WBApi.get(url, { signal, dedupe:false }));
        if (!data || (data.session_id && data.session_id !== sid)) throw new Error('未收到当前项目的问卷');
        return data;
    } catch (error) {
        // 旧服务还没有 published 标记。其他 404 也可能表示无权限，不能据此创建问卷。
        const legacy = ['问卷不存在或尚未生成', '问卷尚未生成', '尚未发布', '未发布'];
        if (error.status === 404 && legacy.includes(error.message)) return {published:false};
        throw error;
    }
}

async function postTool(sid, method, body) {
    const result = requireSuccess(await WBApi.post(API + '/workflow/' + method, { session_id: sid, ...body }, { long: true }));
    if (!['templates/save', 'export-style', 'set-language-style'].includes(method)) notifyToolChange(sid);
    return result;
}

async function setLanguageStyle() {
    const language_style = document.getElementById('language-style').value;
    await runTool('language', '更新语言风格', async sid => {
        await postTool(sid, 'set-language-style', { language_style });
        if (sid === activeToolSession()) showToast('已保存语言风格。已生成的正文保持原样。');
    });
}

async function extractDeductions(reload = false) {
    if (deductionsDirty && !reload) {
        showTool('deduction-panel');
        return;
    }
    if (deductionsDirty && !confirm('重新加载将放弃本地修改的扣分点和问题，确定继续吗？')) return;
    await runTool('deductions', '提取扣分点', async sid => {
        const { data } = await readTool(sid, 'extract-deductions');
        if (sid !== activeToolSession()) return;
        if (!Array.isArray(data?.deduction_points)) throw new Error('未收到扣分项列表');
        deductionVersion = data.score_version;
        deductionPoints = data.deduction_points;
        manualProblems = data.manual_problems || [];
        document.getElementById('deduction-list').innerHTML = deductionPoints.map((p, i) => `
            <label class="deduction">
                <input type="checkbox" ${p.selected !== false ? 'checked' : ''}
                    onchange="deductionPoints[${i}].selected = this.checked; deductionsDirty = true">
                <span>
                    <strong>${esc(p.indicator_name || p.level2_name)}</strong>
                    <span class="warn">扣 ${esc(p.deduction)} 分</span>
                    <span class="muted">${esc(p.score_reason || p.context)}</span>
                </span>
            </label>`).join('') || '<p class="muted">未发现扣分项。可补充人工问题。</p>';
        renderManualProblems();
        document.getElementById('manual-problem-input').value = '';
        deductionsDirty = false;
        showTool('deduction-panel');
    });
}

function addManualProblem() {
    const input = document.getElementById('manual-problem-input');
    const text = input.value.trim();
    if (!text) {
        input.focus();
        return;
    }
    manualProblems.push({ problem: text, source: 'manual' });
    deductionsDirty = true;
    input.value = '';
    renderManualProblems();
}

function removeManualProblem(index) {
    manualProblems.splice(index, 1);
    deductionsDirty = true;
    renderManualProblems();
}

function renderManualProblems() {
    document.getElementById('manual-problems-list').innerHTML = manualProblems.map((p, i) => `
        <div class="file-tag">
            <span>${esc(p.problem)}</span>
            <button onclick="removeManualProblem(${i})" aria-label="移除问题 ${i + 1}">✕</button>
        </div>
    `).join('');
}

async function confirmDeductions() {
    if (document.getElementById('manual-problem-input').value.trim()) addManualProblem();
    await runTool('deductions', '保存扣分点', async sid => {
        const selected = deductionPoints.filter(p => p.selected !== false);
        await postTool(sid, 'confirm-deductions', {
            selected_points: selected, manual_problems: manualProblems, score_version: deductionVersion
        });
        if (sid !== activeToolSession()) return;
        deductionsDirty = false;
        document.getElementById('deduction-panel').classList.add('hidden');
        showToast(`已确认 ${selected.length} 个扣分点和 ${manualProblems.length} 个手动问题。`);
    });
}

function openQualityPanel() {
    return runTool('quality', '质量检查', async sid => {
        const result = document.getElementById('quality-result');
        result.textContent = '正在检查已保存的步骤…';
        document.getElementById('perspective-output').textContent = '';
        showTool('quality-panel');
        try {
            const { data } = await readTool(sid, 'quality');
            if (sid !== activeToolSession()) return;
            const verdicts = { pass: '已检查项通过', review: '有内容需要复核', partial: '仅部分项目可核实' };
            const heading = data.checked && verdicts[data.verdict] || '现有资料不足，暂时无法判断';
            const rows = [heading + '（已检查 ' + (data.verified || []).length + ' 类）'];
            for (const item of data.flags || []) {
                rows.push('• ' + item.message.replace(/；(?=步骤\d)/g, '\n  '));
            }
            for (const item of data.unavailable || []) rows.push('无法核实 ' + item.label + '，' + item.reason);
            result.textContent = rows.join('\n');
        } catch (error) {
            if (sid === activeToolSession()) result.textContent = '未取得检查结果，请重试。';
            throw error;
        }
    });
}

function previewPerspective() {
    return runTool('quality', '视角分析', async sid => {
        const perspective = document.getElementById('analysis-view').value;
        const output = document.getElementById('perspective-output');
        output.textContent = '正在生成视角分析…';
        try {
            const { data } = requireSuccess(await WBApi.post(
                API + '/workflow/' + encodeURIComponent(sid) + '/perspective', { perspective }, { long: true }
            ));
            if (sid !== activeToolSession()) return;
            if (data.session_id !== sid || data.perspective !== perspective || !data.analysis?.trim()) {
                throw new Error('未取得对应视角的分析结果');
            }
            output.textContent = data.perspective_name + '\n' + data.analysis;
            refreshToolUsage(sid);
        } catch (error) {
            if (sid === activeToolSession()) output.textContent = '未生成分析，请核对步骤内容及模型配置。';
            throw error;
        }
    });
}

async function runCheck(method, field, title) {
    await runTool('check', title, async sid => {
        const url = API + '/workflow/' + encodeURIComponent(sid) + '/' + method;
        const result = requireSuccess(await WBApi.post(url, null, { long: true }));
        if (sid !== activeToolSession()) return;
        const content = result.data?.[field];
        if (!content?.trim()) throw new Error('未返回校对结果');
        document.getElementById('logic-verification-title').textContent = title + '结果';
        document.getElementById('logic-verification-content').textContent = content;
        showTool('logic-verification-panel');
        refreshToolUsage(sid);
    });
}

function verifyLogic() { return runCheck('verify-logic', 'verification_result', '逻辑校对'); }
function checkReportFormat() { return runCheck('format-check', 'check_result', '格式校对'); }

async function loadTemplates(sid) {
    const [templates, status] = await Promise.all([
        WBApi.get(API + '/workflow/templates'), readTool(sid, 'status')
    ]);
    if (activeToolSession() !== sid) return;
    const response = requireSuccess(templates);
    const version = status.data?.score_version;
    if (version != null && (!Number.isSafeInteger(version) || version < 0)) throw new Error('项目评分版本无效');
    document.getElementById('template-list').innerHTML = response.data.map(t => `
        <div class="section-row">
            <div style="flex:1">
                <strong>${esc(t.name)}</strong>
                <p class="muted">${esc(t.type)} · ${esc(t.indicator_count)} 个三级指标</p>
                <p class="muted">${esc(t.description)}</p>
            </div>
            <button class="btn btn-accent" data-id="${esc(t.id)}" onclick="importTemplate(this.dataset.id)">导入</button>
        </div>`).join('') || '<p class="muted">暂无模板</p>';
    templateContext = { sid, version: version ?? undefined };
    showTool('template-panel');
}

function openTemplateLibrary() {
    return runTool('templates', '加载模板库', loadTemplates);
}

async function importTemplate(tid) {
    if (activeTools.has('templates')) return;
    if (!templateContext || templateContext.sid !== activeToolSession()) {
        showToast('请先重新打开当前项目的模板库。', 'error');
        return;
    }
    if (hasScoreChanges() || deductionsDirty || scoreForm?.saving || fetchingScores || activeTools.has('reorder')) {
        showToast('请先保存本地评分与扣分点。', 'error');
        return;
    }
    if (!confirm('导入会替换当前指标体系，旧评分将失效，相关步骤需要重新复核。确认导入吗？')) return;
    await runTool('templates', '导入模板', async sid => {
        await postTool(sid, 'templates/import', { template_id: tid, score_version: templateContext.version });
        if (sid !== activeToolSession()) return;
        templateContext = null;
        resetScoreForm();
        for (const id of ['template-panel', 'indicator-panel', 'deduction-panel', 'score-summary-panel']) {
            document.getElementById(id).classList.add('hidden');
        }
        showToast('已导入模板。请核对指标体系并复核下游步骤。');
    }, { replacingIndicators: true });
}

async function saveCurrentAsTemplate() {
    const name = document.getElementById('template-name');
    const type = document.getElementById('template-type');
    if (!name.value.trim()) {
        name.focus();
        showToast('请输入模板名称。', 'error');
        return;
    }
    await runTool('templates', '保存模板', async sid => {
        await postTool(sid, 'templates/save', { template_name: name.value.trim(), template_type: type.value.trim() || '自定义' });
        if (sid !== activeToolSession()) return;
        name.value = '';
        showToast('已保存为个人模板。');
        try { await loadTemplates(sid); }
        catch (error) { showToast('模板已保存，但列表刷新失败。请重新加载。', 'error'); }
    });
}

async function openExportStyle(reload = false) {
    if (styleDirty && !reload) {
        showTool('export-style-panel');
        return;
    }
    if (styleDirty && !confirm('重新加载将放弃本地样式修改。确定继续吗？')) return;
    await runTool('style', '加载样式', async sid => {
        const { data } = await readTool(sid, 'export-style');
        if (sid !== activeToolSession()) return;
        const font = document.getElementById('export-font');
        if (data.font_family && ![...font.options].some(option => option.value === data.font_family)) {
            const option = document.createElement('option');
            option.value = option.textContent = data.font_family;
            font.appendChild(option);
        }
        font.value = data.font_family || 'SimSun';
        document.getElementById('export-font-size').value = data.font_size ?? 12;
        document.getElementById('export-line-spacing').value = data.line_spacing ?? 1.5;
        document.getElementById('export-page-margin').value = data.page_margin ?? 2.5;
        styleDirty = false;
        showTool('export-style-panel');
    });
}

async function saveExportStyle() {
    const controls = ['font', 'font-size', 'line-spacing', 'page-margin'].map(key => document.getElementById('export-' + key));
    const invalid = controls.find(control => !control.value || !control.checkValidity());
    if (invalid) {
        invalid.focus();
        showToast('请核对字体、字号、行间距和页边距。', 'error');
        return;
    }
    const [font, size, spacing, margin] = controls.map(control => control.value);
    await runTool('style', '保存样式', async sid => {
        await postTool(sid, 'export-style', {
            font_family: font, font_size: Number(size), line_spacing: Number(spacing), page_margin: Number(margin)
        });
        if (sid === activeToolSession()) {
            styleDirty = false;
            showToast('导出样式已保存。');
        }
    });
}
