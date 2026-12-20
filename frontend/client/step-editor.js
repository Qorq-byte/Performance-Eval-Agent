/* 步骤阅读、手动修改、预览及回滚。所有写入都锁定开始操作时的会话和版本。 */
const stepChanges = new Set();
let previewEpoch = 0;
let toolRefresh;
window.addEventListener('workflow-updated', event => {
    const sid = event.detail;
    if (sid !== wfSessionId) return;
    invalidateProjectData();
    clearTimeout(toolRefresh);
    toolRefresh = setTimeout(() => {
        if (sid === wfSessionId && !wfRunning) restoreWorkflow();
    }, 120);
});

function rememberManualDraft() {
    const field = wfControls('wfManualContent');
    if (!field || !wfSelectedStep) return;
    const version = Number(field.dataset.version);
    if (field.value === wfStepContents[wfSelectedStep]) delete wfDrafts[wfSelectedStep];
    else wfDrafts[wfSelectedStep] = {version, content:field.value};
}

function setEditMode(mode) {
    rememberManualDraft();
    wfEditMode = mode;
    drawEvaluation(wfSelectedStep);
}

function discardStepChanges(sn) {
    if (!confirm('确定放弃本步骤尚未保存的修改吗？')) return;
    delete wfDrafts[sn];
    drawEvaluation(sn, true);
}

function buildStepSpecificPanel(sn) {
    const byStep = {
        3:[['模板库','openTemplateLibrary'],['调整指标顺序','openIndicatorTree']],
        4:[['查看分值分配','showScoreSummary'],['指标顺序','openIndicatorTree']],
        5:[['查看指标体系','openIndicatorTree']],
        6:[['导出样式','openExportStyle']],
        7:[['逐项评分与分析','openIndicatorScoring'],['评分汇总','showScoreSummary']],
        8:[['优化经验做法','refineExperience']],
        9:[['扣分点与问题','extractDeductions'],['应用语言风格','setLanguageStyle']],
        10:[['应用语言风格','setLanguageStyle']],
        11:[['核对评分与等级','showScoreSummary'],['逻辑校对','verifyLogic']],
        12:[['编辑基本情况模块','addCustomModule']],
        14:[['章节组装','openReportAssembly'],['格式校对','checkReportFormat'],['导出样式','openExportStyle']]
    };
    if (wfRunning) return '';
    const checks = wfValidation[sn] || [];
    let html = checks.length ? `<p class="wf-warning">请人工复核 ${esc(checks.join('，'))}</p>` : '';
    html += '<div class="wf-inline-tools">' + (byStep[sn] || []).map(([label,fn]) =>
        `<button class="btn-sm" data-act="wf-tool" data-action="${fn}">${label}</button>`).join('');
    if (sn === 14) html += `<a class="project-link" href="/report?session=${encodeURIComponent(wfSessionId)}">打开全文编辑器</a>`;
    return html + '</div>';
}

function runStepTool(name) {
    const tools = {openTemplateLibrary, openIndicatorTree, showScoreSummary, openExportStyle,
        openIndicatorScoring, extractDeductions, setLanguageStyle, verifyLogic, addCustomModule,
        openReportAssembly, checkReportFormat, refineExperience:() => refineStepContent(8, '请依据材料提炼经验做法，逐项列出依据。')};
    if (Object.hasOwn(tools, name)) return tools[name]();
}

// 只解读校验过的字段。模型缺失或无法识别的结构保留原文，不能补成零分。
function readStepObject(value) {
    const raw = String(value || '').trim().replace(/^\x60{3}(?:json)?\s*/i, '');
    if (raw[0] !== '{') return null;
    let depth = 0, quote = false;
    for (let n = 0; n < raw.length; n++) {
        if (quote && raw[n] === '\\') { n++; continue; }
        if (raw[n] === '"') quote = !quote;
        if (quote) continue;
        if (raw[n] === '{') depth++;
        if (raw[n] === '}' && --depth === 0) {
            try {
                return {value:JSON.parse(raw.slice(0, n+1)), note:raw.slice(n+1).trim().replace(/^\x60{3}\s*/, '')};
            } catch { return null; }
        }
    }
    return null;
}

function stepBody(step, content) {
    const parsed = [3,4,7].includes(step) && readStepObject(content);
    if (!parsed) return renderReportMarkdown(content);
    const tree = step === 3 ? parsed : readStepObject(wfStepContents[3]);
    const index = new Map(), rows = [];
    const visit = (nodes, parents) => {
        if (!Array.isArray(nodes) || parents.length >= 8) return;
        for (const node of nodes) {
            if (!node || typeof node.name !== 'string') continue;
            const path = [...parents, node.name];
            if (node.id) index.set(node.id, path.join(' / '));
            if (step === 3) rows.push([path.length + ' 级',node.name,node.score,node.explanation || node.scoring_standard]);
            visit(node.children, path);
        }
    };
    visit(tree?.value.level1_indicators, []);
    let columns = ['层级','指标名称','分值','说明或评分标准'];
    if (step !== 3) {
        const scores = parsed.value.scores;
        if (!scores || typeof scores !== 'object' || Array.isArray(scores)) return renderReportMarkdown(content);
        columns = step === 4 ? ['指标路径或编号','分配分值'] : ['指标路径或编号','得分','依据编号','说明'];
        for (const [id, score] of Object.entries(scores)) {
            const path = index.get(id) || id;
            rows.push(step === 4 ? [path, score?.score ?? score] :
                [path, score?.actual_score, score?.evidence_id, score?.reason]);
        }
    }
    if (!rows.length) return renderReportMarkdown(content);
    const cell = value => esc(['string','number'].includes(typeof value) && value !== '' ? String(value) : '—');
    const body = rows.map(row => '<tr>' + row.map(v => '<td>' + cell(v) + '</td>').join('') + '</tr>').join('');
    const title = ['指标体系','指标分值','步骤生成时的得分与依据'][step === 3 ? 0 : step === 4 ? 1 : 2];
    return `<div class="report-table" tabindex="0" role="region" aria-label="${title}">
        <table><caption>${title}</caption><thead><tr>${columns.map(c=>'<th scope="col">'+c+'</th>').join('')}</tr></thead>
        <tbody>${body}</tbody></table></div>
        ${renderReportMarkdown(parsed.note)}
        <details><summary>查看原始步骤输出</summary><pre>${esc(content)}</pre></details>`;
}

function drawEvaluation(sn, discardPrevious = false) {
    if (!discardPrevious) rememberManualDraft();
    wfView.remember(wfSelectedStep, wfBody());
    if (sn !== wfSelectedStep) wfEditMode = wfDrafts[sn] ? 'manual' : 'ai';
    wfSelectedStep = sn;
    previewEpoch++;
    updateWfStepper();
    const host = wfControls('wfContent');
    if (!host) return;
    const status = wfStepStatus(sn);
    const text = wfStepContents[sn] || '';
    const editable = !wfRunning && status === 'done' && !!text && sn !== 4 && sn !== 14;
    let inner = '<div class="wf-content-body" tabindex="0" aria-label="评价步骤正文">';
    inner += `<h2 class="wf-heading">${sn}. ${esc(C.STEP_NAMES[sn])}</h2>`;
    inner += buildCoverageBadge();
    if (sn === 14) inner += buildConsistencyBadge();
    if (sn === 7) inner += buildScoreDispositionBadge();
    if (sn === 9 || sn === 10) inner += buildCritiqueBadge(sn);
    if (status === 'doing') {
        if (!text) inner += '<div class="wf-empty" id="wfStreamHint">正在生成内容，请稍候…</div>';
        inner += `<div class="wf-stream-body wf-content-inner">${esc(text)}</div>`;
        drawnLength = text.length;
    } else if (!text) {
        const hint = {done:'已完成，尚未加载到正文。请刷新状态。', error:'该步骤执行失败，请检查后重试。',
            awaiting:'工作流已暂停。', cancelled:'工作流已停止。'};
        inner += `<p class="wf-empty">${hint[status] || '该步骤尚未开始，暂无内容。'}</p>`;
    } else {
        inner += buildStepSpecificPanel(sn);
        if(wfComparisons[sn])inner+=buildComparisonPanel(sn);
        if (editable) inner += `<div class="edit-mode-bar"><span>版本 ${Number(wfVersions[sn] || 1)}</span>
            <button aria-pressed="${wfEditMode === 'ai'}" onclick="setEditMode('ai')">AI 辅助优化</button>
            <button aria-pressed="${wfEditMode === 'manual'}" onclick="setEditMode('manual')">人工修改${wfDrafts[sn] ? ' · 未保存' : ''}</button>
            <button onclick="showStepHistory(${sn})">历史版本</button></div>`;
        if (editable && wfEditMode === 'manual') {
            const draft = wfDrafts[sn] || {content:text, version:wfVersions[sn] || 1};
            if (draft.version !== wfVersions[sn]) inner += '<p class="wf-warning">服务器版本已更新。请先复制本地修改，再放弃旧草稿并核对差异。</p>';
            inner += `<textarea id="wfManualContent" aria-label="修改步骤正文" data-version="${Number(draft.version)}" rows="14">${esc(draft.content)}</textarea>
                <div class="wf-inline-tools"><button class="btn-primary" onclick="saveManualStep(${sn},this)">保存修改</button>
                <button class="btn-sm" onclick="discardStepChanges(${sn})">放弃修改</button></div>`;
        } else {
            inner += '<div class="wf-content-inner">' + stepBody(sn, text) + '</div>';
        }
        if (wfEvidence[sn]?.length) inner += '<details><summary>证据出处</summary><ul>' +
            wfEvidence[sn].map(hit => `<li>[${esc(hit.id)}] ${esc(hit.source)} · ${esc(hit.locator)}</li>`).join('') + '</ul></details>';
        if (wfReviewSteps.includes(sn)) {
            inner += '<p class="wf-warning">上游内容已修改，请核对本步骤。</p>';
            if (sn !== 14 && !wfRunning) inner += `<button class="btn-primary" onclick="confirmStepReview(${sn},this)">确认已复核</button>`;
            else if (sn === 14) inner += '<p>请按顺序复核上游步骤后重新组装报告。</p>';
        }
    }
    inner += '</div>';
    if (editable) inner += `<div class="wf-step-chat active" id="wfStepChat">
        <div id="wfStepChatMsgs" aria-live="polite" class="wf-step-chat-msgs"></div>
        ${wfEditMode === 'ai' ? `<form class="wf-step-chat-input-row" onsubmit="event.preventDefault();refineStepContent(${sn})">
            <input id="wfStepChatInput" aria-label="优化指令" placeholder="说明要调整的内容，先预览再采用" maxlength="3000" required>
            <button class="btn-primary btn-sm" id="wfRefine">生成草稿</button></form>` : ''}</div>`;
    if (status === 'done' && text) inner += `<div class="step-footer-bar">
        <button class="btn-sm" data-act="step-export" data-step="${sn}" data-format="word">本步骤 Word</button>
        <button class="btn-sm" data-act="step-export" data-step="${sn}" data-format="pdf">本步骤 PDF</button>
        ${sn === 6 ? '<button class="btn-sm success" onclick="generateQuestionnaireFromStep()">项目问卷</button>' : ''}
        </div>`;
    host.innerHTML = inner;
    wfView.restore(sn, wfBody(), status === 'doing');
}

async function writeStep(sn, button, request, label) {
    const sid = wfSessionId, key = sid + '/' + sn;
    if (!sid || wfRunning || stepChanges.has(key)) return;
    stepChanges.add(key);
    if (button) button.disabled = true;
    try {
        const response = await request(sid, wfVersions[sn] || 1);
        if (wfSessionId !== sid) return;
        if (!response.success) throw new Error(response.message || '操作未确认');
        const data = response.data || {};
        if (data.version) wfVersions[sn] = data.version;
        if (typeof data.refined_content === 'string') wfStepContents[sn] = data.refined_content;
        if (data.review_steps) wfReviewSteps = data.review_steps;
        delete wfDrafts[sn];
        if (wfSelectedStep === sn) {
            wfEditMode = 'ai';
            drawEvaluation(sn, true);
        }
        invalidateProjectData();
        showToast(label + (wfReviewSteps.length ? '，请复核相关步骤' : ''));
        await restoreWorkflow();
    } catch (error) {
        if (wfSessionId === sid) showApiError(error, {action: '保存步骤'});
    } finally {
        stepChanges.delete(key);
        if (button) button.disabled = false;
    }
}

function saveManualStep(sn, button) {
    const input = wfControls('wfManualContent');
    if (!input || wfSelectedStep !== sn || !input.value.trim()) return showToast('请填写步骤正文', 'error');
    input.readOnly = true;
    return writeStep(sn, button, sid => WBApi.put(workflowPath(sid) + '/steps/' + sn, {
        content: input.value, version: Number(input.dataset.version)
    }), '修改已保存').finally(() => { input.readOnly = false; });
}

function confirmStepReview(sn, button) {
    rememberManualDraft();
    if (wfDrafts[sn]) return showToast('请先保存本地修改。','error');
    return writeStep(sn, button, (sid, version) =>
        WBApi.post(workflowPath(sid) + '/steps/' + sn + '/review?version=' + version), '复核已确认');
}

function selectCandidate(sn, model, button) {
    rememberManualDraft();
    if (wfDrafts[sn]) return showToast('请先保存或放弃本地修改。','error');
    return writeStep(sn, button, (sid, version) => WBApi.post(API + '/workflow/comparison/select',
        {session_id:sid, step_number:sn, model, version}), '已采用 ' + model);
}

async function refineStepContent(sn, message) {
    const sid = wfSessionId;
    const input = wfControls('wfStepChatInput'), button = wfControls('wfRefine');
    const instruction = message || input?.value.trim();
    if (!instruction || button?.disabled || wfRunning || sn !== wfSelectedStep) return;
    rememberManualDraft();
    if (wfDrafts[sn]) return showToast('请先保存或放弃人工修改，再生成草稿。', 'error');
    const epoch = ++previewEpoch;
    const host = wfControls('wfStepChatMsgs');
    if (!host) return;
    if (button) button.disabled = true;
    host.textContent = '正在生成预览，当前正文保持不变…';
    try {
        const result = await WBApi.post(API + '/workflow/refine', {
            session_id:sid, step_number:sn, message:instruction, preview:true
        }, {long:true});
        if (sid !== wfSessionId || epoch !== previewEpoch) return;
        const data = result.data;
        if (!result.success || !data?.draft?.trim()) throw new Error(result.message || '没有收到有效草稿');
        host.innerHTML = `<div class="refine-preview"><b>待确认草稿 · 第 ${Number(data.version)} 版</b>
            <p>使用 ${Number(data.evidence_count || 0)} 条证据${data.degraded ? '，本次由备选模型生成' : ''}</p>
            ${refineDiffHtml(data.diff)}
            <details><summary>查看完整草稿</summary><pre class="report-preview">${esc(data.draft)}</pre></details>
            <div class="refine-preview-actions"><button class="refine-btn primary" data-role="apply">采用</button>
            <button class="refine-btn" data-role="discard">丢弃</button></div></div>`;
        host.querySelector('[data-role="apply"]').onclick = function () {
            if (sid !== wfSessionId || epoch !== previewEpoch) return;
            rememberManualDraft();
            if (wfDrafts[sn]) return showToast('请先保存或放弃本地修改。', 'error');
            return writeStep(sn, this, () => WBApi.put(workflowPath(sid) + '/steps/' + sn,
                {content:data.draft, version:data.version}), '草稿已采用');
        };
        host.querySelector('[data-role="discard"]').onclick = () => { host.textContent = ''; };
    } catch (error) {
        if (sid === wfSessionId && epoch === previewEpoch) host.textContent = error.message;
    } finally { if (button) button.disabled = false; }
}

async function showStepHistory(sn) {
    const sid = wfSessionId, epoch = ++previewEpoch;
    const host = wfControls('wfStepChatMsgs');
    if (!host) return;
    try {
        const response = await WBApi.get(workflowPath(sid) + '/steps/' + sn + '/history?include_content=true');
        if (sid !== wfSessionId || epoch !== previewEpoch) return;
        const rows = response.data;
        const version = rows.find(row => row.is_current)?.version;
        host.innerHTML = '<div class="refine-history"><b>历史版本</b><button class="link-button" data-close>关闭</button>' +
            rows.map(row => `<div class="refine-history-row"><details>
                <summary>第 ${Number(row.version)} 版 · ${esc(localDate(row.updated_at))} · ${esc(row.edited_by || '自动生成')} · ${Number(row.chars)} 字</summary>
                <pre>${esc(row.content)}</pre></details>
                ${row.is_current ? '当前' : `<button class="refine-btn" data-version="${Number(row.version)}">回滚</button>`}
            </div>`).join('') + '</div>';
        host.querySelector('[data-close]').onclick = () => { host.textContent = ''; };
        host.querySelectorAll('button[data-version]').forEach(button => {
            button.onclick = async () => {
                rememberManualDraft();
                if (wfDrafts[sn]) return showToast('请先保存或放弃本地修改。', 'error');
                const target = Number(button.dataset.version);
                if (!await WBUI.confirmDialog({title:'回滚步骤', message:'使用第 ' + target + ' 版内容创建新版本？',okText:'确认回滚'})) return;
                if (sid !== wfSessionId || epoch !== previewEpoch) return;
                return writeStep(sn, button, () => WBApi.post(workflowPath(sid) + '/steps/' + sn + '/rollback',
                    {version, to_version:target}), '已回滚至第 ' + target + ' 版的内容');
            };
        });
    } catch (error) {
        if (sid === wfSessionId && epoch === previewEpoch) showApiError(error);
    }
}

function refineDiffHtml(diff){
    if(!diff||!diff.lines||!diff.lines.length)return '<div class="refine-diff-empty">内容没有变化</div>';
    var h='<div class="refine-diff">';
    for(var i=0;i<diff.lines.length;i++){
        var row=diff.lines[i],op=row.op||'ctx';
        var cls=op==='add'?'add':(op==='del'?'del':(op==='hunk'?'hunk':'ctx'));
        var sign=op==='add'?'+':(op==='del'?'-':' ');
        h+='<div class="diff-line '+cls+'">'+esc(sign+' '+row.text)+'</div>';
    }
    if(diff.truncated)h+='<div class="diff-line hunk">…（差异过长，仅显示前 '+diff.lines.length+' 行）</div>';
    return h+'</div>';
}
