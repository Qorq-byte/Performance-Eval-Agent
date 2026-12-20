/* Performance Eval Agent · 报告预览页脚本
 * 抽离后页面可 no-store，脚本走 /static 协商缓存。
 */
    let sessionId = '';
    let originalReport = '';
    let isModified = false;
    const API = '/api/agent/workflow';
    let revision;
    let reportReady = false;
    let loading = false;
    let saving = false;
    let exporting = false;
    let conflict = false;
    let reviewSteps = [];
    let latestServer = null;
    let reportLoad = 0;

    document.addEventListener('DOMContentLoaded', () => {
        sessionId = new URLSearchParams(window.location.search).get('session') || '';
        loadReport();
        document.getElementById('editor').addEventListener('input', () => {
            updateModified();
            debouncedPreview();
        });
        document.addEventListener('keydown', e => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                e.preventDefault();
                saveReport();
            }
        });
        window.addEventListener('beforeunload', e => {
            if (!isModified) return;
            e.preventDefault();
            e.returnValue = '';
        });
    });

    function updateModified() {
        isModified = document.getElementById('editor').value !== originalReport;
        document.getElementById('modified-badge').style.display = isModified ? 'inline-block' : 'none';
        return isModified;
    }

    function syncControls() {
        const busy = loading || saving || exporting;
        document.getElementById('compare-report').hidden = !conflict;
        document.getElementById('compare-report').disabled = busy;
        document.getElementById('editor').readOnly = !reportReady || loading || exporting;
        document.querySelectorAll('[data-edit]').forEach(btn => { btn.disabled = !reportReady || busy; });
        document.querySelectorAll('[data-server]').forEach(btn => { btn.disabled = !reportReady || busy || conflict; });
        document.getElementById('reload-report').disabled = busy;
    }

    function showReportStatus(text, error = false, retry = false) {
        const status = document.getElementById('load-status');
        status.textContent = text + (reviewSteps.length ? ' 待复核步骤为 ' + reviewSteps.join('、') + '。' : '');
        status.dataset.error = String(error || reviewSteps.length > 0);
        document.getElementById('reload-report').hidden = !retry;
    }

    // 正文是唯一可编辑、可保存的数据源。步骤摘要只作参考，其失败不影响正文读取。
    async function loadReport() {
        const editor = document.getElementById('editor');
        if (loading || saving || exporting) return;
        if (!sessionId) {
            editor.placeholder = '请从「我的报告」或工作流页打开报告';
            showReportStatus('没有关联工作流。', true);
            return;
        }
        if (updateModified() && !confirm('重新加载将替换本地修改。请先复制需要保留的内容，确定继续吗？')) return;
        loading = true;
        syncControls();
        showReportStatus('正在读取报告正文…');
        const url = API + '/' + encodeURIComponent(sessionId);
        try {
            const result = await WBApi.get(url + '/report');
            const data = result.data;
            if (!result.success || typeof data?.content !== 'string' || !data.content.trim()) {
                throw new Error(result.detail || result.message || '没有可用的报告正文');
            }
            document.getElementById('project-title').textContent = data.project_name || '绩效评价报告';
            editor.value = data.content;
            originalReport = editor.value;
            revision = data.revision;
            reviewSteps = data.review_steps || [];
            reportReady = true;
            conflict = false;
            latestServer = null;
            document.getElementById('conflict-panel').hidden = true;
            editor.placeholder = '在此编辑报告内容…';
            updateModified();
            refreshPreview();
            showReportStatus('正文已加载。导出前会先保存修改。');
            const currentLoad = ++reportLoad;
            WBApi.get(url + '/status', { dedupe: false }).then(res => {
                if (currentLoad !== reportLoad) return;
                if (!res.success) throw new Error();
                loadStepSections(res.data?.step_summaries || []);
            }).catch(() => {
                if (currentLoad === reportLoad) document.getElementById('step-sections').textContent = '暂时无法读取步骤摘要。';
            });
        } catch (error) {
            if (!reportReady) editor.placeholder = '正文未加载，请重试';
            showReportStatus('加载失败，' + error.message, true, true);
            showToast('加载失败，' + error.message, 'error');
        } finally {
            loading = false;
            syncControls();
        }
    }
    function loadStepSections(summaries) {
        const container = document.getElementById('step-sections');
        if (!summaries || !summaries.length) {
            container.innerHTML = '<p style="font-size:0.8rem; color:var(--muted);">暂无步骤数据</p>';
            return;
        }

        container.innerHTML = `
            <h4 style="font-size:0.85rem; margin-bottom:8px; color:var(--muted);">已完成步骤</h4>
            ${summaries.map(s => `
                <div class="step-section">
                    <h3>步骤 ${esc(s.step_number)} · ${esc(s.step_name)}</h3>
                    <p style="font-size:0.8rem; color:var(--muted);">${esc((s.content_preview || '').slice(0, 100))}</p>
                </div>
            `).join('')}
        `;
    }

    // ─── Preview ────────────────────────────────
    let debounceTimer;
    function debouncedPreview() {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(refreshPreview, 300);
    }

    function refreshPreview() {
        const content = document.getElementById('editor').value;
        const preview = document.getElementById('preview');

        if (!content.trim()) {
            preview.innerHTML = '<em style="color:var(--muted);">等待编辑器中输入内容...</em>';
            updateWordCount();
            return;
        }

        const scroll = preview.scrollTop;
        preview.innerHTML = renderReportMarkdown(content);
        preview.scrollTop = scroll;
        updateWordCount();
    }

    // 保留草稿。用户先检查服务器端更新，再决定是否以新版为基础继续编辑。
    async function compareVersion() {
        if (!conflict || saving || loading || exporting) return;
        loading = true;
        syncControls();
        try {
            const result = await WBApi.get(API + '/' + encodeURIComponent(sessionId) + '/report', { dedupe: false });
            if (!result.success || !result.data?.revision || typeof result.data.content !== 'string') {
                throw new Error('未收到服务器版本');
            }
            latestServer = result.data;
            document.getElementById('server-content').textContent = latestServer.content;
            document.getElementById('conflict-panel').hidden = false;
            document.getElementById('server-content').focus();
            showReportStatus('请核对服务器最新正文。编辑器中仍保留本地草稿。', true, true);
        } catch (error) {
            showReportStatus('读取新版本失败，' + error.message, true, true);
        } finally {
            loading = false;
            syncControls();
        }
    }

    function acceptServerBase() {
        if (!latestServer || loading || saving || exporting) return;
        if (!confirm('已核对服务器版本，并希望保留本地草稿继续编辑吗？下一次保存会替换上方展示的服务器版本。')) return;
        revision = latestServer.revision;
        originalReport = latestServer.content.replace(/\r\n?/g, '\n');
        reviewSteps = latestServer.review_steps || [];
        latestServer = null;
        conflict = false;
        document.getElementById('conflict-panel').hidden = true;
        updateModified();
        showReportStatus('已切换到最新版本。请检查本地草稿，再决定是否保存。');
        syncControls();
        document.getElementById('editor').focus();
    }

    function updateWordCount() {
        const text = document.getElementById('editor').value;
        const count = text.replace(/\s/g, '').length;
        document.getElementById('word-count').textContent = `${count} 字`;
    }

    // ─── Actions ───────────────────────────────
    async function saveReport() {
        if (conflict) {
            showToast('保存前请先核对当前服务器版本。', 'error');
            return false;
        }
        if (!sessionId || !reportReady || loading || saving) return false;
        if (!updateModified()) {
            showToast('没有需要保存的改动');
            return true;
        }
        const content = document.getElementById('editor').value;
        if (!content.trim()) {
            showToast('正文不能为空，已保留服务器版本', 'error');
            return false;
        }
        saving = true;
        syncControls();
        try {
            const result = await WBApi.post(API + '/save-report', { session_id: sessionId, content, revision });
            if (!result.success || (revision && !result.data?.revision)) {
                throw new Error(result.detail || result.message || '服务器未确认保存的版本，请刷新核对');
            }
            revision = result.data?.revision;
            if (Array.isArray(result.data?.review_steps)) reviewSteps = result.data.review_steps;
            originalReport = content;
            const changed = updateModified();
            showReportStatus(changed ? '保存期间有新的修改，请再次保存。' : '已保存到服务器。');
            return !changed;
        } catch (error) {
            conflict = error.status === 409;
            const message = '保存失败，' + error.message + (conflict ? '。可先比较服务器最新正文，再继续编辑。' : '');
            showReportStatus(message, true, conflict);
            showToast(message, 'error');
            return false;
        } finally {
            saving = false;
            syncControls();
        }
    }
    function resetToOriginal() {
        if (!reportReady || loading || saving || exporting) return;
        if (confirm('确定恢复到最近一次保存的正文吗？未保存的修改会丢失。')) {
            document.getElementById('editor').value = originalReport;
            isModified = false;
            document.getElementById('modified-badge').style.display = 'none';
            refreshPreview();
            showToast('已恢复');
        }
    }

    function insertTemplate() {
        if (!reportReady || loading || saving || exporting) return;
        const template = `\n## 模块标题\n\n### 1. 分项标题\n\n主要内容描述...\n\n* 要点一\n* 要点二\n* 要点三\n`;
        const editor = document.getElementById('editor');
        const start = editor.selectionStart;
        const end = editor.selectionEnd;
        const text = editor.value;
        editor.value = text.substring(0, start) + template + text.substring(end);
        editor.focus();
        editor.selectionStart = editor.selectionEnd = start + template.length;
        updateModified();
        refreshPreview();
    }

    async function exportEditedReport(format) {
        if (!sessionId || !reportReady || loading || saving || exporting || conflict) return;
        exporting = true;
        syncControls();
        try {
            if (updateModified() && !(await saveReport())) return;
            const name = await downloadGeneratedReport(sessionId, format, revision);
            showToast('已开始下载 ' + name);
        } catch (error) {
            if (error.status === 409) {
                showReportStatus('导出被阻止，' + error.message + '。请核对最新版本和待复核步骤。', true, true);
            }
            showToast('导出失败，' + error.message, 'error');
        } finally {
            exporting = false;
            syncControls();
        }
    }
    function showToast(msg, type = 'success') {
        const container = document.getElementById('toast-container');
        const t = document.createElement('div');
        t.className = `toast toast-${type}`;
        t.textContent = msg;
        container.appendChild(t);
        setTimeout(() => t.remove(), 3000);
    }
