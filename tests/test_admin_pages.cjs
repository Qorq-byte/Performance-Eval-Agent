/* 从管理入口按实际引用顺序加载脚本。所有会修改状态或产生模型费用的请求都只抵达本地桩。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = file => fs.readFileSync(join(__dirname, '../frontend', file), 'utf8');
const html = read('admin/index.html');
const ok = data => Response.json({ success: true, data });
const fail = (status, detail) => Response.json({ detail }, { status });
function storage(data = {}) {
    const values = new Map(Object.entries(data));
    return {
        getItem: k => values.get(k) ?? null, setItem: (k,v) => values.set(k,String(v)),
        removeItem: k => values.delete(k)
    };
}

function mount(route = () => ok({}), { local = {}, session = { token: 'session' } } = {}) {
    const calls = [], confirmations = [], dom = new Map();
    const get = id => dom.get(id) || null;
    function el(tag) {
        const classes = new Set();
        return {
            tagName: tag.toUpperCase(), children: [], style: {}, dataset: {}, value: '', textContent: '',
            disabled: false, hidden: false, checked: false, listeners: {}, isConnected: true,
            set innerHTML(markup) {
                this.markup = markup;
                this.children.length = 0;
                for (const [raw, name, id] of markup.matchAll(/<(\w+)\b[^>]*\bid="([^"]+)"[^>]*>/g)) {
                    const item = el(name);
                    item.id = id;
                    item.value = raw.match(/\bvalue="([^"]*)"/)?.[1] || '';
                    item.checked = /\bchecked\b/.test(raw);
                    item.disabled = /\bdisabled\b/.test(raw);
                    for (const [, key, value] of raw.matchAll(/\bdata-([\w-]+)="([^"]*)"/g)) {
                        item.dataset[key.replace(/-(\w)/g, (_, c) => c.toUpperCase())] = value;
                    }
                    dom.set(id,item);
                }
            },
            get innerHTML() { return this.markup || ''; },
            classList: {
                add: c => classes.add(c), remove: c => classes.delete(c),
                toggle: (c,v) => v ? classes.add(c) : classes.delete(c), contains: c => classes.has(c)
            },
            addEventListener(type, fn) { this.listeners[type] = fn; },
            appendChild(child) { this.children.push(child); if (child.id) dom.set(child.id,child); return child; },
            querySelector() { return null; }, querySelectorAll() { return []; },
            setAttribute(k,v) { this[k] = String(v); }, removeAttribute(k) { delete this[k]; },
            getAttribute(k) { return this[k] || null; }, closest() { return null; },
            focus() { document.activeElement = this; },
            remove() { this.isConnected = false; dom.delete(this.id); }, scrollIntoView() {}
        };
    }
    const document = Object.assign(el('document'), { body: el('body'), documentElement: el('html'), createElement: el, getElementById: get });
    document.body.innerHTML = html;
    const ctx = {
        console, document, FormData, AbortController, Headers, URLSearchParams, TextDecoder,
        localStorage: storage(local), sessionStorage: storage(session),
        location: { pathname: '/admin', search: '', hash: '', href: '', reload() {} },
        history: { replaceState() {} }, addEventListener() {}, setTimeout(fn,ms) { if(ms<2000) queueMicrotask(fn); }, clearTimeout() {},
        setInterval() { return 1; }, clearInterval() {}, confirm(text) { confirmations.push(text); return true; },
        async fetch(url, opts) {
            const call = { url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : undefined, headers: opts.headers };
            calls.push(call);
            return route(call);
        }
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    for (const [,file] of html.matchAll(/<script src="\/static\/([^"]+\.js)"/g)) vm.runInContext(read(file),ctx);
    return { ctx, get, calls, confirmations, messages: () => get('toast-container').children.map(c => c.textContent).join('\n') };
}

function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
}

test('管理端入口加载共享鉴权，优先当前会话，退出后保留主题', async () => {
    const p = mount(() => ok({}), { local: { access_token:'old', token: 'old', admin_theme: 'dark' } });
    await p.ctx.api('/api/admin/me');
    assert.equal(p.calls[0].headers.Authorization,'Bearer session');
    p.ctx.logout();
    assert.equal(p.ctx.localStorage.getItem('access_token'),null);
    assert.equal(p.ctx.sessionStorage.getItem('token'),null);
    assert.equal(p.ctx.localStorage.getItem('admin_theme'),'dark');
});

test('登录检查未通过时不加载业务页，也不采信 query 中的令牌', async () => {
    const p = mount(() => fail(403,'需要管理员权限'), {session:{}});
    p.ctx.location.search = '?token=untrusted';
    await p.ctx.document.listeners.DOMContentLoaded();
    assert.equal(p.ctx.localStorage.getItem('token'),null);
    assert.equal(p.calls.length,0);
    assert.match(p.ctx.location.href,/login/);
    const denied = mount(() => fail(403,'需要管理员权限'));
    await denied.ctx.document.listeners.DOMContentLoaded();
    assert.deepEqual(denied.calls.map(r => r.url), ['/api/admin/me']);
    assert.match(denied.get('main-content').innerHTML,/管理员权限/);
});

test('导航是原生键盘控件，窄屏可收起，无阻塞图标脚本', () => {
    const p = mount();
    const pages = Array.from(html.matchAll(/<button\b[^>]*data-page="([^"]+)"/g), ([,name]) => name);
    assert.deepEqual(pages.sort(),Object.keys(p.ctx.PAGE_LOADERS).sort());
    assert.doesNotMatch(html,/<script src="https?:/);
    assert.match(html, /@media\s*\(max-width:/);
    p.ctx.toggleAdminNav(true);
    assert.equal(p.get('nav-toggle').getAttribute('aria-expanded'),'true');
    p.ctx.toggleAdminNav(false);
    assert.equal(p.get('nav-toggle').getAttribute('aria-expanded'),'false');
});

test('切换页面后迟到的设置响应不覆盖新页面', async () => {
    const slow = deferred();
    const p = mount(() => slow.promise);
    const old = p.ctx.navigateTo('settings');
    await p.ctx.navigateTo('templates');
    slow.resolve(ok({ rating_thresholds:{} }));
    await old;
    assert.match(p.get('main-content').innerHTML,/报告模板/);
});

test('清理预览、确认和执行使用相同天数和版本，失败项不能伪装成成功', async () => {
    const p = mount(({url}) => {
        if (url.includes('preview')) return ok({ retention_days:30, expired_files:3, expired_sessions:1, plan_id:'a'.repeat(64) });
        return ok({deleted_files:2,freed_disk_bytes:1024,errors:['<本地文件>']});
    });
    await p.ctx.loadCleanupPage();
    await p.ctx.executeCleanup(30);
    const posted = p.calls.findIndex(c => c.method === 'POST');
    assert.match(p.calls[posted - 1].url,/preview\?retention_days=30/);
    assert.deepEqual(p.calls[posted].body, {retention_days:30,plan_id:'a'.repeat(64)});
    assert.match(p.confirmations[0],/30 天/);
    assert.match(p.confirmations[0],/3 个文件/);
    assert.match(p.get('cleanup-result').textContent,/部分|异常|检查/);
    assert.doesNotMatch(p.get('cleanup-result').innerHTML,/<本地文件>/);
});

test('清理预览未返回时锁定其它操作，取消和无效天数不发 POST', async () => {
    const slow = deferred();
    const p = mount(async () => (await slow.promise).clone());
    p.ctx.confirm = () => false;
    const preview = p.ctx.loadCleanupPage();
    const attempts = [p.ctx.executeCleanup(30), p.ctx.cleanupStuckWorkflows()];
    const count = p.calls.length;
    slow.resolve(ok({retention_days:90,plan_id:'c'.repeat(64)}));
    await Promise.all([preview,...attempts]);
    assert.equal(count,1);
    await p.ctx.executeCleanup(366);
    await p.ctx.executeCleanup(30.5);
    await p.ctx.executeCleanup(90);
    assert.ok(p.calls.every(c => c.method === 'GET'));
    assert.equal(p.calls.length,2);
});

test('清理 409 更新预览，不能自动重复删除', async () => {
    const p = mount(({method}) => method === 'POST' ? fail(409,'清理范围已变化') : ok({retention_days:30,plan_id:'b'.repeat(64)}));
    await p.ctx.loadCleanupPage();
    await p.ctx.executeCleanup(30);
    assert.deepEqual(p.calls.map(c => c.method),['GET','GET','POST','GET']);
    assert.match(p.calls.at(-1).url,/retention_days=30/);
    assert.match(p.get('cleanup-result').textContent,/重新|变化/);
});

test('本机模板顺序与指标类型再次进入可回读，文本转义且不复用失效设置', () => {
    const p = mount(undefined, { local: {
        admin_template_order: JSON.stringify([{id:'step8',enabled:false,order:1}]),
        admin_indicator_types: JSON.stringify([{id:'<名称>',name:'专项评价',desc:'说明',active:true}])
    } });
    p.ctx.loadTemplates();
    assert.equal(p.ctx.templateSections[0].id,'step8');
    assert.equal(p.ctx.templateSections[0].enabled,false);
    p.ctx.moveTemplateSection(0,1);
    p.ctx.saveTemplateOrder();
    p.ctx.loadTemplates();
    assert.equal(p.ctx.templateSections[1].id,'step8');
    p.ctx.loadIndicatorTypes();
    assert.match(p.get('main-content').innerHTML,/专项评价/);
    assert.doesNotMatch(p.get('main-content').innerHTML,/<名称>/);
    p.ctx.localStorage.setItem('admin_indicator_types','invalid json');
    p.ctx.loadIndicatorTypes();
    assert.ok(p.ctx.indicatorTypes.some(it => it.id === 'budget'));
});

test('模型测试与设默认只在明确操作时发出，测试前显示费用说明', async () => {
    const row = {id:9,model_name:'演示',model_id:'demo-1',platform:'custom',is_enabled:true,configured:true,api_key:'<不可显示>'};
    const p = mount(({url}) => url.endsWith('/models') ? ok([row]) : ok({success:true,elapsed_ms:40,model_name:'演示'}));
    await p.ctx.loadModels();
    assert.doesNotMatch(p.get('models-container').innerHTML,/不可显示/);
    assert.equal(p.calls.length,1);
    p.ctx.confirm = () => false;
    await p.ctx.testModel(9);
    assert.equal(p.calls.length,1);
    p.ctx.confirm = message => { p.confirmations.push(message); return true; };
    await p.ctx.testModel(9);
    await p.ctx.setDefaultModel(9);
    assert.match(p.confirmations[0],/用量/);
    assert.deepEqual(p.calls.filter(r => r.method === 'POST').map(r => r.url), ['/api/admin/models/9/test','/api/admin/models/9/default']);
});

test('评分良好默认 80、合格允许 0，空值和越界拒绝发送', async () => {
    const p = mount(() => ok({rating_thresholds:{pass:0}}));
    await p.ctx.loadSettings();
    assert.equal(p.get('rt-good').value,'80');
    assert.equal(p.get('rt-pass').value,'0');
    p.get('rt-good').value = '';
    await p.ctx.saveRatingThresholds();
    p.get('rt-good').value = '80';
    p.get('rt-excellent').value = '101';
    await p.ctx.saveRatingThresholds();
    assert.equal(p.calls.length,1);
    p.get('rt-excellent').value = '90';
    await p.ctx.saveRatingThresholds();
    assert.equal(p.calls[1].body.pass_,0);
});

test('提示词可辨别作用范围，更新使用原版本，冲突保留本地修改', async () => {
    const row = {id:2,step_number:7,step_name:'分析',version:4,scope:'indicator',active:true,dimension:'<产出>',parent_indicator:'<甲>'};
    const p = mount(({method}) => method === 'PUT' ? fail(409,'提示词已更新') : ok([row]));
    await p.ctx.loadPrompts();
    assert.doesNotMatch(p.get('prompts-container').innerHTML,/<产出>|<甲>/);
    assert.match(p.get('prompts-container').innerHTML,/匹配|命中/);
    p.get('prompt-2').value = '修改';
    await p.ctx.saveGranularPrompt(2);
    assert.equal(p.calls[1].body.expected_version,4);
    assert.equal(p.get('prompt-2').value,'修改');
    assert.match(p.messages(),/已更新/);
});

test('模块上下移动限当前步骤，顺序相同时也能切换', async () => {
    const rows = [
        {id:1,step_number:6,module_key:'a',sort_order:1},
        {id:2,step_number:14,module_key:'b',sort_order:1},
        {id:3,step_number:14,module_key:'c',sort_order:1}
    ];
    const p = mount(() => ok(rows));
    await p.ctx.loadModuleSequences();
    await p.ctx.moveModuleSeq(2,-1);
    assert.equal(p.calls.length,1);
    await p.ctx.moveModuleSeq(2,1);
    const moved = p.calls.find(r => r.method === 'PUT').body.modules;
    assert.ok(moved.every(row => row.step_number === 14));
    assert.ok(moved.find(row => row.module_key === 'b').sort_order > moved.find(row => row.module_key === 'c').sort_order);
});


function adminFixtures({url}){
    const route = url.replace(/^\/api\/admin\//,'').split('?')[0];
    const page = {total:0,page:1,page_size:20};
    const data = {
        me:{id:7,username:'本地管理员',role:'admin'},dashboard:{overview:{},recent_operations:[]},
        'token-stats':{overview:{},top_users:[],daily_trend:[],model_usage:[]}, 'ai-chat-stats':{},
        settings:{ai_chat_enabled:true,rating_thresholds:{}}, users:{...page,users:[]},
        'users/options':{users:[]},notifications:{...page,notifications:[]},
        knowledge:{...page,items:[]},models:[],prompts:[],workflows:{...page,workflows:[]},
        'audit-logs':{...page,logs:[]},'audit-logs/summary':[],'module-sequences':[], 'step-config':[],
        'system-health':{overall:'ok',checks:[]},'file-stats':{retention_days:60,total_files:0,total_size_mb:0,expiring_in_90_days:0},
        'cleanup/preview':{retention_days:60,plan_id:'a'.repeat(64)}
    };
    assert.ok(Object.hasOwn(data,route),'无本地管理接口桩 '+route);
    return ok(data[route]);
}

test('17 个已注册模块依次打开，无写入、无脚本异常且健康页计时器退出', async () => {
    const p=mount(adminFixtures);
    const errors=[];
    p.ctx.console = { ...console, error(...args) { errors.push(args); } };
    await p.ctx.document.listeners.DOMContentLoaded();
    assert.equal(p.ctx.adminIdentity.username,'本地管理员');
    const pages=Object.keys(p.ctx.PAGE_LOADERS);
    assert.equal(pages.length,17);
    for(const page of pages){
        await p.ctx.navigateTo(page);
        const main=p.get('main-content');
        assert.equal(p.ctx.currentPage,page);
        assert.equal(main.getAttribute('aria-busy'),'false');
        assert.match(main.innerHTML,/<h2>/,page);
        assert.doesNotMatch(main.innerHTML,/页面显示失败|undefined|NaN/,page);
    }
    assert.deepEqual(errors,[]);
    assert.equal(p.ctx.healthTimer,null);
    assert.ok(p.calls.every(c => c.method === 'GET'));
});

test('所有管理表单、历史与统计弹窗可打开，Escape 关闭普通弹窗并交还焦点', async () => {
    const p=mount(({url})=>{
        if(url.endsWith('/versions'))return ok({prompt:{step_name:'分析',version:1},versions:[]});
        if(url.endsWith('/versions/1'))return ok({current_version:2,prompt_content:'旧版',current_content:'新版'});
        if(url.endsWith('/users/2'))return ok({id:2,username:'测试',role:'user',phone:'<私人号码>'});
        if(url.includes('/content?step=1'))return ok({step:1,title:'正文',sections:[]});
        return adminFixtures({url});
    });
    await p.ctx.loadIndicatorTypes();
    const origin=p.get('theme-btn');
    p.ctx.currentWfSession='wf';
    for (const [name,...args] of [
        ['showCreateUserModal'],['showChangePasswordModal',2,'测试'],['viewUserDetail',2],
        ['showModelModal'],['showKnowledgeModal'],['showKnowledgeBulkModal'],
        ['showIndicatorTypeModal'],['showGranularPromptModal'],['showPromptHistory',1],
        ['viewPromptVersion',1,1],['showModuleSeqModal'],['loadAuditSummary'],['showWorkflowContent',1]
    ]){
        origin.focus();
        await p.ctx[name](...args);
        const active=p.get('current-modal');
        assert.equal(active?.getAttribute('aria-modal'),'true',name);
        assert.match(active.children[0].innerHTML,/<button/,name);
        assert.doesNotMatch(active.children[0].innerHTML,/<私人号码>/);
        p.ctx.document.listeners.keydown({key:'Escape'});
        assert.equal(p.get('current-modal'),null,name);
        assert.equal(p.ctx.document.activeElement,origin,name);
    }
});

test('初始密码闸门无法用 Escape 关闭，只加载本人信息及改密，回写新令牌', async () => {
    const p=mount(({url})=>url.endsWith('/me')?ok({id:1,role:'admin',must_change_password:true}):
        ok({access_token:'next',refresh_token:'next-rt'}));
    await p.ctx.document.listeners.DOMContentLoaded();
    p.ctx.document.listeners.keydown({key:'Escape'});
    assert.ok(p.get('pwd-gate'));
    await p.ctx.navigateTo('users');
    assert.equal(p.calls.length,1);
    p.get('gate-old').value='old-secret';
    p.get('gate-new').value=p.get('gate-new2').value='fresh-secret';
    await p.ctx.submitPasswordGate();
    assert.equal(p.ctx.WBApi.getToken(),'next');
    assert.equal(p.ctx.sessionStorage.getItem('refresh_token'),'next-rt');
    assert.equal(p.get('pwd-gate'),null);
    assert.deepEqual(p.calls.map(c=>c.url),['/api/admin/me','/api/admin/me/password']);
});

test('同时检索时只有最后一次响应可以写回当前列表',async ()=>{
    const slow=deferred();
    const p=mount(({url})=> url.includes('search=last')?ok({users:[{id:5,username:'最新用户'}],page:1,total:1,page_size:20}):slow.promise);
    const old=p.ctx.loadUsers();
    p.ctx.usersSearch='last';
    await p.ctx.refreshUsers();
    slow.resolve(ok({users:[{id:4,username:'旧用户'}],page:1,total:1,page_size:20}));
    await old;
    assert.match(p.get('users-table-container').innerHTML,/最新用户/);
    assert.doesNotMatch(p.get('users-table-container').innerHTML,/旧用户/);
});

test('旧知识库请求不能覆盖已打开的新条目，仅合法的整数层级可提交',async ()=>{
    const old=deferred();
    const p=mount(({url,method})=> url.endsWith('/knowledge/1')?old.promise:method==='POST'?fail(422,'校验失败'):adminFixtures({url}));
    const pending=p.ctx.showKnowledgeModal(1);
    await p.ctx.showKnowledgeModal();
    p.get('kb-name').value='新增';
    old.resolve(ok({name:'旧条目'}));
    await pending;
    assert.equal(p.get('kb-name').value,'新增');
    p.get('kb-content').value='内容';
    p.get('kb-level').value='1.5';
    await p.ctx.saveKnowledge(0);
    assert.equal(p.calls.length,1);
    p.get('kb-level').value='2';
    await p.ctx.saveKnowledge(0);
    assert.equal(p.calls[1].body.indicator_level,2);
    assert.equal(p.get('kb-content').value,'内容');
    assert.ok(p.get('current-modal'));
});

test('模型表单保留原开关，编辑时不回填或提交掩码，未配置模型不会调用测试',async ()=>{
    const row={id:3,platform:'openai',model_name:'旧模型',model_id:'demo',is_enabled:false,configured:false,
        api_key:'********',has_api_key:true,supports_vision:true,supports_file:false};
    const p=mount(({method})=>method==='PUT'?fail(422,'提交失败'):ok([row]));
    await p.ctx.loadModels();
    await p.ctx.testModel(3);
    await p.ctx.setDefaultModel(3);
    p.ctx.showModelModal(3);
    assert.equal(p.get('m-enabled').value,'0');
    assert.equal(p.get('m-vision').value,'1');
    assert.equal(p.get('m-key').value,'');
    await p.ctx.saveModel(3);
    assert.equal(p.calls.length,2);
    assert.equal(p.calls[1].body.api_key,'');
    assert.equal(p.calls[1].body.is_enabled,false);
    assert.match(p.get('model-form-result').textContent,/提交失败/);
});

test('修改设置不会清空同页其它表单，聊天开关失败会恢复',async ()=>{
    const p=mount(({method,url})=>url.endsWith('/ai-chat-toggle')?fail(400,'未更新'):method==='POST'?ok({}):adminFixtures({url}));
    await p.ctx.loadSettings();
    p.get('adminNewPassword').value='draft-password';
    await p.ctx.saveRatingThresholds();
    p.get('ai-chat-toggle').checked=false;
    await p.ctx.toggleAIChat(false);
    assert.equal(p.get('ai-chat-toggle').checked,true);
    assert.equal(p.get('adminNewPassword').value,'draft-password');
});

test('模板发布仅应用步骤 14 的正式章节，保留别名、名称和客户端锁定权限',async ()=>{
    const p=mount(({method})=> method==='GET'?ok([{module_key:'basic_info',module_name:'定制名称',client_editable:false}]):ok({}));
    p.ctx.loadTemplates();
    p.ctx.saveTemplateOrder();
    assert.equal(p.calls.length,0);
    await p.ctx.applyTemplateOrder();
    const modules=p.calls[1].body.modules;
    assert.equal(modules.length,8);
    assert.ok(modules.every(m=>m.step_number===14));
    const first=modules.find(m=>m.module_key==='basic_info');
    assert.equal(first.module_name,'定制名称');
    assert.equal(first.client_editable,false);
    assert.match(p.confirmations[0],/新会话/);
});

test('提示词重置、回滚和删除都带版本，冲突后无自动重放',async ()=>{
    const p=mount(({method})=>method==='GET'?ok([{id:7,version:3,step_name:'测试',step_number:3}]):fail(409,'已有更新'));
    await p.ctx.loadPrompts();
    await p.ctx.resetPrompt(7);
    await p.ctx.rollbackPrompt(7,1);
    await p.ctx.deleteGranularPrompt(7);
    assert.deepEqual(p.calls.slice(1).map(c=>c.url),[
        '/api/admin/prompts/7/reset?expected_version=3','/api/admin/prompts/7/rollback/1?expected_version=3',
        '/api/admin/prompts/7?expected_version=3'
    ]);
    assert.equal(p.get('prompt-compare-7').hidden,false);
});

test('保存一份提示词不会清空其它草稿，核对服务器版本后仍需手工提交',async ()=>{
    const rows=[{id:1,version:1,step_name:'一',step_number:1},{id:2,version:2,step_name:'二',step_number:2}];
    const p=mount(({url,method})=>method==='PUT'?ok({version:3}):url.endsWith('/1')?ok({...rows[0],version:3}):ok(rows));
    await p.ctx.loadPrompts();
    p.get('prompt-1').value='本机第一份';
    p.ctx.capturePromptDraft(1);
    p.get('prompt-2').value='第二份';
    await p.ctx.saveGranularPrompt(2);
    assert.match(p.get('prompts-container').innerHTML,/本机第一份/);
    rows[0].version=3;
    await p.ctx.comparePromptDraft(1);
    await p.ctx.resolvePromptDraft(1,3,true);
    assert.equal(p.ctx.promptDrafts.get(1).expected_version,3);
    assert.equal(p.calls.filter(r=>r.method==='PUT').length,1);
});

test('模块显示开关失败不会污染随后提交的其它设置',async ()=>{
    const row={id:3,module_key:'step8_experience',module_name:'经验',step_number:14,sort_order:2,is_visible:true,client_editable:true};
    const p=mount(({method})=>method==='PUT'?fail(400,'未更新'):ok([row]));
    await p.ctx.loadModuleSequences();
    await p.ctx.toggleModuleSeqVisible(3,false);
    await p.ctx.toggleModuleSeqEditable(3,false);
    assert.equal(p.calls[2].body.modules[0].is_visible,true);
    assert.equal(p.calls[2].body.modules[0].client_editable,false);
    assert.match(p.get('ms-result').textContent,/未更新/);
});

test('知识库可按上级指标精确筛选，保存或清空后保留筛选条件', async () => {
    const row = { id: 11, name: '验收', content: '项目指标', step_number: 7, indicator_level: 3,
        parent_indicator: '<时效>&数量', is_active: true };
    const p = mount(({url, method, body}) => {
        if (method === 'PUT') {
            assert.equal(url, '/api/admin/knowledge/11');
            Object.assign(row, body);
            return ok({});
        }
        if (url.endsWith('/11')) return ok(row);
        return ok({ items: [row], total: 1, page: 1, page_size: 15 });
    });
    await p.ctx.loadKnowledge();
    assert.match(p.get('kb-container').innerHTML, /&lt;时效&gt;&amp;数量/);
    const filter = p.get('kb-parent-filter');
    filter.value = '  <时效>&数量 ';
    filter.listeners.input.call(filter);
    await new Promise(resolve => setImmediate(resolve));
    const query = () => new URL(p.calls.at(-1).url, 'http://localhost').searchParams;
    assert.equal(query().get('parent_indicator'), row.parent_indicator);
    await p.ctx.showKnowledgeModal(row.id);
    assert.equal(p.get('kb-parent').value, row.parent_indicator);
    p.get('kb-parent').value = '  质量  ';
    await p.ctx.saveKnowledge(row.id);
    assert.equal(row.parent_indicator, '质量');
    assert.equal(query().get('parent_indicator'), '<时效>&数量');
    await p.ctx.showKnowledgeModal(row.id);
    p.get('kb-parent').value = ' ';
    await p.ctx.saveKnowledge(row.id);
    assert.equal(row.parent_indicator, null);
});

test('知识库 CSV 和 JSON 导入保留上级指标，旧格式仍可用', () => {
    const { ctx } = mount();
    const [row] = ctx.parseKnowledgeImport('名称,内容,层级,上级指标\n核验,依据,3," 质量,时效 "');
    assert.equal(row.parent_indicator, '质量,时效');
    const [fromJson] = ctx.parseKnowledgeImport('[{"name":"例","content":"依据","parent_indicator":" 成本 "}]');
    assert.equal(fromJson.parent_indicator, '成本');
    const [legacy] = ctx.parseKnowledgeImport('名称,内容\n核验,依据');
    assert.equal(legacy.parent_indicator, null);
});

async function submitCredentialForm(page, id, source) {
    const form = page.get(id);
    assert.equal(form?.tagName, 'FORM', id);
    const markup = source.match(new RegExp('<form id="' + id + '"[^>]*>[\\s\\S]+?</form>'))?.[0];
    assert.ok(markup, id);
    assert.match(markup, /method="post"/);
    assert.match(markup, /type="submit"/);
    assert.doesNotMatch(markup, /<button(?![^>]*type="(?:button|submit)")/);
    const fields = source.match(/<input [^>]*type="password"[^>]*>/g);
    assert.ok(fields?.length);
    for (const field of fields) {
        assert.ok(markup.includes(field), field);
        assert.match(field, /autocomplete="(?:current-password|new-password)"/);
        assert.doesNotMatch(field, /\b(?:name|value)=/);
    }
    let prevented = false;
    await form.listeners.submit({preventDefault() { prevented = true; }});
    assert.equal(prevented, true);
}

test('管理员本人和初始口令表单沿用原校验，提交一次后同步令牌', async () => {
    for (const initial of [true, false]) {
        const p = mount(({url}) => url.endsWith('/me/password') ?
            ok({ access_token:'updated', refresh_token:'updated-rt' }) : adminFixtures({url}));
        if (initial) p.ctx.showPasswordChangeGate('管理员');
        else await p.ctx.loadSettings();
        const submit = () => submitCredentialForm(p, initial ? 'gate-form' : 'admin-password-form',
            p.get(initial ? 'pwd-gate' : 'main-content').innerHTML);
        await submit();
        assert.ok(!p.calls.some(row => row.method === 'PUT'));
        p.get(initial ? 'gate-old' : 'adminOldPassword').value = 'synthetic-old';
        p.get(initial ? 'gate-new' : 'adminNewPassword').value = 'synthetic-change';
        p.get(initial ? 'gate-new2' : 'adminConfirmPassword').value = 'synthetic-change';
        await submit();
        const writes = p.calls.filter(row => row.method === 'PUT');
        assert.deepEqual(writes.map(row => row.url), ['/api/admin/me/password']);
        assert.equal(p.ctx.WBApi.getToken(), 'updated');
        assert.equal(p.ctx.sessionStorage.getItem('refresh_token'), 'updated-rt');
    }
});

test('创建账号、用户改密与模型编辑通过各自的表单提交，密钥不回填', async () => {
    const p = mount(() => fail(422, '保留表单以便改正'));
    const submit = id => submitCredentialForm(p, id, p.get('current-modal').children[0].innerHTML);
    p.ctx.showCreateUserModal();
    p.get('new-username').value = 'test_account';
    p.get('new-password').value = 'synthetic-create';
    p.get('new-role').value = 'user';
    await submit('create-user-form');
    await p.ctx.showChangePasswordModal(4, 'test_account');
    p.get('change-pwd').value = p.get('change-pwd2').value = 'synthetic-change';
    await submit('reset-user-form');
    p.ctx.adminModels = [{id:7, platform:'openai', model_name:'demo', has_api_key:true,
        api_key:'do-not-echo'}];
    p.ctx.showModelModal(7);
    assert.equal(p.get('m-key').value, '');
    assert.doesNotMatch(p.get('current-modal').children[0].innerHTML, /do-not-echo/);
    await submit('model-config-form');
    assert.deepEqual(p.calls.map(row => [row.method, row.url]), [
        ['POST', '/api/admin/users'], ['PUT', '/api/admin/users/4'], ['PUT', '/api/admin/models/7']
    ]);
    assert.equal(p.calls[0].body.username, 'test_account');
    assert.deepEqual(p.calls[1].body, {password:'synthetic-change'});
    assert.equal(p.calls[2].body.api_key, '');
});
