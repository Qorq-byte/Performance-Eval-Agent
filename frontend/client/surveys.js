/* 工作台问卷。项目列表、发布版本、本人填写状态和统计版本各自独立。 */
(function (global) {
    'use strict';

    const base = '/api/agent/workflow/';
    const cacheKey = 'questionnaires';
    const pageSize = 12;
    const answerPageSize = 25;
    const byId = id => document.getElementById(id);
    const own = global.QuestionnaireForm;
    let rows = [], page = 1, visible = [], listRead = 0, active = null;
    let queued = null, listBusy = false, selection = new Set(), snapshot;
    const statusNames = { pending: '待填写', submitted: '已提交', generate: '待生成' };

    function questionnaireSectionSnapshot() {
        // 直接保留两个节点，切换时不重建已有控件、检索条件和监听器。
        const panel = byId('questionnaire');
        if (!snapshot || snapshot.panel !== panel) {
            snapshot = { panel, list: byId('qList'), detail: byId('qDetail') };
        }
        return snapshot;
    }

    function valid(view) {
        return !!view && active === view && !view.signal.aborted;
    }
    function status(id, message = '', level = 'info') {
        byId(id).textContent = message;
        byId(id).dataset.level = level;
    }
    function setText(id, value) { byId(id).textContent = String(value); }
    function formatDate(value) {
        if (!value) return '';
        const date = new Date(value);
        return Number.isFinite(date.getTime()) ? date.toLocaleDateString('zh-CN') : '';
    }
    function shortVersion(version) {
        return version === 'legacy' ? '未分版' : String(version || '').slice(0, 10);
    }
    function requestSignal() { return tabSignal('questionnaire'); }
    function changed() { WBStore.invalidate(cacheKey); }
    async function request(method, url, body, signal) {
        const result = await api(method, url, body, { signal, dedupe: false });
        if (!result?.success) throw new Error(result?.detail || result?.message || '问卷服务返回异常，请重试。');
        return result;
    }
    function ask(title, message, okText, danger = false) {
        return WBUI.confirmDialog({ title, message, okText, danger });
    }
    function rowStatus(row) {
        if (row.needs_generation || !row.question_count) return 'generate';
        return row.is_submitted ? 'submitted' : 'pending';
    }
    function projectName(sid) {
        return rows.find(row => row.session_id === sid)?.project_name || '当前项目';
    }

    async function loadQuestionnaireList(force = false) {
        const ui = questionnaireSectionSnapshot();
        if (!ui.list || !ui.detail) return;
        bindControls();
        // 先恢复本地表单的请求上下文，再决定是否切项目。取消切换后，原答卷仍可提交。
        if (active?.signal.aborted) {
            if (!active.form && !active.missing) {
                const {sid, name} = active;
                active = null;
                if (!queued && !force) return openQuestionnaire(sid, name);
            } else {
                const interrupted = active.busy;
                active = {...active, signal:requestSignal(), resultsRead:0, busy:false};
                lock(active, false);
                closeResults();
                if (interrupted) status('qNotice','操作被中断，请核对当前版本。重复提交同一答卷会复用批次。');
            }
        }
        if (queued) {
            const next = queued;
            queued = null;
            if (active?.sid === next.sid && hasEdits(active)) return;
            return openQuestionnaire(next.sid, next.name, true);
        }
        if (active && !force) return;
        if (active) return backToQuestionnaireList();
        ui.list.hidden = false;
        ui.detail.hidden = true;
        const signal = requestSignal(), id = ++listRead;
        const current = () => !signal.aborted && id === listRead && !active;
        if (force) changed();
        const cached = WBStore.get(cacheKey);
        const grid = byId('questionnaireGrid');
        status('qListStatus');
        if (cached === undefined) {
            grid.setAttribute('aria-busy','true');
            setListBusy(true);
            WBUI.renderSkeleton(grid, {rows:3});
        }
        try {
            let data = cached;
            if (data === undefined) {
                const result = await request('GET',base + 'questionnaire/list',null,signal);
                if (!current()) return;
                if (!Array.isArray(result.data)) throw new Error('问卷列表格式异常，请刷新后重试。');
                data = result.data;
                WBStore.set(cacheKey,data,APP_CONFIG.cache.shortTTL);
                if (result.message?.includes('无法读取')) status('qListStatus',result.message,'error');
            }
            if (!current()) return;
            if (rows !== data) selection.clear();
            rows = data;
            updateTotals();
            renderList();
        } catch (error) {
            if (!current()) return;
            status('qListStatus',error.message || '问卷列表读取失败，请重试。','error');
            renderList();
        } finally {
            if (current()) {
                grid.setAttribute('aria-busy','false');
                setListBusy(false);
            }
        }
    }

    function updateTotals() {
        const totals = {pending:0, submitted:0, generate:0};
        rows.forEach(row => totals[rowStatus(row)]++);
        setText('statQPending',totals.pending);
        setText('statQDone',totals.submitted);
        setText('statQGenerate',totals.generate);
        setText('statQTotal',totals.submitted + totals.pending);
    }

    function card(row) {
        const sid = esc(row.session_id);
        const name = esc(row.project_name || '未命名项目');
        const state = rowStatus(row);
        const generated = state !== 'generate';
        const date = formatDate(row.updated_at);
        const version = shortVersion(row.questionnaire_version);
        return '<article class="survey-card" id="qcard_'+sid+'" data-sid="'+sid+'">'+
            '<header><span class="survey-tag '+state+'">'+statusNames[state]+'</span>'+
            (generated ? '<label class="survey-check"><input class="batch-check" type="checkbox" data-sid="'+sid+
                '" aria-label="选择 '+name+'" '+(selection.has(row.session_id)?'checked':'')+'>选择</label>' : '')+'</header>'+
            '<button type="button" class="survey-open" aria-label="打开 '+name+'">'+name+'</button>'+
            '<p class="survey-muted">'+(generated ? Number(row.question_count)+' 题 · 收到 '+Number(row.submission_count||0)+
                ' 份答卷' : '已有项目指标，点击项目确认生成')+'</p>'+
            (row.indicator_changed ? '<p class="survey-muted">指标有更新，当前问卷保留原版内容。</p>' : '')+
            (row.legacy_answer_count ? '<small>另有 '+Number(row.legacy_answer_count)+' 条未分版答案</small>' : '')+
            '<footer><small>'+[date,version?'版本 '+esc(version):''].filter(Boolean).join(' · ')+'</small>'+
            (generated ? '<button type="button" class="survey-btn survey-danger" data-remove="true" aria-label="删除 '+name+' 的问卷">删除</button>' : '')+
            '</footer></article>';
    }

    function renderList() {
        const keyword = byId('qSearchInput').value.trim().toLowerCase();
        const filter = byId('qStatusFilter').value || 'all';
        const matches = rows.filter(row => {
            if (keyword && ![row.project_name,row.session_id].some(t => String(t||'').toLowerCase().includes(keyword))) return false;
            if (filter === 'changed') return row.indicator_changed;
            return filter === 'all' || rowStatus(row) === filter;
        });
        const pages = Math.max(1, Math.ceil(matches.length / pageSize));
        page = Math.max(1, Math.min(pages, page));
        visible = matches.slice((page - 1) * pageSize, page * pageSize);
        const ids = new Set(visible.map(row => row.session_id));
        selection = new Set([...selection].filter(sid => ids.has(sid)));
        setText('qTotalCount',matches.length);
        setText('qPage','第 '+page+' / '+pages+' 页');
        byId('qPages').hidden = pages === 1;
        byId('qPrevious').disabled = page === 1;
        byId('qNext').disabled = page === pages;
        byId('questionnaireGrid').innerHTML = visible.length ? visible.map(card).join('') :
            '<p class="survey-muted">'+(rows.length ? '没有符合条件的项目。' : '暂无可用项目。请先在工作流中生成指标体系。')+'</p>';
        bindQuestionnaireGrid();
        updateSelection();
    }

    function updateSelection() {
        const count = visible.filter(row => rowStatus(row) !== 'generate').length;
        const all = byId('qSelectAll');
        all.checked = count > 0 && count === selection.size;
        all.indeterminate = selection.size > 0 && selection.size < count;
        all.disabled = listBusy || count === 0;
        byId('qBatchDelBtn').disabled = listBusy || !selection.size;
        setText('qBatchDelBtn',selection.size ? '删除选中（'+selection.size+'）' : '删除选中');
    }

    function setListBusy(busy) {
        listBusy = busy;
        for (const id of ['qSearchInput','qStatusFilter','qRefresh']) byId(id).disabled = busy;
        byId('questionnaireGrid').inert = busy;
        byId('qPages').inert = busy;
        updateSelection();
    }

    function bindQuestionnaireGrid() {
        const grid = byId('questionnaireGrid');
        if (grid.dataset.surveyBound) return;
        grid.dataset.surveyBound = '1';
        grid.addEventListener('click',event => {
            if (listBusy || event.target.closest('.survey-check')) return;
            const target = event.target.closest('.survey-card');
            if (!target || !grid.contains(target)) return;
            const sid = target.dataset.sid;
            if (event.target.closest('[data-remove]')) return deleteQuestionnaire(sid,projectName(sid));
            return openQuestionnaire(sid,projectName(sid));
        });
        grid.addEventListener('change',event => {
            if (listBusy || !event.target.matches('.batch-check')) return;
            const sid = event.target.dataset.sid;
            if (event.target.checked) selection.add(sid);
            else selection.delete(sid);
            updateSelection();
        });
    }

    function filterQuestionnaireList() {
        if (listBusy) return;
        page = 1;
        selection.clear();
        renderList();
    }
    function selectAllQuestionnaires() {
        if (listBusy) return;
        selection.clear();
        if (byId('qSelectAll').checked) {
            visible.filter(row => rowStatus(row) !== 'generate').forEach(row => selection.add(row.session_id));
        }
        for (const node of byId('questionnaireGrid').querySelectorAll('.batch-check')) node.checked = selection.has(node.dataset.sid);
        updateSelection();
    }

    async function removeRows(ids, label, batch) {
        if (!ids.length || listBusy || active) return;
        const signal = requestSignal(), id = ++listRead;
        const current = () => !signal.aborted && id === listRead && !active;
        setListBusy(true);
        try {
            const yes = await ask('删除问卷','确定删除'+label+'？全部发布版本及答卷将一并删除，无法恢复。','确认删除',true);
            if (!current() || !yes) return;
            changed();
            const result = batch
                ? await request('POST',base+'questionnaire/batch-delete',{session_ids:ids},signal)
                : await request('DELETE',base+'questionnaire/'+encodeURIComponent(ids[0]),null,signal);
            if (!current()) return;
            selection.clear();
            rows = rows.filter(row => !ids.includes(row.session_id));
            updateTotals();
            showToast(result.message || '问卷已删除','success');
            await loadQuestionnaireList(true);
        } catch (error) {
            if (current()) status('qListStatus',error.message,'error');
        } finally {
            if (current()) setListBusy(false);
        }
    }
    function batchDeleteQuestionnaires() { return removeRows([...selection],selection.size+' 份问卷',true); }
    function deleteQuestionnaire(sid,name) { return removeRows([sid],'“'+(name||projectName(sid))+'”的问卷',false); }

    function qPath(sid) {
        return base + encodeURIComponent(sid) + '/questionnaire';
    }
    function versionParam(version) {
        return '?questionnaire_version=' + encodeURIComponent(version);
    }
    function fetchPublishedQuestionnaire(sid) {
        return readProjectQuestionnaire(sid,requestSignal());
    }

    function hasEdits(view) {
        return !!view && !!(view.dirty || byId('qNewTitle').value.trim() || byId('qNewOptions').value.trim());
    }
    function lock(view, busy) {
        view.busy = busy;
        view.form?.setDisabled(busy || !!view.needsReload);
        byId('qDetail').setAttribute('aria-busy',String(busy));
        for (const id of ['qBack','qDone','qReload','qSubmit','qGenerate','qPublish','qMore','qCancelAdd',
            'qNewTitle','qNewOptions','qNewType','qNewRequired','qNewIndicator']) {
            byId(id).disabled = busy || (id === 'qSubmit' && view.readOnly) ||
                (!!view.needsReload && ['qSubmit','qPublish','qGenerate'].includes(id));
        }
    }
    function resetEditor() {
        for (const id of ['qNewTitle','qNewOptions','qNewIndicator']) byId(id).value = '';
        byId('qNewType').value = 'open_ended';
        byId('qNewRequired').checked = false;
        byId('qNewOptionsLabel').hidden = true;
        byId('qMoreForm').hidden = true;
        byId('qMore').setAttribute('aria-expanded','false');
        status('qAddNotice');
    }
    function beginView(sid,name) {
        const ui = questionnaireSectionSnapshot();
        ++listRead;
        active?.form?.destroy();
        active = {
            sid,name:name || projectName(sid),signal:requestSignal(),
            form:null,version:null,busy:false,dirty:false,readOnly:false,resultsRead:0
        };
        ui.list.hidden = true;
        ui.detail.hidden = false;
        setText('qProject',active.name);
        setText('qPublished','');
        byId('qFields').replaceChildren();
        for (const id of ['qAnswerForm','qPublicLink','qCopyLink','qResults','qMore','qGenerate']) byId(id).hidden = true;
        resetEditor();
        closeResults();
        lock(active,false);
        status('qAnswerNotice');
        status('qNotice','正在读取已发布的问卷…');
        byId('qProject').focus();
        return active;
    }
    async function discard(view, message = '返回后将丢失尚未提交的内容。') {
        if (!hasEdits(view)) return true;
        return ask('放弃未保存内容',message,'确认放弃',true);
    }

    async function openQuestionnaire(sid,name,fromWorkflow = false) {
        if (!sid || active?.busy) return;
        bindControls();
        if (active && hasEdits(active)) {
            const before = active;
            if (!await discard(before,'打开问卷会替换当前未保存内容。') || active !== before) return;
        }
        const view = beginView(sid,name);
        try {
            const data = await fetchPublishedQuestionnaire(sid);
            if (!valid(view)) return;
            if (data.published !== false) return showPublication(view,data);
            view.missing = true;
            view.legacy = !!rows.find(row => row.session_id === sid)?.legacy_answer_count;
            if (view.legacy) byId('qResults').hidden = false;
            status('qNotice','该项目尚未发布问卷。请确认指标体系后再生成。');
            byId('qGenerate').hidden = false;
            setText('qGenerate','生成问卷');
            if (fromWorkflow) await generate();
        } catch (err) {
            if (!valid(view)) return;
            if (err.status === 404 && rows.find(row => row.session_id === sid)?.legacy_answer_count) {
                view.legacy = true;
                byId('qResults').hidden = false;
            }
            status('qNotice',err.message || '问卷读取失败，请重新加载。','error');
        }
    }

    async function backToQuestionnaireList() {
        const view = active;
        if (view?.busy) return;
        if (view && (!await discard(view) || !valid(view))) return;
        view?.form?.destroy();
        active = null;
        byId('qFields').replaceChildren();
        closeResults();
        resetEditor();
        await loadQuestionnaireList(true);
        if (!active && !byId('qList').hidden) byId('qListTitle').focus();
    }

    function generateQuestionnaireFromStep() {
        const sid = global.wfSessionId;
        if (!sid) { showToast('请先生成项目指标体系。','error');return }
        queued = {sid, name:byId('wfProjectName')?.value?.trim() || byId('wfSessionTitle')?.textContent?.trim() || projectName(sid)};
        return switchTab('questionnaire');
    }

    function showPublication(view,data) {
        if (!valid(view)) return;
        if (!data?.questionnaire?.length || !data.questionnaire_version || (data.session_id && data.session_id !== view.sid)) {
            throw new Error('问卷版本或题目不完整，请重新加载。');
        }
        const readOnly = !!data.is_submitted || !!data.my_answers?.length;
        const form = own.create(byId('qFields'),data.questionnaire,{
            initialAnswers:data.my_answers || [], readOnly,
            onProgress({answered,total,required,requiredAnswered}) {
                const progress = byId('qProgress');
                progress.max = total;
                progress.value = answered;
                setText('qProgressText','已答 '+answered+' / '+total+' 题'+(required?' · 必答题 '+requiredAnswered+' / '+required:''));
            },
            onChange() {
                if (!active || active.form !== form) return;
                active.dirty = true;
                status('qAnswerNotice');
            }
        });
        view.form?.destroy();
        Object.assign(view,{
            form,version:data.questionnaire_version,readOnly,dirty:false,missing:false,needsReload:false,
            submissionId:own.newSubmissionId()
        });
        closeResults();
        resetEditor();
        const indicators = new Map();
        for (const item of data.questionnaire) {
            if (item.related_indicator_id) indicators.set(String(item.related_indicator_id),item.related_indicator_name || item.related_indicator_id);
        }
        byId('qNewIndicator').innerHTML = '<option value="">不关联</option>' + [...indicators].map(([id,label]) =>
            '<option value="'+esc(id)+'">'+esc(label)+'</option>').join('');
        byId('qPublicLink').href = '/questionnaire?' + new URLSearchParams({ session:view.sid, version:view.version });
        for (const id of ['qAnswerForm','qPublicLink','qCopyLink','qResults','qMore','qGenerate']) byId(id).hidden = false;
        byId('qSubmit').hidden = readOnly;
        setText('qGenerate','按当前指标重新生成');
        setText('qPublished','版本 '+shortVersion(view.version)+' · '+data.questionnaire.length+' 题 · 会话 '+view.sid);
        const row = rows.find(r => r.session_id === view.sid);
        let message = readOnly ? '你已提交此版本，以下为本人答卷。' : '请核对项目名称和版本，完成必答题后提交。';
        if (row?.indicator_changed && row.questionnaire_version === view.version) {
            message += '\n项目指标已有更新，此版题目保持不变。';
        } else if (row?.questionnaire_version && row.questionnaire_version !== view.version) {
            message += '\n已载入最新发布版本。';
        }
        status('qNotice',message,readOnly?'success':'info');
        status('qAnswerNotice');
        lock(view,false);
    }

    async function generate() {
        const view = active;
        if (!valid(view) || view.busy || view.needsReload) return;
        const warning = view.version ? '将按当前指标重新生成，原版与答卷保留。指标和参数未变化时会复用原版。' :
            '将按项目当前指标生成并发布问卷。';
        lock(view,true);
        try {
            const proceed = await ask('确认发布问卷',warning+(hasEdits(view)?'成功后会替换未保存的内容。':''),'生成并发布');
            if (!valid(view) || !proceed) return;
            status('qNotice','正在生成问卷…');
            changed();
            const body = { session_id:view.sid, max_questions:30 };
            if (view.version) body.questionnaire_version = view.version;
            const result = await request('POST',base+'questionnaire',body,view.signal);
            if (!valid(view)) return;
            if (!result.data?.questionnaire?.length) throw new Error(result.message || '未生成题目，原问卷保持不变。');
            const reused = view.version === result.data.questionnaire_version;
            if (reused && hasEdits(view)) {
                status('qNotice','指标及生成参数未变化，已保留原版和本机输入。');
                return;
            }
            showPublication(view,result.data);
            status('qNotice',reused?'生成条件未变化，继续使用原发布版。':'问卷已发布。','success');
        } catch (error) {
            if (valid(view)) status('qNotice',error.message,'error');
        } finally {
            if (valid(view)) lock(view,false);
        }
    }

    async function submitQuestionnaire(sid) {
        const view = active;
        if (!valid(view) || (sid && view.sid !== sid) || view.busy || view.needsReload || view.readOnly || !view.form) return;
        const issue = view.form.validate();
        if (issue) { status('qAnswerNotice',issue,'error');return }
        const answers = view.form.answers();
        const body = { session_id:view.sid, questionnaire_version:view.version, submission_id:view.submissionId, answers };
        lock(view,true);
        status('qAnswerNotice','正在提交答卷…');
        changed();
        try {
            const result = await request('POST',base+'questionnaire/submit',body,view.signal);
            if (!valid(view)) return;
            if (result.data?.questionnaire_version !== view.version || result.data.saved !== answers.length) {
                throw new Error('未能核对提交回执，请保留当前输入并重试。');
            }
            view.form.setReadOnly(true);
            view.dirty = false;
            view.readOnly = true;
            byId('qSubmit').hidden = true;
            const receipt = result.data.reused ? '此答卷已经保存，无需重复提交。' : '已成功提交 '+answers.length+' 道题。';
            status('qNotice',receipt,'success');
            status('qAnswerNotice',receipt,'success');
            showToast(receipt,'success');
            rows = rows.map(row => row.session_id === view.sid && row.questionnaire_version === view.version
                ? {...row, is_submitted:true} : row);
            updateTotals();
            if (!byId('qResultsPanel').hidden) await readResults(view.version);
        } catch (error) {
            if (!valid(view)) return;
            const message = error.message + (error.status===409?' 请重新加载已提交的版本后核对。':'');
            status('qAnswerNotice',message,'error');
            status('qNotice',message,'error');
        } finally {
            if (valid(view)) lock(view,false);
        }
    }

    async function addQuestion(event) {
        event.preventDefault();
        const view = active;
        if (!valid(view) || view.busy || view.needsReload || !view.version) return;
        const question_text = byId('qNewTitle').value.trim();
        const question_type = byId('qNewType').value;
        const options = question_type==='open_ended'?[]:byId('qNewOptions').value.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
        if (!question_text || question_text.length > 1000) {
            status('qAddNotice','请输入不超过 1000 个字符的题目。','error');return;
        }
        if (question_type!=='open_ended' && (options.length < 2 || options.length > 100 ||
            new Set(options).size !== options.length || options.some(o => o.length>200))) {
            status('qAddNotice','请逐行输入 2 至 100 个不同选项，每项不超过 200 字。','error');return;
        }
        const body = {
            session_id:view.sid, questionnaire_version:view.version, question_type, question_text, options,
            required:byId('qNewRequired').checked, related_indicator_id:byId('qNewIndicator').value || null
        };
        lock(view,true);
        try {
            const yes = await ask('增补题目并发布','原版问卷与已有答卷将保留。'+(view.dirty?'新版本将替换未提交的填写内容。':''),'确认发布');
            if (!yes || !valid(view)) return;
            status('qAddNotice','正在发布…');
            changed();
            const result = await request('POST',base+'questionnaire/add-open-question',body,view.signal);
            if (!valid(view)) return;
            const version = result.data?.questionnaire_version;
            if (!version) throw new Error('未收到版本标识，请先重新加载核对。');
            if (result.data?.reused && version === view.version) {
                status('qAddNotice','本版已有此题，未重复添加。');
                return;
            }
            // 发布已完成，即使回读失败也不再使用旧版本提交或追加题目。
            view.needsReload = true;
            let publication;
            try {
                publication = await request('GET',qPath(view.sid)+versionParam(version),null,view.signal);
                if (!valid(view)) return;
                if (publication.data?.questionnaire_version !== version) throw new Error('版本不匹配');
            } catch (error) {
                if (valid(view)) status('qNotice','已有新版本。旧版填写内容已保留，请先重新加载。','error');
                throw new Error('已发布新版本，读取新题目失败。请使用“加载最新版本”核对。');
            }
            showPublication(view,publication.data);
            status('qNotice','已增补题目，新版本已发布。','success');
        } catch (error) {
            if (valid(view)) status('qAddNotice',error.message,'error');
        } finally {
            if (valid(view)) lock(view,false);
        }
    }

    function closeResults() {
        if (active) {
            ++active.resultsRead;
            active.results = null;
        }
        byId('qResultsPanel').hidden = true;
        byId('qResults').setAttribute('aria-expanded','false');
        byId('qSummary').replaceChildren();
        byId('qAnswerRows').replaceChildren();
        byId('qVersionSelect').replaceChildren();
        byId('qMoreRows').hidden = true;
        byId('qExportResults').disabled = true;
    }

    function statsRow(q,index) {
        const link = [q.related_indicator_id,q.related_indicator_name].filter(Boolean).map(esc).join(' · ');
        const options = (q.options || []).map(o =>
            '<li><span>'+esc(o.label)+'</span><b>'+Number(o.count||0)+' 次</b></li>').join('');
        return '<div class="survey-result"><strong>'+(index+1)+'. '+esc(q.question_text || q.question_id)+'</strong>'+
            (link?'<p class="survey-muted">关联指标 '+link+'</p>':'')+
            '<p>'+esc(own.labels[q.question_type] || '历史题目')+' · '+Number(q.answer_count)+' 条答案'+
            (q.average!=null?' · 量表均分 '+esc(q.average)+'（从 1 分起）':'')+'</p>'+
            (options?'<ul>'+options+'</ul>':'')+'</div>';
    }

    function describeAnswer(answer, question) {
        if (answer.text_answer) return answer.text_answer;
        const indices = Number.isInteger(answer.selected_level_index) ? [answer.selected_level_index] : answer.selected_option_indices || [];
        return indices.map(i => question?.options?.[i]?.label || '选项序号 '+(i+1)).join('、') || '未记录答案';
    }

    function renderAnswerRows(view) {
        const results = view.results;
        if (!results) return;
        const { data, summary } = results;
        const lookup = new Map(summary.questions.map(q => [q.question_id,q]));
        const items = data.slice(0,view.shown).map((answer,index) => {
            const question = lookup.get(answer.question_id);
            const title = answer.question_text || question?.question_text || answer.question_id;
            return '<div class="survey-result"><strong>'+(index+1)+'. '+esc(title)+'</strong>'+
                '<p>'+esc(describeAnswer(answer,question))+'</p>'+
                '<small>'+esc([answer.related_indicator_name,formatDate(answer.submitted_at)].filter(Boolean).join(' · '))+'</small></div>';
        });
        byId('qAnswerRows').innerHTML = items.length ?
            '<h2>答案明细（'+items.length+' / '+data.length+'）</h2>'+items.join('') : '<p class="survey-muted">此版本暂无答卷。</p>';
        byId('qMoreRows').hidden = items.length >= data.length;
    }

    async function readResults(version) {
        const view = active;
        if (!valid(view) || !version) return;
        const id = ++view.resultsRead;
        const current = () => valid(view) && id === view.resultsRead;
        view.results = null;
        byId('qResultsPanel').hidden = false;
        byId('qResults').setAttribute('aria-expanded','true');
        byId('qSummary').innerHTML = '';
        byId('qAnswerRows').innerHTML = '';
        byId('qMoreRows').hidden = true;
        byId('qExportResults').disabled = true;
        status('qResultsNotice','正在读取本版统计…');
        try {
            const result = await request('GET',qPath(view.sid)+'/answers'+versionParam(version),null,view.signal);
            if (!current()) return;
            if (result.questionnaire_version!==version || !Array.isArray(result.data) || !Array.isArray(result.summary?.questions)) {
                throw new Error('统计版本或答卷格式不匹配，请重新加载。');
            }
            view.results = result;
            view.shown = answerPageSize;
            const versions = result.versions || [];
            const select = byId('qVersionSelect');
            select.innerHTML = versions.map(item => {
                const key = item.questionnaire_version;
                const label = [shortVersion(key),formatDate(item.updated_at),key===view.version?'当前打开版':'',
                    item.submission_count!=null?item.submission_count+' 份答卷':item.answer_count+' 条答案'].filter(Boolean);
                return '<option value="'+esc(key)+'">'+esc(label.join(' · '))+'</option>';
            }).join('');
            select.value = version;
            const summary = result.summary;
            const counts = version==='legacy'
                ? '历史记录未分版，共 '+summary.answer_count+' 条答案。无法确认提交人数与原选项，请按原始序号核对。'
                : '收到 '+summary.submission_count+' 份答卷，共 '+summary.answer_count+' 条答案。';
            status('qResultsNotice',counts+' 统计仅供核对，不自动更改项目评分。');
            byId('qSummary').innerHTML = summary.questions.map(statsRow).join('');
            renderAnswerRows(view);
            byId('qExportResults').disabled = !result.data.length;
        } catch (error) {
            if (current()) status('qResultsNotice',error.message,'error');
        }
    }

    async function exportResults() {
        const view = active;
        if (!valid(view) || !view.results || byId('qExportResults').disabled) return;
        const id = view.resultsRead;
        const version = view.results.questionnaire_version;
        const current = () => valid(view) && view.resultsRead === id;
        byId('qExportResults').disabled = true;
        try {
            const response = await WBApi.blob(qPath(view.sid)+'/answers/export'+versionParam(version),{dedupe:false,signal:view.signal});
            if (!response.ok || !/^text\/csv(?:;|$)/i.test(response.headers.get('Content-Type') || '')) {
                throw new Error('未收到有效的 CSV 文件。');
            }
            const blob = await response.blob();
            if (!current()) return;
            if (!blob.size) throw new Error('下载内容为空，请重新导出。');
            const href = URL.createObjectURL(blob);
            const anchor = document.createElement('a');
            anchor.download = '问卷答卷_'+view.sid+'_'+shortVersion(version)+'.csv';
            anchor.href = href;
            anchor.click();
            setTimeout(() => URL.revokeObjectURL(href),1000);
            showToast('已导出选定版本的答卷。','success');
        } catch (error) {
            if (current()) status('qResultsNotice',error.message,'error');
        } finally {
            if (current()) byId('qExportResults').disabled = false;
        }
    }

    async function copySurveyLink() {
        const view = active;
        if (!valid(view) || !view.version) return;
        const link = new URL(byId('qPublicLink').href,location.origin).href;
        try {
            await navigator.clipboard.writeText(link);
            if (valid(view)) showToast('已复制本版问卷链接。','success');
        } catch (error) {
            if (valid(view)) status('qNotice','请手动复制本版问卷链接。\n'+link);
        }
    }

    function bindControls() {
        const ui = questionnaireSectionSnapshot();
        if (ui.bound) return;
        ui.bound = true;
        const bind = (id,event,handler) => byId(id).addEventListener(event,handler);
        const click = (id,handler) => bind(id,'click',handler);
        click('qRefresh',() => loadQuestionnaireList(true));
        bind('qSearchInput','input',filterQuestionnaireList);
        bind('qStatusFilter','change',filterQuestionnaireList);
        bind('qSelectAll','change',selectAllQuestionnaires);
        click('qBatchDelBtn',batchDeleteQuestionnaires);
        click('qPrevious',() => { page--; selection.clear(); renderList(); });
        click('qNext',() => { page++; selection.clear(); renderList(); });
        click('qBack',backToQuestionnaireList);
        click('qDone',backToQuestionnaireList);
        click('qReload',() => openQuestionnaire(active.sid,active.name));
        click('qGenerate',generate);
        click('qCopyLink',copySurveyLink);
        click('qMore',() => {
            const opening = byId('qMoreForm').hidden;
            byId('qMoreForm').hidden = !opening;
            byId('qMore').setAttribute('aria-expanded',String(opening));
            if (opening) byId('qNewTitle').focus();
        });
        click('qCancelAdd',() => { resetEditor(); byId('qMore').focus(); });
        bind('qNewType','change',() => {
            byId('qNewOptionsLabel').hidden = byId('qNewType').value === 'open_ended';
        });
        bind('qMoreForm','submit',addQuestion);
        bind('qAnswerForm','submit',event => { event.preventDefault(); return submitQuestionnaire(active?.sid); });
        click('qResults',() => byId('qResultsPanel').hidden ? readResults(active.version || (active.legacy ? 'legacy' : '')) : closeResults());
        bind('qVersionSelect','change',() => readResults(byId('qVersionSelect').value));
        click('qRefreshResults',() => readResults(byId('qVersionSelect').value || active.version || (active.legacy ? 'legacy' : '')));
        click('qExportResults',exportResults);
        click('qMoreRows',() => {
            if (valid(active) && active.results) { active.shown += answerPageSize; renderAnswerRows(active); }
        });
        bindQuestionnaireGrid();
    }

    global.addEventListener('beforeunload',event => {
        if (hasEdits(active) || active?.busy) {
            event.preventDefault();
            event.returnValue = '';
        }
    });
    Object.assign(global,{
        loadQuestionnaireList, backToQuestionnaireList, generateQuestionnaireFromStep,
        openQuestionnaire, submitQuestionnaire, deleteQuestionnaire,
        batchDeleteQuestionnaires, filterQuestionnaireList, selectAllQuestionnaires
    });
})(window);
