/* 逐项评分是可编辑表单，不能和不断重绘的步骤输出共用容器。 */
let scoreForm = null;
let fetchingScores = false;

function resetScoreForm() {
    scoreForm = null;
    document.getElementById('scoring-panel').classList.add('hidden');
    document.getElementById('score-rows').innerHTML = '';
    document.getElementById('score-result').textContent = '';
}

function scoreChanged(indicator, i) {
    const field = document.getElementById('score-' + i);
    const reason = document.getElementById('reason-' + i);
    const original = indicator.actual_score;
    return field.validity?.badInput || (field.value === '' ? original != null :
        original == null || Number(field.value) !== Number(original)) ||
        reason.value.trim() !== (indicator.score_reason || '').trim();
}

function hasScoreChanges() {
    return !!scoreForm?.indicators.some(scoreChanged);
}

async function openIndicatorScoring(reload = false) {
    if (!activeToolSession() || fetchingScores || scoreForm?.saving || activeTools.has('reorder') || activeTools.has('templates')) return;
    const sid = activeToolSession();
    const panel = document.getElementById('scoring-panel');
    if (scoreForm?.sid === sid && hasScoreChanges()) {
        if (!reload) {
            panel.classList.remove('hidden');
            panel.scrollIntoView({ block: 'start' });
            return;
        }
        if (!confirm('重新加载会丢弃未保存的评分，确定继续吗？')) return;
    }
    fetchingScores = true;
    const rows = document.getElementById('score-rows');
    rows.disabled = true;
    try {
        const response = await WBApi.get('/api/agent/workflow/' + encodeURIComponent(sid) + '/indicators-for-scoring');
        if (activeToolSession() !== sid) return;
        const indicators = response.data?.indicators;
        if (!response.success || !indicators?.length) throw new Error(response.message || '暂无可评分的指标');
        scoreForm = { sid, indicators, version: response.data.score_version, analyzing: new Set() };
        rows.innerHTML = indicators.map((ind, i) => {
            const name = ind.indicator_name || ind.level3_name;
            const points = (ind.evaluation_points || []).join('；');
            const source = { manual: '人工确认', project_evidence: '项目证据', legacy: '历史台账' }[ind.source];
            const anchor = ind.evidence_anchor;
            const evidence = [ind.evidence_id, typeof anchor === 'string' ? anchor : anchor?.locator].filter(Boolean).join(' · ');
            const legacy = ind.actual_score == null && ind.legacy_actual_score != null
                ? `旧记录为 ${esc(ind.legacy_actual_score)} 分，待核实` : '';
            return `<div class="score-item">
                <p class="muted">${esc(ind.level1_name)} / ${esc(ind.level2_name)}</p>
                <strong>${esc(name)}（满分 ${esc(ind.full_score)} 分）</strong>
                <p class="muted">${esc(ind.indicator_explanation)}</p>
                ${points ? '<p class="muted">评价要点为 ' + esc(points) + '</p>' : ''}
                ${ind.scoring_standard ? '<p class="muted">评分标准为 ' + esc(ind.scoring_standard) + '</p>' : ''}
                ${source ? '<p class="muted">当前来源为 ' + esc(source) + (evidence ? ' · ' + esc(evidence) : '') + '</p>' : ''}
                ${legacy ? '<p class="warn">' + legacy + '</p>' : ''}
                <div class="score-controls">
                    <label>得分<input type="number" id="score-${i}" min="0" max="${esc(ind.full_score)}"
                        step="any" value="${esc(ind.actual_score ?? '')}" placeholder="待核实"></label>
                    <label>评分理由<input type="text" id="reason-${i}" value="${esc(ind.score_reason)}" placeholder="填写得分或扣分依据"></label>
                    <button type="button" class="btn btn-sm" id="analyze-${i}" onclick="generateSingleAnalysis(${i})">AI 辅助分析</button>
                </div>
                <p class="score-analysis" id="analysis-${i}" role="status"></p>
            </div>`;
        }).join('');
        document.getElementById('score-result').textContent = '';
        panel.classList.remove('hidden');
        panel.scrollIntoView({ block: 'start' });
    } catch (error) {
        if (sid === activeToolSession()) showToast('加载指标失败，' + error.message, 'error');
    } finally {
        rows.disabled = false;
        fetchingScores = false;
    }
}

function readScore(ind, i) {
    const field = document.getElementById('score-' + i);
    const score = Number(field.value);
    const name = ind.indicator_name || ind.level3_name;
    if (ind.full_score == null || field.value.trim() === '' || !Number.isFinite(score) || score < 0 ||
        !Number.isFinite(Number(ind.full_score)) || score > Number(ind.full_score) || !field.checkValidity()) {
        field.focus();
        throw new Error(`请为“${name}”填写 0 到 ${ind.full_score} 之间的有效得分`);
    }
    return {
        indicator_id: ind.indicator_id, indicator_name: name,
        level1_name: ind.level1_name, level2_name: ind.level2_name, level3_name: ind.level3_name,
        full_score: ind.full_score, actual_score: score,
        score_reason: document.getElementById('reason-' + i).value.trim()
    };
}

async function generateSingleAnalysis(index) {
    const form = scoreForm;
    if (!form || form.sid !== activeToolSession() || fetchingScores || form.saving) return;
    const i = Number.isInteger(index) ? index : form.indicators.findIndex(scoreChanged);
    if (i < 0 || form.analyzing.has(i)) return;
    const button = document.getElementById('analyze-' + i);
    form.analyzing.add(i);
    if (button) button.disabled = true;
    try {
        const ind = form.indicators[i];
        const score = readScore(ind, i);
        const response = await WBApi.post('/api/agent/workflow/generate-indicator-analysis', {
            session_id: activeToolSession(), score_version: form.version, indicator_id: ind.indicator_id, level1_name: ind.level1_name,
            level2_name: ind.level2_name, level3_name: ind.level3_name,
            indicator_explanation: ind.indicator_explanation || '', scoring_standard: ind.scoring_standard || '',
            score_inputs: [{
                indicator_id: ind.indicator_id, evaluation_point: score.indicator_name,
                score: score.actual_score, reason: score.score_reason
            }]
        }, { long: true });
        if (form !== scoreForm || form.sid !== activeToolSession()) return;
        if (!response.success || !response.data?.analysis) throw new Error(response.message || '未收到分析结果');
        const output = document.getElementById('analysis-' + i);
        output.textContent = `基于 ${score.actual_score} 分的辅助分析\n${response.data.analysis}`;
        refreshToolUsage(form.sid);
    } catch (error) {
        if (form === scoreForm) showToast('分析失败，' + error.message, 'error');
    } finally {
        form.analyzing.delete(i);
        if (button) button.disabled = false;
    }
}

async function saveIndicatorScores() {
    const form = scoreForm;
    if (!form || form.sid !== activeToolSession() || fetchingScores || form.saving) return;
    const button = document.getElementById('save-scores');
    const result = document.getElementById('score-result');
    const changes = new Map();
    try {
        form.indicators.forEach((ind, i) => {
            if (scoreChanged(ind, i)) changes.set(i, readScore(ind, i));
        });
        if (!changes.size) {
            result.textContent = '没有修改过的评分。';
            return;
        }
        button.disabled = form.saving = true;
        const response = await WBApi.post('/api/agent/workflow/save-indicator-scores', {
            session_id: activeToolSession(), score_version: form.version, scores: [...changes.values()]
        });
        if (form !== scoreForm) return;
        const data = response.data;
        if (!response.success || data?.saved_count !== changes.size) {
            throw new Error(response.message || '服务器未确认全部修改，请重新核对');
        }
        form.version = data.score_version;
        changes.forEach((score, i) => Object.assign(form.indicators[i], score));
        document.getElementById('score-summary-panel').classList.add('hidden');
        document.getElementById('indicator-panel').classList.add('hidden');
        if (!deductionsDirty) document.getElementById('deduction-panel').classList.add('hidden');
        notifyToolChange(form.sid);
        const review = data.review_steps?.length ? ' 待复核步骤为 ' + data.review_steps.join('、') + '。' : '';
        const dirty = hasScoreChanges() ? '另有修改尚未保存。' : '';
        result.textContent = `已保存 ${changes.size} 项评分。${review}${dirty}`;
        showToast(result.textContent);
    } catch (error) {
        if (form !== scoreForm) return;
        result.textContent = '保存失败，' + error.message + (error.status === 409 ? '。请先记下本地修改，再重新加载评分。' : '');
        showToast(result.textContent, 'error');
    } finally {
        button.disabled = form.saving = false;
    }
}

async function showScoreSummary() {
    await runTool('summary', '获取评分汇总', async sid => {
        const { data } = await readTool(sid, 'score-summary');
        if (sid !== activeToolSession()) return;
        const groups = data?.level1_scores;
        if (!Array.isArray(groups) || !groups.length) throw new Error('暂无可汇总的评分');
        const grade = data.score_100 == null ? '待核实' : data.grade;
        const score = data.score_100 == null ? '待核实' : data.score_100 + ' 分';
        const caveat = data.allocation_valid === false ? '指标层级或分值分配异常，请修正后评级。' : '';
        document.getElementById('score-summary-content').innerHTML = `
            <p>综合得分 <strong>${esc(score)}</strong>　等级 <strong>${esc(grade)}</strong></p>
            <p class="muted">共 ${esc(data.total_count)} 项，已核实 ${esc(data.scored_count)} 项，
                ${esc(data.missing_count)} 项待核实。仅统计已保存的得分。</p>
            <p class="warn">${caveat}</p>
            <table class="score-table">
                <thead><tr><th>一级指标</th><th>满分</th><th>已核分</th><th>得分率</th></tr></thead>
                <tbody>${groups.map(row => `
                    <tr><th scope="row">${esc(row.name)}</th><td>${esc(row.full_score)}</td>
                        <td>${esc(row.actual_score ?? '—')}</td>
                        <td>${row.score_rate == null ? '待核实' : esc(row.score_rate) + '%'}</td></tr>
                `).join('')}</tbody>
                <tfoot><tr><th scope="row">合计</th><td>${esc(data.total_full)}</td><td>${esc(data.total_score)}</td>
                    <td>${data.score_100 == null ? '待核实' : esc(data.score_100) + '%'}</td></tr></tfoot>
            </table>`;
        // 以单行容纳一个指标，超长名称自然换行。缺项不绘制虚假的零分柱。
        document.getElementById('score-chart').innerHTML = groups.map(row => `
            <div class="score-bar"><span>${esc(row.name)}</span>
                ${row.score_rate == null ? '<span>待核实</span>' :
                    `<progress max="100" value="${esc(row.score_rate)}" aria-label="${esc(row.name)}得分率"></progress>`}
                <span>${esc(row.actual_score ?? '—')} / ${esc(row.full_score)}</span>
            </div>`).join('');
        showTool('score-summary-panel');
    });
}

function drawIndicatorTree(indicators) {
    const rows = [];
    let previous = null;
    for (const ind of indicators) {
        // 使用服务端的真实索引。同名指标和数字开头的名称不会合并或重排。
        for (let level = 1; level <= 3; level++) {
            const field = 'level' + level;
            const index = ind[field + '_index'];
            const count = ind[field + '_count'];
            if (previous && level < 3 && previous.level1_index === ind.level1_index
                && previous[field + '_index'] === index) continue;
            const points = level === 3 ? ind.full_score : ind[field + '_score'];
            const name = ind[field + '_name'];
            const parents = [ind.level1_index, ind.level2_index].slice(0, level - 1);
            const movable = [count, index, ...parents].every(Number.isInteger);
            const buttons = movable ? [-1, 1].map(direction => {
                const next = index + direction;
                const action = direction < 0 ? '上移' : '下移';
                return `<button class="btn btn-sm" aria-label="${action}${esc(name)}"
                    onclick="moveIndicator('${field}',${[index, next, ...parents].join(',')})"
                    ${next < 0 || next >= count ? 'disabled' : ''}>${direction < 0 ? '↑' : '↓'}</button>`;
            }).join('') : '';
            rows.push(`<div class="tree-row tree-level-${level}">
                <span>${esc(name)}（${esc(points ?? '待核实')} 分）</span>${buttons}
            </div>`);
        }
        previous = ind;
    }
    document.getElementById('indicator-list').innerHTML = rows.join('');
}

async function loadIndicatorTree(sid) {
    const { data } = await readTool(sid, 'indicators-for-scoring');
    if (activeToolSession() !== sid) return;
    if (!data?.indicators?.length) throw new Error('指标体系尚未生成');
    indicatorVersion = data.score_version;
    drawIndicatorTree(data.indicators);
    showTool('indicator-panel');
}

function openIndicatorTree() {
    return runTool('reorder', '加载指标体系', loadIndicatorTree);
}

async function moveIndicator(level, from, to, parentL1, parentL2) {
    if (hasScoreChanges() || deductionsDirty || scoreForm?.saving || fetchingScores) {
        showToast('请先完成评分并保存本地修改。', 'error');
        return;
    }
    await runTool('reorder', '调整指标顺序', async sid => {
        const { data } = await postTool(sid, 'reorder-indicators', {
            level, from_index: from, to_index: to, parent_l1_idx: parentL1,
            parent_l2_idx: parentL2, score_version: indicatorVersion
        });
        if (sid !== activeToolSession()) return;
        resetScoreForm();
        document.getElementById('deduction-panel').classList.add('hidden');
        document.getElementById('score-summary-panel').classList.add('hidden');
        const review = data?.review_steps?.length ? '待复核步骤为 ' + data.review_steps.join('、') + '。' : '';
        try {
            await loadIndicatorTree(sid);
            showToast('指标排序已更新。' + review);
        } catch (error) {
            document.getElementById('indicator-panel').classList.add('hidden');
            showToast('指标排序已提交，列表刷新失败。请重新加载指标。', 'error');
        }
    }, { replacingIndicators: true });
}
