/* 两个独立页面的回归。按 HTML 顺序执行真实脚本，只有 HTTP、文件下载和 DOM 使用本地桩。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { join } = require('node:path');

const read = path => fs.readFileSync(join(__dirname, '../frontend', path), 'utf8');
const ok = data => Response.json({ success: true, data });
const fail = (status, detail, headers) => Response.json({ detail }, { status, headers });

function page(name, route, status = {}) {
    const html = read(name + '/index.html');
    const dom = new Map(), requests = [], downloads = [];
    function element(tag) {
        const classes = new Set();
        return {
            tag, children: [], style: {}, dataset: {}, value: '', textContent: '',
            scrollHeight: 240, scrollTop: 0, clientHeight: 240, open: true,
            disabled: false, hidden: false, listeners: {},
            set innerHTML(value) {
                this.markup = value;
                this.children = [];
                // 表单重新赋 innerHTML 时浏览器会丢弃原控件及其已输入内容。
                for (const [input, type, id] of value.matchAll(/<([\w-]+)\b[^>]*\sid="([^"]+)"[^>]*>/g)) {
                    const el = element(type);
                    el.value = input.match(/\bvalue="([^"]*)"/)?.[1] || '';
                    dom.set(id, el);
                }
            },
            get innerHTML() { return this.markup || ''; },
            get classList() {
                return {
                    add: n => classes.add(n), remove: n => classes.delete(n), contains: n => classes.has(n),
                    toggle: (n, enabled) => enabled ? classes.add(n) : classes.delete(n)
                };
            },
            appendChild(child) { this.children.push(child); return child; },
            append(...children) { this.children.push(...children); },
            querySelector() { return null; }, querySelectorAll() { return []; },
            addEventListener(key, fn) { this.listeners[key] = fn; },
            setAttribute(key, value) { this[key] = value; },
            click() { if (tag === 'a') downloads.push(this.download); (this.onclick || this.listeners.click)?.(); },
            focus() {}, scrollIntoView() {}, remove() {}, checkValidity() { return true; }, reportValidity() { return this.checkValidity(); }
        };
    }
    for (const [, tag, id] of html.matchAll(/<(\w+)\b[^>]*\sid="([^"]+)"/g)) dom.set(id, element(tag));
    const get = id => dom.get(id);
    const storage = new Map([['token', 'fixture']]);
    const window = {
        document: { ...element('document'), body: element('body'), createElement: element, getElementById: get },
        location: { pathname: '/' + name, search: '?session=test' },
        sessionStorage: { getItem: k => storage.get(k), setItem: (k,v) => storage.set(k,v), removeItem: k => storage.delete(k) },
        localStorage: { getItem: () => null },
        async fetch(url, options = {}) {
            const body = typeof options.body === 'string' ? JSON.parse(options.body) : options.body;
            const method = options.method || 'GET';
            requests.push({ url, method, body, headers: new Headers(options.headers) });
            if (url.endsWith('/status')) return ok({ step_summaries: [{ step_number: 14, content_preview: '只有预览' }], ...status });
            return route(url, body, method);
        },
        URL: { createObjectURL: () => 'blob:fixture', revokeObjectURL() {} },
        URLSearchParams, AbortController, Headers, FormData, Response, TextDecoder,
        setTimeout() {}, clearTimeout() {}, addEventListener() {}, confirm: () => true, console
    };
    window.window = window;
    vm.createContext(window);
    const run = code => vm.runInContext(code, window);
    for (const [, file] of html.matchAll(/<script src="\/static\/([^"]+\.js)"/g)) run(read(file));
    run("sessionId = 'test'");
    return { run, get, requests, downloads, window, storage, messages: () => get('toast-container').children.map(el => el.textContent).join('\n') };
}

test('独立报告页完整显示短稿，预览不解释报告中的 HTML', async () => {
    const content = '结论 <b>原文</b>';
    const p = page('report', () => ok({ content, revision: 'r1' }));
    await p.run('loadReport()');
    assert.equal(p.get('editor').value, content);
    assert.doesNotMatch(p.get('preview').innerHTML, /<b>/);
});

test('正文加载失败时不能把截断预览当成正文提交', async () => {
    const p = page('report', () => fail(404, '正文不存在'));
    await p.run('loadReport()');
    await p.run('saveReport()');
    assert.equal(p.get('editor').value, '');
    assert.equal(p.requests.filter(r => r.method === 'POST').length, 0);
    assert.match(p.messages(), /失败|不存在/);
});

test('冲突保留本地草稿，并阻止从服务器旧稿导出', async () => {
    const p = page('report', url => url.endsWith('/report')
        ? ok({ content: '服务器原稿', revision: 'r1' }) : fail(409, '已有新版'));
    await p.run('loadReport()');
    p.get('editor').value = '本地草稿';
    await p.run('saveReport()');
    assert.equal(p.requests.find(r => r.method === 'POST').body.revision, 'r1');
    await p.run("exportEditedReport('pdf')");
    assert.equal(p.get('editor').value, '本地草稿');
    assert.equal(p.get('modified-badge').style.display, 'inline-block');
    assert.equal(p.requests.filter(r => r.url.endsWith('/export')).length, 0);
});

test('手工编辑后导出，先保存新版本、再生成和下载正确文件', async () => {
    const p = page('report', url => {
        if (url.endsWith('/report')) return ok({ content: '旧稿', revision: 'r1' });
        if (url.endsWith('/save-report')) return ok({ revision: 'r2' });
        if (url.endsWith('/export')) return ok({ file_name: '测试 +.pdf' });
        return new Response('%PDF-1.7\nfixture');
    });
    await p.run('loadReport()');
    p.get('editor').value = '新稿';
    await p.run("exportEditedReport('pdf')");
    assert.deepEqual(p.requests.filter(r => r.method === 'POST').map(r => r.url.split('/').pop()), ['save-report', 'export']);
    assert.equal(p.requests.find(r => r.url.endsWith('/save-report')).body.content, '新稿');
    assert.equal(p.requests.find(r => r.url.endsWith('/export')).body.revision, 'r2');
    assert.equal(p.requests.at(-1).url, '/api/agent/download/' + encodeURIComponent('测试 +.pdf'));
    assert.deepEqual(p.downloads, ['测试 +.pdf']);
});

const indicators = ['甲','乙','丙'].map((name, i) => ({
    level1_name: '一级', level2_name: '二级', level3_name: name, indicator_name: name,
    indicator_id: 'i' + i, full_score: 10, evaluation_points: [],
    actual_score: i === 0 ? 7 : null, score_reason: i === 0 ? '原理由' : ''
}));
function scoring() {
    return page('workflow', url => {
        if (url.endsWith('/indicators-for-scoring')) return ok({ indicators, score_version: 1 });
        if (url.endsWith('/generate-indicator-analysis')) return ok({ analysis: '<b>说明</b>' });
        return ok({ saved_count: 1, score_table: '评分表', score_version: 2, review_steps: [14] });
    });
}

test('已核定分数和理由预填，未核实保持空白', async () => {
    const p = scoring();
    await p.run('openIndicatorScoring()');
    assert.equal(p.get('score-0').value, '7');
    assert.equal(p.get('reason-0').value, '原理由');
    assert.equal(p.get('score-1').value, '');
});

test('部分改分仅上送修改项，包括明确填写的零分，保留并发版本', async () => {
    const p = scoring();
    await p.run('openIndicatorScoring()');
    p.get('score-1').value = '0';
    await p.window.saveIndicatorScores(indicators);
    const body = p.requests.find(r => r.method === 'POST').body;
    assert.deepEqual(body.scores.map(s => [s.indicator_id, s.actual_score]), [['i1', 0]]);
    assert.equal(body.score_version, 1);
    assert.notEqual(p.get('report-content').textContent, '评分表');
});

test('不提交无改动、空分原因或越界分值', async () => {
    const p = scoring();
    await p.run('openIndicatorScoring()');
    await p.window.saveIndicatorScores(indicators);
    p.get('reason-1').value = '补充原因';
    await p.window.saveIndicatorScores(indicators);
    p.get('score-1').value = '11';
    await p.window.saveIndicatorScores(indicators);
    assert.equal(p.requests.filter(r => r.method === 'POST').length, 0);
});

test('AI 分析返回后同一行未保存的评分仍在', async () => {
    const p = scoring();
    await p.run('openIndicatorScoring()');
    p.get('score-1').value = '6.5';
    await p.window.generateSingleAnalysis(indicators);
    assert.equal(p.get('score-1').value, '6.5');
    assert.equal(p.requests.at(-1).body.indicator_id, 'i1');
    assert.equal(p.requests.at(-1).body.score_inputs[0].indicator_id, 'i1');
    assert.match(p.get('analysis-1').textContent, /<b>说明<\/b>/);
});

test('工作流下载失败不显示导出成功，409 未确认时不重放', async () => {
    const p = page('workflow', url => url.endsWith('/export') ? ok({ file_name: '报告.docx' }) : fail(404, '未找到'));
    await p.run("exportReport('word')");
    assert.match(p.messages(), /失败/);
    assert.doesNotMatch(p.messages(), /导出成功/);
    const blocked = page('workflow', () => fail(409, '缺章', { 'X-Export-Blocked': '1' }));
    blocked.window.confirm = () => false;
    await blocked.run("exportReport('word')");
    assert.equal(blocked.requests.length, 1);
    assert.deepEqual(blocked.downloads, []);
});

test('样式和排序被服务端拒绝时不能报成功', async () => {
    const p = page('workflow', () => fail(422, '配置无效'));
    for (const [id, value] of Object.entries({font: 'SimSun', 'font-size': '12', 'line-spacing': '1.5', 'page-margin': '2.5'}))
        p.get('export-' + id).value = value;
    await p.run('saveExportStyle()');
    await p.run("moveIndicator('level1', 0, 1)");
    assert.doesNotMatch(p.messages(), /已保存|排序已更新/);
    assert.match(p.messages(), /配置无效/);
});

test('组装时保留章节顺序与勾选，服务端草稿不能宣称已完成', async () => {
    const p = page('workflow', url => url.endsWith('/report-order') ? ok(null) :
        ok({ draft: true, review_steps: [9, 14], report: '草稿', section_count: 1 }));
    await p.window.renderSectionOrder([{key:'a',name:'甲',enabled:false},{key:'b',name:'乙',enabled:true}], true);
    await p.run('assembleReport()');
    assert.equal(p.requests[0].url, '/api/agent/workflow/report-order');
    assert.deepEqual(p.requests.at(-1).body.include_sections, ['b']);
    assert.match(p.messages(), /待复核|草稿/);
    assert.doesNotMatch(p.messages(), /组装完成/);
});

test('全不选不应误组装所有章节', async () => {
    const p = page('workflow', () => ok({ report: '报告' }));
    await p.window.renderSectionOrder([{ key:'a', name:'甲', enabled:false }], true);
    await p.run('assembleReport()');
    assert.equal(p.requests.filter(r => r.url.endsWith('/assemble-report')).length, 0);
});

test('文件标签按原路径移除，文件名不会进入内联事件代码', () => {
    const p = page('workflow', () => ok(null));
    const file = { file_path: "C:\\资料\\x'1.pdf", original_name: '<b>测试</b>.pdf' };
    p.window.testFile = file;
    p.run('uploadedFiles.push(testFile); addFileTag(testFile)');
    const tag = p.get('file-list').children[0];
    assert.doesNotMatch(tag.innerHTML, /onclick=|<b>/);
    tag.children.at(-1).click();
    assert.equal(p.run('uploadedFiles.length'), 0);
});

test('审批中不能重复提交，审批失败后保留反馈和重试入口', async () => {
    const p = page('workflow', () => fail(409, '审批点已变更'));
    p.window.watchWorkflowStatus = () => {};
    p.window.showApprovalPanel({ step_number: 6, step_name: '指标体系' });
    p.get('approval-feedback').value = '请核对合计';
    await Promise.all([p.run('doApprove(false)'), p.run('doApprove(false)')]);
    assert.equal(p.requests.length, 1);
    assert.equal(p.requests[0].body.approval_step, 6);
    assert.equal(p.get('approval-feedback').value, '请核对合计');
    assert.equal(p.get('approval-panel').classList.contains('hidden'), false);
    assert.match(p.messages(), /审批点已变更/);
});

test('已发布问卷不再生成，用实际返回题数展示', async () => {
    const p = page('workflow', () => ok({ total_questions: 1, questionnaire: [{ id: 'q' }] }));
    await p.run('generateQuestionnaire()');
    assert.deepEqual(p.requests.map(r => r.method), ['GET']);
    assert.match(p.messages(), /1 /);
    assert.doesNotMatch(p.messages(), /undefined/);
});

test('上传未结束时不能发起工作流，失败后允许重新选择文件', async () => {
    const p = page('workflow', () => fail(422, '格式不支持'));
    const pending = p.window.handleFiles([new Blob(['fake'])]);
    assert.equal(p.get('start-btn').disabled, true);
    await pending;
    assert.equal(p.get('start-btn').disabled, false);
    assert.match(p.messages(), /格式不支持/);
});

test('工作流导出只对明确许可的 409 提醒一次，下载时带认证', async () => {
    const p = page('workflow', (url, body) => {
        if (url.includes('/download/')) return new Response('%PDF-1.7\nfixture');
        return body.force ? ok({ file_name: '成绩.pdf' }) : fail(409, '缺章', { 'X-Export-Blocked': '1' });
    });
    await p.run("exportReport('pdf')");
    assert.deepEqual(p.downloads, ['成绩.pdf']);
    assert.equal(p.requests.at(-1).headers.get('Authorization'), 'Bearer fixture');
    assert.equal(p.requests[1].body.force, true);
    assert.equal(p.requests[1].body.style_mode, undefined);
});

test('报告冲突可比对新版，明确接受后才能用最新 revision 继续编辑', async () => {
    let reads = 0;
    const p = page('report', (url, body) => {
        if (url.endsWith('/report')) return ++reads === 1
            ? ok({ content: '一版', revision: 'r1' })
            : ok({ content: '他人提交的二版', revision: 'r2' });
        return body.revision === 'r1' ? fail(409, '版本过期') : ok({ revision: 'r3' });
    });
    await p.run('loadReport()');
    p.get('editor').value = '我的修改';
    await p.run('saveReport()');
    await p.run('compareVersion()');
    assert.equal(p.get('server-content').textContent, '他人提交的二版');
    assert.equal(p.get('editor').value, '我的修改');
    p.window.confirm = () => false;
    p.run('acceptServerBase()');
    assert.equal(await p.run('saveReport()'), false);
    p.window.confirm = () => true;
    p.run('acceptServerBase()');
    assert.equal(await p.run('saveReport()'), true);
    assert.deepEqual(p.requests.filter(r => r.method === 'POST').map(r => r.body.revision), ['r1', 'r2']);
    assert.equal(p.requests.at(-1).body.content, '我的修改');
});

test('保存中的后续输入保留未保存标记，重复点击只发一个请求', async () => {
    const gate = Promise.withResolvers();
    const p = page('report', url => url.endsWith('/report') ? ok({ revision: '1', content: '初稿' }) : gate.promise);
    await p.run('loadReport()');
    p.get('editor').value = '第一处修改';
    const pending = p.run('saveReport()');
    p.get('editor').value += '第二处修改';
    await p.run('saveReport()');
    gate.resolve(ok({ revision: '2' }));
    await pending;
    assert.equal(p.requests.filter(r => r.method === 'POST').length, 1);
    assert.equal(p.get('editor').value, '第一处修改第二处修改');
    assert.equal(p.run('isModified'), true);
    assert.match(p.get('load-status').textContent, /再次保存/);
});

test('预览生成真实表格和列表，表格内的 HTML 和转义竖线按正文显示', () => {
    const p = page('report', () => ok(null));
    p.get('editor').value = '# 核定结果\n\n| 指标 | 依据 |\n|:---|---:|\n| 一 | A\\|B <i>原文</i> |\n\n1. 第一条\n2. 第二条';
    p.run('refreshPreview()');
    const html = p.get('preview').innerHTML;
    assert.match(html, /<table><thead><tr><th>指标<\/th>/);
    assert.match(html, /<td>A\|B &lt;i&gt;原文&lt;\/i&gt;<\/td>/);
    assert.match(html, /<ol start="1"><li>第一条<\/li><li>第二条<\/li><\/ol>/);
});

test('状态码 200 的错误页不能作为文档下载，单步使用快照接口', async () => {
    const p = page('workflow', url => url.endsWith('/export-step')
        ? ok({ file_name: '步骤.docx' }) : new Response('<html>错误页</html>'));
    await p.run("exportReport('word', 6)");
    assert.equal(p.requests[0].url, '/api/agent/workflow/export-step');
    assert.equal(p.requests[0].body.step_number, 6);
    assert.equal(p.downloads.length, 0);
    assert.match(p.messages(), /未收到有效/);
});

test('评分冲突不清空输入，重新打开不会丢稿，未确认不能重载', async () => {
    const p = page('workflow', url => url.endsWith('/indicators-for-scoring')
        ? ok({ indicators, score_version: 3 }) : fail(409, '评分已由另一页面修改'));
    await p.run('openIndicatorScoring()');
    p.get('score-1').value = '5.5';
    p.get('reason-1').value = '现场抽样';
    await p.run('saveIndicatorScores()');
    await p.run('openIndicatorScoring()');
    p.window.confirm = () => false;
    await p.run('openIndicatorScoring(true)');
    assert.equal(p.requests.length, 2);
    assert.equal(p.get('score-1').value, '5.5');
    assert.equal(p.get('reason-1').value, '现场抽样');
    assert.match(p.get('score-result').textContent, /重新加载/);
});

test('缺分不画零分进度，已评分使用实际得分率，同名指标不合并', async () => {
    const p = page('workflow', () => ok({
        level1_scores: [
            {name:'同名', full_score:50, actual_score:0, score_rate:null},
            {name:'同名', full_score:50, actual_score:30, score_rate:60}
        ],
        total_count: 2, scored_count: 1, missing_count: 1, total_score: 30, total_full: 100, score_100: null
    }));
    await p.run('showScoreSummary()');
    assert.match(p.get('score-summary-content').innerHTML, /待核实/);
    assert.equal(p.get('score-chart').innerHTML.match(/<progress /g).length, 1);
    assert.match(p.get('score-chart').innerHTML, /value="60"/);
    p.window.items = [0, 1].map(i => ({...indicators[i], level1_index:i, level2_index:0, level3_index:0,
        level1_count:2, level2_count:1, level3_count:1, level1_name:'同名', level1_score:50, level2_score:50 }));
    p.run('drawIndicatorTree(items)');
    assert.equal(p.get('indicator-list').innerHTML.match(/同名（50 分）/g).length, 2);
    assert.match(p.get('indicator-list').innerHTML, /moveIndicator\('level1',1,0\)/);
});

test('章节顺序和勾选使用同一轮表单，锁定项不允许跨越，组装传入终稿版本', async () => {
    const chapters = [
        {key:'a', name:'甲', enabled:true}, {key:'b', name:'乙', enabled:true},
        {key:'c', name:'丙', enabled:true, client_editable:false}
    ];
    const p = page('workflow', (url, body, method) => {
        if (url.endsWith('/report')) return ok({ content:'旧稿', revision:'old' });
        if (url.endsWith('/report-order')) return ok(method === 'GET' ? chapters : null);
        return ok({ report:'终稿', revision:'new', section_count:2, draft:false, review_steps:[] });
    });
    await p.run('openReportAssembly()');
    p.run('moveSection(0,1);moveSection(1,2);toggleSection(0,false)');
    await p.run('assembleReport()');
    const [order, assemble] = p.requests.filter(r => r.method === 'POST');
    assert.deepEqual(order.body.sections.map(s => s.key), ['b','a','c']);
    assert.deepEqual(assemble.body.include_sections, ['a','c']);
    assert.equal(assemble.body.revision, 'old');
    assert.equal(p.run('reportRevision'), 'new');
    assert.equal(p.get('report-content').textContent, '终稿');
});

test('模块更新校验版本，失败时本地正文仍在且不显示成功', async () => {
    const p = page('workflow', url => url.endsWith('/modules') ?
        ok({ modules:[{ key:'m1', name:'背景', content:'旧稿' }], revision:'m-v1' }) : fail(409, '模块内容过期'));
    await p.run('addCustomModule()');
    p.run("selectModule('m1')");
    p.get('module-content').value = '本地稿';
    await p.run('submitModule()');
    assert.equal(p.requests.at(-1).body.revision, 'm-v1');
    assert.equal(p.requests.at(-1).url, '/api/agent/workflow/update-module-content');
    assert.equal(p.get('module-content').value, '本地稿');
    assert.match(p.get('module-status').textContent, /重新加载/);
    assert.doesNotMatch(p.messages(), /模块已更新/);
});

test('旧问卷链接携带原版本，加载异常时不发布，只有明确确认才创建', async () => {
    const p = page('workflow', () => ok({questionnaire_version:'id +/1', questionnaire:[{}]}));
    await p.run('generateQuestionnaire()');
    assert.match(p.run('questionnairePromptHtml'), /version=id%20%2B%2F1/);
    const bad = page('workflow', () => fail(400, '问卷暂不可用'));
    await bad.run('generateQuestionnaire()');
    assert.equal(bad.requests.length, 1);
    const first = page('workflow', (url, body, method) => method === 'GET' ? fail(404, '未发布') : ok({questionnaire:[{}]}));
    first.window.confirm = () => false;
    await first.run('generateQuestionnaire()');
    first.window.confirm = () => true;
    await first.run('generateQuestionnaire()');
    assert.deepEqual(first.requests.map(r => r.method), ['GET','GET','POST']);
});

function emit(p, event, step, extra = {}) {
    p.window.handleSSEEvent({ event, session_id:'test', step_number:step, ...extra });
}

test('提前到达的增量、手动选步、完整替换和迟到内容在页面隔离', () => {
    const p = page('workflow', () => ok(null));
    emit(p, 'step_complete', 1, { content: '已完成' });
    emit(p, 'token_delta', 2, { delta: '早到' });
    emit(p, 'step_start', 2);
    p.run('deltaRenderer.flushNow(); renderStepList()');
    const output = p.get('workflow-step-content');
    assert.equal(output.textContent, '早到');
    p.run('showWorkflowStep(1)');
    emit(p, 'token_delta', 2, { delta: '后续' });
    p.run('deltaRenderer.flushNow()');
    assert.equal(output.textContent, '已完成');
    p.run('showWorkflowStep(3)');
    assert.match(output.textContent, /尚未开始/);
    p.run('showWorkflowStep(2)');
    assert.equal(output.textContent, '早到后续');
    emit(p, 'token_delta', 2, { delta: '快照', replace:true });
    emit(p, 'token_delta', 2, { delta: '继续' });
    p.run('deltaRenderer.flushNow()');
    assert.equal(output.textContent, '快照继续');
    emit(p, 'step_complete', 2, { content:'终稿' });
    emit(p, 'token_delta', 2, { delta:'迟到' });
    emit(p, 'step_start', 2);
    p.run('deltaRenderer.flushNow()');
    assert.equal(output.textContent, '终稿');
    assert.match(p.get('step-2').className, /completed/);
    emit(p, 'step_start', 3);
    assert.equal(output.textContent, '');
    p.run('showWorkflowStep(1)');
    emit(p, 'step_complete', 3, { content:'步骤三' });
    emit(p, 'step_start', 4);
    assert.equal(output.textContent, '已完成');
    p.run('followCurrentStep()');
    assert.match(p.get('step-detail-title').textContent, /Step 4/);
    assert.equal(output.textContent, '');
});

test('上翻阅读不被下一步打断，恢复跟随后即刻显示积累的草稿', () => {
    const p = page('workflow', () => ok(null));
    emit(p,'step_start',4);
    emit(p,'token_delta',4,{ delta:'草稿' });
    p.run('deltaRenderer.flushNow()');
    const pre = p.get('workflow-step-content');
    Object.assign(pre, { scrollHeight: 1100, clientHeight: 300, scrollTop: 175 });
    emit(p,'token_delta',4,{ delta:'第二段' });
    p.run('deltaRenderer.flushNow()');
    assert.equal(pre.scrollTop,175);
    emit(p,'step_complete',4,{ content:'第四步终稿' });
    emit(p,'step_start',5);
    emit(p,'token_delta',5,{ delta:'第五步草稿' });
    p.run('deltaRenderer.flushNow()');
    assert.equal(pre.textContent, '第四步终稿');
    assert.equal(pre.scrollTop, 175);
    p.run('followCurrentStep()');
    assert.equal(pre.textContent,'第五步草稿');
    assert.equal(pre.scrollTop,pre.scrollHeight);
    p.run('showWorkflowStep(4)');
    assert.equal(pre.scrollTop,175);
});

test('刷新时从状态游标 GET 续传，暂停状态不误判为审批，不重复 POST', async () => {
    let finished = false;
    const p = page('workflow', url => {
        if (url.includes('/stream?')) {
            finished = true;
            return new Response('id: 9\ndata: {"event":"token_delta","step_number":2,"delta":"续"}\n\n'
                + 'id: 10\ndata: {"event":"paused","current_step":2,"resumable":true}\n\n');
        }
        return ok({ status:finished ? 'paused' : 'running', session_id:'test', event_cursor:finished ? 10 : 8,
            current_step:2, completed_steps:[1], step_summaries:[{step_number:1,content:'旧步骤'}],
            live_step: { step_number:2, content:finished ? '草稿续' : '草稿' }, resumable:true
        });
    });
    await p.run('pollStatus()');
    assert.deepEqual(p.requests.map(item => item.method), ['GET','GET','GET']);
    assert.match(p.requests[1].url, /last_event_id=8/);
    assert.equal(p.requests[1].headers.get('Last-Event-ID'),'8');
    assert.equal(p.get('resume-btn').hidden,false);
    assert.equal(p.get('approval-panel').classList.contains('hidden'),true);
    assert.equal(p.get('workflow-step-content').textContent,'草稿续');
    p.run('showWorkflowStep(1)');
    assert.equal(p.get('workflow-step-content').textContent,'旧步骤');
});

test('新建时只提交一次启用模型和实际参数，旧会话事件不可污染新项目', async () => {
    const p = page('workflow', (url, body) => {
        if (url.endsWith('/ai/models')) return ok({
            models:[{model:'A'},{model:'禁用',configured:false},{model:'B'}], default_model:'A'
        });
        if (url.includes('/start-stream')) return new Response('id: 1\ndata: {"event":"paused","resumable":true}\n\n');
        return ok({ status:'paused', current_step:1, completed_steps:[], step_summaries:[], resumable:true });
    });
    await p.run('loadModels()');
    assert.doesNotMatch(p.get('model-select').innerHTML,/禁用/);
    p.get('project-name').value = '  试点项目  ';
    p.get('project-type').value = '财政评价';
    p.get('perspective').value = 'finance';
    p.get('report-template').value = 'detail';
    p.get('comparison-mode').value = 'multi_compare';
    p.get('comparison-model').value = 'B';
    p.get('indicator-type').value = '专项债指标体系';
    p.get('temperature').value = '0.21';
    p.get('top-p').value = '0.34';
    p.get('temp-profile').value = 'precise';
    p.run('applyProfile()');
    assert.equal(p.get('temperature').value,'0.3');
    p.get('temp-profile').value = 'normal';
    p.run('applyProfile()');
    emit(p, 'token_delta', 1, { delta: '旧草稿' });
    p.run('deltaRenderer.flushNow(); isRunning=false');
    await Promise.all([p.run('startWorkflow()'), p.run('startWorkflow()')]);
    const sent = p.requests.filter(req => req.method === 'POST');
    assert.equal(sent.length,1);
    assert.equal(sent[0].body.project_name,'试点项目');
    assert.equal(sent[0].body.project_type,'财政评价');
    assert.equal(sent[0].body.perspective,'finance');
    assert.equal(sent[0].body.template,'detail');
    assert.equal(sent[0].body.temperature,0.21);
    assert.equal(sent[0].body.top_p,0.34);
    assert.deepEqual(sent[0].body.comparison_models,['A','B']);
    assert.equal(sent[0].body.indicator_type,'专项债指标体系');
    assert.equal(p.storage.get('aiGradeWorkflowSession'),sent[0].body.session_id);
    emit(p, 'step_complete', 1, { content:'旧会话迟到正文' });
    assert.doesNotMatch(p.get('workflow-step-content').textContent,/旧/);
});

test('暂停、继续、停止发到当前会话，成功停止后可新建，审批状态独立', async () => {
    const p = page('workflow', url => {
        if (url.endsWith('/pause')) return ok({status:'pausing'});
        if (url.endsWith('/resume')) return ok({status:'running'});
        if (url.endsWith('/stop')) return ok({status:'cancelled'});
        return ok({});
    });
    p.window.pollStatus = () => {};
    p.run("setWorkflowStatus('running')");
    await p.run('pauseWorkflow()');
    assert.equal(p.run('workflowStatus'),'pausing');
    emit(p, 'paused', 1, { resumable:true });
    await p.run('resumeWorkflow()');
    assert.equal(p.run('workflowStatus'),'running');
    p.window.confirm = () => false;
    p.run('stopWorkflow()');
    assert.equal(p.requests.length,2);
    p.window.confirm = () => true;
    await p.run('stopWorkflow()');
    assert.equal(p.get('start-btn').disabled,false);
    assert.equal(p.run('workflowStatus'),'cancelled');
    assert.deepEqual(p.requests.map(req => req.url), ['pause','resume','stop'].map(action => '/api/agent/workflow/test/' + action));
    p.run("applyStatus({status:'awaiting_approval', approval_step:6, resumable:false, recovery_message:'无可用检查点'})");
    assert.equal(p.get('resume-btn').hidden,true);
    assert.equal(p.get('approval-actions').disabled,true);
    assert.equal(p.get('start-btn').disabled,false);
    assert.match(p.get('recovery-message').textContent,/无可用检查点/);
});

const templateList = [{ id:'t1', type:'项目', name:'项目模板', indicator_count:2 }];
test('导入模板绑定打开时的评分版本，明确的零保留，旧版未提供则不传', async () => {
    for (const version of [0, 3, undefined]) {
        const p = page('workflow', url => url.endsWith('/templates') ? ok(templateList) : ok({}), {score_version: version});
        await p.run('openTemplateLibrary()');
        assert.match(p.get('template-list').innerHTML, /项目模板/);
        await p.run("importTemplate('t1')");
        const saved = p.requests.filter(entry => entry.method === 'POST');
        assert.equal(saved.length, 1);
        assert.equal(saved[0].url, '/api/agent/workflow/templates/import');
        assert.deepEqual(saved[0].body, {
            session_id:'test', template_id:'t1', ...(version == null ? {} : {score_version:version})
        });
        assert.equal(p.get('template-panel').classList.contains('hidden'), true);
    }
});

test('模板冲突保留评分，不重试覆盖，模板库跨会话失效', async () => {
    const p = page('workflow', url => {
        if (url.endsWith('/indicators-for-scoring')) return ok({ indicators, score_version:2 });
        if (url.endsWith('/templates')) return ok(templateList);
        return fail(409,'指标已变更');
    }, {score_version:2});
    await p.run('openIndicatorScoring()');
    await p.run('openTemplateLibrary()');
    p.get('score-1').value = '1';
    await p.run("importTemplate('t1')");
    assert.equal(p.requests.some(r => r.method === 'POST'), false);
    p.get('score-1').value = '';
    await p.run("importTemplate('t1')");
    assert.match(p.messages(), /指标已变更/);
    assert.doesNotMatch(p.messages(), /已导入模板/);
    assert.equal(p.get('score-0').value, '7');
    assert.equal(p.get('template-panel').classList.contains('hidden'), false);
    assert.equal(p.get('score-rows').disabled, false);
    assert.equal(p.run('!!scoreForm'), true);
    p.get('approval-feedback').value = '仅限旧项目';
    assert.equal(p.run("discardTools(document.getElementById('approval-feedback'))"), true);
    assert.equal(p.get('approval-feedback').value, '');
    p.run("sessionId = 'next'");
    await p.run("importTemplate('t1')");
    assert.equal(p.requests.filter(r => r.method === 'POST').length, 1);
});

test('指标导入完成前不可重复提交或更改评分，结束后解除编辑锁', async () => {
    let finish;
    const p = page('workflow', url => url.endsWith('/templates') ? ok(templateList)
        : new Promise(resolve => { finish = resolve; }), {score_version:4});
    await p.run('openTemplateLibrary()');
    const request = p.run("importTemplate('t1')");
    assert.equal(p.get('score-rows').disabled, true);
    await p.run("importTemplate('t1')");
    assert.equal(p.requests.filter(r => r.method === 'POST').length, 1);
    finish(ok({}));
    await request;
    assert.equal(p.get('score-rows').disabled, false);
});

test('独立工作流把尚未发布作为正常状态，明确确认后才生成，权限不明的 404 不自动回退',async()=>{
    const p=page('workflow', (url, body, method)=>method==='POST'
        ? ok({questionnaire:[{}],questionnaire_version:'v1'}) : ok({published:false}));
    p.window.confirm=()=>false;
    await p.run('generateQuestionnaire()');
    assert.match(p.requests[0].url,/questionnaire\?allow_unpublished=true$/);
    assert.equal(p.requests.length,1);
    p.window.confirm=()=>true;
    await p.run('generateQuestionnaire()');
    assert.deepEqual(p.requests.map(r=>r.method),['GET','GET','POST']);
    assert.match(p.run('questionnairePromptHtml'),/version=v1/);
    const unavailable=page('workflow',()=>fail(404,'暂时无法读取此问卷，请核对项目和指标'));
    await unavailable.run('generateQuestionnaire()');
    assert.equal(unavailable.requests.length,1);
    assert.match(unavailable.messages(),/暂时无法读取/);
});

test('项目名未填、空资料未确认时不启动，确认前保留原项目', async()=>{
    const p=page('workflow',()=>ok({models:[{model:'A'}],default_model:'A'}));
    await p.run('loadModels()');
    p.get('project-name').value='  ';
    p.run('startWorkflow()');
    assert.match(p.messages(),/填写项目名称/);
    p.get('project-name').value='测试项目';
    p.window.confirm=()=>false;
    p.run('startWorkflow()');
    assert.equal(p.requests.filter(r=>r.method==='POST').length,0);
    assert.equal(p.run('sessionId'),'test');
});

test('退回须说明原因，未保存工具箱内容时不可继续执行', async()=>{
    const p=page('workflow',()=>fail(409,'不得提交'));
    p.window.showApprovalPanel({step_number:6,step_name:'指标体系'});
    p.get('approval-feedback').value='  ';
    await p.run('doApprove(false)');
    assert.match(p.messages(),/说明/);
    p.run('styleDirty=true');
    await p.run('doApprove(true)');
    assert.match(p.messages(),/未保存|保存或放弃/);
    assert.equal(p.requests.length,0);
});

test('导入资料时保存相对文件名，移除操作只影响本次选择', async()=>{
    const p=page('workflow',()=>ok({uploaded:[
        {file_path:'old-path', saved_name:'u12_abc.txt',original_name:'资料.txt',parse_success:true},
        {saved_name:'u12_bad.txt',original_name:'无效.txt',parse_success:false,parse_error:'材料未解析'}
    ],errors:[]}));
    await p.window.handleFiles([new Blob(['fixture'])]);
    assert.equal(p.run('uploadedFiles.length'),1);
    assert.equal(p.run('uploadedFiles[0].file_path'),'u12_abc.txt');
    assert.match(p.messages(),/材料未解析/);
    p.get('file-list').children[0].children.at(-1).click();
    assert.equal(p.run('uploadedFiles.length'),0);
    assert.equal(p.requests.length,1);
});

test('组装沿用当前章节表单的原始版本，保存顺序时刷新出新正文不能授权覆盖', async()=>{
    const p=page('workflow',(url,body,method)=>{
        if(url.endsWith('/report'))return ok({revision:'v1',content:'原稿'});
        if(url.endsWith('/report-order')){
            if(method==='GET')return ok([{key:'a',name:'概况',enabled:true}]);
            p.run("reportRevision='v2'");
            return ok({});
        }
        return ok({report:'覆盖稿',revision:'v3',section_count:1});
    });
    await p.run('openReportAssembly()');
    await p.run('assembleReport()');
    assert.equal(p.requests.some(r=>r.url.endsWith('/assemble-report')),false);
    assert.equal(p.run('reportRevision'),'v2');
    assert.match(p.get('order-status').textContent,/重新加载/);
});

test('组装草稿与已保存正文各自显示，迟到的状态刷新保留草稿', async()=>{
    const p=page('workflow',(url,body,method)=>{
        if(url.endsWith('/report'))return ok({revision:'v1',content:'已保存正文',review_steps:[9,14]});
        if(url.endsWith('/report-order'))return ok(method==='GET'?[{key:'a',name:'概况',enabled:true}]:{});
        return ok({draft:true,review_steps:[9,14],report:'未复核 <草稿>',section_count:1});
    });
    p.run("workflowStatus='completed'");
    await p.run('openReportAssembly()');
    await p.run('assembleReport()');
    await p.run("loadSavedReport('test')");
    assert.equal(p.get('report-content').textContent,'已保存正文');
    assert.equal(p.get('assembly-draft-content').textContent,'未复核 <草稿>');
    assert.equal(p.get('assembly-draft').hidden,false);
    p.run('toggleSection(0,false)');
    assert.equal(p.get('assembly-draft').hidden,true);
});

test('刷新旧正文的请求迟到时不得覆盖本页刚组装的新版本', async()=>{
    let finish;
    const p=page('workflow',url=>{
        if(url.endsWith('/report'))return new Promise(resolve=>{ finish=resolve; });
        if(url.endsWith('/report-order'))return ok({});
        return ok({draft:false,revision:'new',section_count:1,report:'新组装稿'});
    });
    p.run("workflowStatus='completed'; reportRevision='old'");
    const pending=p.run("loadSavedReport('test')");
    p.window.renderSectionOrder([{key:'a',name:'概况',enabled:true}]);
    await p.run('assembleReport()');
    finish(ok({content:'旧稿',revision:'old',review_steps:[14]}));
    await pending;
    assert.equal(p.run('reportRevision'),'new');
    assert.equal(p.get('report-content').textContent,'新组装稿');
    assert.equal(p.get('review-note').textContent,'');
});

test('启动参数被拒绝时移除未注册的会话入口，保留项目设置供重试', async()=>{
    const p=page('workflow',()=>fail(422,'模型暂不可用'));
    const locations=[];
    p.window.history={replaceState:(_,__,url)=>locations.push(url)};
    p.get('project-name').value='需要调整的项目';
    p.storage.set('aiGradeWorkflowSession','test');
    await p.run("observeSession({session_id:'test'})");
    assert.equal(p.requests.length,1);
    assert.equal(p.run('sessionId'),null);
    assert.equal(p.storage.has('aiGradeWorkflowSession'),false);
    assert.equal(locations.at(-1),'/workflow');
    assert.equal(p.get('project-name').value,'需要调整的项目');
    assert.equal(p.get('start-btn').disabled,false);
    assert.equal(p.get('feature-toolbar').classList.contains('hidden'),true);
    assert.match(p.get('recovery-message').textContent,/模型暂不可用/);
});

test('无效的会话链接不启动轮询，不删除另一个有效项目的恢复入口',async()=>{
    const p=page('workflow',()=>ok({models:[]}));
    p.storage.set('aiGradeWorkflowSession','other');
    p.window.location.search='?session=bad%2Fpath';
    p.window.document.listeners.DOMContentLoaded();
    assert.equal(p.run('sessionId'),null);
    assert.equal(p.storage.get('aiGradeWorkflowSession'),'other');
    assert.equal(p.requests.some(item=>item.url.includes('/status')),false);
    assert.match(p.get('recovery-message').textContent,/会话/);
});

test('质量检查列出未核实项，只在主动生成后请求模型，正文按文本展示', async () => {
    const p = page('workflow', url => url.endsWith('/quality')
        ? ok({checked:true, verdict:'partial', verified:['STEP_CONTENT'], flags:[{message:'核对指标'}],
            unavailable:[{label:'评分',reason:'缺台账'}]})
        : ok({session_id:'test', perspective:'audit', perspective_name:'审计', analysis:'<b>凭证</b>'}));
    await p.run('openQualityPanel()');
    assert.equal(p.requests.length, 1);
    assert.equal(p.requests[0].method, 'GET');
    assert.match(p.get('quality-result').textContent, /部分[\s\S]*核对指标[\s\S]*无法核实 评分，缺台账/);
    p.get('analysis-view').value='audit';
    await p.run('previewPerspective()');
    assert.equal(p.requests[1].url, '/api/agent/workflow/test/perspective');
    assert.equal(p.requests[1].body.perspective, 'audit');
    assert.match(p.get('perspective-output').textContent, /审计\n<b>凭证<\/b>/);
});

test('切换项目后迟到的视角结果不可写入新项目', async () => {
    let finish;
    const p = page('workflow', () => new Promise(resolve => { finish = resolve; }));
    p.get('analysis-view').value='finance';
    const pending = p.run('previewPerspective()');
    p.run("sessionId='another'");
    p.get('perspective-output').textContent = '';
    finish(ok({session_id:'test', perspective:'finance', analysis:'原项目'}));
    await pending;
    assert.equal(p.get('perspective-output').textContent, '');
});
