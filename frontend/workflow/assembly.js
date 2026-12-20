/* 组装只提交最新勾选和顺序。旧报告被覆盖前需要确认并校验版本。 */
let reportSections = [];
let sectionsDirty = false;
let sectionSource = null;
let draggedSection = null;

async function openReportAssembly(reload = false) {
    if (sectionsDirty && !reload) {
        showTool('report-assembly-panel');
        return;
    }
    if (sectionsDirty && !confirm('重新加载将放弃尚未保存的章节调整，确定继续吗？')) return;
    await runTool('assembly', '加载章节', async sid => {
        const [order, report] = await Promise.all([
            readTool(sid, 'report-order'),
            readTool(sid, 'report').catch(error => {
                if (error.status === 404) return null;
                throw error;
            })
        ]);
        if (sid !== activeToolSession()) return;
        if (!Array.isArray(order.data) || !order.data.length) throw new Error('未读取到章节');
        reportRevision = report?.data?.revision;
        renderSectionOrder(order.data);
        document.getElementById('order-status').textContent = '勾选需要的章节。可拖动，或用上下箭头调整排序。';
        showTool('report-assembly-panel');
    });
}

function renderSectionOrder(sections) {
    reportSections = sections.map(item => ({ ...item }));
    sectionSource = { sid: activeToolSession(), revision: reportRevision };
    sectionsDirty = false;
    showAssemblyDraft('');
    drawSectionRows();
}

function showAssemblyDraft(text) {
    const preview = document.getElementById('assembly-draft');
    document.getElementById('assembly-draft-content').textContent = text;
    preview.hidden = !text;
    if (text) preview.scrollIntoView({ block: 'nearest' });
}

function drawSectionRows() {
    const container = document.getElementById('section-order-list');
    container.innerHTML = reportSections.map((item, i) => {
        const locked = item.client_editable === false;
        const drag = locked ? '' : `draggable="true" ondragstart="dragSection(event, ${i})"
            ondragend="draggedSection=null" ondragover="event.preventDefault()" ondrop="dropSection(event, ${i})"`;
        return `<div class="section-row" ${drag}>
            <label><input type="checkbox" ${item.enabled !== false ? 'checked' : ''} ${locked ? 'disabled' : ''}
                onchange="toggleSection(${i}, this.checked)"> ${esc(item.name)}</label>
            <span class="muted">${item.has_content ? '已有内容' : '暂无正文'}</span>
            ${locked ? '<span class="muted">固定章节</span>' :
                [-1, 1].map(direction => `<button class="btn btn-sm" data-move="${i}"
                    onclick="moveSection(${i}, ${i + direction})"
                    aria-label="${direction < 0 ? '上移' : '下移'}${esc(item.name)}"
                    ${canMoveSection(i, i + direction) ? '' : 'disabled'}>${direction < 0 ? '↑' : '↓'}</button>`).join('')}
        </div>`;
    }).join('');
}

function markOrderChanged() {
    sectionsDirty = true;
    showAssemblyDraft('');
    document.getElementById('order-status').textContent = '章节设置有修改，保存设置或组装报告后生效。';
}

function toggleSection(index, enabled) {
    reportSections[index].enabled = enabled;
    markOrderChanged();
}

function dragSection(event, index) {
    draggedSection = index;
    event.dataTransfer.setData('text/plain', String(index));
}

function dropSection(event, to) {
    event.preventDefault();
    moveSection(draggedSection, to);
    draggedSection = null;
}

function canMoveSection(from, to) {
    return Number.isInteger(from) && from !== to && !!reportSections[from] && !!reportSections[to]
        && reportSections.slice(Math.min(from, to), Math.max(from, to) + 1)
            .every(item => item.client_editable !== false);
}

function moveSection(from, to) {
    if (!canMoveSection(from, to) || activeTools.has('assembly')) return;
    reportSections.splice(to, 0, reportSections.splice(from, 1)[0]);
    markOrderChanged();
    drawSectionRows();
    document.querySelector('[data-move="' + to + '"]:not(:disabled)')?.focus();
}

async function saveOrder(sid) {
    if (sectionSource?.sid !== sid) throw new Error('请先加载当前项目的章节');
    const include = reportSections.filter(item => item.enabled !== false).map(item => item.key);
    if (!include.length) throw new Error('请至少选择一个章节');
    await postTool(sid, 'report-order', { sections: reportSections });
    if (activeToolSession() === sid) {
        sectionsDirty = false;
        document.getElementById('order-status').textContent = '章节设置已保存。重新组装后，报告将采用此顺序。';
    }
    return include;
}

async function saveReportOrder() {
    await runTool('assembly', '保存章节设置', saveOrder);
}

async function assembleReport() {
    if (hasScoreChanges() || scoreForm?.saving || moduleChanged() || deductionsDirty ||
        ['modules', 'deductions', 'templates', 'reorder'].some(key => activeTools.has(key))) {
        showToast('请先保存并完成评分、扣分点或模块操作，再组装报告。', 'error');
        return;
    }
    const source = sectionSource;
    await runTool('assembly', '组装报告', async sid => {
        if (!source || source.sid !== sid) throw new Error('请先加载当前项目的章节');
        // 保存排序会触发状态刷新。并发更新的正文不能作为用户已核对的版本提交。
        const changed = () => sectionSource !== source || source.revision !== reportRevision;
        const conflict = '报告版本已更新，请重新加载章节并核对最新正文。';
        if (changed()) throw new Error(conflict);
        if (source.revision && !confirm('组装会替换服务器当前的报告，包括直接编辑过的正文。确定继续吗？')) return;
        const include = await saveOrder(sid);
        if (sid !== activeToolSession()) return;
        if (changed()) throw new Error(conflict);
        const result = await postTool(sid, 'assemble-report', {
            show_title: true, include_sections: include, revision: source.revision
        });
        if (sid !== activeToolSession()) return;
        const data = result.data;
        if (!data?.report?.trim()) throw new Error('未收到报告正文');
        const draft = data.draft || data.review_steps?.length;
        showAssemblyDraft(draft ? data.report : '');
        const status = document.getElementById('order-status');
        if (draft) {
            status.textContent = '已生成草稿，待复核步骤为 ' + (data.review_steps || []).join('、') + '。复核后请重新组装。';
        } else {
            source.revision = reportRevision = data.revision;
            document.getElementById('report-title').textContent = '最终报告预览';
            document.getElementById('report-content').textContent = data.report;
            showTool('report-area');
            status.textContent = '报告组装完成，已保存 ' + data.section_count + ' 个章节。';
            document.getElementById('quick-actions').classList.remove('hidden');
        }
        showToast(status.textContent, draft ? 'info' : 'success');
    });
}

let moduleState = null;

function moduleChanged() {
    if (!moduleState) return false;
    const name = document.getElementById('module-name').value;
    const text = document.getElementById('module-content').value;
    return name !== moduleState.name || text !== moduleState.content;
}

function renderModule(key) {
    const item = moduleState.items.find(entry => entry.key === key);
    const existing = !!item;
    const input = document.getElementById('module-name');
    const text = document.getElementById('module-content');
    input.value = item?.name || '';
    input.readOnly = existing;
    text.value = item?.content || '';
    document.getElementById('module-select').value = key;
    document.getElementById('module-delete').hidden = !existing;
    document.getElementById('module-generate').hidden = !existing;
    document.getElementById('module-save').textContent = existing ? '保存修改' : '添加模块';
    Object.assign(moduleState, { key, name: input.value, content: text.value });
}

function selectModule(key) {
    if (moduleChanged() && !confirm('切换模块将放弃当前编辑，确定继续吗？')) {
        document.getElementById('module-select').value = moduleState.key;
        return;
    }
    renderModule(key);
}

async function loadModules(sid, key = '') {
    const result = await readTool(sid, 'modules');
    if (sid !== activeToolSession()) return;
    const items = result.data?.modules;
    if (!Array.isArray(items)) throw new Error('未读取到模块列表');
    moduleState = { sid, items, revision: result.data.revision };
    document.getElementById('module-select').innerHTML = '<option value="">添加自定义模块</option>'
        + items.map(item => `<option value="${esc(item.key)}">${esc(item.name)}</option>`).join('');
    renderModule(key);
    showTool('module-panel');
}

async function addCustomModule(reload = false) {
    if (moduleChanged() && !reload) {
        showTool('module-panel');
        return;
    }
    if (moduleChanged() && !confirm('重新加载将放弃未保存的模块修改，确定继续吗？')) return;
    await runTool('modules', '加载模块', sid => loadModules(sid));
}

async function submitModule(action = 'save') {
    if (!moduleState || moduleState.sid !== activeToolSession()) return;
    const name = document.getElementById('module-name').value.trim();
    const content = document.getElementById('module-content').value;
    const existing = !!moduleState.key;
    if (!name) {
        showToast('请填写模块名称。', 'error');
        document.getElementById('module-name').focus();
        return;
    }
    if (action === 'delete' && (!existing || !confirm('确定删除“' + name + '”及其正文吗？'))) return;
    if (action === 'generate' && (!existing || !confirm('生成将调用模型并替换此模块的内容，确定继续吗？'))) return;
    if (action === 'save' && existing && moduleState.content.trim() && !content.trim()
        && !confirm('当前正文为空。确定清空此模块吗？')) return;
    await runTool('modules', '提交模块', async sid => {
        const key = moduleState.key || 'custom_' + Date.now();
        const path = action === 'save' ? (existing ? 'update-module-content' : 'add-custom-module') : action + '-module';
        await postTool(sid, path, {
            module_key: key, module_name: name, revision: moduleState.revision,
            content: action === 'save' ? content : undefined
        });
        if (sid !== activeToolSession()) return;
        try {
            await loadModules(sid, action === 'delete' ? '' : key);
            showToast('模块已更新。请复核后重新组装报告。');
        } catch (error) {
            showToast('模块已提交，但列表刷新失败。请先重新加载，避免重复提交。', 'error');
        }
    });
}
