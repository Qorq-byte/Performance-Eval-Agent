/* 登录、注册和首页脚本使用真实页面引用，测试不访问外部资源、真实账号或数据库。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const read = file => fs.readFileSync(join(__dirname,'../frontend',file),'utf8');
const ok = data => Response.json({ success:true,data });
const fail = (status,detail) => Response.json({detail},{status});
const account = {user_id:5,username:'用户五',role:'user',access_token:'temporary',refresh_token:'refresh'};
const event = {preventDefault(){}};
function storage(initial) {
    const items = new Map(Object.entries(initial||{}));
    return { getItem:k=>items.get(k)??null,setItem:(k,v)=>items.set(k,String(v)),removeItem:k=>items.delete(k) };
}
function mount({page='login/index.html',search='',route=()=>ok(account),local={},session={}}={}){
    const source=read(page), dom=new Map(),calls=[];
    const get=id=>dom.get(id);
    const listeners={};
    function create(tag) {
        const classes=new Set();
        return {
            tagName:tag.toUpperCase(),textContent:'',value:'',disabled:false,checked:false,style:{},dataset:{},listeners:{},
            classList:{
                contains:name=>classes.has(name),add:name=>classes.add(name),remove:name=>classes.delete(name),
                toggle:(name,v)=>v?classes.add(name):classes.delete(name)
            },
            querySelector:()=>null,querySelectorAll:()=>[],
            setAttribute(name,value){this[name]=String(value)},removeAttribute(name){delete this[name]},
            getAttribute(name){return this[name]??null},
            addEventListener(name,fn){this.listeners[name]=fn}, focus(){doc.activeElement=this},
            getBoundingClientRect(){return {left:0,top:0,width:30,height:30}}
        };
    }
    for(const [raw,tag,id] of source.matchAll(/<(\w+)\b[^>]*\bid="([^"]+)"[^>]*>/g)){
        const node=create(tag);
        node.id=id;
        node.type=raw.match(/type="([^"]+)"/)?.[1];
        node.className=raw.match(/class="([^"]+)"/)?.[1]||'';
        for(const name of node.className.split(' '))node.classList.add(name);
        dom.set(id,node);
    }
    const doc={...create('document'),body:create('body'),documentElement:create('html'),getElementById:get};
    const ctx={
        console,document:doc, URL, URLSearchParams, Headers, FormData, AbortController, TextDecoder,
        location:{pathname:page.startsWith('login')?'/login':'/',search,hash:'',href:'',replace(value){this.href=value}},
        localStorage:storage(local),sessionStorage:storage(session),
        addEventListener:(type,fn)=>{listeners[type]=fn},
        requestAnimationFrame:fn=>fn(),setInterval(){},setTimeout(fn,ms){if(ms<2000)queueMicrotask(fn)},clearTimeout(){},
        matchMedia:()=>({matches:false,addEventListener(){}}),
        async fetch(url,init){
            calls.push({url,headers:init.headers,body:JSON.parse(init.body||'null')});
            return route(url,init);
        }
    };
    ctx.window=ctx;
    vm.createContext(ctx);
    for(const [,src,inline] of source.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)){
        const file=src.match(/src="\/static\/([^"]+)"/)?.[1];
        if(file||inline.trim())vm.runInContext(file?read(file):inline,ctx);
    }
    function login(){
        get('loginUsername').value=' 用户五 ';
        get('loginPassword').value='Demo.pass123';
        return ctx.handleLogin(event);
    }
    return {ctx,get,login,calls,listeners};
}

test('登录与注册不依赖外网脚本，注册入口打开正确标签，密码明文切换可逆',()=>{
    const p=mount({search:'?tab=register'});
    assert.ok(p.get('registerForm').classList.contains('active'));
    assert.equal(p.get('tabRegister').getAttribute('aria-selected'),'true');
    const toggle=p.get('regPasswordToggle');
    p.ctx.togglePassword('regPassword',toggle);
    assert.equal(p.get('regPassword').type,'text');
    assert.equal(toggle.getAttribute('aria-pressed'),'true');
    p.ctx.togglePassword('regPassword',toggle);
    assert.equal(p.get('regPassword').type,'password');
    p.ctx.togglePassword('regPassword',toggle);
    p.ctx.switchTab('login');
    assert.equal(p.get('regPassword').type,'password');
    assert.doesNotMatch(read('login/index.html'),/<script src="https?:/);
});
test('临时登录只使用会话存储，不携带旧凭据并清空历史身份',async()=>{
    const p=mount({local:{token:'other',access_token:'other',user:'other',refresh_token:'old','admin_theme':'dark'}});
    await p.login();
    assert.deepEqual(p.calls[0].body,{username:'用户五',password:'Demo.pass123'});
    assert.equal(p.calls[0].headers.Authorization,undefined);
    assert.equal(p.ctx.localStorage.getItem('token'),null);
    assert.equal(p.ctx.localStorage.getItem('admin_theme'),'dark');
    assert.equal(p.ctx.WBApi.getToken(),'temporary');
    assert.equal(p.ctx.location.href,'/client');
});
test('记住账号和站内跳转，含问卷会话、版本参数和锚点',async()=>{
    const target='/questionnaire?session=demo&version=3#start';
    const p=mount({search:'?next='+encodeURIComponent(target),session:{token:'other'}});
    p.get('rememberMe').checked=true;
    await p.login();
    assert.equal(p.ctx.localStorage.getItem('token'),'temporary');
    assert.equal(p.ctx.sessionStorage.getItem('token'),null);
    assert.equal(p.ctx.location.href,target);
});
test('角色和初始密码决定许可页面，拒绝跨域、管理端越权及无效地址',async()=>{
    for(const [role,must,requested,expected] of [
        ['user',false,'//example.invalid','/client'],['user',false,'https://example.invalid','/client'],
        ['user',false,'/admin/#users','/client'],['user',false,'/admin?tab=users','/client'],
        ['user',true,'/report?session=demo','/client/#settings'],['admin',true,'/client','/admin'],
        ['admin',false,'','/admin'],['admin',false,'/admin#users','/admin#users'],
        ['admin',false,'/workflow?session=abc','/workflow?session=abc']
    ]){
        const p=mount({search:'?redirect='+encodeURIComponent(requested),route:()=>ok({...account,role,must_change_password:must})});
        await p.login();
        assert.equal(p.ctx.location.href,expected,requested);
    }
});
test('错误密码原样显示，匿名 401 不会刷新旧会话',async()=>{
    const p=mount({route:()=>fail(401,'用户名或密码错误'),local:{token:'existing',refresh_token:'other'}});
    await p.login();
    assert.equal(p.calls.length,1);
    assert.equal(p.ctx.localStorage.getItem('token'),'existing');
    assert.equal(p.get('loginBtn').disabled,false);
    assert.match(p.get('loginError').textContent,/用户名或密码错误/);
    assert.equal(p.ctx.location.href,'');
});
test('提交中防止双发和切换注册，成功后继续锁定直至跳转',async()=>{
    let finish;
    const p=mount({route:()=>new Promise(r=>{finish=r})});
    const pending=p.login();
    const duplicate=p.login();
    p.ctx.switchTab('register');
    assert.equal(p.get('loginBtn').disabled,true);
    assert.equal(p.calls.length,1);
    assert.ok(p.get('loginForm').classList.contains('active'));
    finish(ok(account));
    await Promise.all([pending,duplicate]);
    assert.equal(p.get('loginBtn').disabled,true);
});
test('注册校验账户及密码，失败保留已填内容，成功清空口令且自动填回用户名',async()=>{
    let retry=false;
    const p=mount({search:'?tab=register',route:()=>retry?ok({username:'注册测试'}):fail(400,'用户名已存在')});
    p.get('regUsername').value='a';
    p.get('regPassword').value=p.get('regConfirmPassword').value='abc';
    await p.ctx.handleRegister(event);
    p.get('regPassword').value=p.get('regConfirmPassword').value='Abcdefgh！';
    await p.ctx.handleRegister(event);
    assert.equal(p.calls.length,0);
    p.get('regUsername').value='注册测试';
    p.get('regConfirmPassword').value='no';
    await p.ctx.handleRegister(event);
    assert.equal(p.calls.length,0);
    p.get('regConfirmPassword').value=p.get('regPassword').value;
    p.get('loginPassword').value='previous';
    await p.ctx.handleRegister(event);
    assert.match(p.get('registerError').textContent,/已存在/);
    assert.equal(p.get('regUsername').value,'注册测试');
    retry=true;
    await p.ctx.handleRegister(event);
    assert.equal(p.calls.at(-1).url,'/api/auth/register');
    assert.deepEqual(p.calls.at(-1).body,{username:'注册测试',password:'Abcdefgh！'});
    assert.equal(p.get('loginUsername').value,'注册测试');
    for (const id of ['loginPassword','regPassword','regConfirmPassword'])assert.equal(p.get(id).value,'');
    assert.ok(p.get('loginForm').classList.contains('active'));
    assert.equal(p.ctx.WBApi.getToken(),'');
});
test('首页无需外网可用，移动菜单支持 Escape 和焦点返回，注册及导航有有效目标',()=>{
    const html=read('index.html');
    assert.doesNotMatch(html,/(?:href|src)="https?:|href="#"/);
    for(const [,target] of html.matchAll(/href="#([^"]+)"/g))assert.ok(html.includes('id="'+target+'"'),target);
    assert.ok(html.includes('/login?tab=register'));
    const p=mount({page:'index.html'});
    p.ctx.toggleMobileMenu();
    assert.equal(p.get('mobileToggle').getAttribute('aria-expanded'),'true');
    p.ctx.document.listeners.keydown({key:'Escape',preventDefault(){}});
    assert.equal(p.get('mobileToggle').getAttribute('aria-expanded'),'false');
    assert.equal(p.ctx.document.activeElement,p.get('mobileToggle'));
});
