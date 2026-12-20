/* 按真实页面的脚本顺序运行渲染入口。只替换 DOM 和传输，不替换转义逻辑。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '../frontend', file), 'utf8');
const name = '王的 "示范" O\'Brien & <b>一期</b>';
const escaped = '王的 &quot;示范&quot; O&#39;Brien &amp; &lt;b&gt;一期&lt;/b&gt;';

function client() {
    const page = read('client/index.html');
    function node(tag) {
        return {
            tag, value: '', textContent: '', innerHTML: '', children: [], dataset: {}, style: {}, events: {},
            classList: { add() {}, remove() {}, toggle() {} },
            addEventListener(event, fn) { (this.events[event] ??= []).push(fn); },
            append(...items) { this.children.push(...items); },
            replaceChildren(...items) { this.children = items; },
            setAttribute(key, value) { this[key] = value; },
            querySelectorAll: () => [], querySelector: () => null
        };
    }
    const dom = new Map();
    for (const [, tag, id] of page.matchAll(/<([\w-]+)\b[^>]*\sid="([^"]+)"/g)) dom.set(id, node(tag));
    const document = {
        ...node('document'), createElement: node, getElementById: id => dom.get(id)
    };
    const ctx = {
        document, console, URL, URLSearchParams, AbortController, setTimeout, clearTimeout, addEventListener() {},
        location: { pathname: '/client', hash: '', search: '' },
        sessionStorage: {length: 0, getItem: () => null}, localStorage: { getItem: () => null }
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    for (const [, file] of page.matchAll(/<script src="\/static\/([^"]+\.js)"/g)) {
        vm.runInContext(read(file), ctx, {filename:file});
    }
    return ctx;
}

test('报告标题、按钮属性与链接各用自己的编码规则，删除委托取得原始项目名', () => {
    const ctx = client();
    const sid = '示例 "A" & B';
    const html = ctx.reportCard({session_id:sid, project_name:name, status:'completed', has_report:true});
    assert.ok(html.includes('<h2>' + escaped + '</h2>'));
    assert.ok(html.includes('data-name="' + escaped + '"'));
    assert.ok(html.includes('href="/report?session=' + encodeURIComponent(sid) + '"'));
    assert.doesNotMatch(html, /<b>|onclick=/);
    const actions = [];
    ctx.deleteReport = (...args) => actions.push(args);
    const button = {dataset:{act:'report-delete', sid, name}};
    for (const listener of ctx.document.events.click) {
        listener({target:{closest:selector => selector === '[data-act]' ? button : null},stopPropagation(){}});
    }
    assert.deepEqual(actions, [[sid, name]]);
});

test('问卷的整卡入口和选择控件显示同一项目名，保留引号和标签文本', async () => {
    const ctx = client();
    ctx.WBStore.set('questionnaires', [{session_id:'one', project_name:name, question_count:3}]);
    await ctx.loadQuestionnaireList();
    const html = ctx.document.getElementById('questionnaireGrid').innerHTML;
    assert.ok(html.includes('aria-label="打开 ' + escaped + '">' + escaped + '</button>'));
    assert.ok(html.includes('aria-label="选择 ' + escaped + '"'));
    assert.doesNotMatch(html, /<b>|onclick=/);
});

test('资料文件名、解析失败提示与移除入口全部安全显示', () => {
    const ctx = client();
    ctx.wfUploadedFiles = [{type:'doc',original_name:name,parse_success:false,parse_error:'请核对 <内容>'}];
    ctx.renderWfFilesByType('doc');
    const html = ctx.document.getElementById('docFileList').innerHTML;
    assert.ok(html.includes('<span>' + escaped + '<small>请核对 &lt;内容&gt;</small>'));
    assert.ok(html.includes('aria-label="从本次评价移除 ' + escaped + '"'));
    assert.doesNotMatch(html, /<b>|onclick=/);
});

test('历史对话保留原文，改名及删除入口使用原生按钮并独立绑定监听器', async () => {
    const ctx = client();
    ctx.getUser = () => ({id:42});
    ctx.api = async () => ({data:[{id:17,title:name}]});
    await ctx.loadConversations();
    const [open, rename, remove] = ctx.document.getElementById('convList').children[0].children;
    assert.equal(open.title, name);
    assert.equal(open.children[0].textContent, name);
    assert.equal(open.children[0].innerHTML, '');
    assert.equal(rename['aria-label'], '重命名 ' + name);
    assert.equal(remove['aria-label'], '删除 ' + name);
    for (const el of [open, rename, remove]) {
        assert.equal(el.tag, 'button');
        assert.equal(el.events.click.length, 1);
    }
});
