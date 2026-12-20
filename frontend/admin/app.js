/* Performance Eval Agent · 管理端脚本
 * 从 index.html 抽出来单独托管：页面本身是 no-store（每次都要新），
 * 而脚本走 /static 可以协商缓存 —— 重复访问不用再下这 90KB。
 */
var API_BASE='/api/admin';
var currentPage='dashboard', adminIdentity=null, pageVersion=0;
var activeReads=new Map(), pendingWrites=new Set();

document.addEventListener('DOMContentLoaded',async function(){
    WBApi.onPasswordChangeRequired=function(){showPasswordChangeGate()};
    if(new URLSearchParams(location.search).has('token')){
        // 旧书签里的身份参数不可用于登录，也不能留在历史记录中。
        window.history.replaceState({},'','/admin'+location.hash);
    }
    if(!WBApi.getToken()){
        location.href='/login?redirect='+encodeURIComponent('/admin'+location.hash);
        return;
    }
    applyTheme(currentTheme());
    document.getElementById('logout-btn').addEventListener('click',logout);
    document.getElementById('theme-btn').addEventListener('click',toggleTheme);
    document.getElementById('nav-toggle').addEventListener('click',function(){
        toggleAdminNav(this.getAttribute('aria-expanded')!=='true');
    });
    document.getElementById('nav-shade').addEventListener('click',function(){toggleAdminNav(false)});
    var me=await api(API_BASE+'/me');
    if(pwdGateOpen)return;
    if(!me.success||!me.data||me.data.role!=='admin'){
        var main=document.getElementById('main-content');
        main.setAttribute('aria-busy','false');
        main.innerHTML='<div class="card"><h2>暂时无法进入管理后台</h2>'+failBox(me,'当前账号没有管理权限')+
            '<div class="action-row"><button class="btn" onclick="location.reload()">重试</button>'+
            '<a class="btn" href="/client/">返回工作台</a><button class="btn" onclick="logout()">退出登录</button></div></div>';
        return;
    }
    adminIdentity=me.data;
    if(me.data.must_change_password){showPasswordChangeGate(me.data.username);return}
    setupNavigation();
    await navigateTo(location.hash.slice(1)||'dashboard');
});

function toggleAdminNav(open){
    var toggle=document.getElementById('nav-toggle');
    toggle.setAttribute('aria-expanded',String(open));
    document.getElementById('admin-sidebar').classList.toggle('nav-open',open);
    document.getElementById('nav-shade').hidden=!open;
    if(open)document.querySelector('.nav-item.active')?.focus();
    else if(document.activeElement?.closest('.sidebar'))toggle.focus();
}

function setupNavigation(){
    document.querySelectorAll('.nav-item[data-page]').forEach(function(item){
        item.addEventListener('click',function(){navigateTo(item.dataset.page)})
    });
    window.addEventListener('hashchange',function(){
        var page=location.hash.slice(1)||'dashboard';
        if(page!==currentPage)navigateTo(page);
    });
    window.matchMedia?.('(max-width:800px)').addEventListener('change',function(){toggleAdminNav(false)});
    window.addEventListener('beforeunload',function(event){
        if(pendingWrites.size||hasAdminDraft()){
            event.preventDefault();
            event.returnValue='';
        }
    });
}

// 同一列表切换检索条件、或切页后再回来时，只有新请求能更新当前视图。
function readGuard(panel){
    var stamp={};
    activeReads.set(panel,stamp);
    return function(){return activeReads.get(panel)===stamp&&!pwdGateOpen};
}

function hasAdminDraft(){
    return (currentPage==='prompts'&&promptDrafts.size>0)||(currentPage==='templates'&&templateDirty);
}

// 页面注册表：原来是一长串 switch，加一页要改两处（导航项 + switch）
var PAGE_LOADERS={
    'dashboard':renderDashboard,
    'client-control':renderClientControl,
    'notifications':renderNotifications,
    'users':loadUsers,
    'models':loadModels,
    'prompts':loadPrompts,
    'knowledge':loadKnowledge,
    'templates':loadTemplates,
    'module-seq':loadModuleSequences,
    'step-config':loadStepConfig,
    'indicators':loadIndicatorTypes,
    'workflows':loadWorkflows,
    'audit':loadAuditLogs,
    'system-health':loadSystemHealth,
    'settings':loadSettings,
    'file-mgmt':loadFileManagement,
    'cleanup':loadCleanupPage
};

async function navigateTo(page){
    if(pwdGateOpen)return;
    if(!Object.prototype.hasOwnProperty.call(PAGE_LOADERS,page))page='dashboard';
    if(pendingWrites.size||cleanupBusy||(hasAdminDraft()&&!confirm('当前页面有未保存的修改。确定放弃并切换页面？'))){
        if(pendingWrites.size||cleanupBusy)showToast('正在提交操作，请稍候','error');
        if(location.hash!=='#'+currentPage)location.hash=currentPage;
        return;
    }
    promptDrafts.clear();
    templateDirty=false;
    activeReads.clear();
    closeModal();
    var version=++pageVersion;
    if(healthTimer){clearInterval(healthTimer);healthTimer=null}
    currentPage=page;
    if(location.hash!=='#'+page)location.hash=page;
    document.querySelectorAll('.nav-item[data-page]').forEach(function(i){
        var selected=i.dataset.page===page;
        i.classList.toggle('active',selected);
        if(selected){
            i.setAttribute('aria-current','page');
            document.getElementById('nav-title').textContent=i.textContent;
            document.title=i.textContent+' · 管理后台';
        }else i.removeAttribute('aria-current');
    });
    toggleAdminNav(false);
    var main=document.getElementById('main-content');
    main.setAttribute('aria-busy','true');
    main.focus({preventScroll:true});
    window.scrollTo?.(0,0);
    try{
        await PAGE_LOADERS[page]();
    }catch(err){
        if(version===pageVersion&&!pwdGateOpen){
            main.innerHTML=failBox(null,'页面显示失败，请重新加载')+
                '<button class="btn" onclick="navigateTo(currentPage)">重试</button>';
            console.error('管理页面显示失败',page,err);
        }
    }finally{
        if(version===pageVersion)main.setAttribute('aria-busy','false');
    }
}

// ── 主题 ──────────────────────────────────────────────
// 只切 <html data-theme>，配色全在 CSS 变量里；页面头部的内联脚本会在首帧前
// 就把属性挂上，避免先白后黑的闪烁。
function currentTheme(){
    return document.documentElement.getAttribute('data-theme')==='dark'?'dark':'light';
}
function applyTheme(theme){
    if(theme==='dark')document.documentElement.setAttribute('data-theme','dark');
    else document.documentElement.removeAttribute('data-theme');
    try{localStorage.setItem('admin_theme',theme)}catch(e){}
    var label=document.getElementById('theme-label');
    if(label)label.textContent=(theme==='dark')?'浅色模式':'暗色模式';
}
function toggleTheme(){applyTheme(currentTheme()==='dark'?'light':'dark')}

function logout(){
    WBApi.clearAuth();
    promptDrafts.clear();
    templateDirty=false;
    location.href='/';
}

// ── 统一失败对象 ───────────────────────────────────────
// 约定：api() 返回对象而不是 null。成功是后端原始响应体；失败是
// {success:false, detail, status, request_id}。这样调用方既能拿到后端真实
// 原因（detail），也不会因为 null 被 `r.detail` 读到 undefined 而丢掉信息。
function apiFailure(msg,status,payload,requestId){
    return {
        success:false,
        detail:msg||'请求失败',
        status:status||0,
        request_id:requestId||(payload&&payload.request_id)||'',
        payload:payload||null
    };
}

// 后端 detail 可能是字符串，也可能是 422 的校验错误数组
function extractDetail(data,fallback){
    if(!data||typeof data!=='object')return fallback;
    var d=data.detail;
    if(typeof d==='string'&&d.trim())return d;
    if(Array.isArray(d)&&d.length){
        return d.map(function(e){
            var loc=e&&e.loc&&e.loc.length?e.loc[e.loc.length-1]:'';
            return (loc?loc+': ':'')+((e&&e.msg)||'参数无效');
        }).join('；');
    }
    if(typeof data.message==='string'&&data.message)return data.message;
    return fallback;
}

// 列表/页面级错误占位：把真实原因渲染出来，而不是永远一句「加载失败」
function failBox(resp,fallback){
    var msg=(resp&&resp.detail)||fallback;
    var rid=resp&&resp.request_id?'<br><span style="font-size:.72rem;opacity:.75">请求号: '+esc(resp.request_id)+'</span>':'';
    return '<p style="color:#ef4444;padding:14px 4px">'+esc(msg)+rid+'</p>';
}

// 管理页保留原有 {success,detail,status,request_id} 返回格式，认证和重试统一由共享层完成。
async function api(url,method,body,opts){
    method=(method||'GET').toUpperCase();
    var key=method==='GET'?null:method+' '+url;
    if(key&&pendingWrites.has(key))return apiFailure('请求处理中，请勿重复提交');
    if(key)pendingWrites.add(key);
    try{
        var data=await WBApi.request(method,url,body,opts);
        if(!data||typeof data.success!=='boolean')return apiFailure('服务器返回了无效响应');
        if(!data.success)data.detail=extractDetail(data,'操作失败');
        return data;
    }catch(err){
        return apiFailure(extractDetail(err.payload,err.message),err.status,err.payload,
            err.payload?.request_id||err.requestId);
    }finally{
        if(key)pendingWrites.delete(key);
    }
}

// 提交期间保留控件原来的禁用状态。其它模块不复用相同的锁或操作反馈。
async function withBusyControls(root,action){
    if(!root||root.dataset.busy==='true')return;
    var controls=Array.from(root.querySelectorAll('button:enabled,input:enabled,select:enabled,textarea:enabled'));
    root.dataset.busy='true';
    root.setAttribute('aria-busy','true');
    controls.forEach(function(el){el.disabled=true});
    try{return await action()}
    finally{
        controls.forEach(function(el){el.disabled=false});
        root.dataset.busy='false';
        root.setAttribute('aria-busy','false');
    }
}

function notice(id,message,kind){
    var el=document.getElementById(id);
    if(!el)return;
    el.className='notice '+(kind||'info');
    el.textContent=message||'';
}

// 分页控件：原来这段 for 循环在 5 个列表里各抄了一遍（连闭包写法都一模一样）。
// 顺便补上「上一页/下一页/首末页」——之前上千条数据只能一页页点。
function renderPagination(container,page,totalPages,onGo){
    if(!container)return;
    container.innerHTML='';
    if(totalPages<=1)return;
    var win=2,start=Math.max(1,page-win),end=Math.min(totalPages,page+win);

    function addBtn(label,target,opt){
        opt=opt||{};
        var b=document.createElement('button');
        b.textContent=label;
        if(opt.active)b.classList.add('active');
        if(opt.disabled)b.disabled=true;
        else b.addEventListener('click',function(){onGo(target)});
        container.appendChild(b);
    }
    function addGap(){
        var d=document.createElement('span');
        d.textContent='…';
        d.style.cssText='padding:5px 6px;color:var(--muted);font-size:.8rem';
        container.appendChild(d);
    }

    addBtn('‹ 上一页',page-1,{disabled:page<=1});
    if(start>1){addBtn('1',1);if(start>2)addGap()}
    for(var i=start;i<=end;i++)addBtn(String(i),i,{active:i===page});
    if(end<totalPages){
        if(end<totalPages-1)addGap();
        addBtn(String(totalPages),totalPages);
    }
    addBtn('下一页 ›',page+1,{disabled:page>=totalPages});
}

function showToast(msg,type){
    var target=document.getElementById('toast-container'),toast=document.createElement('div');
    toast.className='toast toast-'+(type||'success');
    toast.textContent=msg||(type==='error'?'操作失败':'操作成功');
    target.appendChild(toast);
    setTimeout(function(){toast.remove()},type==='error'?6500:3500);
}

function formatTime(iso){
    if(!iso)return'-';
    try{
        var s=String(iso);
        // 不带时区的 date-time 会被浏览器按**本地时间**解析（ES 规范），
        // 而库里存的是 UTC —— 显示出来就早了 8 小时。补个 Z 纠正。
        // 后端已改成输出带 Z 的串，这里只是兜底（老接口/缓存数据仍然需要）。
        if(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)&&!/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s))s+='Z';
        return new Date(s).toLocaleString('zh-CN',{hour12:false})
    }catch(e){return iso}
}

function debounce(fn,delay){
    var timer;
    return function(){
        var ctx=this,args=arguments,version=pageVersion;
        clearTimeout(timer);
        timer=setTimeout(function(){if(version===pageVersion&&ctx.isConnected!==false)fn.apply(ctx,args)},delay);
    };
}

var modalOrigin=null;
function prepareDialog(dialog){
    dialog.setAttribute('role','dialog');
    dialog.setAttribute('aria-modal','true');
    var title=dialog.querySelector('h3');
    if(title){
        title.id=dialog.id+'-title';
        dialog.setAttribute('aria-labelledby',title.id);
    }
    dialog.querySelectorAll('label').forEach(function(label){
        var field=label.nextElementSibling;
        if(field?.id&&field.matches('input,select,textarea'))label.htmlFor=field.id;
    });
    var first=dialog.querySelector('input:not([type=hidden]):not([hidden]):enabled,select:enabled,textarea:enabled,button:enabled');
    first?.focus();
}
function bindCredentialForm(id,save){
    var form=document.getElementById(id);
    if(!form)return;
    // 按回车和点击提交都由同一入口处理。密码字段不设 name，不参与原生表单序列化。
    form.addEventListener('submit',function(event){
        event.preventDefault();
        return save(form);
    });
}
function passwordAccount(username){
    return '<input type="text" hidden readonly autocomplete="username" aria-label="账号" value="'+esc(username)+'">';
}
function showModal(html){
    if(pwdGateOpen)return;
    activeReads.delete('dialog');
    if(!document.getElementById('current-modal'))modalOrigin=document.activeElement;
    document.getElementById('current-modal')?.remove();
    var ov=document.createElement('div');
    ov.className='modal-overlay';
    ov.id='current-modal';
    var md=document.createElement('div');
    md.className='modal';
    md.innerHTML=html;
    ov.appendChild(md);
    ov.addEventListener('click',function(e){if(e.target===ov)closeModal()});
    document.body.appendChild(ov);
    prepareDialog(ov);
}
function closeModal(){
    var modal=document.getElementById('current-modal');
    if(!modal||pendingWrites.size)return;
    modal.remove();
    activeReads.delete('dialog');
    if(modalOrigin?.isConnected)modalOrigin.focus();
    modalOrigin=null;
}

document.addEventListener('keydown',function(e){
    var gate=document.getElementById('pwd-gate');
    var modal=gate||document.getElementById('current-modal');
    var nav=document.getElementById('nav-toggle');
    var menuOpen=nav?.getAttribute('aria-expanded')==='true';
    if(e.key==='Escape'){
        if(gate)return;
        if(modal)closeModal();
        else if(menuOpen){toggleAdminNav(false);nav.focus()}
        return;
    }
    var root=modal||(menuOpen?document.getElementById('admin-sidebar'):null);
    if(!root||e.key!=='Tab')return;
    var fields=Array.from(root.querySelectorAll('input:enabled,textarea:enabled,select:enabled,button:enabled,a[href],[tabindex="0"]'))
        .filter(function(field){return field.getClientRects().length>0});
    if(!fields.length){e.preventDefault();return}
    var first=fields[0],last=fields[fields.length-1];
    if(!fields.includes(document.activeElement)||document.activeElement===(e.shiftKey?first:last)){
        e.preventDefault();
        (e.shiftKey?last:first).focus();
    }
});

// ── 首登强制改密闸门 ──────────────────────────────────
// 「待改初始口令」的管理员除改密外所有接口都是 403。这个浮层是唯一出口：
// 不渲染业务页面、不发业务请求，只调 /api/admin/me/password。
// 缺了它，改密表单又挂在系统设置页里（那页要先调 /api/admin/settings → 403），
// 管理员就彻底无路可走了。
var pwdGateOpen=false;
function showPasswordChangeGate(username){
    if(pwdGateOpen)return;
    pwdGateOpen=true;
    activeReads.clear();
    ++pageVersion;
    document.getElementById('current-modal')?.remove();
    toggleAdminNav(false);
    var main=document.getElementById('main-content');
    if(main)main.innerHTML='';
    var ov=document.createElement('div');
    ov.className='modal-overlay';
    ov.id='pwd-gate';
    ov.innerHTML=
        '<div class="modal">'+
        '<h3 style="margin-bottom:6px">🔒 请先修改初始密码</h3>'+
        '<p style="font-size:.84rem;color:var(--muted);margin-bottom:14px">'+
        (username?'账号 <strong>'+esc(username)+'</strong> ':'')+
        '仍在使用初始口令。出于安全考虑，改密之前无法访问管理端任何功能。</p>'+
        '<form id="gate-form" method="post" novalidate>'+passwordAccount(username||adminIdentity?.username)+
        '<label>当前密码</label><input id="gate-old" type="password" placeholder="请输入当前密码" autocomplete="current-password">'+
        '<label>新密码</label><input id="gate-new" type="password" placeholder="至少 8 位，推荐使用三类字符" autocomplete="new-password">'+
        '<label>确认新密码</label><input id="gate-new2" type="password" placeholder="再次输入新密码" autocomplete="new-password">'+
        '<p id="gate-error" role="alert" style="font-size:.82rem;color:var(--danger);margin-top:6px;display:none"></p>'+
        '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px">'+
        '<button class="btn" type="button" onclick="logout()">退出登录</button>'+
        '<button class="btn btn-primary" type="submit" id="gate-submit">确认修改</button></div>'+
        '</form></div>';
    document.body.appendChild(ov);
    bindCredentialForm('gate-form',submitPasswordGate);
    prepareDialog(ov);
}

async function submitPasswordGate(){
    var o=document.getElementById('gate-old').value;
    var n=document.getElementById('gate-new').value;
    var n2=document.getElementById('gate-new2').value;
    var err=document.getElementById('gate-error');
    var btn=document.getElementById('gate-submit');
    if(btn.disabled)return;
    function fail(m){err.textContent=m;err.style.display='block'}
    if(!o){return fail('请输入当前密码')}
    if(Array.from(n).length<8){return fail('新密码长度不能少于 8 位')}
    if(n!==n2){return fail('两次输入的新密码不一致')}
    if(n===o){return fail('新密码不能与当前密码相同')}
    err.style.display='none';
    btn.disabled=true;btn.textContent='提交中...';
    var r=await api(API_BASE+'/me/password','PUT',{old_password:o,new_password:n});
    btn.disabled=false;btn.textContent='确认修改';
    if(r&&r.success){
        // 改密会让旧令牌立即失效（后端 token_version 自增），
        // 所以先把服务端补发的新令牌存下来，再刷新页面。
        if(r.data?.access_token)WBApi.setToken(r.data.access_token,r.data.refresh_token);
        pwdGateOpen=false;
        var gate=document.getElementById('pwd-gate');if(gate)gate.remove();
        showToast('密码修改成功');
        setTimeout(function(){location.reload()},600);
    }else{
        fail((r&&r.detail)||'修改失败');
    }
}

// 与 shared/ui.js 保持一致：& < > " ' 全转义。属性值里出现引号时才不会提前闭合。
function esc(s){if(s==null)return'';return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;')}

function tok(n){if(!n)return'0';if(n<1000)return String(n);if(n<1e6)return (n/1e3).toFixed(1)+'K';return (n/1e6).toFixed(1)+'M'}

// ===========================
//  DASHBOARD
// ===========================
async function renderDashboard(){
    var main=document.getElementById('main-content');
    main.innerHTML='<div class="empty-state"><p>加载中...</p></div>';
    // 四个请求互不依赖，串行 await 等于白等三倍时间
    var current=readGuard('overview');
    var res=await Promise.all([
        api(API_BASE+'/dashboard'),
        api(API_BASE+'/token-stats'),
        api(API_BASE+'/ai-chat-stats'),
        api(API_BASE+'/settings')
    ]);
    if(!current())return;
    var dash=res[0],token=res[1],chatStat=res[2],sett=res[3];
    if(!dash||!dash.success){main.innerHTML=failBox(dash,'仪表盘数据加载失败');return}
    var d=dash.data.overview,logs=dash.data.recent_operations;
    var tokData=token&&token.success?token.data:null;
    var cData=chatStat&&chatStat.success?chatStat.data:null;
    var aiEnabled=sett?.success?sett.data.ai_chat_enabled:null;

    main.innerHTML=
    '<div class="page-header"><h2>📊 系统总览</h2><p>实时掌握系统运行状态与客户端使用情况</p></div>'+

    '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(155px,1fr));gap:10px;margin-bottom:20px">'+
    statCard2('👥 总用户',tok(d.total_users),'今日活跃 '+tok(d.active_users_today))+
    statCard2('📁 工作流',tok(d.total_projects),'运行中 '+tok(d.active_workflows)+' | 完成 '+tok(d.completed_workflows))+
    statCard2('🪙 Token消耗',tok(d.total_tokens_used),'本周 '+tok(tokData?tokData.overview.week_tokens:0))+
    (cData?statCard2('💬 AI对话',tok(cData.total_conversations),'消息 '+tok(cData.total_messages)+' | 今日活跃 '+tok(cData.active_conversations_today)):'')+
    (aiEnabled===null?'<div class="stat-card">AI 聊天开关加载失败</div>':
    '<div class="stat-card" style="grid-column:span 1;border:2px solid '+(aiEnabled?'var(--success)':'var(--danger)')+'">'+
    '<div style="display:flex;align-items:center;justify-content:center;gap:8px;margin-bottom:8px">'+
    '<span class="status-dot '+(aiEnabled?'online':'offline')+'"></span>'+
    '<span style="font-weight:600">AI聊天</span></div>'+
    '<div class="value" style="font-size:1.2rem;color:'+(aiEnabled?'var(--success-strong)':'var(--muted)')+'">'+(aiEnabled?'运行中':'已关闭')+'</div>'+
    '<div style="margin-top:8px;display:flex;align-items:center;justify-content:center;gap:8px">'+
    '<label class="toggle-switch" style="width:52px;height:28px"><input type="checkbox" id="dash-ai-toggle" '+(aiEnabled?'checked':'')+' aria-label="启用客户端 AI 聊天" onchange="toggleAIDash(this.checked)"><span class="toggle-slider" style="height:28px"></span></label>'+
    '<span class="muted">客户端</span></div></div>')+
    '</div>'+

    '<div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:16px">'+
    '<div class="card"><h3 style="font-size:0.95rem;margin-bottom:12px">🪙 Token消耗趋势（近30天）</h3>'+(tokData&&tokData.daily_trend.length?renderTokenTrend(tokData.daily_trend):'<p style="color:var(--muted);font-size:0.85rem">暂无数据</p>')+'</div>'+
    '<div class="card"><h3 style="font-size:0.95rem;margin-bottom:12px">🏆 Token消耗 Top 10 用户</h3>'+(tokData&&tokData.top_users.length?renderTopUsers(tokData.top_users):'<p style="color:var(--muted);font-size:0.85rem">暂无数据</p>')+'</div>'+
    '</div>'+

    '<div class="card"><h3 style="font-size:0.95rem;margin-bottom:12px">📋 最近操作</h3>'+
    '<table class="table-view"><thead><tr><th>用户</th><th>操作</th><th>详情</th><th>时间</th></tr></thead><tbody>'+
    (logs||[]).map(function(l){return '<tr><td>'+esc(l.username||'-')+'</td><td><span class="badge badge-info">'+esc(l.action)+'</span></td><td>'+esc(l.detail||'-')+'</td><td style="font-size:0.78rem;color:var(--muted)">'+formatTime(l.created_at)+'</td></tr>'}).join('')+
    '</tbody></table></div>';
}

function statCard2(label,value,sub){return '<div class="stat-card"><div class="label">'+esc(label)+'</div><div class="value">'+esc(value)+'</div><div class="sub">'+esc(sub)+'</div></div>'}

function renderTokenTrend(trend){
    var max=0;trend.forEach(function(d){if(d.tokens>max)max=d.tokens});
    if(max===0)max=1;
    var h='<div class="token-bar">';
    trend.forEach(function(d){var pct=Math.max(2,(d.tokens/max)*100);h+='<div class="token-bar-item" style="height:'+pct+'%"><span class="tip">'+d.date.slice(5)+': '+tok(d.tokens)+'</span></div>'});
    h+='</div><div style="display:flex;justify-content:space-between;font-size:0.65rem;color:var(--muted);margin-top:4px"><span>'+trend[0].date.slice(5)+'</span><span>'+trend[trend.length-1].date.slice(5)+'</span></div>';
    return h
}

function renderTopUsers(users){
    var max=users[0].tokens_used||1;
    var h='';users.forEach(function(u,i){
        var pct=(u.tokens_used/max)*100;
        h+='<div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;font-size:0.82rem"><span style="width:20px;color:var(--muted)">'+(i+1)+'</span><span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'+esc(u.username)+'</span><span style="width:80px;text-align:right;font-weight:600;color:var(--accent)">'+tok(u.tokens_used)+'</span><div style="width:100px;height:6px;background:var(--border);border-radius:3px"><div style="width:'+pct+'%;height:100%;background:var(--accent);border-radius:3px"></div></div></div>'
    });
    return h
}

// ===========================
//  CLIENT CONTROL CENTER
// ===========================
async function renderClientControl(){
    var main=document.getElementById('main-content');
    main.innerHTML='<div class="empty-state"><p>加载中...</p></div>';
    var current=readGuard('overview');
    var res=await Promise.all([
        api(API_BASE+'/settings'),
        api(API_BASE+'/token-stats'),
        api(API_BASE+'/ai-chat-stats')
    ]);
    if(!current())return;
    var sett=res[0],token=res[1],chatStat=res[2];
    if(!sett||!sett.success){main.innerHTML=failBox(sett,'系统设置加载失败');return}
    var aiEnabled=sett.data.ai_chat_enabled;
    var tokData=token&&token.success?token.data:null;
    var cData=chatStat&&chatStat.success?chatStat.data:null;

    main.innerHTML=
    '<div class="page-header"><h2>🛡️ 客户端管控中心</h2><p>集中管理客户端AI能力开关、Token配额与使用情况</p></div>'+

    '<div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:16px">'+

    '<div class="card" style="border:2px solid '+(aiEnabled?'var(--accent)':'var(--danger)')+'">'+
    '<h3 style="font-size:1rem;margin-bottom:12px;display:flex;align-items:center;gap:8px"><span class="status-dot '+(aiEnabled?'online':'offline')+'"></span>AI聊天服务</h3>'+
    '<div style="display:flex;align-items:center;gap:16px;margin-bottom:14px">'+
    '<label class="toggle-switch" style="width:52px;height:28px"><input type="checkbox" id="cc-ai-toggle" '+(aiEnabled?'checked':'')+' aria-label="启用客户端 AI 聊天" onchange="toggleAIChatCc(this.checked)"><span class="toggle-slider" style="height:28px"></span></label>'+
    '<div><div style="font-weight:600;font-size:1.1rem;color:'+(aiEnabled?'var(--accent)':'var(--danger)')+'">'+(aiEnabled?'已启用':'已禁用')+'</div>'+
    '<div style="font-size:0.8rem;color:var(--muted)">客户端\'AI助手\'功能开关</div></div></div>'+
    (cData?'<div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;border-top:1px solid var(--border);padding-top:12px">'+
    '<div style="text-align:center"><div style="font-size:1.3rem;font-weight:700">'+tok(cData.total_conversations)+'</div><div style="font-size:0.72rem;color:var(--muted)">总对话数</div></div>'+
    '<div style="text-align:center"><div style="font-size:1.3rem;font-weight:700">'+tok(cData.total_messages)+'</div><div style="font-size:0.72rem;color:var(--muted)">总消息数</div></div>'+
    '<div style="text-align:center"><div style="font-size:1.3rem;font-weight:700">'+tok(cData.active_conversations_today)+'</div><div style="font-size:0.72rem;color:var(--muted)">今日活跃</div></div></div>':'')+
    '</div>'+

    '<div class="card">'+
    '<h3 style="font-size:1rem;margin-bottom:12px">🪙 Token消耗概览</h3>'+
    (tokData?'<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">'+
    '<div class="stat-card" style="padding:10px"><div class="value" style="font-size:1.2rem">'+tok(tokData.overview.total_tokens)+'</div><div class="label">累计消耗</div></div>'+
    '<div class="stat-card" style="padding:10px"><div class="value" style="font-size:1.2rem;color:var(--accent)">'+tok(tokData.overview.today_tokens)+'</div><div class="label">今日消耗</div></div>'+
    '<div class="stat-card" style="padding:10px"><div class="value" style="font-size:1.2rem">'+tok(tokData.overview.week_tokens)+'</div><div class="label">本周消耗</div></div>'+
    '<div class="stat-card" style="padding:10px"><div class="value" style="font-size:1.2rem">'+tok(tokData.overview.month_tokens)+'</div><div class="label">本月消耗</div></div>'+
    '</div>':'<p style="color:var(--muted)">暂无数据</p>')+
    '</div></div>'+

    '<div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:16px">'+
    '<div class="card"><h3 style="font-size:0.95rem;margin-bottom:12px">🪙 Token消耗趋势（近30天）</h3>'+(tokData&&tokData.daily_trend.length?renderTokenTrend(tokData.daily_trend):'<p style="color:var(--muted);font-size:0.85rem">暂无数据</p>')+'</div>'+
    '<div class="card"><h3 style="font-size:0.95rem;margin-bottom:12px">🤖 模型使用分布</h3>'+(tokData&&tokData.model_usage.length?'<table class="table-view"><thead><tr><th>模型</th><th>Token</th><th>调用次数</th></tr></thead><tbody>'+tokData.model_usage.map(function(m){return '<tr><td>'+esc(m.model)+'</td><td>'+tok(m.tokens)+'</td><td>'+m.calls+'</td></tr>'}).join('')+'</tbody></table>':'<p style="color:var(--muted);font-size:0.85rem">暂无数据</p>')+'</div>'+
    '</div>'+

    '<div class="card"><h3 style="font-size:0.95rem;margin-bottom:12px">🏆 Token消耗 Top 10 用户</h3>'+(tokData&&tokData.top_users.length?renderTopUsers(tokData.top_users):'<p style="color:var(--muted)">暂无数据</p>')+'</div>';
}

async function changeChatSetting(id,enabled){
    var field=document.getElementById(id);
    if(!field||field.disabled)return;
    field.disabled=true;
    var result=await api(API_BASE+'/settings/ai-chat-toggle','POST',{ai_chat_enabled:enabled});
    field.disabled=false;
    field.checked=result.success?enabled:!enabled;
    if(!result.success){showToast(result.detail||'操作失败','error');return}
    showToast(result.message||'聊天开关已更新');
    if(id==='ai-chat-toggle'){
        document.getElementById('ai-chat-state').textContent=enabled?'已启用':'已禁用';
    }else if(field.isConnected)await navigateTo(currentPage);
}
function toggleAIChatCc(enabled){return changeChatSetting('cc-ai-toggle',enabled)}
function toggleAIDash(enabled){return changeChatSetting('dash-ai-toggle',enabled)}

// 用户管理
var usersPage=1,usersSearch='',usersRole='',usersSort='';
async function loadUsers(){
    var main=document.getElementById('main-content');
    main.innerHTML=
        '<div class="page-header"><h2>👥 用户管理</h2><p>管理系统用户账号、权限与Token消耗</p></div>'+
        '<div style="display:flex;gap:8px;margin-bottom:14px;flex-wrap:wrap;align-items:center">'+
        '<input id="user-search" aria-label="搜索用户名" placeholder="搜索用户名..." style="padding:7px 11px;background:var(--card);border:1px solid var(--border);border-radius:7px;color:var(--text);width:160px;font-size:0.85rem">'+
        '<select id="user-role-filter" aria-label="筛选用户角色" style="padding:7px 11px;background:var(--card);border:1px solid var(--border);border-radius:7px;color:var(--text);font-size:0.85rem"><option value="">全部角色</option><option value="admin">管理员</option><option value="user">普通用户</option></select>'+
        '<select id="user-sort" aria-label="用户排序" style="padding:7px 11px;background:var(--card);border:1px solid var(--border);border-radius:7px;color:var(--text);font-size:0.85rem"><option value="">默认排序</option><option value="tokens_desc">Token最多</option><option value="tokens_asc">Token最少</option></select>'+
        '<button class="btn btn-primary" onclick="showCreateUserModal()">+ 创建用户</button><button class="btn" onclick="exportAdminCSV()">导出用户 CSV</button>'+
        '</div>'+
        '<div id="users-table-container" class="card"><div class="empty-state">加载中...</div></div>'+
        '<div id="users-pagination" class="pagination"></div>';
    document.getElementById('user-search').value=usersSearch;
    document.getElementById('user-search').addEventListener('input',debounce(function(){usersSearch=this.value;usersPage=1;refreshUsers()},300));
    document.getElementById('user-role-filter').value=usersRole;
    document.getElementById('user-role-filter').addEventListener('change',function(){usersRole=this.value;usersPage=1;refreshUsers()});
    document.getElementById('user-sort').value=usersSort;
    document.getElementById('user-sort').addEventListener('change',function(){usersSort=this.value;usersPage=1;refreshUsers()});
    await refreshUsers();
}

async function refreshUsers(){
    var current=readGuard('users');
    var params=new URLSearchParams({page:usersPage,page_size:20});
    if(usersSearch)params.set('search',usersSearch);
    if(usersRole)params.set('role',usersRole);
    if(usersSort)params.set('sort',usersSort);
    var resp=await api(API_BASE+'/users?'+params);
    var c=document.getElementById('users-table-container');
    var pagDiv=document.getElementById('users-pagination');
    if(!current()||!c)return;
    if(!resp||!resp.success){c.innerHTML=failBox(resp,'加载失败');return}
    var users=resp.data.users,total=resp.data.total,page=resp.data.page,ps=resp.data.page_size;
    // 排序由后端做（sort 参数）。前端排只能排当前页，翻页后答案就变了。
    var tp=Math.ceil(total/ps);
    if(!users.length){
        if(usersPage>1){usersPage=Math.max(tp,1);return refreshUsers()}
        c.innerHTML='<div class="empty-state">没有符合筛选条件的用户。</div>';pagDiv.innerHTML='';return;
    }
    c.innerHTML='<table class="table-view"><thead><tr><th>ID</th><th>用户名</th><th>角色</th><th>状态</th><th>🪙 Token</th><th>最近登录</th><th>注册时间</th><th>操作</th></tr></thead><tbody>'+
    users.map(function(u){return '<tr><td>'+u.id+'</td><td><strong>'+esc(u.username)+'</strong></td><td><span class="badge '+(u.role==='admin'?'badge-warning':'badge-info')+'">'+esc(u.role)+'</span></td><td><span class="badge '+(u.is_active?'badge-success':'badge-danger')+'">'+(u.is_active?'启用':'禁用')+'</span></td><td style="font-weight:600;color:'+((u.tokens_used||0)>10000?'var(--warning)':'var(--accent)')+'">'+tok(u.tokens_used)+'</td><td style="font-size:0.78rem;color:var(--muted)">'+formatTime(u.last_login)+'</td><td style="font-size:0.78rem;color:var(--muted)">'+formatTime(u.created_at)+'</td><td><button class="btn btn-sm" data-act="user-detail" data-uid="'+u.id+'">详情</button><button class="btn btn-sm '+(u.is_active?'btn-danger':'')+'" '+(u.id===adminIdentity?.id?'disabled title="不能停用当前账号"':'')+' data-act="user-toggle" data-uid="'+u.id+'" data-enable="'+(!u.is_active)+'">'+(u.is_active?'禁用':'启用')+'</button>'+(u.role!=='admin'?'<button class="btn btn-sm btn-danger" data-act="user-deactivate" data-uid="'+u.id+'" style="background:#c53030;color:#fff;border:none">注销</button>':'')+'</td></tr>'}).join('')+
    '</tbody></table>';
    renderPagination(pagDiv,page,tp,function(p){usersPage=p;refreshUsers()});
}

// ── 统一事件委托 ──────────────────────────────────────
// 原来这块挂了三四个 document 监听器，各认一套 data-*；而「把字符串拼进 onclick」
// 是这里唯一真正的正确性风险 —— 引号和反斜杠都得手工转义，漏一个就整行按钮失效。
// 现在统一成 data-act + 一张调度表：参数走 dataset，不再经过 HTML 属性里的 JS 字符串。
var ACTIONS={
    'user-detail':function(el){viewUserDetail(Number(el.dataset.uid))},
    'user-toggle':function(el){toggleUser(Number(el.dataset.uid), el.dataset.enable==='true')},
    'user-deactivate':function(el){
        var row=el.closest('tr');
        var nameEl=row?row.querySelector('td:nth-child(2) strong'):null;
        deactivateUser(Number(el.dataset.uid), nameEl?nameEl.textContent:('用户#'+el.dataset.uid));
    },
    'user-chpwd-submit':function(el){return changeUserPassword(Number(el.dataset.uid))},
    'user-change-pwd':function(el){
        closeModal();
        showChangePasswordModal(Number(el.dataset.uid), el.dataset.name||'');
    },
    'wf-detail':function(el){showWorkflowDetail(el.dataset.sid)},
    'wf-step':function(el){showWorkflowContent(Number(el.dataset.step))},
    'wf-fail':function(el){failWorkflow(el.dataset.sid)}
};

document.addEventListener('click', function(e){
    var el=e.target.closest('[data-act]');
    if(!el)return;
    var fn=ACTIONS[el.dataset.act];
    if(fn)fn(el);
});

async function viewUserDetail(userId){
    var current=readGuard('dialog');
    var resp=await api(API_BASE+'/users/'+userId);
    if(!current())return;
    if(!resp?.success){showToast(resp?.detail||'用户详情读取失败。','error');return}
    var u=resp.data;
    showModal('<h3 style="margin-bottom:14px">用户详情: '+esc(u.username)+'</h3>'+
        '<p><strong>ID:</strong> '+u.id+'</p>'+
        '<p><strong>角色:</strong> <span class="badge '+(u.role==='admin'?'badge-warning':'badge-info')+'">'+esc(u.role)+'</span></p>'+
        '<p><strong>状态:</strong> <span class="badge '+(u.is_active?'badge-success':'badge-danger')+'">'+(u.is_active?'启用':'禁用')+'</span></p>'+
        '<p><strong>手机:</strong> '+esc(u.phone||'-')+'</p>'+
        '<p><strong>🔑 口令状态:</strong> '+(u.must_change_password?'<span class="badge badge-warning">仍为初始口令，待本人修改</span>':'<span class="badge badge-success">已由本人设置</span>')+'</p>'+
        '<p><strong>🪙 Token消耗:</strong> <span style="color:var(--accent);font-weight:700">'+tok(u.tokens_used)+'</span></p>'+
        '<p><strong>项目数:</strong> '+(u.project_count||0)+'</p>'+
        '<p><strong>最近登录:</strong> '+formatTime(u.last_login)+'</p>'+
        '<p><strong>注册时间:</strong> '+formatTime(u.created_at)+'</p>'+
        '<h4 style="margin-top:12px;margin-bottom:6px">最近操作</h4>'+
        '<ul style="list-style:none;padding:0">'+(u.recent_operations||[]).map(function(o){return '<li style="font-size:0.82rem;color:var(--muted)">'+esc(o.action)+' - '+esc(o.detail||'')+' ('+formatTime(o.time)+')</li>'}).join('')+'</ul>'+
        '<div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border);display:flex;gap:8px">'+
        (u.id===adminIdentity?.id?'<a class="btn btn-primary" href="#settings">前往系统设置修改本人密码</a>':
        '<button class="btn btn-primary" data-act="user-change-pwd" data-uid="'+u.id+'" data-name="'+esc(u.username)+'">重置密码</button>')+
        '<button class="btn" onclick="closeModal()">关闭</button></div>');
}

async function toggleUser(userId,enable){
    if(userId===adminIdentity?.id||(!enable&&!confirm('停用后该用户的现有登录将失效，确定继续？')))return;
    await withBusyControls(document.getElementById('users-table-container'),async function(){
        var resp=await api(API_BASE+'/users/'+userId,'PUT',{is_active:enable});
        if(resp.success){showToast(resp.message||'操作成功');await refreshUsers()}
        else showToast(resp.detail||'操作失败','error');
    });
}

async function deactivateUser(userId,userName){
    if(!confirm('确认注销用户 "'+userName+'" 吗？\n\n此操作将彻底删除该用户及其所有关联数据（报告、问卷、项目、Token记录等），不可恢复！'))return;
    try{
        var resp=await api(API_BASE+'/users/'+userId+'/deactivate','POST');
        if(resp&&resp.success){
            var failed=resp.data?.errors?.length>0;
            showToast(resp.message||(failed?'账号已注销，部分文件需检查':'用户已注销'),failed?'error':'success');
            await refreshUsers();
        }
        else{showToast((resp&&resp.detail)||'注销失败（未知错误）','error')}
    }catch(e){
        showToast('注销请求失败: '+(e.message||'网络错误'),'error');
    }
}

function showCreateUserModal(){
    showModal('<h3 style="margin-bottom:12px">创建新用户</h3>'+
        '<form id="create-user-form" method="post" autocomplete="off" novalidate>'+
        '<p class="field-help">创建后，用户首次登录时需要自行修改初始密码。</p><label>用户名</label><input id="new-username" autocomplete="off" placeholder="请输入用户名">'+
        '<label>密码</label><input id="new-password" autocomplete="new-password" type="password" placeholder="至少 8 位，大小写字母、数字及符号中至少三类">'+
        '<label>手机号（选填）</label><input id="new-phone" placeholder="请输入手机号">'+
        '<label>角色</label><select id="new-role"><option value="user">普通用户</option><option value="admin">管理员</option></select>'+
        '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px"><button class="btn" type="button" onclick="closeModal()">取消</button>'+
        '<button class="btn btn-primary" id="create-user-submit" type="submit">创建</button></div></form>');
    bindCredentialForm('create-user-form',createUser);
}

async function createUser(){
    var username=document.getElementById('new-username').value.trim(),password=document.getElementById('new-password').value;
    var phone=document.getElementById('new-phone').value.trim()||null,role=document.getElementById('new-role').value;
    if(!username||!password){showToast('请填写用户名和密码','error');return}
    var createBtn=document.getElementById('create-user-submit');
    if(createBtn?.disabled)return;
    if(createBtn){createBtn.disabled=true;createBtn.dataset.origText=createBtn.textContent;createBtn.textContent='创建中...'}
    var resp=await api(API_BASE+'/users','POST',{username:username,password:password,phone:phone,role:role});
    if(createBtn){createBtn.disabled=false;if(createBtn.dataset.origText)createBtn.textContent=createBtn.dataset.origText}
    if(resp&&resp.success){showToast('创建成功');closeModal();refreshUsers()}else{showToast(resp&&resp.detail||'创建失败','error')}
}

async function showChangePasswordModal(userId,userName){
    showModal('<h3 style="margin-bottom:12px">修改密码: '+esc(userName)+'</h3>'+
        '<form id="reset-user-form" method="post" data-uid="'+Number(userId)+'" autocomplete="off" novalidate>'+passwordAccount(userName)+
        '<label>新密码</label><input id="change-pwd" autocomplete="new-password" type="password" placeholder="请输入新密码" style="width:100%">'+
        '<label>确认新密码</label><input id="change-pwd2" autocomplete="new-password" type="password" placeholder="请再次输入新密码" style="width:100%">'+
        '<p id="pwd-error" style="font-size:0.8rem;color:#ef4444;margin-top:6px;display:none"></p>'+
        '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px">'+
        '<button class="btn" type="button" onclick="closeModal()">取消</button>'+
        '<button class="btn btn-primary" type="submit">确认修改</button></div></form>');
    bindCredentialForm('reset-user-form',ACTIONS['user-chpwd-submit']);
}

async function changeUserPassword(userId){
    var pwd=document.getElementById('change-pwd').value;
    var pwd2=document.getElementById('change-pwd2').value;
    var errEl=document.getElementById('pwd-error');
    if(!pwd||Array.from(pwd).length<8){errEl.textContent='密码至少8位';errEl.style.display='block';return}
    if(pwd!==pwd2){errEl.textContent='两次密码不一致';errEl.style.display='block';return}
    if(userId===adminIdentity?.id){showToast('请在系统设置中修改本人密码。','error');return}
    await withBusyControls(document.getElementById('current-modal'),async function(){
        var resp=await api(API_BASE+'/users/'+userId,'PUT',{password:pwd});
        if(resp.success){showToast('密码已重置，用户需重新登录。');closeModal();await refreshUsers()}
        else{errEl.textContent=resp.detail||'密码修改失败';errEl.style.display='block'}
    });
}

// ===========================
//  模型配置
// ===========================
var adminModels=[];
async function loadModels(){
    var main=document.getElementById('main-content');
    main.innerHTML='<div class="page-header"><h2>模型管理</h2><p>配置服务地址、凭据和实际调用标识。连接测试只在确认后发起。</p></div>'+
        '<div id="model-controls"><div class="action-row" style="margin-bottom:14px">'+
        '<button class="btn btn-primary" onclick="showModelModal()">+ 添加模型</button>'+
        '<button class="btn" onclick="refreshModels()">刷新状态</button></div>'+
        '<div id="model-result" role="status" class="notice"></div>'+
        '<div id="models-container" class="card"><div class="empty-state">加载中…</div></div></div>';
    await refreshModels();
}
async function refreshModels(){
    var current=readGuard('models');
    var resp=await api(API_BASE+'/models','GET',null,{dedupe:false});
    if(!current())return;
    var c=document.getElementById('models-container');
    if(!c)return;
    adminModels=[];
    if(!resp.success){c.innerHTML=failBox(resp,'模型加载失败');return}
    adminModels=resp.data.map(function(m){
        // 列表只需状态，掩码也不能回填到编辑表单。
        var copy=Object.assign({},m);delete copy.api_key;return copy;
    });
    if(!adminModels.length){c.innerHTML='<div class="empty-state">暂未配置模型。</div>';return}
    c.innerHTML='<table class="table-view"><thead><tr><th>模型</th><th>平台</th><th>配置</th><th>启用</th><th>操作</th></tr></thead><tbody>'+
        adminModels.map(function(m){
            var available=m.is_enabled&&m.configured;
            var configured=m.configured||m.has_api_key;
            return '<tr><td><strong>'+esc(m.model_name)+'</strong> '+
                (m.is_default?'<span class="badge badge-success">默认</span>':'')+
                '<div class="muted">'+esc(m.model_id||m.model_name)+'</div></td><td>'+esc(m.platform)+'</td><td>'+
                '<span class="badge '+(available?'badge-success':'badge-warning')+'">'+
                (!m.is_enabled?'已停用':available?'已配置':'缺少配置')+'</span><br><span class="muted">'+
                (m.has_api_key?'已存专用密钥':configured?'使用平台配置':'未存专用密钥')+'</span></td>'+
                '<td><label class="toggle-switch"><input type="checkbox" aria-label="启用 '+esc(m.model_name)+'" '+
                (m.is_enabled?'checked':'')+' onchange="toggleModel('+m.id+',this.checked)"><span class="toggle-slider"></span></label></td>'+
                '<td><button class="btn btn-sm" onclick="showModelModal('+m.id+')">编辑</button>'+
                '<button class="btn btn-sm" onclick="testModel('+m.id+')" '+(available?'':'disabled')+'>测试连接</button>'+
                '<button class="btn btn-sm" onclick="setDefaultModel('+m.id+')" '+(available&&!m.is_default?'':'disabled')+'>设为默认</button>'+
                '<button class="btn btn-sm btn-danger" onclick="deleteModel('+m.id+')">删除</button></td></tr>';
        }).join('')+'</tbody></table>';
}
function modelById(id){return adminModels.find(function(m){return m.id===id})}
function showModelModal(id){
    var item=id?modelById(id):{};
    if(!item){showToast('配置已变化，请刷新列表。','error');return}
    var platforms=['openai','deepseek','qwen','dashscope','anthropic'];
    showModal('<h3>'+(id?'编辑模型':'添加模型')+'</h3>'+
        '<form id="model-config-form" method="post" autocomplete="off" novalidate>'+
        '<label>平台</label><input id="m-platform" autocomplete="off" list="platforms" maxlength="50" placeholder="选择平台或输入兼容服务名" value="'+esc(item.platform)+'">'+
        '<datalist id="platforms">'+platforms.map(function(k){return '<option value="'+k+'"></option>'}).join('')+'</datalist>'+
        '<div class="form-row"><div><label>模型名称</label><input id="m-name" autocomplete="off" maxlength="100" placeholder="工作台显示的名称" value="'+esc(item.model_name)+'"></div>'+
        '<div><label>模型 ID</label><input id="m-id" autocomplete="off" maxlength="100" placeholder="默认与模型名称一致" value="'+esc(item.model_id)+'"></div></div>'+
        '<label>服务地址（API Base URL）</label><input id="m-url" autocomplete="off" type="url" maxlength="500" placeholder="平台默认地址可留空" value="'+esc(item.api_base_url)+'">'+
        '<label>API 密钥</label><input id="m-key" type="password" autocomplete="new-password" spellcheck="false" maxlength="500" placeholder="'+
        (id?'留空保留已保存的密钥':'输入该服务的专用密钥')+'">'+
        '<p class="field-help">自定义 OpenAI 兼容服务需要明确地址和专用密钥。更换服务地址时请重新填写密钥。</p>'+
        '<div class="form-row"><div><label>支持图像</label><select id="m-vision"><option value="0">否</option><option value="1">是</option></select></div>'+
        '<div><label>支持文件</label><select id="m-file"><option value="0">否</option><option value="1">是</option></select></div></div>'+
        '<label>启用</label><select id="m-enabled"><option value="1">是</option><option value="0">否</option></select>'+
        '<div class="notice" id="model-form-result" role="alert"></div>'+
        '<div class="action-row"><button class="btn" type="button" onclick="closeModal()">取消</button>'+
        '<button class="btn btn-primary" type="submit">保存</button></div></form>');
    bindCredentialForm('model-config-form',function(){return saveModel(id||0)});
    document.getElementById('m-vision').value=item.supports_vision?'1':'0';
    document.getElementById('m-file').value=item.supports_file?'1':'0';
    document.getElementById('m-enabled').value=item.is_enabled===false?'0':'1';
}
async function saveModel(id){
    function value(name){return document.getElementById('m-'+name).value.trim()}
    var data={
        platform:value('platform'),model_name:value('name'),model_id:value('id'),api_key:value('key'),
        api_base_url:value('url'),supports_vision:value('vision')==='1',supports_file:value('file')==='1',
        is_enabled:value('enabled')==='1'
    };
    if(!data.platform||!data.model_name){notice('model-form-result','请填写平台和模型名称。','error');return}
    if(!['openai','deepseek','qwen','dashscope','anthropic'].includes(data.platform.toLowerCase())&&
        (!data.api_base_url||(!data.api_key&&!modelById(id)?.has_api_key))){
        notice('model-form-result','自定义服务需要地址和专用密钥。','error');return;
    }
    await withBusyControls(document.getElementById('current-modal'),async function(){
        var resp=id?await api(API_BASE+'/models/'+id,'PUT',data):await api(API_BASE+'/models','POST',data);
        if(!resp.success){notice('model-form-result',resp.detail||'保存失败','error');return}
        document.getElementById('m-key').value='';
        closeModal();
        notice('model-result',resp.message||'模型已保存。','success');
        await refreshModels();
    });
}
async function modelAction(id,path,method,body,success){
    await withBusyControls(document.getElementById('model-controls'),async function(){
        notice('model-result','正在提交…');
        var r=await api(API_BASE+'/models/'+id+path,method,body);
        notice('model-result',r.success?(r.message||success):r.detail,r.success?'success':'error');
        await refreshModels();
    });
}
async function testModel(id){
    var item=modelById(id);
    if(!item?.is_enabled||!item.configured)return;
    if(!confirm('测试模型“'+item.model_name+'”的连接？\n将向已配置的服务发送一条最小请求，会产生少量用量。'))return;
    await withBusyControls(document.getElementById('model-controls'),async function(){
        notice('model-result','正在测试 '+item.model_name+' 的连接…');
        var r=await api(API_BASE+'/models/'+id+'/test','POST',null,{long:true});
        if(!r.success||r.data?.success===false){notice('model-result',r.detail||r.data?.message||'连接失败','error');return}
        notice('model-result',(r.data.model_name||item.model_name)+'（'+(r.data.model_id||item.model_id||item.model_name)+
            '）连接正常，用时 '+r.data.elapsed_ms+' ms。','success');
    });
}
async function setDefaultModel(id){
    var item=modelById(id);
    if(!item?.is_enabled||!item.configured||item.is_default)return;
    if(!confirm('确定将“'+item.model_name+'”设为系统默认模型？'))return;
    await modelAction(id,'/default','POST',null,'已更新默认模型。');
}
async function toggleModel(id,enabled){
    if(!enabled&&modelById(id)?.is_default&&!confirm('这会停用当前默认模型，确认继续？')){
        await refreshModels();return;
    }
    await modelAction(id,'/toggle','PATCH',{is_enabled:enabled},enabled?'已启用模型。':'已停用模型。');
}
async function deleteModel(id){
    var item=modelById(id);
    if(!item||!confirm('确定删除'+(item.is_default?'当前默认模型':'模型')+'“'+item.model_name+'”及其专用凭据？'))return;
    await modelAction(id,'','DELETE',null,'模型已删除。');
}

// ===========================
//  KNOWLEDGE / TEMPLATES / INDICATORS
//  (Prompt管理已升级为细粒度版本，见文件末尾)
// ===========================

// Knowledge base
var kbPage=1,kbStep='',kbCat='',kbParent='';
async function loadKnowledge(){
    var main=document.getElementById('main-content');
    main.innerHTML='<div class="page-header"><h2>📚 知识库</h2><p>管理RAG检索增强的专业知识条目</p></div>'+
        '<div style="display:flex;gap:8px;margin-bottom:14px;flex-wrap:wrap"><select id="kb-step-filter" aria-label="知识库步骤" style="padding:7px 11px;background:var(--card);border:1px solid var(--border);border-radius:7px;color:var(--text);font-size:0.85rem"><option value="">全部步骤</option>'+[1,2,3,4,5,6,7,8,9,10,11,12,13,14].map(function(i){return '<option value="'+i+'">Step '+i+'</option>'}).join('')+'</select>'+
        '<input id="kb-cat-filter" aria-label="知识分类" placeholder="分类筛选..." style="padding:7px 11px;background:var(--card);border:1px solid var(--border);border-radius:7px;color:var(--text);width:130px;font-size:0.85rem">'+
        '<input id="kb-parent-filter" aria-label="上级指标名称" placeholder="上级指标全名" maxlength="200" style="padding:7px 11px;background:var(--card);border:1px solid var(--border);border-radius:7px;color:var(--text);width:160px;font-size:0.85rem">'+
        '<button class="btn btn-primary" onclick="showKnowledgeModal()">+ 添加条目</button>'+
        '<button class="btn" onclick="showKnowledgeBulkModal()">📥 批量导入</button></div>'+
        '<div id="kb-container" class="card"><div class="empty-state">加载中...</div></div><div id="kb-pagination" class="pagination"></div>';
    document.getElementById('kb-step-filter').value=kbStep;
    document.getElementById('kb-step-filter').addEventListener('change',function(){kbStep=this.value;kbPage=1;refreshKnowledge()});
    document.getElementById('kb-cat-filter').value=kbCat;
    document.getElementById('kb-cat-filter').addEventListener('input',debounce(function(){kbCat=this.value.trim();kbPage=1;refreshKnowledge()},300));
    var parentFilter=document.getElementById('kb-parent-filter');
    parentFilter.value=kbParent;
    parentFilter.addEventListener('input',debounce(function(){kbParent=this.value.trim();kbPage=1;refreshKnowledge()},300));
    await refreshKnowledge();
}
async function refreshKnowledge(){
    var current=readGuard('knowledge');
    var params=new URLSearchParams({page:kbPage,page_size:15});if(kbStep)params.set('step_number',kbStep);if(kbCat)params.set('category',kbCat);
    if(kbParent)params.set('parent_indicator',kbParent);
    var resp=await api(API_BASE+'/knowledge?'+params),c=document.getElementById('kb-container'),pagDiv=document.getElementById('kb-pagination');
    if(!current()||!c)return;
    if(!resp||!resp.success){c.innerHTML=failBox(resp,'加载失败');return}
    var items=resp.data.items,total=resp.data.total,page=resp.data.page,ps=resp.data.page_size,tp=Math.ceil(total/ps);
    if(!items.length){
        if(kbPage>1){kbPage=Math.max(tp,1);return refreshKnowledge()}
        c.innerHTML='<div class="empty-state">没有符合筛选条件的知识条目。</div>';pagDiv.innerHTML='';return;
    }
    c.innerHTML='<table class="table-view"><thead><tr><th>ID</th><th>名称与上级指标</th><th>分类</th><th>步骤</th><th>内容</th><th>状态</th><th>操作</th></tr></thead><tbody>'+items.map(function(k){
        var parent=k.parent_indicator?'<div class="muted">'+esc(k.parent_indicator)+'</div>':'';
        return '<tr><td>'+k.id+'</td><td><strong>'+esc(k.name)+'</strong>'+parent+'</td>'+
            '<td><span class="badge badge-info">'+esc(k.category||'-')+'</span></td><td>'+esc(k.step_number||'-')+'</td>'+
            '<td><div class="kb-preview">'+esc(k.content)+'</div></td>'+
            '<td><span class="badge '+(k.is_active?'badge-success':'badge-danger')+'">'+(k.is_active?'启用':'禁用')+'</span></td>'+
            '<td><button class="btn btn-sm" onclick="showKnowledgeModal('+k.id+')">编辑</button>'+
            '<button class="btn btn-sm btn-danger" onclick="deleteKnowledge('+k.id+')">删除</button></td></tr>';
    }).join('')+'</tbody></table>';
    renderPagination(pagDiv,page,tp,function(p){kbPage=p;refreshKnowledge()});
}
async function showKnowledgeModal(id){
    var isEdit=!!id,k=null;
    if(isEdit){
        var current=readGuard('dialog');
        var response=await api(API_BASE+'/knowledge/'+id);
        if(!current())return;
        if(!response.success){showToast(response.detail||'知识条目读取失败。','error');return}
        k=response.data;
    }
    showModal('<h3 style="margin-bottom:12px">'+(isEdit?'编辑':'添加')+'知识库条目</h3>'+
        '<label>名称</label><input id="kb-name" placeholder="条目名称"><label>分类</label><input id="kb-category" placeholder="如: 绩效管理">'+
        '<div class="form-row"><div><label>关联步骤</label><input id="kb-step" type="number" min="1" max="14"></div><div><label>指标层级</label><input id="kb-level" type="number" min="1" max="3"></div></div>'+
        '<label for="kb-parent">上级指标（选填，用于管理筛选）</label><input id="kb-parent" maxlength="200" placeholder="填写完整名称，留空取消关联">'+
        '<label>内容</label><textarea id="kb-content" placeholder="知识库内容..." style="min-height:150px"></textarea>'+
        '<label>状态</label><select id="kb-active"><option value="1">启用</option><option value="0">禁用</option></select>'+
        '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px"><button class="btn" onclick="closeModal()">取消</button><button class="btn btn-primary" onclick="saveKnowledge('+(id||0)+')">保存</button></div>');
    if(k){
        document.getElementById('kb-name').value=k.name||'';
        document.getElementById('kb-category').value=k.category||'';
        document.getElementById('kb-step').value=String(k.step_number??'');
        document.getElementById('kb-level').value=String(k.indicator_level??'');
        document.getElementById('kb-parent').value=k.parent_indicator||'';
        document.getElementById('kb-content').value=k.content||'';
        document.getElementById('kb-active').value=k.is_active?'1':'0';
    }
}
async function saveKnowledge(id){
    function read(key){return document.getElementById('kb-'+key).value.trim()}
    var data={name:read('name'),category:read('category')||null,content:read('content'),is_active:read('active')==='1',
        parent_indicator:read('parent')||null,
        step_number:read('step')?Number(read('step')):null,indicator_level:read('level')?Number(read('level')):null};
    if(!data.name||!data.content){showToast('请填写名称和内容','error');return}
    if((data.step_number!==null&&(!Number.isInteger(data.step_number)||data.step_number<1||data.step_number>14))||
       (data.indicator_level!==null&&![1,2,3].includes(data.indicator_level))){
        showToast('请填写 1 到 14 的步骤编号和 1 到 3 的指标层级，或留空。','error');return;
    }
    await withBusyControls(document.getElementById('current-modal'),async function(){
        var response=id?await api(API_BASE+'/knowledge/'+id,'PUT',data):await api(API_BASE+'/knowledge','POST',data);
        if(!response.success){showToast(response.detail||'保存失败','error');return}
        closeModal();showToast('知识条目已保存。');await refreshKnowledge();
    });
}
async function deleteKnowledge(id){if(!confirm('确定删除？'))return;var r=await api(API_BASE+'/knowledge/'+id,'DELETE');if(r&&r.success){showToast('已删除');refreshKnowledge()}else{showToast(r&&r.detail||'删除失败','error')}}

// Templates
var templateDirty=false;
var templateSections=[];
var defaultTemplateSections=[{id:'cover',name:'封面',order:1,enabled:true},{id:'toc',name:'目录',order:2,enabled:true},{id:'step12',name:'基本情况',order:3,enabled:true},{id:'step1',name:'资料清单',order:4,enabled:true},{id:'step2',name:'核心数据提取',order:5,enabled:true},{id:'step6',name:'指标体系表',order:6,enabled:true},{id:'step7',name:'得分分析',order:7,enabled:true},{id:'step8',name:'经验做法',order:8,enabled:true},{id:'step9',name:'问题分析',order:9,enabled:true},{id:'step10',name:'改进建议',order:10,enabled:true},{id:'step11',name:'综合评价',order:11,enabled:true},{id:'step13',name:'工作简介',order:12,enabled:true},{id:'step14',name:'附录',order:13,enabled:true}];
// 浏览器偏好以当前管理员为单位。旧版未分账号的偏好只迁入一次，保留原键便于回退。
function preferenceKey(key){return adminIdentity?.id?key+'.'+adminIdentity.id:key}
function readPreference(key,fallback){
    try{
        var scoped=preferenceKey(key);
        var stored=localStorage.getItem(scoped);
        if(stored===null&&scoped!==key&&localStorage.getItem(key+'.owner')===null){
            var legacy=localStorage.getItem(key);
            if(legacy!==null){
                localStorage.setItem(scoped,legacy);
                localStorage.setItem(key+'.owner',String(adminIdentity.id));
                stored=legacy;
            }
        }
        if(stored===null)return fallback;
        var result=JSON.parse(stored);
        if(!Array.isArray(result))throw new Error();
        return result;
    }catch(e){
        showToast('无法读取本机偏好，已恢复默认显示。','error');
        return fallback;
    }
}
function writePreference(key,items){
    try{
        localStorage.setItem(preferenceKey(key),JSON.stringify(items));
        showToast('本机偏好已保存');
        return true;
    }catch(e){
        showToast('本机保存失败，请检查浏览器存储权限和可用空间。','error');
        return false;
    }
}

// 仅列出 report_sections.CHAPTERS 识别的章节。保留旧存储 ID 及服务器端旧别名。
var reportChapterKeys={
    step13:['step13_work_intro','work_introduction','绩效评价工作开展情况'],
    step12:['step12_basic_info','basic_info','项目基本情况'],
    step6:['step6_indicator_system','evaluation_table','评价指标体系'],
    step7:['step7_indicator_analysis','indicator_analysis','指标得分及分析'],
    step11:['step11_comprehensive','comprehensive_evaluation','综合评价分析及结论'],
    step8:['step8_experience','experience_summary','主要经验做法'],
    step9:['step9_problems','problems_analysis','存在问题及原因分析'],
    step10:['step10_suggestions','suggestions','改进建议']
};
function chapterAliases(key){
    return Object.values(reportChapterKeys).find(function(keys){return keys.includes(key)});
}
function loadTemplates(){
    var saved=readPreference('admin_template_order',[]);
    var defaults=new Map(defaultTemplateSections.map(function(item){return [item.id,item]}));
    templateSections=[];
    saved.filter(function(row){return row&&Number.isFinite(row.order)}).sort(function(a,b){return a.order-b.order})
        .forEach(function(item){
            if(!defaults.has(item.id))return;
            templateSections.push(Object.assign({},defaults.get(item.id),{enabled:item.enabled!==false}));
            defaults.delete(item.id);
        });
    defaults.forEach(function(item){templateSections.push(Object.assign({},item))});
    templateDirty=false;
    var main=document.getElementById('main-content');
    main.innerHTML='<div class="page-header"><h2>报告模板管理</h2><p>调整本机模板偏好，也可将支持的章节顺序和可见性应用到新会话。</p></div>'+
        '<div class="card" id="template-card"><p class="field-help">使用上移和下移调整顺序。标记为“仅本机”的项目不会写入服务器。</p>'+
        '<div id="template-sections"></div><div class="action-row" style="margin-top:14px">'+
        '<button class="btn" onclick="saveTemplateOrder()">保存本机偏好</button>'+
        '<button class="btn btn-primary" onclick="applyTemplateOrder()">应用到新会话</button></div>'+
        '<div class="notice" id="template-result" role="status"></div></div>';
    renderTemplateSections();
}
function renderTemplateSections(){
    document.getElementById('template-sections').innerHTML=templateSections.map(function(s,i){
        s.order=i+1;
        return '<div class="order-row"><span class="muted">'+s.order+'</span><span class="row-title">'+esc(s.name)+
            (reportChapterKeys[s.id]?'':' <span class="badge badge-info">仅本机</span>')+'</span>'+
            '<label class="toggle-switch"><input type="checkbox" aria-label="显示'+esc(s.name)+'" '+(s.enabled?'checked':'')+
            ' onchange="setTemplateVisibility('+i+',this.checked)"><span class="toggle-slider"></span></label>'+
            moveButtons('moveTemplateSection',i,i,templateSections.length,s.name)+'</div>';
    }).join('');
}
function moveButtons(handler,id,index,len,name){
    return [-1,1].map(function(dir){
        var up=dir<0;
        return '<button class="btn btn-sm" id="'+handler+'-'+id+'-'+(up?'up':'down')+'" aria-label="'+
            (up?'上移':'下移')+esc(name)+'" onclick="'+handler+'('+id+','+dir+')" '+
            ((up?index===0:index===len-1)?'disabled':'')+'>'+(up?'▲':'▼')+'</button>';
    }).join('');
}
function setTemplateVisibility(idx,enabled){
    templateSections[idx].enabled=enabled;
    templateDirty=true;
    notice('template-result','本机偏好尚未保存。');
}
function moveTemplateSection(idx,dir){
    var ni=idx+dir;
    if(ni<0||ni>=templateSections.length)return;
    templateSections.splice(ni,0,templateSections.splice(idx,1)[0]);
    templateDirty=true;
    renderTemplateSections();
    var up=ni===templateSections.length-1||(dir<0&&ni>0);
    document.getElementById('moveTemplateSection-'+ni+'-'+(up?'up':'down'))?.focus();
    notice('template-result','本机偏好尚未保存。');
}
function saveTemplateOrder(){
    if(writePreference('admin_template_order',templateSections)){
        templateDirty=false;
        notice('template-result','已保存到本机。需要更新新会话的默认顺序时，请选择“应用到新会话”。','success');
    }
}
async function applyTemplateOrder(){
    var available=templateSections.filter(function(row){return !!reportChapterKeys[row.id]});
    if(!available.some(function(row){return row.enabled})){showToast('请至少启用一个受支持的报告章节。','error');return}
    var current=readGuard('template-apply');
    await withBusyControls(document.getElementById('template-card'),async function(){
        var r=await api(API_BASE+'/module-sequences?step_number=14','GET',null,{dedupe:false});
        if(!current())return;
        if(!r.success){notice('template-result',r.detail,'error');return}
        var modules=available.map(function(item,i){
            var aliases=reportChapterKeys[item.id];
            var previous=r.data.find(function(row){return aliases.includes(row.module_key)});
            return {
                step_number:14,module_key:previous?.module_key||aliases[0],module_name:previous?.module_name||aliases[2],
                sort_order:i+1,is_visible:item.enabled,client_editable:previous?.client_editable!==false
            };
        });
        var summary=modules.map(function(m){return m.sort_order+'. '+m.module_name+(m.is_visible?'':'（隐藏）')}).join('\n');
        if(!confirm('将下列章节顺序和显示开关应用到所有新会话，保留现有模块名称及可编辑权限。已有会话不变。\n\n'+summary+'\n\n确认应用？'))return;
        var saved=await api(API_BASE+'/module-sequences/batch','PUT',{modules:modules});
        if(!current())return;
        if(!saved.success){notice('template-result',saved.detail,'error');return}
        templateDirty=!writePreference('admin_template_order',templateSections);
        notice('template-result','已更新新会话的 '+modules.length+' 个报告章节。'+(templateDirty?'本机偏好保存失败。':''),
            templateDirty?'warning':'success');
    });
}
// CSV 单元格：Excel 会把 = + - @ 开头的值当公式执行（CSV 注入），加前导单引号掐掉
function csvCell(v){
    var s=(v===null||v===undefined)?'':String(v);
    if(/^[=+\-@\t\r]/.test(s))s="'"+s;
    if(/[",\r\n]/.test(s))s='"'+s.replace(/"/g,'""')+'"';
    return s;
}
async function exportAdminCSV(){
    // 后端 page_size 上限是 100（le=100），传 9999 会 422。
    // 这里按 100 一页翻到底，最后一次拼成一个文件。
    var all=[],page=1,guard=0,pageSize=100,total=0;
    while(guard++<500){
        var resp=await api(API_BASE+'/users?page='+page+'&page_size='+pageSize);
        if(!resp||!resp.success){showToast((resp&&resp.detail)||'获取用户数据失败','error');return}
        var batch=resp.data.users||[];
        total=resp.data.total||0;
        all=all.concat(batch);
        if(!batch.length||all.length>=total)break;
        page++;
    }
    if(!all.length){showToast('暂无用户数据','error');return}
    var rows=[['ID','用户名','角色','状态','Token用量','手机号','最近登录','注册时间']];
    all.forEach(function(u){
        rows.push([u.id,u.username,u.role,u.is_active?'启用':'禁用',u.tokens_used||0,u.phone||'',
            formatTime(u.last_login),formatTime(u.created_at)]);
    });
    var csv=rows.map(function(r){return r.map(csvCell).join(',')}).join('\r\n');
    var blob=new Blob(['\uFEFF'+csv],{type:'text/csv;charset=utf-8'});
    var url=URL.createObjectURL(blob);
    var a=document.createElement('a');
    a.href=url;
    a.download='users_export_'+new Date().toISOString().slice(0,10)+'.csv';
    a.click();
    URL.revokeObjectURL(url);
    showToast('已导出 '+all.length+' 个用户');
}

// Indicators
var indicatorTypes=[];
var defaultIndicatorTypes=[{id:'budget',name:'项目支出绩效评价',desc:'通用财政预算项目绩效评价',active:true},{id:'procurement',name:'政府采购绩效评价',desc:'政府采购项目绩效评价',active:false},{id:'service',name:'政府购买服务绩效评价',desc:'政府购买第三方服务绩效评价',active:false},{id:'bond',name:'专项债绩效评价',desc:'政府专项债券项目绩效评价',active:false},{id:'social',name:'社保基金绩效评价',desc:'社会保险基金运行绩效评价',active:false},{id:'asset',name:'国有资产绩效评价',desc:'国有资本经营项目绩效评价',active:false}];
function loadIndicatorTypes(){
    var saved=readPreference('admin_indicator_types',defaultIndicatorTypes);
    var ids=new Set();
    indicatorTypes=saved.filter(function(row){
        if(!row||typeof row.id!=='string'||!row.id.trim()||ids.has(row.id)||typeof row.name!=='string'||!row.name.trim())return false;
        ids.add(row.id);return true;
    }).map(function(row){return {id:row.id,name:row.name,desc:String(row.desc||''),active:row.active===true}});
    if(saved.length&&!indicatorTypes.length)indicatorTypes=defaultIndicatorTypes.map(function(row){return Object.assign({},row)});
    var main=document.getElementById('main-content');
    main.innerHTML='<div class="page-header"><h2>📊 指标类型管理</h2><p>个人分类偏好仅保存在当前浏览器，不改变工作流的项目分类。</p></div>'+
        '<div class="card"><button class="btn btn-primary" style="margin-bottom:14px" onclick="showIndicatorTypeModal()">+ 添加类型</button>'+
        '<table class="table-view"><thead><tr><th>ID</th><th>名称</th><th>描述</th><th>状态</th><th>操作</th></tr></thead><tbody>'+indicatorTypes.map(function(it,i){return '<tr><td style="font-family:monospace">'+esc(it.id)+'</td><td><strong>'+esc(it.name)+'</strong></td><td style="font-size:0.82rem;color:var(--muted)">'+esc(it.desc)+'</td><td><label class="toggle-switch"><input type="checkbox" '+(it.active?'checked':'')+' aria-label="启用'+esc(it.name)+'" onchange="toggleIndicatorType('+i+',this)"><span class="toggle-slider"></span></label></td><td><button class="btn btn-sm" onclick="showIndicatorTypeModal('+i+')">编辑</button><button class="btn btn-sm btn-danger" onclick="deleteIndicatorType('+i+')">删除</button></td></tr>'}).join('')+'</tbody></table></div>';
}
function showIndicatorTypeModal(idx){var isEdit=typeof idx==='number',it=isEdit?indicatorTypes[idx]:{id:'',name:'',desc:'',active:false};showModal('<h3 style="margin-bottom:12px">'+(isEdit?'编辑':'添加')+'指标类型</h3><label>ID</label><input id="it-id" placeholder="如: budget" value="'+esc(it.id)+'"'+(isEdit?' readonly style="background:var(--bg-soft)"':'')+'><label>名称</label><input id="it-name" placeholder="如: 项目支出绩效评价" value="'+esc(it.name)+'"><label>描述</label><input id="it-desc" placeholder="描述..." value="'+esc(it.desc)+'"><label>状态</label><select id="it-active"><option value="1"'+(it.active?' selected':'')+'>启用</option><option value="0"'+(it.active?'':' selected')+'>禁用</option></select><div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px"><button class="btn" onclick="closeModal()">取消</button><button class="btn btn-primary" onclick="saveIndicatorType('+(isEdit?idx:-1)+')">保存</button></div>')}
function saveIndicatorType(idx){
    var row={id:document.getElementById('it-id').value.trim(),name:document.getElementById('it-name').value.trim(),
        desc:document.getElementById('it-desc').value.trim(),active:document.getElementById('it-active').value==='1'};
    if(!row.id||!row.name){showToast('请填写 ID 和名称','error');return}
    if(indicatorTypes.some(function(item,i){return i!==idx&&item.id===row.id})){showToast('此 ID 已存在','error');return}
    var next=indicatorTypes.slice();
    next[idx<0?next.length:idx]=row;
    if(saveIndicatorTypes(next)){closeModal();loadIndicatorTypes()}
}
function toggleIndicatorType(idx,input){
    var next=indicatorTypes.slice();
    next[idx]=Object.assign({},next[idx],{active:input.checked});
    if(!saveIndicatorTypes(next))input.checked=!input.checked;
}
function deleteIndicatorType(idx){
    if(!confirm('确定从本机移除这个指标类型？'))return;
    if(saveIndicatorTypes(indicatorTypes.filter(function(_,i){return i!==idx})))loadIndicatorTypes();
}
function saveIndicatorTypes(next){
    if(!writePreference('admin_indicator_types',next))return false;
    indicatorTypes=next;
    return true;
}

// ===========================
//  WORKFLOWS / AUDIT / SETTINGS
// ===========================
var wfPage=1,wfStatus='';
async function loadWorkflows(){
    activeReads.delete('workflow-detail');
    currentWfSession=null;
    var main=document.getElementById('main-content');
    main.innerHTML='<div class="page-header"><h2>⚙️ 工作流监控</h2><p>查看所有用户的工作流执行状态</p></div>'+
        '<div style="display:flex;gap:10px;margin-bottom:14px"><select id="wf-status-filter" aria-label="流程状态" style="padding:7px 11px;background:var(--card);border:1px solid var(--border);border-radius:7px;color:var(--text);font-size:0.85rem"><option value="">全部状态</option>'+Object.entries(APP_CONFIG.workflowStatus.labels).filter(function(pair){return pair[0]!=='not_found'}).map(function(pair){return '<option value="'+esc(pair[0])+'">'+esc(pair[1])+'</option>'}).join('')+'</select></div>'+
        '<div id="wf-table-container" class="card"><div class="empty-state">加载中...</div></div><div id="wf-pagination" class="pagination"></div>';
    document.getElementById('wf-status-filter').value=wfStatus;
    document.getElementById('wf-status-filter').addEventListener('change',function(){wfStatus=this.value;wfPage=1;refreshWorkflows()});
    await refreshWorkflows();
}
async function refreshWorkflows(){
    var current=readGuard('workflows');
    var params=new URLSearchParams({page:wfPage,page_size:20});if(wfStatus)params.set('status',wfStatus);
    var resp=await api(API_BASE+'/workflows?'+params),c=document.getElementById('wf-table-container'),pagDiv=document.getElementById('wf-pagination');
    if(!current()||!c)return;
    if(!resp||!resp.success){c.innerHTML=failBox(resp,'加载失败');return}
    var wfs=resp.data.workflows,total=resp.data.total,page=resp.data.page,ps=resp.data.page_size,tp=Math.ceil(total/ps);
    if(!wfs.length){
        if(wfPage>1){wfPage=Math.max(tp,1);return refreshWorkflows()}
        c.innerHTML='<div class="empty-state">没有符合筛选条件的工作流。</div>';pagDiv.innerHTML='';return;
    }
    c.innerHTML='<table class="table-view"><thead><tr><th>Session</th><th>用户</th><th>项目</th><th>状态</th><th>步骤</th><th>Token</th><th>创建</th><th>操作</th></tr></thead><tbody>'+wfs.map(function(w){var sc=w.status==='completed'?'badge-success':w.status==='failed'?'badge-danger':w.status==='running'?'badge-info':'badge-warning';return '<tr><td style="font-family:monospace;font-size:0.75rem">'+esc((w.session_id||'').substring(0,14))+'...</td><td>'+w.user_id+'</td><td>'+esc(w.project_name)+'</td><td><span class="badge '+sc+'">'+esc(APP_CONFIG.workflowStatus.labels[w.status]||w.status)+'</span></td><td>'+w.current_step+'/14</td><td>'+tok(w.token_used)+'</td><td style="font-size:0.78rem;color:var(--muted)">'+formatTime(w.created_at)+'</td><td><button class="btn btn-sm" data-act="wf-detail" data-sid="'+esc(w.session_id)+'">详情</button></td></tr>'}).join('')+'</tbody></table>';
    renderPagination(pagDiv,page,tp,function(p){wfPage=p;refreshWorkflows()});
}

// ── 工作流详情 ────────────────────────────────────────
var WF_STATE_META={
    done:{label:'已完成',color:'#22c55e'},
    current:{label:'进行中',color:'var(--accent)'},
    partial:{label:'跑过未完成',color:'#f59e0b'},
    pending:{label:'未开始',color:'var(--border)'}
};

function renderWorkflowTimeline(timeline, sectionMap){
    sectionMap=sectionMap||{};
    var h='<div class="workflow-timeline">';
    timeline.forEach(function(t){
        var meta=WF_STATE_META[t.state]||WF_STATE_META.pending;
        var sec=sectionMap[t.step];
        var tip='步骤 '+t.step+'：'+meta.label+(t.tokens?'，'+tok(t.tokens)+' token':'')+
                (sec?'（有正文 '+sec.chars+' 字，点击查看）':'（无正文）');
        h+='<button'+(sec?' data-act="wf-step" data-step="'+t.step+'"':' disabled')+' aria-label="'+esc(tip)+'" title="'+esc(tip)+'" style="height:34px;border-radius:6px;background:'+meta.color+
           ';opacity:'+(t.state==='pending'?'.45':'1')+';display:flex;align-items:center;justify-content:center;'+
           'color:'+(t.state==='pending'?'var(--text2)':'#fff')+';font-size:.75rem;font-weight:600;'+
           (sec?'cursor:pointer;box-shadow:inset 0 0 0 2px rgba(255,255,255,.85)':'cursor:default')+'">'+t.step+'</button>';
    });
    h+='</div><div style="display:flex;gap:14px;flex-wrap:wrap;font-size:.75rem;color:var(--muted)">';
    ['done','current','partial','pending'].forEach(function(k){
        h+='<span style="display:inline-flex;align-items:center;gap:5px">'+
           '<span style="width:10px;height:10px;border-radius:3px;background:'+WF_STATE_META[k].color+
           ';opacity:'+(k==='pending'?'.45':'1')+'"></span>'+WF_STATE_META[k].label+'</span>';
    });
    h+='</div><div style="font-size:.74rem;color:var(--muted);margin-top:6px">'+
       '带白边的格子可以点开看该步正文</div>';
    return h;
}

function renderIssueList(items,emptyText,color){
    if(!items||!items.length)return '<p style="font-size:.82rem;color:var(--muted)">'+esc(emptyText)+'</p>';
    return items.map(function(it){
        var text=typeof it==='string'?it:(it&&(it.message||it.detail||JSON.stringify(it)))||'';
        var step=it&&it.step?('<span class="badge badge-warning" style="margin-right:6px">步骤 '+it.step+'</span>'):'';
        return '<div style="font-size:.82rem;padding:6px 0;border-top:1px dashed var(--border);color:'+color+'">'+step+esc(text)+'</div>';
    }).join('');
}

async function showWorkflowDetail(sessionId){
    activeReads.delete('workflows');
    var current=readGuard('workflow-detail');
    var main=document.getElementById('main-content');
    main.innerHTML='<div class="empty-state"><p>加载中…</p></div>';
    var resp=await api(API_BASE+'/workflows/'+encodeURIComponent(sessionId));
    if(!current())return;
    if(!resp.success){
        main.innerHTML=failBox(resp,'工作流详情加载失败')+'<button class="btn" onclick="loadWorkflows()">返回列表</button>';return;
    }
    main.innerHTML=renderWorkflowDetail(resp.data);
}

var currentWfSession=null;

function renderWorkflowDetail(d){
    currentWfSession=d.session_id;
    var sectionMap={};
    (d.sections||[]).forEach(function(sec){sectionMap[sec.step]=sec});
    var stalled=d.stalled_hours!=null&&APP_CONFIG.workflowStatus.active.includes(d.status);
    var sc=d.status==='completed'?'badge-success':d.status==='failed'?'badge-danger':'badge-info';
    var h='<div class="page-header" style="display:flex;align-items:flex-start;gap:12px;flex-wrap:wrap">'+
        '<div style="flex:1;min-width:min(280px,100%)"><h2>🔎 '+esc(d.project_name)+'</h2>'+
        '<p style="font-family:monospace;font-size:.76rem">'+esc(d.session_id)+'</p></div>'+
        '<button class="btn" onclick="loadWorkflows()">← 返回列表</button>'+
        (stalled?'<button class="btn btn-danger" data-act="wf-fail" data-sid="'+esc(d.session_id)+'">⚠ 标记为失败</button>':'')+
        '</div>';

    if(stalled){
        h+='<div class="card" style="border-left:4px solid #f59e0b;margin-bottom:16px">'+
           '<strong>已卡住 '+d.stalled_hours+' 小时</strong>'+
           '<span style="font-size:.84rem;color:var(--muted);margin-left:8px">'+
           '未进入终态、且创建已超过一天。确认没人再推进后可以标记为失败。</span></div>';
    }

    var facts=[
        ['状态','<span class="badge '+sc+'">'+esc(APP_CONFIG.workflowStatus.labels[d.status]||d.status)+'</span>'],
        ['用户',esc(d.username||'-')+' (ID:'+d.user_id+')'],
        ['当前步骤',d.current_step+' / '+d.total_steps],
        ['模型',esc(d.model_name||'-')],
        ['RAG',d.use_rag?'开启':'关闭'],
        ['Token 合计',tok(d.token_used)],
        ['创建',formatTime(d.created_at)],
        ['更新',formatTime(d.updated_at)],
        ['完成',formatTime(d.completed_at)]
    ];
    h+='<div class="card" style="margin-bottom:16px"><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px">'+
       facts.map(function(f){return '<div><div style="font-size:.74rem;color:var(--muted)">'+f[0]+
           '</div><div style="font-size:.88rem;margin-top:2px">'+f[1]+'</div></div>'}).join('')+
       '</div></div>';

    h+='<div class="card" style="margin-bottom:16px"><h3 style="font-size:.95rem;margin-bottom:12px">步骤时间线</h3>'+
       renderWorkflowTimeline(d.timeline,sectionMap)+'</div>';

    h+='<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px">';

    h+='<div class="card"><h3 style="font-size:.95rem;margin-bottom:10px">❌ 错误（'+d.errors.length+'）</h3>'+
       renderIssueList(d.errors,'无记录','var(--danger)')+'</div>';

    h+='<div class="card"><h3 style="font-size:.95rem;margin-bottom:10px">⚠️ 警告（'+d.warnings.length+'）</h3>'+
       renderIssueList(d.warnings,'无记录','var(--warning-fg)')+'</div>';

    h+='<div class="card"><h3 style="font-size:.95rem;margin-bottom:10px">🪙 Token 分布</h3>'+
       (d.tokens_by_step.length
           ? '<table class="table-view"><thead><tr><th>步骤</th><th>Token</th></tr></thead><tbody>'+
             d.tokens_by_step.map(function(t){return '<tr><td>'+(t.step===null?'未关联':('S'+t.step))+'</td><td>'+tok(t.tokens)+'</td></tr>'}).join('')+
             '</tbody></table>'
           : '<p style="font-size:.82rem;color:var(--muted)">没有 Token 记录</p>')+'</div>';

    var a=d.artifacts||{};
    h+='<div class="card"><h3 style="font-size:.95rem;margin-bottom:10px">📦 产出物</h3>'+
       '<div style="font-size:.84rem;line-height:1.9">'+
       '<div>最终报告：'+(a.final_report_chars?('<strong>'+a.final_report_chars+'</strong> 字'):'<span style="color:var(--muted)">尚未生成</span>')+'</div>'+
       '<div>检查点：'+(a.checkpoint_kb?('<strong>'+a.checkpoint_kb+'</strong> KB'):'<span style="color:var(--muted)">无</span>')+'</div>'+
       '<div>状态备份：'+(a.state_backup_kb?('<strong>'+a.state_backup_kb+'</strong> KB'):'<span style="color:var(--muted)">无</span>')+'</div>'+
       '</div>'+
       (a.final_report_chars?'<button class="btn btn-sm btn-primary" style="margin-top:10px" onclick="showWorkflowContent(14)">📄 查看完整报告</button>':'')+
       '</div>';

    h+='</div>';

    if(d.live&&d.live.in_memory){
        h+='<div class="card" style="margin-top:16px;border-left:4px solid var(--accent)">'+
           '<strong>进程内有活实例</strong>：状态 '+esc(d.live.status||'-')+
           '，最后步骤 '+(d.live.last_step||'-')+'</div>';
    }
    return h;
}

async function showWorkflowContent(step){
    if(!currentWfSession){showToast('请先打开一个工作流','error');return}
    showModal(
        '<h3 style="margin-bottom:4px">步骤正文</h3>'+
        '<p id="wfc-sub" style="font-size:.8rem;color:var(--muted);margin-bottom:10px">加载中...</p>'+
        '<div id="wfc-body"><div class="empty-state">加载中...</div></div>'+
        '<div style="margin-top:12px;text-align:right"><button class="btn" onclick="closeModal()">关闭</button></div>'
    );
    var current=readGuard('dialog');
    var r=await api(API_BASE+'/workflows/'+encodeURIComponent(currentWfSession)+'/content?step='+step);
    if(!current())return;
    var sub=document.getElementById('wfc-sub'), body=document.getElementById('wfc-body');
    if(!body)return;
    if(!r||!r.success){sub.textContent='加载失败';body.innerHTML=failBox(r,'正文加载失败');return}

    var d=r.data;
    var srcName={state_backup:'状态备份',checkpoint_data:'检查点',final_report_column:'数据库',none:'未找到'}[d.source]||d.source;
    sub.textContent='S'+d.step+' · '+d.title+' · 共 '+d.sections.length+' 段 · 来源：'+srcName;

    if(!d.sections.length){
        body.innerHTML='<div class="empty-state"><p>这一步没有正文（可能未执行，或产出为空）</p></div>';
        return;
    }
    var html='';
    d.sections.forEach(function(sec){
        html+='<div style="font-size:.78rem;color:var(--muted);margin:6px 0 4px">'+esc(sec.label)+' · '+sec.chars+' 字</div>'+
              '<pre style="white-space:pre-wrap;word-break:break-word;max-height:46vh;overflow:auto;'+
              'background:var(--bg-soft);border:1px solid var(--border);border-radius:8px;padding:10px;margin:0 0 10px;'+
              'font-family:ui-monospace,Consolas,monospace;font-size:.76rem;line-height:1.55">'+esc(sec.content)+'</pre>';
    });
    if(d.truncated)html+='<p style="font-size:.76rem;color:var(--warning)">内容过长，只显示前 20 万字</p>';
    body.innerHTML=html;
}

async function failWorkflow(sessionId){
    if(!confirm('确认把这个工作流标记为失败吗？\n\n它当前还没结束，标记后不可恢复；进程内实例会一并释放。'))return;
    var r=await api(API_BASE+'/workflows/'+encodeURIComponent(sessionId)+'/fail','POST');
    if(r&&r.success){showToast(r.message);showWorkflowDetail(sessionId)}
    else{showToast((r&&r.detail)||'标记失败','error')}
}

var auditPage=1,auditAction='',auditUserId='';
async function loadAuditLogs(){
    var main=document.getElementById('main-content');
    main.innerHTML='<div class="page-header"><h2>📋 审计日志</h2><p>追踪所有关键操作记录</p></div>'+
        '<div style="display:flex;gap:10px;margin-bottom:14px;flex-wrap:wrap"><select id="audit-action-filter" aria-label="审计操作类型" style="padding:7px 11px;background:var(--card);border:1px solid var(--border);border-radius:7px;color:var(--text);font-size:0.85rem"><option value="">全部操作</option><option value="login">登录</option><option value="logout">登出</option><option value="admin_create_user">创建用户</option><option value="admin_update_user">更新用户</option><option value="admin_delete_user">删除用户</option><option value="workflow_start">启动工作流</option><option value="workflow_complete">完成工作流</option></select>'+
        '<input id="audit-user-filter" aria-label="审计用户编号" placeholder="用户ID" style="padding:7px 11px;background:var(--card);border:1px solid var(--border);border-radius:7px;color:var(--text);width:100px;font-size:0.85rem"><button class="btn btn-sm" onclick="loadAuditSummary()">📊 统计</button><button class="btn btn-sm" onclick="exportAuditCsv()">⬇ 导出 CSV</button></div>'+
        '<div id="audit-table-container" class="card"><div class="empty-state">加载中...</div></div><div id="audit-pagination" class="pagination"></div>';
    document.getElementById('audit-action-filter').value=auditAction;
    document.getElementById('audit-action-filter').addEventListener('change',function(){auditAction=this.value;auditPage=1;refreshAuditLogs()});
    document.getElementById('audit-user-filter').value=auditUserId;
    document.getElementById('audit-user-filter').addEventListener('input',debounce(function(){auditUserId=this.value;auditPage=1;refreshAuditLogs()},300));
    await refreshAuditLogs();
}
async function refreshAuditLogs(){
    var current=readGuard('audit');
    var params=new URLSearchParams({page:auditPage,page_size:50});if(auditAction)params.set('action',auditAction);if(auditUserId)params.set('user_id',auditUserId);
    var resp=await api(API_BASE+'/audit-logs?'+params),c=document.getElementById('audit-table-container'),pagDiv=document.getElementById('audit-pagination');
    if(!current()||!c)return;
    if(!resp||!resp.success){c.innerHTML=failBox(resp,'加载失败');return}
    var logs=resp.data.logs,total=resp.data.total,page=resp.data.page,ps=resp.data.page_size,tp=Math.ceil(total/ps);
    if(!logs.length){
        if(auditPage>1){auditPage=Math.max(tp,1);return refreshAuditLogs()}
        c.innerHTML='<div class="empty-state">没有符合筛选条件的日志。</div>';pagDiv.innerHTML='';return;
    }
    c.innerHTML='<table class="table-view"><thead><tr><th>ID</th><th>用户</th><th>操作</th><th>资源</th><th>详情</th><th>时间</th></tr></thead><tbody>'+logs.map(function(l){return '<tr><td>'+l.id+'</td><td>'+esc(l.username||'-')+'</td><td><span class="badge badge-info">'+esc(l.action)+'</span></td><td style="font-size:0.8rem">'+esc(l.resource_type||'-')+' / '+esc(l.resource_id||'-')+'</td><td style="font-size:0.82rem">'+esc(l.detail||'-')+'</td><td style="font-size:0.78rem;color:var(--muted)">'+formatTime(l.created_at)+'</td></tr>'}).join('')+'</tbody></table>';
    renderPagination(pagDiv,page,tp,function(p){auditPage=p;refreshAuditLogs()});
}
async function loadAuditSummary(){
    var current=readGuard('dialog');
    var r=await api(API_BASE+'/audit-logs/summary');
    if(!current())return;
    if(!r.success){showToast(r.detail||'统计加载失败','error');return}
    showModal('<h3 style="margin-bottom:12px">📊 操作统计</h3><table class="table-view"><thead><tr><th>操作类型</th><th>次数</th><th>最近时间</th></tr></thead><tbody>'+r.data.map(function(d){return '<tr><td><span class="badge badge-info">'+esc(d.action)+'</span></td><td><strong>'+d.count+'</strong></td><td style="font-size:0.8rem;color:var(--muted)">'+formatTime(d.last_time)+'</td></tr>'}).join('')+'</tbody></table><button class="btn" onclick="closeModal()">关闭</button>')
}

async function loadSettings(){
    var main=document.getElementById('main-content');
    main.innerHTML='<div class="empty-state"><p>加载中...</p></div>';
    var current=readGuard('settings');
    var resp=await api(API_BASE+'/settings'),c=document.getElementById('main-content');
    if(!current())return;
    if(!resp||!resp.success){c.innerHTML=failBox(resp,'加载失败');return}
    var s=resp.data,ratings=s.rating_thresholds||{};
    c.innerHTML='<div class="page-header"><h2>⚙️ 系统设置</h2><p>配置系统全局参数</p></div>'+
        '<div class="card" style="margin-bottom:16px"><h3 style="margin-bottom:14px">🤖 AI聊天功能</h3>'+
        '<div style="display:flex;align-items:center;gap:16px"><label class="toggle-switch"><input type="checkbox" id="ai-chat-toggle" '+(s.ai_chat_enabled?'checked':'')+' aria-label="启用客户端 AI 聊天" onchange="toggleAIChat(this.checked)"><span class="toggle-slider"></span></label>'+
        '<div><div id="ai-chat-state" style="font-weight:600">'+(s.ai_chat_enabled?'已启用':'已禁用')+'</div><div style="font-size:0.8rem;color:var(--muted)">客户端AI助手功能</div></div></div></div>'+
        '<div id="fallback-card" class="card" style="margin-bottom:16px"><h3 style="margin-bottom:14px">🛟 备用模型（降级链）</h3>'+
        '<p style="font-size:0.85rem;color:var(--muted);margin-bottom:10px">主模型遇到 429/超时/5xx 时，先重试一次，仍失败则按顺序换用下面的模型。留空表示不降级。最多 2 个。</p>'+
        '<div style="display:flex;gap:10px;align-items:flex-end;max-width:560px">'+
        '<div style="flex:1"><label style="font-size:0.82rem;color:var(--muted);display:block;margin-bottom:4px">模型名（英文逗号分隔，按优先级）</label>'+
        '<input id="fallbackModels" aria-label="备用模型列表" class="input-field" placeholder="例如 deepseek-chat,qwen-plus" value="'+esc((s.fallback_models||[]).join(','))+'"></div>'+
        '<button class="btn btn-primary" onclick="saveFallbackModels()">💾 保存</button></div>'+
        '<div class="field-help">请使用模型管理中已启用且配置完整的模型名称。</div><div class="notice" id="fallback-result" role="status"></div></div>'+
        '<div class="card" style="margin-bottom:16px"><h3 style="margin-bottom:14px">🔒 修改管理员密码</h3>'+
        '<form id="admin-password-form" method="post" novalidate style="display:flex;flex-direction:column;gap:12px;max-width:360px">'+
        passwordAccount(adminIdentity?.username)+
        '<div><label style="font-size:0.82rem;color:var(--muted);display:block;margin-bottom:4px">旧密码</label><input type="password" id="adminOldPassword" aria-label="旧密码" autocomplete="current-password" class="input-field" placeholder="输入旧密码"></div>'+
        '<div><label style="font-size:0.82rem;color:var(--muted);display:block;margin-bottom:4px">新密码</label><input type="password" id="adminNewPassword" aria-label="新密码" autocomplete="new-password" class="input-field" placeholder="至少 8 位，推荐使用三类字符"></div>'+
        '<div><label style="font-size:0.82rem;color:var(--muted);display:block;margin-bottom:4px">确认新密码</label><input type="password" id="adminConfirmPassword" aria-label="确认新密码" autocomplete="new-password" class="input-field" placeholder="再次输入新密码"></div>'+
        '<div id="adminPwdError" style="color:var(--danger);font-size:0.82rem;display:none"></div>'+
        '<button class="btn btn-primary" id="adminPwdBtn" type="submit">修改密码</button>'+
        '<p id="adminPwdSuccess" style="color:var(--success);font-size:0.82rem;margin-top:8px;display:none">密码修改成功！</p></form></div>'+
        '<div class="card" id="rating-card"><h3 style="margin-bottom:14px">📏 评分等级阈值</h3><p style="font-size:0.85rem;color:var(--muted);margin-bottom:14px">绩效评价自动等级判定标准</p>'+
        '<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:14px;margin-bottom:14px"><div><label for="rt-excellent">优秀 ≥</label><input id="rt-excellent" type="number" min="0" max="100" step="0.1" value="'+esc(ratings.excellent??90)+'"></div><div><label for="rt-good">良好 ≥</label><input id="rt-good" type="number" min="0" max="100" step="0.1" value="'+esc(ratings.good??80)+'"></div><div><label for="rt-pass">合格 ≥</label><input id="rt-pass" type="number" min="0" max="100" step="0.1" value="'+esc(ratings.pass??ratings.pass_??60)+'"></div></div>'+
        '<button class="btn btn-primary" onclick="saveRatingThresholds()">💾 保存阈值</button><div id="rating-result" class="notice" role="status"></div></div>';
    bindCredentialForm('admin-password-form',changeAdminPassword);
}
async function saveFallbackModels(){
    var input=document.getElementById('fallbackModels');
    var names=Array.from(new Set(input.value.split(/[,，]/).map(function(v){return v.trim()}).filter(Boolean)));
    if(names.length>2){notice('fallback-result','最多 2 个备用模型。','error');return}
    var current=readGuard('fallback');
    await withBusyControls(document.getElementById('fallback-card'),async function(){
        if(names.length){
            var rows=await api(API_BASE+'/models');
            if(!current())return;
            if(!rows.success){notice('fallback-result',rows.detail,'error');return}
            var invalid=names.filter(function(name){
                return !rows.data.some(function(m){return m.is_enabled&&m.configured&&(m.model_name===name||m.model_id===name)});
            });
            if(invalid.length){notice('fallback-result','模型不可用，请先检查配置。'+invalid.join('、'),'error');return}
        }
        var result=await api(API_BASE+'/settings/fallback-models','POST',{models:names});
        if(!current())return;
        if(result.success)input.value=(result.data?.fallback_models||names).join(',');
        notice('fallback-result',result.success?(result.message||'备用模型已更新。'):result.detail,result.success?'success':'error');
    });
}

function toggleAIChat(enabled){return changeChatSetting('ai-chat-toggle',enabled)}
async function saveRatingThresholds(){
    var fields=['rt-excellent','rt-good','rt-pass'].map(function(id){return document.getElementById(id)});
    var values=fields.map(function(f){return f.value.trim()===''?NaN:Number(f.value)});
    var invalid=values.findIndex(function(n,i){return !Number.isFinite(n)||n<0||n>100||fields[i].validity?.stepMismatch});
    if(invalid!==-1){
        notice('rating-result','请输入 0 到 100 之间的阈值，最多一位小数。','error');
        fields[invalid].focus();return;
    }
    var [excellent,good,pass]=values;
    if(excellent<=good||good<=pass){notice('rating-result','优秀分数须高于良好，良好须高于合格。','error');return}
    await withBusyControls(document.getElementById('rating-card'),async function(){
        var r=await api(API_BASE+'/settings/rating-thresholds','POST',{excellent:excellent,good:good,pass_:pass});
        notice('rating-result',r.success?(r.message||'评分阈值已保存。'):r.detail,r.success?'success':'error');
    });
}
async function changeAdminPassword(){
    var o=document.getElementById('adminOldPassword').value,n=document.getElementById('adminNewPassword').value,cn=document.getElementById('adminConfirmPassword').value,err=document.getElementById('adminPwdError'),ok=document.getElementById('adminPwdSuccess'),btn=document.getElementById('adminPwdBtn');
    if(btn.disabled)return;
    err.style.display='none';ok.style.display='none';
    if(!o||!n||!cn){err.textContent='请填写所有密码字段';err.style.display='block';return}
    if(Array.from(n).length<8){err.textContent='新密码长度不能少于8位';err.style.display='block';return}
    if(n!==cn){err.textContent='两次输入的新密码不一致';err.style.display='block';return}
    btn.disabled=true;btn.textContent='修改中...';
    var r=await api(API_BASE+'/me/password','PUT',{old_password:o,new_password:n});
    if(r&&r.success){
        // 同理：旧令牌随 token_version 作废，存下新令牌才能继续用这个页面
        if(r.data?.access_token)WBApi.setToken(r.data.access_token,r.data.refresh_token);
        ok.style.display='block';document.getElementById('adminOldPassword').value='';document.getElementById('adminNewPassword').value='';document.getElementById('adminConfirmPassword').value='';showToast('密码修改成功')}
    else{err.textContent=r&&r.detail||'修改失败';err.style.display='block'}
    btn.disabled=false;btn.textContent='修改密码';
}

// ===========================
//  NOTIFICATIONS
// ===========================
var notifPage=1,notifAllUsers=[];
async function renderNotifications(){
    var main=document.getElementById('main-content');
    main.innerHTML='<div class="page-header"><h2>🔔 通知管理</h2><p>向客户端用户发送系统通知</p></div>'+
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:20px">'+
        '<div class="card" id="notification-form"><h3 style="margin-bottom:14px">✉️ 发送通知</h3>'+
        '<label for="notif-title">通知标题</label><input id="notif-title" class="input-field" placeholder="请输入通知标题" style="margin-bottom:10px">'+
        '<label for="notif-content">通知内容</label><textarea id="notif-content" style="width:100%;min-height:120px;background:var(--card);border:1px solid var(--border);border-radius:8px;padding:10px;font-size:.88rem;color:var(--text);resize:vertical;margin-bottom:10px;font-family:inherit" placeholder="请输入通知内容..."></textarea>'+
        '<label>发送对象</label>'+
        '<div style="margin-bottom:10px"><label style="display:flex;align-items:center;gap:8px;font-size:.88rem;cursor:pointer"><input type="radio" name="notif-target" value="all" checked onchange="toggleNotifTarget()"> 全部用户</label>'+
        '<label style="display:flex;align-items:center;gap:8px;font-size:.88rem;cursor:pointer;margin-top:4px"><input type="radio" name="notif-target" value="specific" onchange="toggleNotifTarget()"> 指定用户</label></div>'+
        '<div id="notif-user-select" style="display:none;margin-bottom:10px"><select id="notif-users" aria-label="指定接收用户" multiple style="width:100%;height:120px;background:var(--card);border:1px solid var(--border);border-radius:8px;padding:6px;font-size:.85rem;color:var(--text)"></select><p style="font-size:.75rem;color:var(--muted);margin-top:4px">按住 Ctrl 可多选</p></div>'+
        '<button class="btn btn-primary" onclick="sendNotification()">📨 发送通知</button></div>'+
        '<div class="card"><h3 style="margin-bottom:14px">📋 发送记录</h3><div id="notif-history"><div class="empty-state">加载中...</div></div>'+
        '<div id="notif-pagination" class="pagination"></div></div></div>';
    // 加载用户列表（走轻量选项接口：/users 的 page_size 上限是 100，传 9999 会 422）
    try{
        var current=readGuard('notification-options');
        var ur=await api(API_BASE+'/users/options?role=user');
        if(!current())return;
        if(ur&&ur.success){
            notifAllUsers=ur.data.users||[];
            var sel=document.getElementById('notif-users');
            if(sel){
                sel.innerHTML=notifAllUsers.map(function(u){return '<option value="'+u.id+'">'+esc(u.username)+' (ID:'+u.id+')</option>'}).join('');
                if(!notifAllUsers.length)sel.innerHTML='<option value="" disabled>暂无普通用户</option>';
            }
        }else{
            showToast((ur&&ur.detail)||'用户列表加载失败','error');
        }
    }catch(e){showToast('用户列表加载失败: '+(e.message||'网络错误'),'error')}
    await refreshNotifHistory();
}
function toggleNotifTarget(){
    var sel=document.getElementById('notif-user-select');
    var radio=document.querySelector('input[name="notif-target"]:checked');
    sel.style.display=radio&&radio.value==='specific'?'block':'none';
}
async function sendNotification(){
    var title=document.getElementById('notif-title').value.trim();
    var content=document.getElementById('notif-content').value.trim();
    if(!title){showToast('请输入通知标题','error');return}
    if(!content){showToast('请输入通知内容','error');return}
    var target=document.querySelector('input[name="notif-target"]:checked').value;
    var body={title:title,content:content};
    if(target==='specific'){
        var sel=document.getElementById('notif-users');
        var ids=[];for(var i=0;i<sel.options.length;i++){if(sel.options[i].selected&&Number(sel.options[i].value)>0)ids.push(Number(sel.options[i].value))}
        if(!ids.length){showToast('请选择至少一个用户','error');return}
        body.user_ids=ids;
    }
    var recipients=body.user_ids?body.user_ids.length+' 位指定用户':'所有普通用户';
    if(!confirm('确定向'+recipients+'发送通知“'+title+'”？'))return;
    await withBusyControls(document.getElementById('notification-form'),async function(){
        var resp=await api(API_BASE+'/notifications','POST',body);
        if(!resp.success){showToast(resp.detail||'发送失败','error');return}
        showToast(resp.message||'通知已发送');
        document.getElementById('notif-title').value='';
        document.getElementById('notif-content').value='';
        notifPage=1;await refreshNotifHistory();
    });
}
async function refreshNotifHistory(){
    var current=readGuard('notifications');
    var resp=await api(API_BASE+'/notifications?page='+notifPage+'&page_size=15');
    var c=document.getElementById('notif-history'),pagDiv=document.getElementById('notif-pagination');
    if(!current()||!c)return;
    if(!resp||!resp.success){c.innerHTML=failBox(resp,'加载失败');return}
    var items=resp.data.notifications,total=resp.data.total,page=resp.data.page,ps=resp.data.page_size,tp=Math.ceil(total/ps);
    if(!items.length){
        if(notifPage>1){notifPage=Math.max(tp,1);return refreshNotifHistory()}
        c.innerHTML='<div class="empty-state">暂无发送记录。</div>';pagDiv.innerHTML='';return;
    }
    c.innerHTML='<div style="display:flex;justify-content:flex-end;margin-bottom:8px">'+
        '<button class="btn btn-sm btn-danger" onclick="withdrawSelectedNotifications()">撤回选中</button></div>'+
        '<table class="table-view"><thead><tr><th style="width:34px"><input type="checkbox" id="notif-check-all" aria-label="选择本页全部通知" onchange="toggleAllNotifs(this.checked)"></th><th>ID</th><th>接收用户</th><th>标题</th><th>内容</th><th>状态</th><th>发送时间</th><th>操作</th></tr></thead><tbody>'+items.map(function(n){return '<tr><td><input type="checkbox" class="notif-check" aria-label="选择通知 '+n.id+'" data-nid="'+n.id+'"></td><td>'+n.id+'</td><td>'+esc(n.username)+' (ID:'+n.user_id+')</td><td>'+esc(n.title)+'</td><td><details><summary>查看内容</summary><div style="white-space:pre-wrap">'+esc(n.content)+'</div></details></td><td><span class="badge '+(n.is_read?'badge-success':'badge-warning')+'">'+(n.is_read?'已读':'未读')+'</span></td><td style="font-size:0.78rem;color:var(--muted)">'+formatTime(n.created_at)+'</td><td><button class="btn btn-sm" style="background:var(--danger-bg);color:var(--danger-fg);padding:4px 10px;font-size:.78rem;border:none;border-radius:6px;cursor:pointer" onclick="withdrawNotification('+n.id+')">撤回</button></td></tr>'}).join('')+'</tbody></table>';
    renderPagination(pagDiv,page,tp,function(p){notifPage=p;refreshNotifHistory()});
}
async function withdrawNotification(id){
    if(!confirm('确定撤回此接收人的通知？'))return;
    var resp=await api(API_BASE+'/notifications/'+id,'DELETE');
    if(resp&&resp.success){showToast('通知已撤回');refreshNotifHistory()}else{showToast(resp&&resp.detail||'撤回失败','error')}
}

// ═══════════════════════════════════════════════
//  模块排序管理（步骤6/13/14）
// ═══════════════════════════════════════════════
var moduleSeqStep='', moduleSeqItems=[];
async function loadModuleSequences(){
    var main=document.getElementById('main-content');
    main.innerHTML='<div class="page-header"><h2>模块排序管理</h2>'+
        '<p>新会话组装报告时采用步骤 14 中匹配的章节。步骤 6 和 13 可单独记录配置。</p></div>'+
        '<div id="module-controls"><div class="action-row" style="margin-bottom:14px">'+
        '<select id="ms-step-filter" aria-label="筛选配置步骤"><option value="">全部步骤</option>'+
        [6,13,14].map(function(i){return '<option value="'+i+'">步骤 '+i+'</option>'}).join('')+'</select>'+
        '<button class="btn btn-primary" onclick="showModuleSeqModal()">+ 添加模块</button>'+
        '<button class="btn btn-sm" id="ms-save" onclick="saveAllModuleSeq()" disabled>批量保存排序</button></div>'+
        '<div class="card"><div class="notice" id="ms-result" role="status"></div>'+
        '<div id="ms-container"><div class="empty-state">加载中…</div></div></div></div>';
    var filter=document.getElementById('ms-step-filter');
    filter.value=moduleSeqStep;
    filter.addEventListener('change',function(){moduleSeqStep=this.value;refreshModuleSequences()});
    await refreshModuleSequences();
}
async function refreshModuleSequences(){
    var params=moduleSeqStep?'?step_number='+moduleSeqStep:'';
    var current=readGuard('modules');
    var c=document.getElementById('ms-container');
    if(!c)return;
    moduleSeqItems=[];
    document.getElementById('ms-save').disabled=true;
    c.innerHTML='<div class="empty-state">加载中…</div>';
    var resp=await api(API_BASE+'/module-sequences'+params,'GET',null,{dedupe:false});
    if(!current())return;
    if(!resp.success){c.innerHTML=failBox(resp,'加载失败');return}
    moduleSeqItems=resp.data.slice().sort(function(a,b){
        return a.step_number-b.step_number||a.sort_order-b.sort_order||a.id-b.id;
    });
    renderModuleSequences();
}
function renderModuleSequences(){
    var c=document.getElementById('ms-container');
    document.getElementById('ms-save').disabled=!moduleSeqItems.length;
    if(!moduleSeqItems.length){c.innerHTML='<div class="empty-state">暂无模块，请先添加。</div>';return}
    var groups=new Map();
    moduleSeqItems.forEach(function(m){
        if(!groups.has(m.step_number))groups.set(m.step_number,[]);
        groups.get(m.step_number).push(m);
    });
    var h='<p class="field-help">上移、下移及开关会立即保存。客户端可调整的章节由用户在工作流中自行调整。</p>';
    groups.forEach(function(items,step){
        h+='<h4 style="margin:16px 0 8px">步骤 '+esc(step)+'</h4>';
        items.forEach(function(m,i){
            var unused=m.step_number===14&&!chapterAliases(m.module_key);
            h+='<div class="order-row"><span class="muted">'+(i+1)+'</span>'+
                '<div class="row-title">'+esc(m.module_name)+'<div class="muted">'+esc(m.module_key)+'</div>'+
                (unused?'<span class="badge badge-warning">未匹配报告章节</span>':'')+'</div>'+
                '<span class="row-switch">显示<label class="toggle-switch"><input type="checkbox" aria-label="显示 '+esc(m.module_name)+'" '+
                (m.is_visible?'checked':'')+' onchange="toggleModuleSeqVisible('+m.id+',this.checked)"><span class="toggle-slider"></span></label></span>'+
                '<span class="row-switch">可调整<label class="toggle-switch"><input type="checkbox" aria-label="允许客户端调整 '+esc(m.module_name)+'" '+
                (m.client_editable?'checked':'')+' onchange="toggleModuleSeqEditable('+m.id+',this.checked)"><span class="toggle-slider"></span></label></span>'+
                moveButtons('moveModuleSeq',m.id,i,items.length,m.module_name)+
                '<button class="btn btn-sm" onclick="showModuleSeqModal('+m.id+')">编辑</button>'+
                '<button class="btn btn-sm btn-danger" onclick="deleteModuleSeq('+m.id+')">删除</button></div>';
        });
    });
    c.innerHTML=h;
}
function showModuleSeqModal(id){
    var item=id?moduleSeqItems.find(function(m){return m.id===id}):null;
    if(id&&!item)return;
    showModal('<h3>'+(id?'编辑':'添加')+'模块</h3>'+
        '<label>所属步骤</label><select id="ms-step" '+(id?'disabled':'')+'><option value="6">步骤 6 · 指标体系表</option>'+
        '<option value="13">步骤 13 · 工作开展情况</option><option value="14">步骤 14 · 评价报告</option></select>'+
        '<label>模块标识</label><input id="ms-key" list="ms-suggest" placeholder="输入或选择章节标识" value="'+esc(item?.module_key)+'" '+(id?'readonly':'')+'>'+
        '<datalist id="ms-suggest">'+Object.values(reportChapterKeys).map(function(keys){
            return '<option value="'+keys[0]+'">'+keys[2]+'</option>';
        }).join('')+'</datalist><p class="field-help">步骤 14 建议使用列表中的章节标识。保存后所属步骤及标识固定。</p>'+
        '<label>模块名称</label><input id="ms-name" value="'+esc(item?.module_name)+'">'+
        '<label>顺序</label><input id="ms-order" type="number" min="0" step="1" value="'+(item?item.sort_order:0)+'">'+
        '<div class="form-row"><div><label>客户端可见</label><select id="ms-visible"><option value="1">是</option><option value="0">否</option></select></div>'+
        '<div><label>客户端可调整</label><select id="ms-editable"><option value="1">是</option><option value="0">否</option></select></div></div>'+
        '<div class="action-row"><button class="btn" onclick="closeModal()">取消</button>'+
        '<button class="btn btn-primary" onclick="saveModuleSeq('+(id||0)+')">保存</button></div>');
    document.getElementById('ms-step').value=String(item?.step_number||moduleSeqStep||14);
    document.getElementById('ms-visible').value=item?.is_visible===false?'0':'1';
    document.getElementById('ms-editable').value=item?.client_editable===false?'0':'1';
    document.getElementById('ms-key').addEventListener('change',function(){
        var name=document.getElementById('ms-name'),keys=chapterAliases(this.value);
        if(keys&&!name.value.trim())name.value=keys[2];
    });
}
async function saveModuleSeq(id){
    function value(key){return document.getElementById('ms-'+key).value.trim()}
    var data={step_number:Number(value('step')),module_key:value('key'),module_name:value('name'),
        sort_order:Number(value('order')),is_visible:value('visible')==='1',client_editable:value('editable')==='1'};
    if(!data.module_key||!data.module_name){showToast('请填写模块标识和名称。','error');return}
    if(!value('order')||!Number.isSafeInteger(data.sort_order)||data.sort_order<0){showToast('顺序须为非负整数。','error');return}
    var aliases=data.step_number===14?chapterAliases(data.module_key):null;
    if(moduleSeqItems.some(function(m){return m.step_number===data.step_number&&m.id!==id&&
        (m.module_key===data.module_key||aliases?.includes(m.module_key))})){
        showToast('本步骤已有此模块，请编辑现有配置。','error');return;
    }
    if(!id&&data.step_number===14&&!aliases&&!confirm('该标识未匹配报告章节，仅保存配置。确定继续？'))return;
    await withBusyControls(document.getElementById('current-modal'),async function(){
        var resp=await api(API_BASE+'/module-sequences','POST',data);
        if(!resp.success){showToast(resp.detail,'error');return}
        closeModal();showToast(resp.message||'模块已保存');
        if(moduleSeqStep){
            moduleSeqStep=String(data.step_number);
            document.getElementById('ms-step-filter').value=moduleSeqStep;
        }
        await refreshModuleSequences();
    });
}
async function moveModuleSeq(id,dir){
    var item=moduleSeqItems.find(function(m){return m.id===id});
    if(!item)return;
    var rows=moduleSeqItems.filter(function(m){return m.step_number===item.step_number});
    var from=rows.indexOf(item),to=from+dir;
    if(to<0||to>=rows.length)return;
    rows.splice(to,0,rows.splice(from,1)[0]);
    await saveAllModuleSeq(rows.map(function(m,i){return Object.assign({},m,{sort_order:i+1})}));
    var up=to===rows.length-1||(dir<0&&to>0);
    document.getElementById('moveModuleSeq-'+id+'-'+(up?'up':'down'))?.focus();
}
async function saveAllModuleSeq(items){
    var modules=(items||moduleSeqItems).map(function(m){
        return {step_number:m.step_number,module_key:m.module_key,module_name:m.module_name,
            sort_order:m.sort_order,is_visible:m.is_visible,client_editable:m.client_editable};
    });
    if(!modules.length)return;
    await withBusyControls(document.getElementById('module-controls'),async function(){
        var r=await api(API_BASE+'/module-sequences/batch','PUT',{modules:modules});
        notice('ms-result',r.success?(r.message||'配置已保存。'):r.detail,r.success?'success':'error');
        if(r.success)await refreshModuleSequences();
        else renderModuleSequences();
    });
}
function updateModuleSwitch(id,changes){
    var item=moduleSeqItems.find(function(m){return m.id===id});
    if(item)return saveAllModuleSeq([Object.assign({},item,changes)]);
}
function toggleModuleSeqVisible(id,v){return updateModuleSwitch(id,{is_visible:v})}
function toggleModuleSeqEditable(id,v){return updateModuleSwitch(id,{client_editable:v})}
async function deleteModuleSeq(id){
    if(!confirm('确定删除此模块配置？'))return;
    await withBusyControls(document.getElementById('module-controls'),async function(){
        var r=await api(API_BASE+'/module-sequences/'+id,'DELETE');
        if(!r.success){notice('ms-result',r.detail,'error');return}
        notice('ms-result','已删除模块配置。','success');
        await refreshModuleSequences();
    });
}

// ═══════════════════════════════════════════════
//  步骤配置概览
// ═══════════════════════════════════════════════
var stepConfigData=[];
async function loadStepConfig(){
    var main=document.getElementById('main-content');
    main.innerHTML='<div class="page-header"><h2>🔍 步骤配置概览</h2><p>14步工作流每步的Prompt + 知识库 + 模块序列配置情况总览</p></div>'+
        '<div class="card"><div id="sc-container"><div class="empty-state">加载中...</div></div></div>';
    var current=readGuard('step-config');
    var resp=await api(API_BASE+'/step-config');
    if(!current())return;
    if(!resp||!resp.success){document.getElementById('sc-container').innerHTML=failBox(resp,'步骤配置加载失败');return}
    stepConfigData=resp.data;
    var stepNames=APP_CONFIG.steps.names.slice(1);
    var h='<table class="table-view"><thead><tr><th>步骤</th><th>名称</th><th>Prompt数</th><th>知识库条目</th><th>模块序列</th><th>状态</th></tr></thead><tbody>';
    stepConfigData.forEach(function(s,i){
        var total=s.prompt_count+s.kb_count+s.module_count,statusIcon=total>0?'✅':'⚠️',statusColor=total>0?'var(--success)':'var(--warning)';
        h+='<tr>'+
            '<td style="font-family:monospace;font-weight:700">S'+(i+1)+'</td>'+
            '<td>'+esc(stepNames[i]||'步骤'+(i+1))+'</td>'+
            '<td><span class="badge '+(s.prompt_count>0?'badge-info':'badge-warning')+'">'+s.prompt_count+'个</span></td>'+
            '<td><span class="badge '+(s.kb_count>0?'badge-info':'badge-warning')+'">'+s.kb_count+'个</span></td>'+
            '<td><span class="badge '+(s.module_count>0?'badge-info':'')+'">'+s.module_count+'个</span></td>'+
            '<td style="color:'+statusColor+'">'+statusIcon+' '+(total>0?'已配置':'待配置')+'</td>'+
            '</tr>';
    });
    h+='</tbody></table>';
    document.getElementById('sc-container').innerHTML=h;
}


// ═══════════════════════════════════════════════
//  提示词管理（增强：支持指标层级/维度）
// ═══════════════════════════════════════════════
var promptDrafts=new Map(),promptRows=new Map();
var P_LEVELS=['','一级','二级','三级'];

async function loadPrompts(){
    var main=document.getElementById('main-content');
    main.innerHTML='<div class="page-header"><h2>📝 提示词管理</h2><p>编辑各工作流步骤的Prompt模板（支持按指标层级/维度独立配置）</p></div>'+
        '<div style="display:flex;gap:8px;margin-bottom:14px;align-items:center;flex-wrap:wrap">'+
        '<label for="prompts-filter-s">步骤</label>'+
        '<select id="prompts-filter-s" style="padding:7px 11px;background:var(--card);border:1px solid var(--border);border-radius:7px;color:var(--text);font-size:0.85rem;min-width:140px">'+
        '<option value="">全部步骤</option>'+[0,1,2,3,4,5,6,7,8,9,10,11,12,13,14].map(function(i){return '<option value="'+i+'">步骤 '+i+'</option>'}).join('')+'</select>'+
        '<label for="prompts-filter-l">层级</label>'+
        '<select id="prompts-filter-l" style="padding:7px 11px;background:var(--card);border:1px solid var(--border);border-radius:7px;color:var(--text);font-size:0.85rem;min-width:100px">'+
        '<option value="">全部</option><option value="1">一级指标</option><option value="2">二级指标</option><option value="3">三级指标</option></select>'+
        '<label for="prompts-filter-d">维度</label>'+
        '<select id="prompts-filter-d" style="padding:7px 11px;background:var(--card);border:1px solid var(--border);border-radius:7px;color:var(--text);font-size:0.85rem;min-width:110px">'+
        '<option value="">全部</option><option value="决策">决策</option><option value="过程">过程</option><option value="产出">产出</option><option value="效益">效益</option></select>'+
        '<button class="btn btn-sm" onclick="toggleAllAccordions()">展开/折叠全部</button>'+
        '<button class="btn btn-primary btn-sm" onclick="showGranularPromptModal()">+ 添加提示词</button></div>'+
        '<div id="prompts-container"><div class="empty-state">加载中...</div></div>';
    var filterS=document.getElementById('prompts-filter-s');
    var filterL=document.getElementById('prompts-filter-l');
    var filterD=document.getElementById('prompts-filter-d');
    filterS.value=promptsFilterStep;filterL.value=promptsFilterLevel;filterD.value=promptsFilterDim;
    document.getElementById('prompts-container').addEventListener('input',function(event){
        var id=Number(event.target.closest('[data-prompt-id]')?.dataset.promptId);
        if(id)capturePromptDraft(id);
    });
    var applyFilter=function(){promptsFilterStep=filterS.value;promptsFilterLevel=filterL.value;promptsFilterDim=filterD.value;refreshPrompts()};
    filterS.addEventListener('change',applyFilter);filterL.addEventListener('change',applyFilter);filterD.addEventListener('change',applyFilter);
    await refreshPrompts();
}
var promptsFilterStep='',promptsFilterLevel='',promptsFilterDim='';
async function refreshPrompts(focusId){
    var params=new URLSearchParams();
    if(promptsFilterStep!=='')params.set('step_number',promptsFilterStep);
    if(promptsFilterLevel!=='')params.set('indicator_level',promptsFilterLevel);
    if(promptsFilterDim!=='')params.set('dimension',promptsFilterDim);
    var current=readGuard('prompts');
    var c=document.getElementById('prompts-container');
    if(!c)return;
    c.setAttribute('aria-busy','true');
    var resp=await api(API_BASE+'/prompts?'+params,'GET',null,{dedupe:false});
    if(!current())return;
    c.setAttribute('aria-busy','false');
    if(!resp.success){
        if(promptDrafts.size){showToast(resp.detail,'error');return}
        c.innerHTML=failBox(resp,'加载失败');return;
    }
    promptRows=new Map(resp.data.map(function(row){return [row.id,row]}));
    var hidden=Array.from(promptDrafts.keys()).filter(function(id){return !promptRows.has(id)});
    var noticeText=hidden.length?'<p class="notice warning">另有 '+hidden.length+' 份草稿未出现在当前列表中，请核对筛选条件。</p>':'';
    c.innerHTML=noticeText+(resp.data.length?resp.data.map(function(row){
        return renderPrompt(row,row.id===focusId||promptDrafts.has(row.id));
    }).join(''):'<div class="empty-state">未找到符合条件的提示词。</div>');
    if(focusId)document.getElementById('prompt-heading-'+focusId)?.focus();
}
function renderPrompt(row,open){
    var id=row.id,draft=promptDrafts.get(id),p=draft||row;
    var conflict=draft&&draft.expected_version!==row.version;
    var scope=row.scope==='indicator'?'指标匹配':'步骤通用';
    var state='<span class="badge '+(row.active?'badge-success':'badge-warning')+'">'+scope+
        (row.active?' · 生效':' · 未生效')+'</span>';
    var tags=[P_LEVELS[row.indicator_level],row.parent_indicator,row.dimension].filter(Boolean).map(function(t){
        return '<span class="badge badge-info">'+esc(t)+'</span>';
    }).join('');
    var fields='<label>名称<input id="prompt-name-'+id+'" value="'+esc(p.step_name)+'" maxlength="100"></label>';
    if(!row.is_system){
        fields+='<label>指标层级<select id="prompt-level-'+id+'">'+P_LEVELS.map(function(level,i){
            return '<option value="'+(i||'')+'" '+(Number(p.indicator_level||0)===i?'selected':'')+'>'+(level||'全部级别')+'</option>';
        }).join('')+'</select></label>'+
            '<label>上级指标<input id="prompt-parent-'+id+'" value="'+esc(p.parent_indicator)+'" maxlength="200"></label>'+
            '<label>维度<input id="prompt-dimension-'+id+'" value="'+esc(p.dimension)+'" maxlength="50"></label>';
    }
    return '<div class="step-accordion" data-prompt-id="'+id+'">'+
        '<button class="step-accordion-header" id="prompt-heading-'+id+'" aria-expanded="'+open+'" aria-controls="prompt-body-'+id+'" onclick="toggleAccordion(this)">'+
        '<strong>S'+row.step_number+'</strong><span style="flex:1">'+esc(row.step_name)+'</span>'+state+tags+
        '<span class="badge badge-info">v'+row.version+'</span><span class="muted">'+esc(formatTime(row.updated_at))+'</span></button>'+
        '<div id="prompt-body-'+id+'" class="step-accordion-body'+(open?' open':'')+'">'+
        '<div class="prompt-fields">'+fields+'</div>'+
        '<label for="prompt-'+id+'">提示词内容</label><textarea id="prompt-'+id+'" class="prompt-content">'+esc(p.prompt_content)+'</textarea>'+
        '<div class="action-row" style="margin-top:8px"><input id="changelog-'+id+'" value="'+esc(draft?.change_log)+'" aria-label="变更说明" placeholder="变更说明" style="flex:1 1 140px">'+
        '<button class="btn btn-sm" onclick="showPromptHistory('+id+')">历史</button>'+
        '<button class="btn btn-primary btn-sm" onclick="saveGranularPrompt('+id+')">保存</button>'+
        (!row.is_system?'<button class="btn btn-sm btn-danger" onclick="deleteGranularPrompt('+id+')">删除</button>':'')+
        '<button class="btn btn-sm" onclick="resetPrompt('+id+')">重置</button></div>'+
        '<div class="notice '+(conflict?'warning':'info')+'" role="status" id="prompt-status-'+id+'">'+
        (conflict?'服务器已有新版本，草稿已保留。':draft?'有未保存的更改。':'')+'</div>'+
        '<button class="btn btn-sm" id="prompt-compare-'+id+'" onclick="comparePromptDraft('+id+')" '+(conflict?'':'hidden')+'>核对服务器版本</button>'+
        (row.change_log?'<p class="muted">'+esc(row.change_log)+' (v'+row.version+')</p>':'')+'</div></div>';
}
function capturePromptDraft(id){
    var row=promptRows.get(id);
    if(!row)return;
    function read(key){return document.getElementById(key+'-'+id)?.value||''}
    var draft={
        prompt_content:read('prompt'),step_name:read('prompt-name').trim(),change_log:read('changelog').trim(),
        expected_version:promptDrafts.get(id)?.expected_version||row.version
    };
    if(!row.is_system){
        draft.indicator_level=Number(read('prompt-level'))||null;
        draft.parent_indicator=read('prompt-parent').trim()||null;
        draft.dimension=read('prompt-dimension').trim()||null;
    }
    promptDrafts.set(id,draft);
    if(document.getElementById('prompt-compare-'+id)?.hidden)notice('prompt-status-'+id,'有未保存的更改。');
    return draft;
}
async function saveGranularPrompt(id){
    var draft=capturePromptDraft(id);
    if(!draft||!draft.prompt_content.trim()||!draft.step_name){showToast('请填写名称和提示词内容。','error');return}
    await changePrompt(id,'','PUT',Object.assign({},draft,{change_log:draft.change_log||'手动更新'}));
}
async function changePrompt(id,path,method,body){
    var version=promptDrafts.get(id)?.expected_version||promptRows.get(id)?.version;
    if(!version){showToast('版本不可用，请重新加载提示词。','error');return}
    var url=API_BASE+'/prompts/'+id+path+(method==='PUT'?'':'?expected_version='+version);
    await withBusyControls(document.getElementById('prompt-body-'+id),async function(){
        var result=await api(url,method,body);
        if(!result.success){
            if(result.status===409){
                closeModal();
                var button=document.getElementById('prompt-compare-'+id);
                if(button)button.hidden=false;
            }
            notice('prompt-status-'+id,result.detail,'warning');
            showToast(result.detail,'error');return;
        }
        promptDrafts.delete(id);
        closeModal();
        showToast(result.message||(method==='DELETE'?'已删除':'已保存'));
        await refreshPrompts(id);
    });
}
function promptText(row){
    return [row.step_name,row.indicator_level?P_LEVELS[row.indicator_level]:'全部级别',row.parent_indicator||'无上级指标',
        row.dimension||'无维度',row.prompt_content].join('\n');
}
async function comparePromptDraft(id){
    var current=readGuard('dialog');
    var response=await api(API_BASE+'/prompts/'+id);
    if(!current())return;
    if(!response.success){showToast(response.detail,'error');return}
    var latest=response.data,local=promptDrafts.get(id)||promptRows.get(id);
    showModal('<h3>服务器 v'+latest.version+' 与本机内容</h3>'+
        '<p class="field-help">减号是服务器版本，增号是本机修改。保留本机内容后仍需手动保存。</p>'+
        '<div style="white-space:pre-wrap;font-family:monospace;max-height:50vh;overflow:auto">'+
        renderPromptDiff(promptText(latest),promptText(local))+'</div>'+
        '<div class="action-row"><button class="btn" onclick="closeModal()">取消</button>'+
        '<button class="btn" onclick="resolvePromptDraft('+id+','+latest.version+',false)">放弃本机修改</button>'+
        (promptDrafts.has(id)?'<button class="btn btn-primary" onclick="resolvePromptDraft('+id+','+latest.version+',true)">保留本机修改</button>':'')+'</div>');
}
async function resolvePromptDraft(id,version,keep){
    if(keep&&promptDrafts.has(id))promptDrafts.get(id).expected_version=version;
    else promptDrafts.delete(id);
    closeModal();
    await refreshPrompts(id);
}
async function deleteGranularPrompt(id){
    if(!confirm('将删除此提示词及其历史版本，本机修改也将丢失。确定继续？'))return;
    await changePrompt(id,'','DELETE');
}
function toggleAccordion(header){
    var body=header.nextElementSibling;
    if(!body)return;
    var open=!body.classList.contains('open');
    body.classList.toggle('open',open);
    header.setAttribute('aria-expanded',String(open));
}
function toggleAllAccordions(){
    var headers=Array.from(document.querySelectorAll('.step-accordion-header'));
    var opened=headers.every(function(h){return h.getAttribute('aria-expanded')==='true'});
    headers.forEach(function(h){if(h.getAttribute('aria-expanded')===String(opened))toggleAccordion(h)});
}
async function resetPrompt(id){
    if(!confirm('确定重置到系统默认提示词？本机未保存修改将被替换。'))return;
    await changePrompt(id,'/reset','POST');
}

// ══════════════════════════════════════════════════════
//  提示词版本历史（对比 + 回滚）
// ══════════════════════════════════════════════════════
async function showPromptHistory(promptId){
    var current=readGuard('dialog');
    var resp=await api(API_BASE+'/prompts/'+promptId+'/versions');
    if(!current())return;
    if(!resp||!resp.success){showToast((resp&&resp.detail)||'版本历史加载失败','error');return}
    var d=resp.data,p=d.prompt,rows=d.versions||[];

    var body=rows.length
        ? '<table class="table-view"><thead><tr><th>版本</th><th>说明</th><th>操作人</th><th>长度</th><th>时间</th><th>操作</th></tr></thead><tbody>'+
          rows.map(function(v){
              return '<tr><td><strong>v'+v.version+'</strong>'+(v.is_current?' <span class="badge badge-success">当前</span>':'')+'</td>'+
                  '<td style="font-size:.82rem">'+esc(v.change_log||'-')+'</td>'+
                  '<td style="font-size:.82rem">'+esc(v.modified_by_name||'-')+'</td>'+
                  '<td style="font-size:.78rem;color:var(--muted)">'+v.length+' 字</td>'+
                  '<td style="font-size:.78rem;color:var(--muted)">'+formatTime(v.created_at)+'</td>'+
                  '<td style="white-space:nowrap"><button class="btn btn-sm" onclick="viewPromptVersion('+promptId+','+v.version+')">对比</button>'+
                  (v.is_current?'':'<button class="btn btn-sm btn-primary" onclick="rollbackPrompt('+promptId+','+v.version+')">回滚</button>')+
                  '</td></tr>';
          }).join('')+'</tbody></table>'
        : '<div class="empty-state"><p>还没有历史版本</p><p style="font-size:.8rem;color:var(--muted)">下次保存时会先把当前内容存成快照</p></div>';

    showModal(
        '<h3 style="margin-bottom:6px">🕘 版本历史</h3>'+
        '<p style="font-size:.82rem;color:var(--muted);margin-bottom:12px">S'+p.step_number+' · '+esc(p.step_name)+'　当前 v'+p.current_version+'</p>'+
        body+
        '<div style="margin-top:14px;text-align:right"><button class="btn" onclick="closeModal()">关闭</button></div>'
    );
}

// 行级对比：掐掉公共前后缀，中间那段标成删除/新增。
// 不做完整 LCS —— 提示词经常上千行，O(n²) 会把页面卡住，而实际改动基本都是局部的。
function renderPromptDiff(oldText,newText){
    var a=String(oldText||'').split('\n'),b=String(newText||'').split('\n');
    var head=0;
    while(head<a.length&&head<b.length&&a[head]===b[head])head++;
    var ta=a.length-1,tb=b.length-1;
    while(ta>=head&&tb>=head&&a[ta]===b[tb]){ta--;tb--}

    function block(lines,mark,style){
        var LIMIT=120,out='';
        lines.slice(0,LIMIT).forEach(function(l){
            out+='<div style="'+style+'"><span style="opacity:.55;user-select:none">'+mark+' </span>'+esc(l||' ')+'</div>';
        });
        if(lines.length>LIMIT){
            out+='<div style="color:var(--muted);padding:2px 0">… 省略 '+(lines.length-LIMIT)+' 行</div>';
        }
        return out;
    }

    var html='';
    if(head>0)html+=block(a.slice(0,head),' ','color:var(--muted)');
    var removed=a.slice(head,ta+1),added=b.slice(head,tb+1);
    html+=block(removed,'−','background:var(--danger-bg);color:var(--danger-fg)');
    html+=block(added,'+','background:var(--success-bg);color:var(--success-fg)');
    if(tb<b.length-1)html+=block(b.slice(tb+1),' ','color:var(--muted)');
    if(!removed.length&&!added.length)html='<div style="color:var(--muted)">这两版内容一致</div>';
    return html;
}

async function viewPromptVersion(promptId,version){
    var current=readGuard('dialog');
    var r=await api(API_BASE+'/prompts/'+promptId+'/versions/'+version);
    if(!current())return;
    if(!r||!r.success){showToast((r&&r.detail)||'版本内容加载失败','error');return}
    var d=r.data;
    showModal(
        '<h3 style="margin-bottom:6px">v'+version+' ↔ 当前 v'+d.current_version+'</h3>'+
        '<p style="font-size:.8rem;color:var(--muted);margin-bottom:10px">红色是 v'+version+' 里有、当前没有的；绿色是当前新增的</p>'+
        '<div style="max-height:52vh;overflow:auto;background:var(--card);border:1px solid var(--border);border-radius:8px;padding:10px;font-family:monospace;font-size:.76rem;line-height:1.55;white-space:pre-wrap;word-break:break-word">'+
        renderPromptDiff(d.prompt_content,d.current_content)+'</div>'+
        '<div style="margin-top:14px;display:flex;gap:8px;justify-content:flex-end">'+
        '<button class="btn" onclick="showPromptHistory('+promptId+')">返回列表</button>'+
        '<button class="btn btn-primary" onclick="rollbackPrompt('+promptId+','+version+')">回滚到 v'+version+'</button></div>'
    );
}

async function rollbackPrompt(promptId,version){
    if(!confirm('回滚至 v'+version+'？已保存的当前版本会保留在历史中，本机未保存的修改将被替换。'))return;
    await changePrompt(promptId,'/rollback/'+version,'POST');
}
function showGranularPromptModal(){
    showModal('<h3 style="margin-bottom:12px">添加细粒度提示词</h3>'+
        '<div class="form-row"><div><label>步骤编号</label><select id="gp-step">'+[0,1,2,3,4,5,6,7,8,9,10,11,12,13,14].map(function(i){return '<option value="'+i+'">步骤 '+i+'</option>'}).join('')+'</select></div><div><label>指标层级（可选）</label><select id="gp-level"><option value="">全部级别</option><option value="1">一级指标</option><option value="2">二级指标</option><option value="3">三级指标</option></select></div></div>'+
        '<label>步骤名称</label><input id="gp-name" placeholder="如: 指标体系构建-一级指标">'+
        '<div class="form-row"><div><label>上级指标（可选）</label><input id="gp-parent" placeholder="如: 决策类"></div><div><label>维度（步骤11用）</label><select id="gp-dim"><option value="">无</option><option value="决策">决策</option><option value="过程">过程</option><option value="产出">产出</option><option value="效益">效益</option></select></div></div>'+
        '<label>Prompt内容</label><textarea id="gp-content" placeholder="输入提示词内容..." style="min-height:120px"></textarea>'+
        '<label>变更说明</label><input id="gp-clog" placeholder="初始创建">'+
        '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px"><button class="btn" onclick="closeModal()">取消</button><button class="btn btn-primary" onclick="saveNewGranularPrompt()">保存</button></div>');
}
async function saveNewGranularPrompt(){
    var data={step_number:parseInt(document.getElementById('gp-step').value),step_name:document.getElementById('gp-name').value.trim(),prompt_content:document.getElementById('gp-content').value.trim(),indicator_level:document.getElementById('gp-level').value?parseInt(document.getElementById('gp-level').value):null,parent_indicator:document.getElementById('gp-parent').value.trim()||null,dimension:document.getElementById('gp-dim').value||null,change_log:document.getElementById('gp-clog').value.trim()||'初始创建'};
    if(!data.step_name||!data.prompt_content){showToast('请填写名称和内容','error');return}
    await withBusyControls(document.getElementById('current-modal'),async function(){
        var resp=await api(API_BASE+'/prompts/granular','POST',data);
        if(!resp.success){showToast(resp.detail||'创建失败','error');return}
        closeModal();
        showToast(resp.message||'提示词已创建');
        await refreshPrompts(resp.data?.id);
    });
}

// ═══════════════════════════════════════
// ══════════════════════════════════════════════════════
//  系统健康
// ══════════════════════════════════════════════════════
var healthTimer=null;

function healthMeta(level){
    if(level==='ok')return{color:'var(--success-strong)',dot:'#22c55e',text:'正常'};
    if(level==='warn')return{color:'var(--warning-fg)',dot:'#f59e0b',text:'注意'};
    return{color:'var(--danger)',dot:'#ef4444',text:'异常'};
}

function healthDetailRows(detail){
    if(!detail||typeof detail!=='object')return'';
    var rows='';
    Object.keys(detail).forEach(function(k){
        var v=detail[k];
        if(v===null||v===undefined||v==='')return;
        var text;
        if(typeof v==='object')text=JSON.stringify(v);
        else if(typeof v==='boolean')text=v?'是':'否';
        else text=String(v);
        rows+='<div style="display:flex;gap:10px;padding:3px 0;font-size:.78rem;border-top:1px dashed var(--border)">'+
              '<span style="color:var(--muted);min-width:110px">'+esc(k)+'</span>'+
              '<span style="flex:1;word-break:break-all">'+esc(text)+'</span></div>';
    });
    return rows;
}

function renderHealthBody(data){
    var m=healthMeta(data.overall);
    var h='<div class="card" style="margin-bottom:16px;border:2px solid '+m.color+'">'+
        '<div style="display:flex;align-items:center;gap:10px">'+
        '<span style="width:12px;height:12px;border-radius:50%;background:'+m.dot+';box-shadow:0 0 8px '+m.dot+'"></span>'+
        '<strong style="font-size:1.05rem">总体 '+m.text+'</strong>'+
        '<span style="flex:1;font-size:.8rem;color:var(--muted)">检查于 '+formatTime(data.checked_at)+'</span>'+
        '<button class="btn btn-sm" onclick="refreshSystemHealth()">↻ 刷新</button></div></div>';

    h+='<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:14px">';
    data.checks.forEach(function(c){
        var cm=healthMeta(c.level);
        h+='<div class="card" style="border-left:4px solid '+cm.color+'">'+
           '<div style="display:flex;align-items:center;gap:8px;margin-bottom:8px">'+
           '<span style="width:8px;height:8px;border-radius:50%;background:'+cm.dot+'"></span>'+
           '<strong style="flex:1">'+esc(c.label)+'</strong>'+
           '<span class="badge" style="background:'+cm.dot+'1f;color:'+cm.color+'">'+cm.text+'</span></div>'+
           '<div style="font-size:.86rem;margin-bottom:8px;word-break:break-all">'+esc(c.summary)+'</div>'+
           healthDetailRows(c.detail)+
           '</div>';
    });
    h+='</div>';
    return h;
}

async function refreshSystemHealth(){
    var body=document.getElementById('health-body');
    if(!body)return;
    var current=readGuard('health');
    var resp=await api(API_BASE+'/system-health');
    if(!current())return;
    if(!resp||!resp.success){body.innerHTML=failBox(resp,'健康检查失败');return}
    body.innerHTML=renderHealthBody(resp.data);
}

async function loadSystemHealth(){
    if(healthTimer){clearInterval(healthTimer);healthTimer=null}
    var main=document.getElementById('main-content');
    main.innerHTML='<div class="page-header"><h2>🩺 系统健康</h2>'+
        '<p>数据库、磁盘、工作流、LLM 配置与后台任务的即时状态</p></div>'+
        '<div id="health-body"><div class="empty-state">检查中...</div></div>';
    var version=pageVersion;
    await refreshSystemHealth();
    if(version!==pageVersion)return;
    // 停在健康页时每 30 秒自刷一次；切走就自己停，避免后台空转
    healthTimer=setInterval(function(){
        if(currentPage!=='system-health'){clearInterval(healthTimer);healthTimer=null;return}
        if(document.hidden)return;
        refreshSystemHealth();
    },30000);
}

//  文件管理页面
// ═══════════════════════════════════════
async function loadFileManagement(){
    var c=document.getElementById('main-content');
    c.innerHTML='<div class="page-header"><h2>📂 文件管理</h2><p>查看系统文件存储统计与保留策略</p></div><div id="file-stats-content" style="text-align:center;padding:40px;color:var(--muted)">加载中...</div>';
    try{
        var current=readGuard('file-stats');
        var d=await api(API_BASE+'/file-stats','GET');
        if(!current())return;
        if(!d||!d.success||!d.data){c.innerHTML='<div class="page-header"><h2>📂 文件管理</h2></div>'+failBox(d,'文件统计加载失败');return}
        var s=d.data;
        var h='<div class="page-header"><h2>📂 文件管理</h2><p>当前保留天数为 <strong>'+esc(s.retention_days)+'</strong>，可在数据清理页预览到期范围。</p></div>';
        // 总览卡片
        h+='<div class="dashboard-grid">';
        h+='<div class="stat-card"><div class="value">'+s.total_files+'</div><div class="label">文件总数</div></div>';
        h+='<div class="stat-card"><div class="value">'+s.total_size_mb+'</div><div class="label">总容量 (MB)</div></div>';
        h+='<div class="stat-card"><div class="value">'+s.expiring_in_90_days+'</div><div class="label">90天内到期</div></div>';
        h+='<div class="stat-card"><div class="value">'+s.retention_days+'</div><div class="label">保留天数</div></div>';
        h+='</div>';
        // 按类型统计
        h+='<div class="content-panel"><div class="panel-title">按文件类型统计</div><div class="panel-content"><table class="table-view"><thead><tr><th>类型</th><th>数量</th><th>容量 (MB)</th></tr></thead><tbody>';
        for(var i=0;i<(s.by_type||[]).length;i++){var t=s.by_type[i];h+='<tr><td>'+esc(t.type)+'</td><td>'+t.count+'</td><td>'+t.size_mb+'</td></tr>'}
        h+='</tbody></table></div></div>';
        // 按上传类别统计
        if(s.by_upload_type&&s.by_upload_type.length){
            h+='<div class="content-panel"><div class="panel-title">按上传类别统计</div><div class="panel-content"><table class="table-view"><thead><tr><th>类别</th><th>数量</th></tr></thead><tbody>';
            for(var i=0;i<s.by_upload_type.length;i++){var u=s.by_upload_type[i];h+='<tr><td>'+esc(u.type)+'</td><td>'+u.count+'</td></tr>'}
            h+='</tbody></table></div></div>';
        }
        c.innerHTML=h;
    }catch(e){c.innerHTML='<div class="page-header"><h2>📂 文件管理</h2></div><div class="empty-state">加载失败: '+esc(e.message||'')+'</div>'}
}

// ═══════════════════════════════════════
//  数据清理页面
// ═══════════════════════════════════════
var cleanupBusy=false;
async function loadCleanupPage(){
    var c=document.getElementById('main-content');
    c.innerHTML='<div class="page-header"><h2>数据清理</h2><p>先按保留天数核对范围，确认后才会删除记录和关联文件。</p></div>'+
        '<section class="content-panel" id="cleanup-controls"><h3 class="panel-title">到期数据</h3>'+
        '<div class="action-row"><label for="cleanup-days">保留天数</label>'+
        '<input id="cleanup-days" type="number" min="1" max="365" step="1" value="90" required>'+
        '<button class="btn" onclick="previewCleanup()">更新预览</button>'+
        '<button class="btn" onclick="previewCleanup(30)">预览 30 天</button>'+
        '<button class="btn" onclick="previewCleanup(90)">预览 90 天</button></div>'+
        '<div id="cleanup-preview" role="status"></div>'+
        '<div class="action-row"><button class="btn btn-danger" id="cleanup-exec-btn" onclick="executeCleanup()">复核并清理</button>'+
        '<span class="muted">删除无法撤销，重要文件请先导出。</span></div>'+
        '<div class="notice" id="cleanup-result" role="status"></div>'+
        '<hr style="border:0;border-top:1px solid var(--border);margin:18px 0">'+
        '<h3 class="panel-title">长时间未完成的工作流</h3>'+
        '<button class="btn btn-danger" onclick="cleanupStuckWorkflows()">处理卡住的工作流</button>'+
        '<span class="muted"> 只标记超过 24 小时的异常任务。</span></section>';
    document.getElementById('cleanup-days').addEventListener('input',function(){
        document.getElementById('cleanup-preview').textContent='天数已更改，请重新预览。';
    });
    await previewCleanup(null);
}
function retentionDays(days){
    var input=document.getElementById('cleanup-days');
    var n=Number(days===undefined?input.value:days);
    if(!Number.isInteger(n)||n<1||n>365){
        notice('cleanup-result','请输入 1 至 365 之间的整数天数。','error');
        input.focus();
        return;
    }
    input.value=String(n);
    return n;
}

async function runCleanup(action){
    if(cleanupBusy)return;
    cleanupBusy=true;
    notice('cleanup-result','');
    try{
        await withBusyControls(document.getElementById('cleanup-controls'),action);
    }finally{cleanupBusy=false}
}
async function fetchCleanupPlan(days){
    var box=document.getElementById('cleanup-preview');
    box.textContent='正在核对到期记录…';
    var url=API_BASE+'/cleanup/preview'+(days===null?'':'?retention_days='+days);
    var r=await api(url,'GET',null,{dedupe:false});
    var p=r.data;
    if(!r.success||!p?.plan_id||!Number.isInteger(p.retention_days)||p.retention_days<1||p.retention_days>365||
        (days!==null&&p.retention_days!==days)){
        box.innerHTML=failBox(r,'未获取匹配当前天数的预览，请重新核对。');
        return null;
    }
    document.getElementById('cleanup-days').value=String(p.retention_days);
    box.innerHTML='<p class="field-help">保留 '+p.retention_days+' 天，截止 '+esc(formatTime(p.cutoff_date))+'</p>'+
        '<div class="dashboard-grid">'+statCard2('到期工作流',Number(p.expired_sessions||0))+
        statCard2('关联文件',Number(p.expired_files||0))+statCard2('到期报告',Number(p.expired_reports||0))+
        statCard2('预计释放 (MB)',Number(p.estimated_disk_mb||0))+'</div>';
    return p;
}

async function previewCleanup(days){
    if(cleanupBusy)return;
    if(days!==null&&!retentionDays(days))return;
    await runCleanup(function(){return fetchCleanupPlan(days===null?null:Number(document.getElementById('cleanup-days').value))});
}

async function executeCleanup(days){
    if(cleanupBusy)return;
    var n=retentionDays(days);
    if(!n)return;
    await runCleanup(async function(){
        // 不能复用上次展示的预览，范围和版本须来自本次确认。
        var p=await fetchCleanupPlan(n);
        if(!p||pwdGateOpen)return;
        if(!confirm('保留 '+n+' 天，截止 '+formatTime(p.cutoff_date)+'。\n将清理 '+
            (p.expired_sessions||0)+' 条工作流、'+(p.expired_files||0)+' 个文件及相关记录。\n操作无法撤销，确定继续？'))return;
        notice('cleanup-result','正在执行清理，请勿重复提交。');
        var r=await api(API_BASE+'/cleanup/execute','POST',{retention_days:n,plan_id:p.plan_id},{long:true});
        if(!r.success){
            if(r.status===409){
                notice('cleanup-result',(r.detail||'清理范围已变化')+'。请重新核对并确认。','warning');
                await fetchCleanupPlan(n);
            }else notice('cleanup-result',r.detail||'执行失败，请先核对最新范围。','error');
            return;
        }
        var d=r.data,errors=d.errors||[];
        var msg='数据库已清理 '+(d.deleted_sessions||0)+' 条工作流，删除 '+(d.deleted_files||0)+' 个文件，释放 '+
            (Number(d.freed_disk_bytes||0)/1048576).toFixed(2)+' MB。';
        if(errors.length)msg+='\n部分文件或缓存需人工检查，共 '+errors.length+' 项。\n'+errors.join('\n');
        notice('cleanup-result',msg,errors.length?'warning':'success');
        showToast(errors.length?'清理已提交，部分文件需检查':'清理完成',errors.length?'error':'success');
        await fetchCleanupPlan(n);
    });
}
async function cleanupStuckWorkflows(){
    if(cleanupBusy||!confirm('确定将超过 24 小时未完成的异常工作流标记为失败？'))return;
    await runCleanup(async function(){
        var r=await api(API_BASE+'/cleanup/fix-failed?max_age_hours=24','POST');
        if(!r.success){notice('cleanup-result',r.detail||'操作失败','error');return}
        notice('cleanup-result','已处理 '+r.data.cleaned_count+' 个工作流。','success');
        var n=Number(document.getElementById('cleanup-days').value);
        if(Number.isInteger(n)&&n>=1&&n<=365)await fetchCleanupPlan(n);
    });
}
// ══════════════════════════════════════════════════════
//  审计导出 / 通知批量撤回 / 知识库批量导入
// ══════════════════════════════════════════════════════

// 读取文件名和条数时需要保留响应头，仍然走统一鉴权和刷新。
async function downloadCsv(url,fallbackName){
    var resp;
    try{
        resp=await WBApi.raw('GET',url,null,{long:true,dedupe:false});
    }catch(e){
        showToast('导出失败，'+e.message,'error');return;
    }
    if(!resp.ok){
        var detail='HTTP '+resp.status;
        try{var body=await resp.json();if(body&&body.detail)detail=body.detail}catch(e){}
        showToast('导出失败：'+detail,'error');return;
    }
    var blob=await resp.blob();
    var cd=resp.headers.get('Content-Disposition')||'';
    var m=/filename="([^"]+)"/.exec(cd);
    var name=m?m[1]:fallbackName;
    var objUrl=URL.createObjectURL(blob);
    var a=document.createElement('a');
    a.href=objUrl;a.download=name;a.click();
    URL.revokeObjectURL(objUrl);

    var rows=resp.headers.get('X-Export-Rows'),total=resp.headers.get('X-Export-Total');
    if(rows&&total&&Number(total)>Number(rows)){
        showToast('已导出 '+rows+' 条（共 '+total+' 条命中，已达单次上限）');
    }else if(rows){
        showToast('已导出 '+rows+' 条');
    }else{
        showToast('已导出');
    }
}

function exportAuditCsv(){
    var p=new URLSearchParams();
    if(auditAction)p.set('action',auditAction);
    if(auditUserId)p.set('user_id',auditUserId);
    var qs=p.toString();
    downloadCsv(API_BASE+'/audit-logs/export'+(qs?'?'+qs:''),'audit_logs.csv');
}

// ── 通知批量撤回 ──
function toggleAllNotifs(checked){
    var boxes=document.querySelectorAll('.notif-check');
    for(var i=0;i<boxes.length;i++)boxes[i].checked=checked;
}

function selectedNotifIds(){
    var boxes=document.querySelectorAll('.notif-check:checked');
    var ids=[];
    for(var i=0;i<boxes.length;i++)ids.push(Number(boxes[i].getAttribute('data-nid')));
    return ids;
}

async function withdrawSelectedNotifications(){
    var ids=selectedNotifIds();
    if(!ids.length){showToast('请先勾选要撤回的通知','error');return}
    if(!confirm('确认撤回选中的 '+ids.length+' 条通知？撤回后所有客户端将不可见。'))return;
    var r=await api(API_BASE+'/notifications/batch-withdraw','POST',{ids:ids});
    if(r&&r.success){showToast(r.message);refreshNotifHistory()}
    else{showToast((r&&r.detail)||'撤回失败','error')}
}

// ── 知识库批量导入 ──
// 前端解析文件：CSV 的引号规则和编码（Excel 导出的常是 GBK）在后端处理起来更麻烦，
// 而且解析完就是一份 JSON，接口保持简单。
function parseCsv(text){
    var rows=[],row=[],cell='',inQuote=false;
    for(var i=0;i<text.length;i++){
        var ch=text[i];
        if(inQuote){
            if(ch==='"'){
                if(text[i+1]==='"'){cell+='"';i++;}
                else{inQuote=false;}
            }else{cell+=ch}
        }else{
            if(ch==='"')inQuote=true;
            else if(ch===','){row.push(cell);cell='';}
            else if(ch==='\n'){row.push(cell);rows.push(row);row=[];cell='';}
            else if(ch!=='\r'){cell+=ch}
        }
    }
    if(cell!==''||row.length){row.push(cell);rows.push(row)}
    return rows.filter(function(r){
        return r.some(function(c){return String(c).trim()!==''});
    });
}

function normalizeKbItem(raw){
    raw=raw||{};
    function num(v){
        if(v===null||v===undefined||v==='')return null;
        var n=parseInt(v,10);
        return isNaN(n)?null:n;
    }
    function bool(v){
        if(v===undefined||v===null||v==='')return true;
        return v===true||v===1||v==='1'||v==='true'||v==='是';
    }
    // 先 trim 再判空：只写了空格格的分类要变成「没填」，而不是留一个空串
    var category=String(raw.category==null?'':raw.category).trim();
    return {
        name:String(raw.name==null?'':raw.name).trim(),
        content:String(raw.content==null?'':raw.content).trim(),
        category:category===''?null:category,
        parent_indicator:String(raw.parent_indicator??'').trim()||null,
        step_number:num(raw.step_number),
        indicator_level:num(raw.indicator_level),
        is_active:bool(raw.is_active)
    };
}

var KB_CSV_ALIAS={
    name:['名称','name','title','标题'],
    content:['内容','content','正文'],
    category:['分类','category','类别'],
    step_number:['步骤','step','step_number','step_no'],
    indicator_level:['层级','级别','level','indicator_level'],
    parent_indicator:['上级指标','上级指标名称','parent_indicator'],
    is_active:['启用','active','is_active','状态']
};

function parseKnowledgeImport(text){
    var raw=String(text||'').replace(/^\uFEFF/,'').trim();
    if(!raw)return [];

    if(raw[0]==='['||raw[0]==='{'){
        var data=JSON.parse(raw);
        if(!Array.isArray(data))data=data.items||data.list||[];
        return data.map(normalizeKbItem);
    }

    var rows=parseCsv(raw);
    if(!rows.length)return [];

    var header=rows[0].map(function(h){return String(h).trim().toLowerCase()});
    var map={};
    Object.keys(KB_CSV_ALIAS).forEach(function(key){
        var idx=-1;
        for(var i=0;i<header.length;i++){
            if(KB_CSV_ALIAS[key].indexOf(header[i])>=0){idx=i;break}
        }
        if(idx>=0)map[key]=idx;
    });

    var hasHeader=Object.keys(map).length>0;
    var body=hasHeader?rows.slice(1):rows;
    if(!hasHeader)map={name:0,content:1,category:2,step_number:3};

    function pick(r,key){
        var i=map[key];
        return i===undefined?null:r[i];
    }
    return body.map(function(r){
        return normalizeKbItem({
            name:pick(r,'name'),content:pick(r,'content'),category:pick(r,'category'),
            step_number:pick(r,'step_number'),indicator_level:pick(r,'indicator_level'),
            parent_indicator:pick(r,'parent_indicator'),
            is_active:pick(r,'is_active')
        });
    });
}

function decodeImportBuffer(buffer){
    var utf8=new TextDecoder('utf-8',{fatal:false}).decode(buffer);
    if(utf8.indexOf('\uFFFD')<0)return utf8;
    // Excel 另存的 CSV 在中文 Windows 上默认是 GBK，直接用 UTF-8 读会满屏乱码
    try{return new TextDecoder('gbk').decode(buffer)}catch(e){return utf8}
}

function loadKnowledgeBulkFile(input){
    var file=input.files&&input.files[0];
    if(!file)return;
    var current=readGuard('kb-file');
    var reader=new FileReader();
    reader.onerror=function(){if(current()&&input.isConnected)showToast('文件读取失败，请重新选择。','error')};
    reader.onload=function(){
        if(!current()||!input.isConnected)return;
        var text=decodeImportBuffer(reader.result);
        document.getElementById('kb-bulk-text').value=text;
        previewKnowledgeBulk();
    };
    reader.readAsArrayBuffer(file);
}

function previewKnowledgeBulk(){
    var info=document.getElementById('kb-bulk-info');
    if(!info)return;
    var raw=document.getElementById('kb-bulk-text').value;
    try{
        var items=parseKnowledgeImport(raw);
        var empty=items.filter(function(it){return !it.name||!it.content}).length;
        info.style.color='var(--muted)';
        info.textContent='解析到 '+items.length+' 条'+(empty?('，其中 '+empty+' 条缺少名称或内容（会被跳过）'):'');
    }catch(e){
        info.style.color='var(--danger)';
        info.textContent='解析失败：'+(e.message||e);
    }
}

function showKnowledgeBulkModal(){
    showModal(
        '<h3 style="margin-bottom:6px">📥 批量导入知识库</h3>'+
        '<p style="font-size:.82rem;color:var(--muted);margin-bottom:10px">'+
        '支持 JSON 数组或 CSV，编码可用 UTF-8 或 GBK。CSV 表头可用「名称,内容,分类,步骤,层级,上级指标」，仅名称和内容必填。</p>'+
        '<input type="file" id="kb-bulk-file" accept=".json,.csv,.txt" onchange="loadKnowledgeBulkFile(this)" style="margin-bottom:8px">'+
        '<textarea id="kb-bulk-text" placeholder="也可以直接粘贴 JSON 或 CSV..." style="min-height:160px;font-family:ui-monospace,Consolas,monospace;font-size:.78rem" oninput="previewKnowledgeBulk()"></textarea>'+
        '<label style="display:flex;align-items:center;gap:6px;font-size:.84rem;margin-bottom:6px">'+
        '<input type="checkbox" id="kb-bulk-skip" checked style="width:auto">跳过同名条目</label>'+
        '<p id="kb-bulk-info" style="font-size:.8rem;color:var(--muted);min-height:18px"></p>'+
        '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:8px">'+
        '<button class="btn" onclick="closeModal()">取消</button>'+
        '<button class="btn btn-primary" id="kb-bulk-submit" onclick="doKnowledgeBulkImport()">导入</button></div>'
    );
}

async function doKnowledgeBulkImport(){
    var text=document.getElementById('kb-bulk-text').value;
    var info=document.getElementById('kb-bulk-info');
    var skip=document.getElementById('kb-bulk-skip').checked;
    var items;
    try{
        items=parseKnowledgeImport(text);
    }catch(e){
        info.style.color='var(--danger)';
        info.textContent='解析失败：'+(e.message||e);
        return;
    }
    items=items.filter(function(it){return it.name&&it.content});
    if(!items.length){showToast('没有可导入的条目','error');return}
    if(items.length>500){showToast('一次最多导入 500 条，请拆分文件','error');return}

    var btn=document.getElementById('kb-bulk-submit');
    btn.disabled=true;btn.textContent='导入中...';
    var r=await api(API_BASE+'/knowledge/bulk','POST',{items:items,skip_existing:skip});
    btn.disabled=false;btn.textContent='导入';

    if(!r||!r.success){
        info.style.color='var(--danger)';
        info.textContent=(r&&r.detail)||'导入失败';
        return;
    }
    var d=r.data||{};
    var extra='';
    if(d.failed&&d.failed.length){
        extra='\n失败行：'+d.failed.slice(0,5).map(function(f){
            return '第'+f.row+'行('+(f.name||'无名')+') '+f.error;
        }).join('；')+(d.failed.length>5?('…共 '+d.failed.length+' 条'):'');
    }
    info.style.color=extra?'var(--warning-fg)':'var(--success-strong)';
    info.textContent=(r.message||'导入完成')+extra;
    showToast(r.message||'导入完成',extra?'error':'success');
    refreshKnowledge();
}
