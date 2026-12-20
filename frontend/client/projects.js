/* 工作台与我的报告。仅缓存同一账号、同一组筛选条件的结果。 */
const reportList = { page: 1, pages: 1, seq: 0, timer: null, loading: false, deleting: false };
const downloads = new Set();

function invalidateProjectData() {
    ['dashboard', 'activity', 'reports', 'questionnaires'].forEach(key => WBStore.invalidatePrefix(key));
}

function localDate(value) {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', {hour12:false}) : value;
}

function setLabel(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = value ?? '—';
}

async function loadDashboardData(force) {
    if (force) WBStore.invalidate('dashboard');
    try {
        const signal = tabSignal('dashboard');
        const data = await WBStore.remember('dashboard', async () =>
            (await WBApi.get('/api/client/dashboard', {signal})).data, APP_CONFIG.cache.defaultTTL);
        if (signal.aborted) return;
        setLabel('statProjects', data.project_count);
        setLabel('statCompleted', data.completed_workflows);
        setLabel('statDialogs', data.ai_dialog_count);
        setLabel('statUsage', data.tokens_used?.toLocaleString());
        if (data.tokens_used !== undefined) {
            if (currentUserData) currentUserData.tokens_used = data.tokens_used;
            setLabel('settingsTokens', data.tokens_used);
            setLabel('sidebarTokenCount', data.tokens_used);
        }
    } catch (error) {
        if (!isAbort(error)) showApiError(error, {action:'加载工作台'});
    }
}

async function loadRecentActivity(force) {
    if (force) WBStore.invalidate('activity');
    const area = document.getElementById('recentActivity');
    if (!area) return;
    if (!WBStore.has('activity')) WBUI.renderSkeleton(area, {rows:4});
    const signal = tabSignal('dashboard');
    try {
        const rows = await WBStore.remember('activity', async () =>
            (await WBApi.get('/api/client/activity', {signal})).data, APP_CONFIG.cache.defaultTTL);
        if (signal.aborted) return;
        const labels = {workflow_update:'项目', ai_chat:'对话', login:'登录', report_export:'导出',
            workflow_start:'启动', workflow_complete:'完成', update_profile:'资料变更', change_password:'密码变更'};
        area.innerHTML = rows.slice(0, 8).map(row => {
            const label = esc(row.description || row.action);
            const title = row.session_id
                ? `<a class="project-link" href="/client/?session=${encodeURIComponent(row.session_id)}#performance">${label}</a>`
                : `<span>${label}</span>`;
            return `<div class="activity-row"><span class="activity-kind">${esc(labels[row.action] || '操作')}</span>
                ${title}<span>${esc(row.status || '')}</span><time>${esc(localDate(row.time))}</time></div>`;
        }).join('') || '<p class="empty-hint">尚无活动记录。创建评价项目后，进度会显示在这里。</p>';
    } catch (error) {
        if (!isAbort(error)) area.innerHTML = '<p>活动加载失败，请稍后刷新。</p>';
    }
}

async function refreshDashboard(button) {
    button.disabled = true;
    try { await Promise.all([loadDashboardData(true), loadRecentActivity(true)]); }
    finally { button.disabled = false; }
}

function filterReportList(immediate) {
    clearTimeout(reportList.timer);
    reportList.page = 1;
    reportList.seq++;
    reportList.timer = setTimeout(() => loadReports(), immediate ? 0 : 220);
}

function changeReportPage(delta) {
    reportList.page = Math.max(1, Math.min(reportList.pages, reportList.page + delta));
    loadReports();
}

async function loadReports(force) {
    const grid = document.getElementById('reportsGrid');
    if (!grid) return;
    clearTimeout(reportList.timer);
    const seq = ++reportList.seq;
    const signal = tabSignal('reports');
    const query = new URLSearchParams({
        page: String(reportList.page), page_size: '12',
        q: document.getElementById('rSearchInput')?.value?.trim() || '',
        status: document.getElementById('rStatusFilter')?.value || 'all',
        sort: document.getElementById('rSort')?.value || 'updated'
    });
    const key = 'reports:' + query;
    if (force) WBStore.invalidatePrefix('reports');
    if (!WBStore.has(key)) WBUI.renderSkeleton(grid, {rows:3});
    reportList.loading = true;
    try {
        const response = await WBStore.remember(key, () => WBApi.get('/api/client/reports?' + query, {signal}),
                                                APP_CONFIG.cache.defaultTTL);
        if (signal.aborted || seq !== reportList.seq) return;
        const rows = response.data || [];
        const total = response.total ?? rows.length;
        reportList.pages = Math.max(1, Math.ceil(total / (response.page_size || 12)));
        if (reportList.page > reportList.pages) {
            reportList.page = reportList.pages;
            return loadReports();
        }
        const summary = response.summary || {};
        setLabel('statReportTotal', summary.project_count ?? total);
        setLabel('statReportDone', summary.total_reports ?? rows.filter(row => row.has_report).length);
        setLabel('statReportLatest', summary.latest?.project_name || '—');
        setLabel('rTotalCount', total);
        setLabel('rPage', reportList.page + ' / ' + reportList.pages);
        const prev = document.getElementById('rPrev'), next = document.getElementById('rNext');
        if (prev) prev.disabled = reportList.page === 1;
        if (next) next.disabled = reportList.page === reportList.pages;
        grid.innerHTML = rows.map(reportCard).join('') ||
            '<div class="empty-state">没有符合条件的报告。请调整筛选条件，或前往绩效评价新建项目。</div>';
        updateBatchDeleteState('reports');
    } catch (error) {
        if (isAbort(error) || seq !== reportList.seq) return;
        grid.innerHTML = '<p class="empty-state">报告加载失败，请刷新重试。</p>';
        showApiError(error, {action:'加载报告'});
    } finally {
        if (seq === reportList.seq) reportList.loading = false;
    }
}

function reportCard(row) {
    const sid = esc(row.session_id), href = encodeURIComponent(row.session_id);
    const name = esc(row.project_name || '未命名项目'), review = row.review;
    const busy = APP_CONFIG.workflowStatus.active.includes(row.status_code);
    const readable = row.has_report || ['completed','已完成'].includes(row.status);
    const verdict = review?.required ? '建议复核' : review?.verdict === 'partial' ? '部分项未验证'
        : review?.verdict === 'unknown' || !review?.checked ? '质量未验证' : '已检查';
    const download = (format, text) =>
        `<button class="btn-export" data-act="report-export" data-sid="${sid}" data-format="${format}">${text}</button>`;
    return `<article class="stat-card report-card" id="rcard_${sid}">
        <div class="report-head">
            <input type="checkbox" aria-label="选择 ${name}" class="batch-check" data-sid="${sid}"
                onchange="updateBatchDeleteState('reports')" ${busy ? 'disabled' : ''}>
            <h2>${name}</h2><button class="card-toggle" data-act="card-toggle" data-target="rcard_${sid}"
                aria-label="展开或收起明细" aria-expanded="true">−</button>
        </div>
        <div class="card-detail">
            <div class="report-tags"><span class="status-tag ${busy ? 'running' : row.status_code === 'completed' ? 'completed' : 'pending'}">${esc(row.status || '状态未知')}</span>
                <span class="status-tag ${review?.required ? 'review' : 'review-unknown'}" title="${esc((review?.reasons || []).join('，'))}">${verdict}</span></div>
            <p>更新于 ${esc(localDate(row.updated_at || row.created_at))}</p>
            <p>${esc(row.project_type || '评价项目')} · 第 ${Number(row.current_step || 0)} 步 · ${Number(row.token_used || 0).toLocaleString()} Token</p>
        </div>
        <div class="report-links">
            ${readable ? `<a class="project-link" href="/report?session=${href}">查看与编辑</a>` : ''}
            <a class="project-link" href="/client/?session=${href}#performance">查看步骤</a>
            <button type="button" class="link-button" data-act="ask-project" data-sid="${sid}">项目问答</button>
        </div>
        <div class="report-buttons">
            ${readable && !busy ? download('word','Word') + download('pdf','PDF') : ''}
            <button class="btn-delete" data-act="report-delete" data-sid="${sid}" data-name="${name}" ${busy ? 'disabled title="工作流运行中"' : ''}>删除</button>
        </div>
    </article>`;
}

function toggleCard(cardId) {
    const card = document.getElementById(cardId);
    const detail = card?.querySelector('.card-detail');
    const toggle = card?.querySelector('.card-toggle');
    if (!detail || !toggle) return;
    detail.hidden = !detail.hidden;
    toggle.setAttribute('aria-expanded', String(!detail.hidden));
    toggle.textContent = detail.hidden ? '+' : '−';
}

function selectAllReports() {
    const checked = document.getElementById('rSelectAll').checked;
    document.querySelectorAll('#reportsGrid .batch-check:not(:disabled)').forEach(cb => { cb.checked = checked; });
    updateBatchDeleteState('reports');
}

function updateBatchDeleteState(type) {
    const prefix = type === 'reports' ? 'r' : 'q';
    const grid = document.getElementById(type === 'reports' ? 'reportsGrid' : 'questionnaireGrid');
    if (!grid) return;
    const all = Array.from(grid.querySelectorAll('.batch-check:not(:disabled)'));
    const count = all.filter(cb => cb.checked).length;
    const button = document.getElementById(prefix + 'BatchDelBtn');
    const select = document.getElementById(prefix + 'SelectAll');
    if (button) {
        button.disabled = count === 0;
        button.textContent = '删除选中' + (count ? ' (' + count + ')' : '');
    }
    if (select) {
        select.checked = all.length > 0 && count === all.length;
        select.indeterminate = count > 0 && count < all.length;
        select.disabled = !all.length;
    }
}

function batchDeleteReports() {
    const ids = Array.from(document.querySelectorAll('#reportsGrid .batch-check:checked:not(:disabled)'), cb => cb.dataset.sid);
    if (ids.length) return removeReports(ids);
}

function deleteReport(sid, name) { return removeReports([sid], name); }

async function removeReports(ids, name) {
    if (reportList.deleting || reportList.loading) return;
    let draftWarning = '';
    if (wfSessionId && ids.includes(wfSessionId)) {
        if (workflowActionPending || activeTools.size || fetchingScores || scoreForm?.saving || stepChanges.size || exporting) {
            return showToast('请等待项目操作完成后再删除。', 'error');
        }
        rememberManualDraft();
        if (Object.keys(wfDrafts).length || toolChanges() || wfValue('wfApprovalFeedback').trim()) {
            draftWarning = '当前项目有未保存的修改，删除后会一并丢失。';
        }
    }
    const description = name ? '「' + name + '」' : '选中的 ' + ids.length + ' 个项目';
    reportList.deleting = true;
    try {
        const ok = await WBUI.confirmDialog({title:'删除项目记录',
            message:draftWarning + '确定删除' + description + '吗？相关报告、步骤历史和问卷答卷将一并移除，无法恢复。', okText:'删除'});
        if (!ok) return;
        const response = name
            ? await WBApi.del('/api/client/reports/' + encodeURIComponent(ids[0]))
            : await WBApi.post('/api/client/reports/batch-delete', {session_ids:ids});
        if (!response.success) throw new Error(response.message || '未确认删除');
        const removed = name ? ids : response.data.deleted_ids;
        if (removed?.includes(wfSessionId)) {
            resetWorkflowTools(wfControls('wfApprovalFeedback'));
            forgetWorkflow();
        }
        const errors = response.data?.errors || [];
        showToast('已删除 ' + (removed?.length || 0) + ' 个项目' + (errors.length ? '，' + errors.join('，') : ''),
                  errors.length ? 'error' : 'success');
        invalidateProjectData();
        await loadReports(true);
    } catch (error) {
        showApiError(error, {action:'删除项目'});
    } finally {
        reportList.deleting = false;
    }
}

async function exportExistingReport(sid, format, button, step) {
    const key = [sid, format, step].join('/');
    if (downloads.has(key)) return;
    downloads.add(key);
    if (button) button.disabled = true;
    try {
        const name = await downloadGeneratedReport(sid, format, undefined, step);
        showToast('已开始下载 ' + name);
        WBStore.invalidate('activity');
    } catch (error) {
        showApiError(error, {action:'导出报告'});
    } finally {
        downloads.delete(key);
        if (button) button.disabled = false;
    }
}
