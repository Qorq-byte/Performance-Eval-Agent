/* 公开问卷仅打开已发布的版本。切换、刷新、重试均使用同一组会话和版本标识。 */
(function () {
    'use strict';

    const byId = id => document.getElementById(id);
    const Form = window.QuestionnaireForm;
    const api = window.WBApi;
    const base = '/api/agent/workflow/';
    let active = null, generation = 0, loading = null;
    let dirty = false, submitting = false;

    function notice(text, type = 'info') {
        byId('notice').textContent = text;
        byId('notice').dataset.type = type;
    }

    function hint(text, type = 'info') {
        byId('submit-hint').textContent = text;
        byId('submit-hint').dataset.type = type;
    }

    function updateStats({ answered, total, required, requiredAnswered }) {
        byId('stat-total').textContent = String(total);
        byId('stat-answered').textContent = String(answered);
        byId('progress').max = total;
        byId('progress').value = answered;
        byId('required-summary').textContent = required
            ? '必答题已完成 ' + requiredAnswered + ' / ' + required
            : '至少回答一道题即可提交';
    }

    function allowDiscard() {
        return !dirty || window.confirm('当前回答尚未提交，继续将丢弃已填写的内容。确定继续吗？');
    }

    function reset() {
        active?.form.destroy();
        active = null;
        dirty = false;
        byId('version-label').textContent = '';
        byId('survey-layout').hidden = true;
        byId('session-heading').textContent = '打开已发布的问卷';
        byId('session-card').open = true;
        hint('');
    }

    function lockActions(locked) {
        for (const id of ['reload-button', 'submit-button', 'export-button', 'print-button',
                          'session-input', 'load-button']) byId(id).disabled = locked;
        active?.form.setDisabled(locked);
        byId('submit-button').textContent = locked ? '正在提交…' : '提交答卷';
        byId('answer-area').setAttribute('aria-busy', String(locked));
    }

    function receipt(key, value) {
        try {
            if (value) sessionStorage.setItem(key, value);
            return sessionStorage.getItem(key);
        } catch {
            return null;
        }
    }

    function render(sid, data) {
        const questions = data.questionnaire;
        if (!Array.isArray(questions) || !questions.length) throw new Error('这份问卷没有题目，请联系发布者');
        const version = data.questionnaire_version;
        const anonymous = !api.getToken?.();
        const key = 'pea-survey:' + sid + ':' + version;
        const saved = anonymous && receipt(key);
        const alreadySent = data.is_submitted || saved === 'submitted';
        const id = saved && saved !== 'submitted' ? saved : Form.newSubmissionId();
        const form = Form.create(byId('questionnaire-container'), questions, {
            initialAnswers: data.my_answers || [], readOnly: alreadySent,
            onProgress: updateStats,
            onChange() {
                dirty = true;
                if (byId('submit-hint').dataset.type === 'error') hint('修改后请再次提交。');
            }
        });
        active = { sid, version, questions, form, id, key, anonymous, alreadySent };
        const count = type => questions.filter(q => Form.kind(q) === type).length;
        byId('stat-likert').textContent = String(count('likert'));
        byId('stat-open').textContent = String(count('open_ended'));
        byId('stat-choice').textContent = String(count('single_choice') + count('multiple_choice'));
        byId('version-label').textContent = version ? '版本 ' + version.slice(0, 12) : '历史问卷';
        byId('session-heading').textContent = '切换问卷 · 当前会话 ' + sid;
        byId('session-card').open = false;
        byId('survey-layout').hidden = false;
        byId('submit-button').hidden = !!alreadySent;
        byId('export-button').disabled = !!alreadySent && !data.my_answers?.length;
        if (alreadySent) {
            const message = data.is_submitted ? '本版问卷已提交，下方为你的回答。'
                : '当前浏览器标签页已提交本版问卷。匿名答卷不在浏览器保存回答内容。';
            notice(message, 'success');
            hint('本版已提交。', 'success');
        } else {
            notice('');
            hint('提交后无法修改，请先核对回答。');
        }
    }

    async function loadQuestionnaire(version) {
        if (submitting) return;
        const sid = byId('session-input').value.trim();
        if (!/^[A-Za-z0-9_-]{1,100}$/.test(sid)) {
            notice('请填写有效的工作流会话 ID。', 'error');
            byId('session-input').focus();
            return;
        }
        if (!allowDiscard()) {
            byId('session-input').value = active.sid;
            return;
        }
        const attempt = ++generation;
        loading?.abort();
        const controller = new AbortController();
        loading = controller;
        reset();
        notice('正在加载已发布的问卷…');
        byId('survey-page').setAttribute('aria-busy', 'true');
        byId('load-button').disabled = true;
        try {
            const path = base + encodeURIComponent(sid) + '/questionnaire'
                + (version ? '?questionnaire_version=' + encodeURIComponent(version) : '');
            const result = await api.get(path, { signal: controller.signal, retries: 0, dedupe: false });
            if (attempt !== generation) return;
            if (!result?.success || !result.data) throw new Error(result?.message || '未找到已发布问卷');
            if (result.data.session_id !== sid || (version && version !== result.data.questionnaire_version)) {
                throw new Error('问卷与请求不一致，请重新打开链接');
            }
            render(sid, result.data);
            const query = new URLSearchParams({ session: sid });
            if (active.version) query.set('version', active.version);
            window.history.replaceState(null, '', window.location.pathname + '?' + query);
        } catch (error) {
            if (attempt !== generation) return;
            reset();
            notice('问卷加载失败。' + (error.message || '请检查网络后重试'), 'error');
        } finally {
            if (attempt === generation) {
                loading = null;
                byId('survey-page').setAttribute('aria-busy', 'false');
                byId('load-button').disabled = false;
            }
        }
    }

    function csvCell(value) {
        const text = String(value ?? '');
        const safe = /^\s*[=+@-]|^[\t\r]/.test(text) ? "'" + text : text;
        return '"' + safe.replaceAll('"', '""') + '"';
    }

    function exportAsCSV() {
        if (!active || submitting) return;
        const rows = [['问卷版本', '序号', '题型', '问题', '关联指标', '答案']];
        const values = new Map(active.form.answers().map(a => [a.question_id, a]));
        active.questions.forEach((q, i) => {
            const text = Form.answerText(q, values.get(Form.idOf(q)));
            rows.push([active.version, i + 1, Form.labels[Form.kind(q)],
                Form.titleOf(q, i), q.related_indicator_name, text]);
        });
        const csv = '\uFEFF' + rows.map(row => row.map(csvCell).join(',')).join('\r\n');
        const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = '问卷_' + (active.version || '历史').slice(0, 12) + '.csv';
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        notice('已请求下载当前回答的 CSV 文件。', 'success');
    }

    async function submitAnswers() {
        if (!active || active.alreadySent || submitting) return;
        const draft = active;
        if (byId('session-input').value.trim() !== draft.sid) {
            byId('session-card').open = true;
            byId('session-input').focus();
            hint('会话 ID 已修改。请先打开新问卷，或恢复原 ID 再提交当前回答。', 'error');
            return;
        }
        const invalid = draft.form.validate();
        if (invalid) { hint(invalid, 'error'); return; }
        const payload = {
            session_id: draft.sid, questionnaire_version: draft.version, submission_id: draft.id,
            answers: draft.form.answers()
        };
        if (draft.anonymous) receipt(draft.key, draft.id);
        submitting = true;
        lockActions(true);
        hint('正在保存回答…');
        try {
            const result = await api.post(base + 'questionnaire/submit', payload);
            if (active !== draft) return;
            if (!result?.success || !result.data?.saved || result.data?.questionnaire_version !== draft.version) {
                throw new Error(result?.message || '未收到对应版本的保存确认');
            }
            draft.alreadySent = true;
            dirty = false;
            draft.form.setReadOnly(true);
            if (draft.anonymous) receipt(draft.key, 'submitted');
            byId('submit-button').hidden = true;
            const message = '本版问卷已提交，共保存 ' + result.data.saved + ' 条回答。';
            notice(message, 'success');
            hint(message, 'success');
        } catch (error) {
            if (active === draft) {
                hint('答卷未确认保存。' + (error.message || '请稍后重试') + ' 当前回答已保留。', 'error');
            }
        } finally {
            submitting = false;
            lockActions(false);
        }
    }

    const printCopies = new Map();
    window.addEventListener('beforeprint', () => {
        for (const text of document.querySelectorAll('.pea-survey-text')) {
            if (printCopies.has(text)) continue;
            const copy = document.createElement('p');
            copy.className = 'pea-print-answer';
            copy.textContent = text.value || '________________________';
            text.hidden = true;
            text.after(copy);
            printCopies.set(text, copy);
        }
    });
    window.addEventListener('afterprint', () => {
        for (const [text, copy] of printCopies) { text.hidden = false; copy.remove(); }
        printCopies.clear();
    });
    window.addEventListener('beforeunload', event => {
        if (!dirty && !submitting) return;
        event.preventDefault();
        event.returnValue = '';
    });

    byId('session-form').addEventListener('submit', event => { event.preventDefault(); loadQuestionnaire(); });
    byId('reload-button').addEventListener('click', () => {
        if (!active) return;
        byId('session-input').value = active.sid;
        loadQuestionnaire(active.version);
    });
    byId('submit-button').addEventListener('click', submitAnswers);
    byId('export-button').addEventListener('click', exportAsCSV);
    byId('print-button').addEventListener('click', () => window.print());
    if (api.getToken?.()) {
        byId('back-link').href = '/client#questionnaire';
        byId('back-link').textContent = '返回问卷列表';
    }
    const query = new URLSearchParams(window.location.search);
    const sid = query.get('session') || query.get('session_id');
    if (sid) {
        byId('session-input').value = sid;
        loadQuestionnaire(query.get('version') || query.get('questionnaire_version'));
    } else {
        byId('session-input').focus();
    }
})();
