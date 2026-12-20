/* 运行真实工作台问卷、共享表单、缓存和认证请求，伪造可控制的传输与 DOM。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const read = file => fs.readFileSync(join(__dirname,'../frontend',file),'utf8');
const ok = data => Response.json({success:true,data});
const fail = (status,detail) => Response.json({detail},{status});
const questions = [
    {question_id:'one',question_text:'单选',question_type:'single_choice',options:['甲','乙'],required:true,related_indicator_id:'i1',related_indicator_name:'服务质量'},
    {question_id:'many',question_text:'多选',question_type:'multiple_choice',options:['甲','乙','丙'],required:true},
    {question_id:'text',question_text:'补充',question_type:'open_ended',required:false},
    {question_id:'scale',question_text:'量表',question_type:'likert',required:false}
];
const published=(sid='one',extra={})=>ok({session_id:sid,questionnaire_version:'v1',questionnaire:questions,is_submitted:false,...extra});
const list = [
    {session_id:'one',project_name:'待填 <甲>',question_count:4,is_submitted:false,submission_count:3,questionnaire_version:'v1'},
    {session_id:'two',project_name:'已提交乙',question_count:4,is_submitted:true,submission_count:1,indicator_changed:true,questionnaire_version:'v2'},
    {session_id:'three',project_name:'待生成丙',question_count:0,needs_generation:true}
];
function deferred(){
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return {promise,resolve};
}

function mount(route=()=>ok(list)){
    const calls=[],messages=[],downloads=[],dom=new Map(),listeners={};
    const get=id=>dom.get(id);
    const html=read('client/index.html');
    function create(tag){
        return {
            tagName:tag.toUpperCase(),value:'',textContent:'',innerHTML:'',children:[],style:{},dataset:{},
            hidden:false,disabled:false,checked:false,listeners:{},isConnected:true,
            classList:{add(){},remove(){},toggle(){},contains(){return true}},
            appendChild(el){this.children.push(el);return el;},
            append(...els){this.children.push(...els);},
            replaceChildren(...els){this.children=els;},
            addEventListener(name,fn){this.listeners[name]=fn;},
            querySelectorAll:()=>[],querySelector:()=>null,contains:()=>true,
            setAttribute(key,v){this[key]=String(v);},getAttribute(key){return this[key]??null;},removeAttribute(key){delete this[key];},
            remove(){this.isConnected=false;},focus(){document.activeElement=this;},scrollIntoView(){},
            click(){if(tag==='a')downloads.push(this.download);return this.listeners.click?.({target:this,preventDefault(){}});}
        };
    }
    for (const [tag,name,id] of html.matchAll(/<(\w+)\b[^>]*\bid="([^"]+)"[^>]*>/g)){
        const field=create(name);
        field.id=id;
        field.hidden=/\bhidden\b/.test(tag);
        field.disabled=/\bdisabled\b/.test(tag);
        dom.set(id,field);
    }
    const document={...create('document'),body:create('body'),getElementById:get,createElement:create};
    let controller = new AbortController(),tab;
    const ctx={
        document,console,AbortController,URL,URLSearchParams,Headers,FormData,Response,TextDecoder,
        localStorage:{getItem:()=>null},sessionStorage:{getItem:key=>key==='token'?'test-user':null,length:0},
        location:{origin:'https://local.invalid'},navigator:{clipboard:{writeText:async()=>{}}},
        setTimeout(fn,ms){if(ms<2000)queueMicrotask(fn)},clearTimeout(){},
        addEventListener(name,fn){listeners[name]=fn;},
        showToast(msg){messages.push(msg);},showApiError(e){messages.push(e.message);},
        WBUI:{confirmDialog:async()=>true,renderSkeleton(){}},
        esc:s=>String(s??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;'),
        tabSignal(name){assert.equal(name,'questionnaire');return controller.signal;},
        abortTabRequests(){controller.abort();controller=new AbortController();},
        wfSessionId:'one',
        switchTab(id){assert.equal(id,'questionnaire');tab=ctx.loadQuestionnaireList();return tab;},
        api(...args){return ctx.WBApi.request(...args);},
        async fetch(url,opts){
            const call={url,method:opts.method,body:opts.body?JSON.parse(opts.body):null,headers:opts.headers,signal:opts.signal};
            calls.push(call);
            return route(call);
        }
    };
    ctx.window=ctx;
    vm.createContext(ctx);
    for (const src of ['shared/config','shared/store','shared/api','workflow/tools','questionnaire/form','client/surveys']){
        vm.runInContext(read(src+'.js'),ctx,{filename:src+'.js'});
        if(src==='shared/config')ctx.APP_CONFIG.api.maxRetries=0;
    }
    function fields(){
        const inputs=[];
        (function walk(node){
            if(!node)return;
            if(node.tagName==='INPUT'||node.tagName==='TEXTAREA')inputs.push(node);
            for(const child of node.children||[])walk(child);
        })(get('qFields'));
        return inputs;
    }
    function answer(index,value=true){
        const el=fields()[index];
        if(el.type==='checkbox'||el.type==='radio'){el.checked=value;el.listeners.change()}
        else{el.value=value;el.listeners.input()}
    }
    get('qStatusFilter').value='all';
    return {ctx,get,calls,messages,downloads,fields,answer,listeners,tab:()=>tab};
}

test('实际入口载入表单和问卷脚本，统计按本人提交状态，切换筛选保留列表缓存',async()=>{
    const page=read('client/index.html');
    assert.match(page,/\/static\/client\/surveys\.css/);
    assert.match(page,/\/static\/questionnaire\/form\.js/);
    assert.match(page,/\/static\/client\/surveys\.js/);
    const p=mount();
    await p.ctx.loadQuestionnaireList();
    await p.ctx.loadQuestionnaireList();
    assert.equal(p.calls.length,1);
    assert.equal(p.get('statQPending').textContent,'1');
    assert.equal(p.get('statQDone').textContent,'1');
    assert.equal(p.get('statQGenerate').textContent,'1');
    assert.equal(p.get('statQTotal').textContent,'2');
    const grid=p.get('questionnaireGrid');
    assert.match(grid.innerHTML,/qcard_one/);
    assert.doesNotMatch(grid.innerHTML,/<甲>/);
    p.get('qStatusFilter').value='submitted';
    p.get('qStatusFilter').listeners.change();
    assert.match(grid.innerHTML,/qcard_two/);
    assert.doesNotMatch(grid.innerHTML,/qcard_one|qcard_three/);
    p.get('qSearchInput').value='不存在';
    p.get('qSearchInput').listeners.input();
    assert.equal(p.get('qTotalCount').textContent,'0');
    await p.ctx.loadQuestionnaireList(true);
    assert.equal(p.calls.length,2);
});

test('已发布版仅 GET，量表、单选、多选、开放题与必答进度共用表单，提交带批次和版本',async()=>{
    const p=mount(({url,method})=>url.endsWith('/list')?ok(list):method==='POST'?
        ok({questionnaire_version:'v1',saved:4}):published());
    await p.ctx.openQuestionnaire('one','项目一');
    assert.equal(p.calls.length,1);
    assert.equal(p.calls[0].method,'GET');
    await p.ctx.submitQuestionnaire('one',4);
    assert.equal(p.calls.length,1);
    assert.equal(p.ctx.document.activeElement,p.fields()[0]);
    p.answer(0);p.answer(2);p.answer(4);p.answer(5,'  手工说明  ');p.answer(7);
    assert.equal(p.get('qProgress').value,4);
    await p.ctx.submitQuestionnaire('one',4);
    const [post]=p.calls.filter(call=>call.method==='POST');
    assert.equal(post.body.questionnaire_version,'v1');
    assert.ok(post.body.submission_id);
    assert.equal(post.body.answers[0].selected_level_index,0);
    assert.deepEqual(post.body.answers[1].selected_option_indices,[0,2]);
    assert.equal(post.body.answers[2].text_answer,'手工说明');
    assert.equal(post.body.answers[3].selected_level_index,1);
    assert.ok(p.fields().every(el=>el.disabled));
    await p.ctx.submitQuestionnaire('one');
    assert.equal(p.calls.filter(c=>c.method==='POST').length,1);
    await p.ctx.backToQuestionnaireList();
    assert.equal(p.get('qList').hidden,false);
    assert.ok(p.calls.at(-1).url.endsWith('/list'));
});

test('已提交版回显原答案并只读，公开链接固定版本和会话',async()=>{
    const p=mount(()=>published('one',{is_submitted:true,my_answers:[{question_id:'one',selected_level_index:1}]}));
    await p.ctx.openQuestionnaire('one','项目');
    assert.equal(p.fields()[1].checked,true);
    assert.ok(p.fields().every(f=>f.disabled));
    assert.match(p.get('qPublicLink').href,/session=one&version=v1/);
    await p.ctx.submitQuestionnaire('one');
    assert.equal(p.calls.length,1);
});

test('未发布或权限失败均不自动生成，只有主动确认才 POST',async()=>{
    const p=mount(({method})=>method==='POST'?published():fail(404,'尚未发布'));
    await p.ctx.openQuestionnaire('one','项目');
    assert.deepEqual(p.calls.map(c=>c.method),['GET']);
    assert.equal(p.get('qGenerate').hidden,false);
    p.ctx.WBUI.confirmDialog=async()=>false;
    await p.get('qGenerate').click();
    assert.equal(p.calls.length,1);
    p.ctx.WBUI.confirmDialog=async()=>true;
    await p.get('qGenerate').click();
    assert.equal(p.calls[1].url,'/api/agent/workflow/questionnaire');
    assert.equal(p.calls[1].body.session_id,'one');
    const denied=mount(()=>fail(403,'权限不足'));
    await denied.ctx.openQuestionnaire('one','项目');
    assert.equal(denied.get('qGenerate').hidden,true);
    assert.match(denied.get('qNotice').textContent,/权限不足/);
});

test('工作流入口优先复用已发布版本，不在切换标签时覆盖表单',async()=>{
    const p=mount(()=>published());
    await p.ctx.generateQuestionnaireFromStep();
    await p.tab();
    assert.equal(p.calls.length,1);
    assert.equal(p.calls[0].url,'/api/agent/workflow/one/questionnaire?allow_unpublished=true');
    assert.equal(p.get('qDetail').hidden,false);
    assert.equal(p.fields().length,11);
});

test('快速切换会话忽略迟到响应，离开标签后不自动显示新结果',async()=>{
    const first=deferred();
    const p=mount(({url})=>url.includes('/one/')?first.promise:published('two',{questionnaire_version:'v2'}));
    const pending=p.ctx.openQuestionnaire('one','第一份');
    await p.ctx.openQuestionnaire('two','第二份');
    first.resolve(published());
    await pending;
    assert.equal(p.get('qProject').textContent,'第二份');
    assert.match(p.get('qPublicLink').href,/session=two&version=v2/);
    const waiting=deferred();
    const other=mount(()=>waiting.promise);
    const open=other.ctx.openQuestionnaire('one','第一份');
    other.ctx.abortTabRequests();
    waiting.resolve(published());
    await open;
    assert.equal(other.fields().length,0);
});

test('重复点击只提交一次，网络中断保留输入，重试复用提交批次',async()=>{
    const response=deferred();
    let attempt=0;
    const p=mount(({method,url})=>url.endsWith('/list')?ok(list):method==='GET'?published():++attempt===1?
        response.promise:ok({questionnaire_version:'v1',saved:2,reused:true}));
    await p.ctx.openQuestionnaire('one','第一份');
    p.answer(1);p.answer(3);
    const a=p.ctx.submitQuestionnaire('one');
    const b=p.ctx.submitQuestionnaire('one');
    response.resolve(fail(500,'未确认是否写入'));
    await Promise.all([a,b]);
    assert.equal(p.calls.filter(c=>c.method==='POST').length,1);
    assert.equal(p.fields()[1].checked,true);
    assert.equal(p.get('qSubmit').disabled,false);
    await p.ctx.submitQuestionnaire('one');
    const writes=p.calls.filter(c=>c.method==='POST');
    assert.equal(writes.length,2);
    assert.equal(writes[0].body.submission_id,writes[1].body.submission_id);
});

test('放弃确认被取消时保留原版输入，不回列表也不发生成请求',async()=>{
    const p=mount(()=>published());
    await p.ctx.openQuestionnaire('one','第一份');
    p.answer(1);
    p.ctx.WBUI.confirmDialog=async()=>false;
    await p.ctx.backToQuestionnaireList();
    await p.get('qGenerate').click();
    assert.equal(p.get('qDetail').hidden,false);
    assert.equal(p.fields()[1].checked,true);
    assert.equal(p.calls.length,1);
});

test('查询及导出固定版本，未分版答卷显示原始序号，不混用新版选项',async()=>{
    const p=mount(({url})=>{
        if(url.includes('/export'))return new Response('版本,答案',{headers:{'Content-Type':'text/csv'}});
        if(!url.includes('/answers'))return published();
        const legacy=url.includes('legacy');
        return Response.json({success:true,questionnaire_version:legacy?'legacy':'v1',versions:[
            {questionnaire_version:'v1',submission_count:2},{questionnaire_version:'legacy',answer_count:1}],
            summary:{submission_count:legacy?null:2,answer_count:legacy?1:2,questions:legacy?[]:[
                {question_id:'one',question_type:'single_choice',question_text:'单选',related_indicator_name:'质量指标',
                    answer_count:2,options:[{label:'现有选项',count:2}]}]},
            data:[{question_id:'one',question_text:'<内容>',selected_level_index:0,question_type:'single_choice'}]});
    });
    await p.ctx.openQuestionnaire('one','项目');
    await p.get('qResults').click();
    assert.match(p.calls.at(-1).url,/answers\?questionnaire_version=v1/);
    assert.match(p.get('qSummary').innerHTML,/质量指标/);
    p.get('qVersionSelect').value='legacy';
    await p.get('qVersionSelect').listeners.change();
    assert.doesNotMatch(p.get('qAnswerRows').innerHTML,/现有选项|<内容>/);
    assert.match(p.get('qAnswerRows').innerHTML,/序号|第 1/);
    await p.get('qExportResults').click();
    assert.match(p.calls.at(-1).url,/answers\/export\?questionnaire_version=legacy/);
    assert.equal(p.downloads.length,1);
});

test('增补选择题校验选项，带上原版本及关联指标，发布后读取对应的新版本',async()=>{
    const p=mount(({url,method})=>method==='POST'?ok({questionnaire_version:'v2'}):
        published('one',{questionnaire_version:url.includes('v2')?'v2':'v1'}));
    await p.ctx.openQuestionnaire('one','项目');
    await p.get('qMore').click();
    p.get('qNewTitle').value='补充问题';
    p.get('qNewType').value='multiple_choice';
    p.get('qNewIndicator').value='i1';
    p.get('qNewRequired').checked=true;
    p.get('qNewOptions').value='甲\n甲';
    await p.get('qMoreForm').listeners.submit({preventDefault(){}});
    assert.equal(p.calls.length,1);
    p.get('qNewOptions').value='甲\n乙';
    await p.get('qMoreForm').listeners.submit({preventDefault(){}});
    assert.equal(p.calls[1].body.questionnaire_version,'v1');
    assert.equal(p.calls[1].body.related_indicator_id,'i1');
    assert.equal(p.calls[1].body.required,true);
    assert.deepEqual(p.calls[1].body.options,['甲','乙']);
    assert.match(p.calls[2].url,/questionnaire_version=v2/);
});


test('卡片空白整块可以打开，勾选及删除动作不会误开，项目名与会话保持配对',async()=>{
    const p=mount(({url})=>url.endsWith('/list')?ok(list):published());
    await p.ctx.loadQuestionnaireList();
    const click=p.get('questionnaireGrid').listeners.click;
    const target=(except='')=>({closest:selector=>selector==='.survey-card'?{dataset:{sid:'one'}}:selector===except?{}:null});
    await click({target:target('.survey-check')});
    p.ctx.WBUI.confirmDialog=async()=>false;
    await click({target:target('[data-remove]')});
    assert.equal(p.calls.length,1);
    await click({target:target()});
    assert.match(p.calls[1].url,/\/one\/questionnaire\?allow_unpublished=true$/);
    assert.equal(p.get('qProject').textContent,'待填 <甲>');
});

test('全选只覆盖本页可删除的发布版，翻页重新勾选，成功后清除缓存并刷新',async()=>{
    let source=Array.from({length:13},(_,i)=>({...list[0],session_id:'s'+i})).concat(list[2]);
    const p=mount(({method,body})=>{
        if(method==='GET')return ok(source);
        source=source.filter(row=>!body.session_ids.includes(row.session_id));
        return ok({deleted:body.session_ids.length});
    });
    await p.ctx.loadQuestionnaireList();
    const all=p.get('qSelectAll');
    all.checked=true;all.listeners.change();
    assert.match(p.get('qBatchDelBtn').textContent,/12/);
    await p.get('qNext').click();
    assert.equal(p.get('qBatchDelBtn').disabled,true);
    all.checked=true;all.listeners.change();
    await p.get('qBatchDelBtn').click();
    assert.deepEqual(p.calls[1].body,{session_ids:['s12']});
    assert.ok(p.calls[2].url.endsWith('/list'));
    assert.equal(p.get('statQTotal').textContent,'12');
    assert.equal(p.ctx.WBStore.get('questionnaires').length,13);
});

test('删除失败保留列表，确认期间禁用重复操作，可再次发送删除',async()=>{
    const wait=deferred();
    let confirms=0;
    const p=mount(({method})=>method==='GET'?ok(list):fail(409,'已有答卷变化'));
    await p.ctx.loadQuestionnaireList();
    p.ctx.WBUI.confirmDialog=()=>{confirms++;return wait.promise};
    const first=p.ctx.deleteQuestionnaire('one','项目');
    const second=p.ctx.deleteQuestionnaire('two','项目');
    wait.resolve(true);
    await Promise.all([first,second]);
    assert.equal(confirms,1);
    assert.equal(p.calls.length,2);
    assert.match(p.get('questionnaireGrid').innerHTML,/qcard_one/);
    assert.match(p.get('qListStatus').textContent,/已有答卷变化/);
    assert.equal(p.get('qRefresh').disabled,false);
});

test('切换统计版本时迟到的响应不能覆盖新选项，错误格式下载不生成文件',async()=>{
    const wait=deferred();
    function response(version){
        return Response.json({success:true,data:[{question_id:'one',question_text:'统计 '+version,text_answer:'意见'}],
            summary:{questions:[],submission_count:1,answer_count:1},questionnaire_version:version,
            versions:['v1','v2'].map(key=>({questionnaire_version:key,submission_count:1}))});
    }
    const p=mount(({url})=>{
        if(url.includes('/export'))return new Response('<html>登录页</html>',{headers:{'Content-Type':'text/html'}});
        if(url.includes('version=v1'))return wait.promise;
        if(url.includes('version=v2'))return response('v2');
        return published();
    });
    await p.ctx.openQuestionnaire('one','项目');
    const pending=p.get('qResults').click();
    p.get('qVersionSelect').value='v2';
    await p.get('qVersionSelect').listeners.change();
    wait.resolve(response('v1'));
    await pending;
    assert.equal(p.get('qVersionSelect').value,'v2');
    assert.match(p.get('qAnswerRows').innerHTML,/统计 v2/);
    await p.get('qExportResults').click();
    assert.equal(p.downloads.length,0);
    assert.match(p.get('qResultsNotice').textContent,/CSV/);
});

test('只有无版本历史答案时仍能查看统计，打开历史不会生成问卷',async()=>{
    const p=mount(({url})=>{
        if(url.endsWith('/list'))return ok([{...list[2],legacy_answer_count:2}]);
        if(url.includes('/answers'))return Response.json({success:true,questionnaire_version:'legacy',versions:[
            {questionnaire_version:'legacy',answer_count:2}],summary:{answer_count:2,submission_count:null,questions:[]},data:[]});
        return fail(404,'尚未发布');
    });
    await p.ctx.loadQuestionnaireList();
    await p.ctx.openQuestionnaire('three','项目');
    assert.equal(p.get('qResults').hidden,false);
    await p.get('qResults').click();
    assert.match(p.calls[2].url,/questionnaire_version=legacy/);
    assert.ok(p.calls.every(c=>c.method==='GET'));
});

test('404 以外的版本冲突不丢失输入，离开标签后再进保留未提交内容及批次',async()=>{
    const p=mount(({method})=>method==='POST'?fail(409,'该版本已有答卷'):published());
    await p.ctx.openQuestionnaire('one','项目');
    p.answer(1);p.answer(3);p.answer(5,'保留我');
    await p.ctx.submitQuestionnaire('one');
    p.ctx.abortTabRequests();
    await p.ctx.loadQuestionnaireList();
    assert.equal(p.fields()[5].value,'保留我');
    assert.match(p.get('qAnswerNotice').textContent,/该版本已有答卷/);
    await p.ctx.submitQuestionnaire('one');
    assert.equal(p.calls[1].body.submission_id,p.calls[2].body.submission_id);
});

test('增补题目成功但读取新版本失败时保留旧表单，禁止继续提交过时内容',async()=>{
    const p=mount(({method,url})=>{
        if(method==='POST')return ok({questionnaire_version:'v2'});
        if(url.includes('version=v2'))return fail(500,'未获取到新版本');
        return published();
    });
    await p.ctx.openQuestionnaire('one','项目');
    p.answer(1);p.answer(2);
    p.get('qNewTitle').value='补充意见';
    await p.get('qMoreForm').listeners.submit({preventDefault(){}});
    assert.match(p.get('qAddNotice').textContent,/已发布新版本/);
    assert.equal(p.get('qSubmit').disabled,true);
    assert.equal(p.fields()[1].checked,true);
    await p.ctx.submitQuestionnaire('one');
    assert.equal(p.calls.filter(c=>c.method==='POST').length,1);
});

test('工作流切入其他项目时取消放弃，旧问卷仍可编辑并提交',async()=>{
    const p=mount(({method})=>method==='POST'?ok({questionnaire_version:'v1',saved:3}):published());
    await p.ctx.openQuestionnaire('one','旧项目');
    p.answer(0);p.answer(4);p.answer(5,'草稿');
    p.ctx.abortTabRequests();
    p.ctx.wfSessionId='two';
    p.ctx.WBUI.confirmDialog=async()=>false;
    await p.ctx.generateQuestionnaireFromStep();
    assert.equal(p.get('qProject').textContent,'旧项目');
    assert.equal(p.fields()[5].value,'草稿');
    p.answer(5,'保留并继续编辑');
    await p.ctx.submitQuestionnaire('one');
    assert.equal(p.calls.length,2);
    assert.equal(p.calls[1].body.session_id,'one');
    assert.equal(p.calls[1].body.answers[2].text_answer,'保留并继续编辑');
});

test('工作流再次打开同一项目保留未交答卷，不重复读版本或询问丢弃',async()=>{
    const p=mount(()=>published());
    p.get('wfSessionTitle').textContent='恢复中的项目';
    await p.ctx.generateQuestionnaireFromStep();
    assert.equal(p.get('qProject').textContent,'恢复中的项目');
    p.answer(5,'保留表单');
    p.ctx.abortTabRequests();
    p.ctx.WBUI.confirmDialog=async()=>assert.fail('同一份答卷不需要放弃确认');
    await p.ctx.generateQuestionnaireFromStep();
    assert.equal(p.calls.length,1);
    assert.equal(p.fields()[5].value,'保留表单');
});

test('可生成但尚未发布为正常读取，列表入口不发 POST，工作流入口仍需确认',async()=>{
    const p=mount(({method})=>method==='POST'?published():ok({published:false}));
    await p.ctx.openQuestionnaire('one','待发布');
    assert.deepEqual(p.calls.map(c=>c.method),['GET']);
    assert.match(p.calls[0].url,/questionnaire\?allow_unpublished=true$/);
    assert.match(p.get('qNotice').textContent,/尚未发布/);
    assert.equal(p.get('qGenerate').hidden,false);
    p.ctx.WBUI.confirmDialog=async()=>false;
    await p.ctx.generateQuestionnaireFromStep();
    assert.deepEqual(p.calls.map(c=>c.method),['GET','GET']);
    p.ctx.WBUI.confirmDialog=async()=>true;
    await p.ctx.generateQuestionnaireFromStep();
    assert.deepEqual(p.calls.map(c=>c.method),['GET','GET','GET','POST']);
    assert.equal(p.fields().length,11);
});

test('缺少权限、缺少指标及其他项目响应不进入发布确认，旧未生成提示仍兼容',async()=>{
    for (const result of [fail(404,'暂时无法读取此问卷，请核对项目和指标'),ok({published:false,session_id:'two'})]) {
        const p=mount(()=>result);
        await p.ctx.generateQuestionnaireFromStep();
        assert.equal(p.calls.length,1);
        assert.equal(p.get('qGenerate').hidden,true);
        assert.equal(p.get('qNotice').dataset.level,'error');
    }
    const legacy=mount(({method})=>method==='POST'?published():fail(404,'问卷不存在或尚未生成'));
    await legacy.ctx.generateQuestionnaireFromStep();
    assert.equal(legacy.calls.length,2);
    assert.equal(legacy.calls[1].method,'POST');
});
