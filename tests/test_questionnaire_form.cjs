/* 共享表单与独立填写页。这里仅替换 DOM 和 API，执行实际的页面脚本。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname, '../frontend/questionnaire', file), 'utf8');
const html = read('index.html');
const tick = () => new Promise(resolve => setImmediate(resolve));
const plain = value => JSON.parse(JSON.stringify(value));
const questions = [
    { question_id: 'rating', question_text: '<img src=x>', required: true },
    { question_id: 'single', question_type: 'single_choice', options: ['甲', '乙'] },
    { question_id: 'many', question_type: 'multiple_choice', options: ['甲', '乙', '丙'], required: true },
    { question_id: 'comment', question_type: 'open_ended' }
];
function publication(sid, extra = {}) {
    return { success: true, data: {
        session_id: sid, questionnaire_version: 'v-' + sid, questionnaire: [questions[0]], ...extra
    }};
}

function page(api = {}, search = '') {
    const dom = new Map(), storage = new Map(), events = {};
    function element(tag) {
        return {
            tag, children: [], listeners: {}, dataset: {}, value: '', attributes: {}, textContent: '',
            set innerHTML(_) { throw Error('问卷内容不可当作 HTML 执行'); },
            append(...nodes) { for (const n of nodes) { n.parent = this; this.children.push(n); } },
            replaceChildren(...nodes) { this.children = []; this.append(...nodes); },
            remove() { this.parent.children = this.parent.children.filter(n => n !== this); },
            setAttribute(k, v) { this.attributes[k] = v; },
            removeAttribute(k) { delete this.attributes[k]; },
            focus() { document.activeElement = this; },
            addEventListener(k, fn) { this.listeners[k] = fn; },
            fire(k) { return this.listeners[k]({ preventDefault() {} }); }
        };
    }
    for (const [, tag, id] of html.matchAll(/<(\w+)\b[^>]*\bid="([^"]+)"/g)) dom.set(id, element(tag));
    const el = id => dom.get(id);
    const document = { getElementById: el, createElement: element };
    const window = {
        document, WBApi: api, URLSearchParams, AbortController, location: { search, pathname: '/questionnaire' },
        sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
        addEventListener: (event, handler) => { events[event] = handler; }, confirm: () => true,
        history: { replaceState: (_, __, url) => { window.currentUrl = url; } }
    };
    window.window = window;
    vm.createContext(window);
    const run = file => vm.runInContext(read(file), window);
    run('form.js');
    run('app.js');
    const root = el('questionnaire-container');
    const all = node => [node, ...node.children.flatMap(all)];
    const inputs = () => all(root).filter(n => n.tag === 'input' || n.tag === 'textarea');
    const open = async sid => {
        el('session-input').value = sid;
        el('session-form').fire('submit');
        await tick();
    };
    return { window, document, el, root, inputs, all, open, storage, form: window.QuestionnaireForm };
}

function check(control) {
    control.checked = true;
    control.fire('change');
}

test('各类题使用正确的序号，0 是有效选项，必答定位，个人答案可只读恢复', () => {
    const p = page();
    const form = p.form.create(p.root, questions);
    const inputs = p.inputs();
    assert.equal(inputs.length, 11);
    assert.ok(p.all(p.root).some(n => n.textContent === '<img src=x>'));
    assert.match(form.validate(), /第 1 道/);
    assert.equal(p.document.activeElement, inputs[0]);
    check(inputs[0]);
    assert.equal(inputs[0].attributes['aria-invalid'], undefined);
    assert.match(form.validate(), /第 3 道/);
    for (const idx of [6, 9, 7]) check(inputs[idx]);
    inputs[10].value = '  建议  ';
    inputs[10].fire('input');
    assert.equal(form.validate(), '');
    assert.deepEqual(plain(form.progress()), { total: 4, answered: 4, required: 2, requiredAnswered: 2 });
    const saved = plain(form.answers());
    assert.deepEqual(saved, [
        { question_id: 'rating', question_type: 'likert', selected_level_index: 0 },
        { question_id: 'single', question_type: 'single_choice', selected_level_index: 1 },
        { question_id: 'many', question_type: 'multiple_choice', selected_option_indices: [0, 2] },
        { question_id: 'comment', question_type: 'open_ended', text_answer: '建议' }
    ]);
    assert.equal(p.form.answerText(questions[2], saved[2]), '甲、丙');
    const read = p.form.create(p.root, questions, { initialAnswers: saved, readOnly: true });
    assert.ok(p.inputs().every(i => i.disabled));
    assert.deepEqual(plain(read.answers()), saved);
    read.setDisabled(false);
    assert.ok(p.inputs().every(i => i.disabled));
    assert.throws(() => p.form.create(p.root, [questions[0], questions[0]]), /标识/);
    assert.throws(() => p.form.create(p.root, [{ id: 1, type: 'unknown' }]), /类型/);
});

test('切换时忽略过期响应，加载失败不留混合表单或提交入口', async () => {
    let finish;
    const p = page({ get: url => {
        if (url.includes('/old/')) return new Promise(resolve => { finish = resolve; });
        if (url.includes('/new/')) return publication('new');
        if (url.includes('/wrong/')) return publication('different');
        throw Error('网络异常');
    }});
    await p.open('old');
    await p.open('new');
    finish(publication('old'));
    await tick();
    assert.equal(p.window.currentUrl, '/questionnaire?session=new&version=v-new');
    assert.equal(p.el('survey-layout').hidden, false);
    await p.open('wrong');
    assert.match(p.el('notice').textContent, /不一致/);
    assert.equal(p.inputs().length, 0);
    await p.open('new');
    await p.open('failure');
    assert.equal(p.inputs().length, 0);
    assert.ok(p.el('survey-layout').hidden);
    assert.match(p.el('notice').textContent, /网络异常/);
});

test('未发送回答在取消切换、提交失败时保留，重复点击只发送一次，重试沿用原批次', async () => {
    const posts = [];
    let rejectFirst;
    const p = page({
        get: () => publication('target'),
        post(url, data) {
            posts.push(plain(data));
            if (posts.length === 1) return new Promise((_, reject) => { rejectFirst = reject; });
            return { success: true, data: { saved: 1, questionnaire_version: 'v-target' } };
        }
    });
    await p.open('target');
    check(p.inputs()[0]);
    p.window.confirm = () => false;
    await p.open('changed');
    assert.equal(p.el('session-input').value, 'target');
    assert.equal(p.inputs()[0].checked, true);
    const submit = () => p.el('submit-button').fire('click');
    p.el('session-input').value = '../bad';
    await submit();
    assert.equal(posts.length, 0);
    p.el('session-input').value = 'target';
    const first = submit();
    await submit();
    assert.equal(posts.length, 1);
    assert.ok(p.inputs()[0].disabled);
    rejectFirst(Error('断开'));
    await first;
    assert.ok(!p.inputs()[0].disabled && p.inputs()[0].checked);
    assert.match(p.el('submit-hint').textContent, /已保留/);
    await submit();
    await submit();
    assert.equal(posts.length, 2);
    assert.ok(posts[0].submission_id);
    assert.deepEqual(posts[0], posts[1]);
    assert.equal(posts[0].session_id, 'target');
    assert.equal(posts[0].questionnaire_version, 'v-target');
    assert.equal(p.storage.get('pea-survey:target:v-target'), 'submitted');
    assert.ok(p.el('submit-button').hidden && p.inputs()[0].disabled);
    await p.open('target');
    assert.ok(p.el('submit-button').hidden && p.el('export-button').disabled);
});

test('已登录用户携带指定版链接时只读恢复本人答案，不从题数推断提交状态', async () => {
    const paths = [];
    const p = page({ getToken: () => 'fixture', get(url) {
        paths.push(url);
        return publication('s1', { is_submitted: true, my_answers: [
            { question_id: 'rating', selected_level_index: 0 }
        ]});
    }}, '?session=s1&version=v-s1');
    await tick();
    assert.deepEqual(paths, ['/api/agent/workflow/s1/questionnaire?questionnaire_version=v-s1']);
    assert.ok(p.inputs()[0].disabled && p.inputs()[0].checked);
    assert.ok(p.el('submit-button').hidden);
    assert.equal(p.el('stat-answered').textContent, '1');
    assert.equal(p.el('back-link').href, '/client#questionnaire');
});
