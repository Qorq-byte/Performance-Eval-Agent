/* Performance Eval Agent · 客户端脚本
 * 从 index.html 抽出来单独托管：页面是 no-store（每次都要新），
 * 脚本走 /static 可以协商缓存 —— 这 150KB 不必每次访问都重下。
 */
        // 全局错误提示：统一走可见错误组件，不再写调试角标
        var _jsErrors=[];
        window.addEventListener('error',function(e){
            var m=(e.message||'')+' at '+(e.filename||'')+':'+(e.lineno||'');
            _jsErrors.push(m);
            console.error('[JS Error]',m);
        });
        var C={STEP_NAMES:APP_CONFIG.steps.names,APPROVAL_STEPS:APP_CONFIG.steps.approvalSteps};
function getToken() { return WBApi.getToken(); }
function getUser() { return WBApi.getUser(); }
function api(method, url, body, options) { return WBApi.request(method, url, body, options); }
        function uploadApi(u,f){return WBApi.upload(u,f)}
        function showToast(msg,tp){return WBUI.showToast(msg,tp)}
        /* 错误分流：可重试 / 终态 / 取消 / 登录失效 各有不同提示，并带上请求号 */
        function showApiError(e,opts){return WBUI.showApiError(e,opts)}
        function esc(t){return WBUI.esc(t)}

        // ── 统一事件委托 ──────────────────────────────────
        // 这些按钮原来把数据拼进 onclick 里的 JS 字符串字面量：值里一个单引号就让
        // 整个按钮静默失效，一个双引号还能提前闭合 HTML 属性。改成 data-* 之后，
        // 值只经过属性转义，不再参与 JS 解析。
        var ACTIONS={
            'cmp-diff':function(el){showCandidateDiff(Number(el.dataset.step),el.dataset.left||'',el.dataset.right||'')},
            'cmp-select':function(el){selectCandidate(Number(el.dataset.step),el.dataset.model||'',el)},
            'card-toggle':function(el){toggleCard(el.dataset.target)},
            'report-export':function(el){exportExistingReport(el.dataset.sid,el.dataset.format,el)},
            'report-delete':function(el){deleteReport(el.dataset.sid,el.dataset.name||'')},
            'q-delete':function(el){deleteQuestionnaire(el.dataset.sid,el.dataset.name||'')},
            'ask-project':function(el){ClientChat.openForProject(el.dataset.sid)},
    'wf-tool':function(el){runStepTool(el.dataset.action)},
    'q-submit':function(el){submitQuestionnaire(el.dataset.sid,Number(el.dataset.total||0))},
            'wf-file-remove':function(el){removeWfFileByType(el.dataset.type,Number(el.dataset.idx||0))},
            'step-export':function(el){exportStep(Number(el.dataset.step),el.dataset.format,el)}
        };
        document.addEventListener('click',function(e){
            var el=e.target.closest('[data-act]');
            if(!el)return;
            var fn=ACTIONS[el.dataset.act];
            if(!fn)return;
            e.stopPropagation();   // 卡片本身有折叠/打开行为，按钮点击不该继续冒泡
            fn(el);
        });


var currentUserData=null, isCollapsed=false, isMobileOpen=false;

/* 资料覆盖度徽标：告诉用户这一步的提示词到底看完了多少资料 */
function buildCoverageBadge(){
    var c=wfCoverage;
    if(!c||!c.total_chars)return '';
    var total=Number(c.total_chars||0),omitted=Number(c.omitted_chars||0);
    var pct=(Number(c.used_ratio||0)*100).toFixed(1);
    var ok=omitted<=0;
    var text=ok
        ? '资料已全部纳入分析（共 '+total.toLocaleString()+' 字）'
        : '资料覆盖 '+pct+'%（未直接引用 '+omitted.toLocaleString()+' 字'+(c.has_digest?'，已压缩为要点':'')+'）';
    var detail=c.statement||text;
    return '<div class="wb-coverage '+(ok?'ok':'warn')+'" role="status" title="'+esc(detail)+'" aria-label="'+esc(detail)+'">📄 '+esc(text)+'</div>';
}

/* 步骤间一致性徽标：报告里的数字是否互相说得通（纯程序检查，不涉及模型） */
function buildConsistencyBadge(){
    var r=wfConsistency;
    if(!r||!r.checked)return '';
    var errs=Number(r.error_count||0),warns=Number(r.warning_count||0);
    var issues=(r.issues||[]).filter(function(i){return i&&i.message});
    var btn='<button class="btn-sm" style="margin-top:8px" onclick="rerunConsistencyCheck()">重新检查</button>';
    if(!errs&&!warns){
        return '<div class="wb-consistency ok" role="status" aria-label="步骤间一致性检查通过">✅ 步骤间一致性检查通过（分值加总、得分与等级、报告取数未发现矛盾）'+btn+'</div>';
    }
    var head=errs?('❌ '+errs+' 项数字对不上'+(warns?'，另有 '+warns+' 项提示':''))
                  :('⚠️ '+warns+' 项需要留意');
    /* 结构性缺陷（缺章/步骤没跑完）会拦住导出 —— 先在徽标上说清楚，
       别等用户点了导出才被 409 挡回来 */
    var blockedN=Number(r.blocking_count||0);
    if(blockedN)head+=' · ⛔ '+blockedN+' 项需处理完才能导出';
    var html='<div class="wb-consistency '+(errs?'err':'warn')+'" role="status" aria-label="'+esc(head)+'"><strong>'+esc(head)+'</strong><ul>';
    for(var i=0;i<issues.length;i++){
        var it=issues[i];
        html+='<li><span class="wb-code">'+esc(it.code||'')+'</span>'+esc(it.message)+(it.steps&&it.steps.length?'（步骤 '+it.steps.join('、')+'）':'')+'</li>';
    }
    html+='</ul>'+btn+'</div>';
    return html;
}

/* 步骤7评分落地台账：区分「模型看过资料说没法评」与「系统把评分丢了」 */
/* 步骤 9 的漏项补全：批次 29。台账只有几十到几百字节，放 /status 里没问题；
   前后两版正文不进轮询，点「看修订前版本」才去拉。 */
/* 漏项补全：批次 29 做步骤 9，批次 30 扩到步骤 10。
   台账（几十到几百字节）随 /status 回来；前后两版正文按需拉 /critique/{step}。 */
var CRITIQUE_LABEL={9:'问题分析',10:'改进建议'};
function buildCritiqueBadge(step){
    var all=wfCritique||{},d=all[String(step)]||null;
    const sid = wfSessionId;
    var on=!!wfCritiqueSwitches[String(step)];
    var label=CRITIQUE_LABEL[step]||('步骤'+step);
    /* 开关按钮：默认开，点一下关掉（少花一次模型钱）；关着的时候也要能点开 */
    var btn='<a href="javascript:void(0)" onclick="toggleCritique('+step+')" style="margin-left:8px;font-size:12px;color:'+(on?'#975a16':'#3182ce')+'">'
        +(on?'关闭「'+label+'」漏项补全':'开启「'+label+'」漏项补全')+'</a>';
    if(!on){
        return '<div class="wb-dispo" role="status" style="background:#f7fafc;color:#4a5568">'
            +'⏸ 「'+label+'」漏项补全已关闭（不会补写未点名的扣分指标）'+btn+'</div>';
    }
    if(!d||!d.enabled)return '';
    var low=Number(d.low_score||0),miss=(d.missing||[]).length,gained=(d.gained||[]).length;
    var head,cls;
    if(d.revised){
        head='✅ 已补全 '+gained+' 个扣分指标（共 '+low+' 个低分指标，原文漏了 '+miss+' 个）';
        cls='ok';
    }else if(d.rejected){
        head='⚠️ 漏项补全未生效：'+esc(d.rejected)+'（已保留原文）';
        cls='warn';
    }else if(!miss){
        head='✅ '+low+' 个低分指标在正文里都有点名';
        cls='ok';
    }else{
        head='⚠️ 有 '+miss+' 个低分指标未被点名';
        cls='warn';
    }
    var html='<div class="wb-dispo '+(cls==='ok'?'ok':'warn')+'" role="status">'+head;
    if(typeof d.chars_before==='number'&&typeof d.chars_after==='number'&&d.revised){
        html+='<span class="wb-dispo-chip">'+Number(d.chars_before)+' 字 → '+Number(d.chars_after)+' 字</span>';
    }
    if(d.revised){
        html+=' <a href="javascript:void(0)" onclick="showCritique('+step+')" style="color:#3182ce;font-size:12px">看修订前版本</a>';
    }
    html+=btn;
    html+='</div><div id="wfCritiqueDiff'+step+'" style="display:none"></div>';
    return html;
}

function toggleCritique(step){
    if(!wfSessionId)return;
    var on=!!wfCritiqueSwitches[String(step)];
    api('POST','/api/agent/workflow/set-critique',
        {session_id:wfSessionId,enabled:!on,step:step})
        .then(function(){
            if (wfSessionId !== sid) return;
            wfCritiqueSwitches[String(step)]=!on;
            /* 重新渲染当前面板：徽标状态与按钮文案都跟着变 */
            if (wfSelectedStep === step) drawEvaluation(step);
        })
        .catch(function(e){ showToast('切换失败：'+(e.message||'未知错误'),'error'); });
}

function showCritique(step){
    var box=document.getElementById('wfCritiqueDiff'+step);
    if(!box||!wfSessionId)return;
    if(box.style.display!=='none'){box.style.display='none';return}
    box.style.display='block';box.innerHTML='加载中...';
    api('GET','/api/agent/workflow/'+encodeURIComponent(wfSessionId)+'/critique/'+step)
        .then(function(r){
            var d=(r&&r.data)||{};
            var before=d.before||'',after=d.after||'';
            /* 不做逐字 diff：两版都是几千字的 Markdown，逐字红绿块在窄面板里读不了。
               并排放原文与现文，靠目录结构对比即可。 */
            box.innerHTML='<div style="display:flex;gap:12px;align-items:flex-start">'
                +'<div style="flex:1;min-width:0"><div style="font-size:12px;color:#718096;margin-bottom:4px">修订前（'+before.length+' 字）</div><pre style="white-space:pre-wrap;max-height:360px;overflow:auto;font-size:12px;background:#f7fafc;padding:8px;border-radius:6px">'+esc(before)+'</pre></div>'
                +'<div style="flex:1;min-width:0"><div style="font-size:12px;color:#718096;margin-bottom:4px">修订后（'+after.length+' 字）</div><pre style="white-space:pre-wrap;max-height:360px;overflow:auto;font-size:12px;background:#f0fff4;padding:8px;border-radius:6px">'+esc(after)+'</pre></div>'
                +'</div>';
        })
        .catch(function(e){box.innerHTML='<div style="color:#c53030;font-size:12px">加载失败：'+esc(e.message||'未知错误')+'</div>'});
}

function buildScoreDispositionBadge(){
    var d=wfDispo;
    if(!d||!d.total)return '';
    var c=d.counts||{};
    var total=Number(d.total||0),accepted=Number(c.accepted||0);
    /* 系统侧问题：引用定位不到、分值不合法、缺理由——这三种才是需要人去查的 */
    /* 引用只到文件名（anchor_too_coarse）也算系统侧：它不是模型偷懒，
       是材料里没有更细的东西可引，得靠补覆盖来解决 */
    var systemSide=Number(c.anchor_unresolved||0)+Number(c.anchor_too_coarse||0)
        +Number(c.score_invalid||0)+Number(c.reason_missing||0);
    var cls=systemSide?'err':(accepted>=total&&!(d.unmatched||[]).length?'ok':'warn');
    var pendingN=Number(c.model_pending||0),missingN=Number(c.not_mentioned||0);
    /* 弱定位：引用落到了原文真实存在的行号，但那一行没进本步骤检索证据。
       它不是系统故障（引用是真的、行号是真的），也不该算落地（没验证内容相关性），
       所以单独一段文案 + 单独一种 chip 样式。 */
    var weakN=Number(c.anchor_weak||0);
    /* 除「已落地」外的其它分项合计。标题只有在「剩下的确实只有这一类」时才敢说
       「其余 N 项都是 X」——否则 15 项未提及 + 2 项弱定位 会被说成「其余 15 项未提及」，
       读者会以为另外 2 项已经落地了。 */
    var otherN=systemSide+weakN;
    var head;
    if(systemSide){
        head='❌ '+systemSide+' 项评分因系统侧原因未落地（引用无法定位或只到文件 / 分值不合法 / 缺评分理由）';
    }else if(accepted>=total&&!(d.unmatched||[]).length){
        head='✅ 全部 '+total+' 项指标已落地评分';
    }else if(pendingN&&!missingN&&!otherN){
        head='⚠️ '+accepted+'/'+total+' 项已落地评分，其余为模型判定资料不足（待核实）';
    }else if(missingN&&!pendingN&&!otherN){
        head='⚠️ '+accepted+'/'+total+' 项已落地评分，其余 '+missingN+' 项模型未提及（模型输出不完整）';
    }else if(weakN&&!pendingN&&!missingN&&!systemSide){
        head='⚠️ '+accepted+'/'+total+' 项已落地评分，另有 '+weakN+' 项引用只定位到原文行号（该行未进入检索证据，不计入总分）';
    }else{
        head='⚠️ '+accepted+'/'+total+' 项已落地评分，其余未落地（分项见下）';
    }
    var chips='';
    var order=[['accepted','已落地'],['model_pending','模型判定资料不足（待核实）'],['anchor_weak','引用可定位到原文行、但该行未进入检索证据'],['anchor_unresolved','引用无法定位'],['anchor_too_coarse','引用只到文件（没到行）'],['score_invalid','分值不合法'],['reason_missing','缺少评分理由'],['not_mentioned','模型未提及']];
    for(var i=0;i<order.length;i++){
        var key=order[i][0],n=Number(c[key]||0);
        if(!n)continue;
        chips+='<span class="wb-dispo-chip'+(key==='anchor_unresolved'||key==='anchor_too_coarse'||key==='score_invalid'||key==='reason_missing'?' bad':'')+'">'+esc(order[i][1])+' '+n+' 项</span>';
    }
    if(typeof d.accepted_score==='number')chips+='<span class="wb-dispo-chip">已落地分值合计 '+esc(String(d.accepted_score))+' 分</span>';
    var unmatched=d.unmatched||[];
    if(unmatched.length)chips+='<span class="wb-dispo-chip bad">模型写了体系外指标 ID '+unmatched.length+' 条</span>';

    var items=d.items||{},rows='';
    var pendingRows=[];
    for(var id in items){
        if(!Object.prototype.hasOwnProperty.call(items,id))continue;
        if(items[id]&&items[id].status!=='accepted')pendingRows.push([id,items[id]]);
    }
    for(var j=0;j<pendingRows.length;j++){
        var lid=pendingRows[j][0],it=pendingRows[j][1]||{};
        var label='';
        for(var k=0;k<order.length;k++){if(order[k][0]===it.status)label=order[k][1];}
        var ev=it.evidence?String(it.evidence):(it.cited_ids&&it.cited_ids.length?it.cited_ids.join('、'):'—');
        var raw=it.actual_score===undefined||it.actual_score===null?'—':String(it.actual_score);
        rows+='<tr><td>'+esc(lid)+'</td><td>'+esc(label||it.status||'')+'</td><td>'+esc(raw)+'</td><td class="ev">'+esc(ev)+'</td></tr>';
    }
    var detail=rows
        ? '<details><summary>查看 '+pendingRows.length+' 项未落地明细</summary><table><thead><tr><th>指标</th><th>原因</th><th>模型给的分值</th><th>模型写的引用</th></tr></thead><tbody>'+rows+'</tbody></table></details>'
        : '';
    if(unmatched.length){
        var urows='';
        for(var u=0;u<unmatched.length;u++){
            var it2=unmatched[u]||{};
            urows+='<tr><td>'+esc(String(it2.indicator_id||''))+'</td><td>'+esc(it2.actual_score===undefined||it2.actual_score===null?'—':String(it2.actual_score))+'</td><td class="ev">'+esc(it2.evidence?String(it2.evidence):'—')+'</td></tr>';
        }
        detail+='<details><summary>查看 '+unmatched.length+' 条体系外指标 ID 的评分（这些分没有被采用）</summary><table><thead><tr><th>模型写的指标 ID</th><th>分值</th><th>引用</th></tr></thead><tbody>'+urows+'</tbody></table></details>';
    }
    var note='';
    if(!systemSide&&pendingN){
        note+='<div style="margin-top:6px;font-size:11px;opacity:.8">「模型判定资料不足（待核实）」是模型按提示词要求作出的合法拒绝，不是系统丢数据；这类指标需要补充资料或人工补评分。</div>';
    }
    if(!systemSide&&missingN){
        note+='<div style="margin-top:6px;font-size:11px;opacity:.8">「模型未提及」表示模型这次输出里没有这些指标——属于模型输出不完整，建议重跑步骤 7 或人工补评分。</div>';
    }
    if(weakN){
        note+='<div style="margin-top:6px;font-size:11px;opacity:.8">「引用可定位到原文行、但该行未进入检索证据」：模型写的是「文件名 + 第 N 行」，行号在原文里确实存在，但那一行没有被本步骤检索到，所以只能确认引用存在、无法确认它支持该评分。<strong>这些分值不计入总分</strong>，请对照原文第 N 行确认后人工补评分。</div>';
    }
    return '<div class="wb-dispo '+cls+'" role="status" aria-label="'+esc(head)+'"><strong>'+esc(head)+'</strong><div>'+chips+'</div>'+note+detail+'</div>';
}


/* 手改过分值或章节后，重新对一遍报告里的数字（纯程序，秒回，不消耗模型额度） */
function rerunConsistencyCheck(){
    if(!wfSessionId)return;
    const sid = wfSessionId;
    showToast('正在核对报告内数字…','info');
    api('POST','/api/agent/workflow/'+encodeURIComponent(wfSessionId)+'/consistency-check').then(function(res){
        if(sid === wfSessionId && res&&res.data&&res.data.consistency){
            wfConsistency=res.data.consistency;
            if(wfSelectedStep===14)drawEvaluation(14);
            showToast(res.data.summary||'一致性检查通过','success');
        }
    }).catch(function(e){showApiError(e,{op:'一致性检查'})});
}

function buildComparisonPanel(sn){
    var cmp=wfComparisons[sn];if(!cmp||!cmp.models||cmp.models.length<1)return '';
    var h='<div class="step-extra-panel show cmp-panel"><h5>多模型对比</h5>';
    if(cmp.models.length>1&&!cmp.recommended){
        h+='<p class="cmp-tie">两个候选得分相同，不自动推荐 —— 请自己判断。</p>';
    }
    if(cmp.selected_best&&cmp.selected_by){
        var when=cmp.selected_at?(' · '+esc(cmp.selected_at.slice(0,19).replace('T',' '))):'';
        h+='<p class="cmp-audit">当前采用：'+esc(cmp.selected_best)
          +'（'+(cmp.selected_by==='manual'?'人工选择':'自动选择')+when+'）</p>';
    }
    if(cmp.edited_after_select){
        h+='<p class="cmp-audit">采用后已被人工修改（v'+esc(cmp.edited_after_select.version)+'）</p>';
    }
    h+='<div class="cmp-list">';
    for(var i=0;i<cmp.models.length;i++){
        var m=cmp.models[i],sc=(cmp.scores&&cmp.scores[m])||0;
        var other=cmp.recommended&&cmp.recommended!==m?cmp.recommended:(cmp.models[0]!==m?cmp.models[0]:'');
        h+='<div class="cmp-row'+(m===cmp.selected_best?' selected':'')+'">'
          +'<span class="cmp-model">'+esc(m)+'</span>'
          +'<span class="cmp-score">'+sc+' 分</span>'
          +(m===cmp.recommended?'<span class="cmp-badge">推荐</span>':'')
          +(m===cmp.selected_best?'<span class="cmp-current">当前采用</span>':'')
          +(other?'<button class="refine-btn" data-act="cmp-diff" data-step="'+sn+'" data-left="'+esc(m)+'" data-right="'+esc(other)+'">差异</button>':'')
          +'<button class="refine-btn" data-act="cmp-select" data-step="'+sn+'" data-model="'+esc(m)+'">采用</button>'
          +'</div>';
    }
    h+='</div><button class="refine-btn" onclick="showAllDiffs('+sn+')">全部差异</button>'
      +'<div id="cmpDiff'+sn+'"></div></div>';
    return h;
}
function showAllDiffs(sn){
    var host=document.getElementById('cmpDiff'+sn);if(!host)return;
    if(host.getAttribute('data-all')==='1'&&host.innerHTML){
        host.innerHTML='';host.removeAttribute('data-all');return;
    }
    host.setAttribute('data-all','1');host.removeAttribute('data-pair');
    host.innerHTML='<p class="cmp-audit">差异加载中…</p>';
    api('GET','/api/agent/workflow/'+wfSessionId+'/comparison/'+sn+'/diff-all').then(function(r){
        if(!r.success)throw new Error(r.message||'读取失败');
        var labels={same:'同',changed:'改',only_left:'仅基准',only_right:'仅该候选'};
        var h='<div class="cmp-diff-head">基准：'+esc(r.data.base)+'</div>';
        for(var c=0;c<r.data.comparisons.length;c++){
            var d=r.data.comparisons[c];
            h+='<div class="cmp-diff-head">'+esc(d.model)+'（相同 '+d.stats.same+' / 改动 '+d.stats.changed
              +' / 仅基准 '+d.stats.only_left+' / 仅该候选 '+d.stats.only_right+'）</div>';
            for(var i=0;i<d.rows.length;i++){
                var row=d.rows[i];
                h+='<div class="cmp-diff-row '+esc(row.kind)+'"><span class="cmp-diff-tag">'
                  +(labels[row.kind]||'')+'</span>'+esc(row.text)+'</div>';
            }
        }
        host.innerHTML=h;
    }).catch(function(e){host.innerHTML='<p class="cmp-tie">差异读取失败：'+esc(e.message)+'</p>'});
}
function showCandidateDiff(sn,left,right){
    var host=document.getElementById('cmpDiff'+sn);if(!host||left===right)return;
    if(host.getAttribute('data-pair')===left+'>'+right&&host.innerHTML){
        host.innerHTML='';host.removeAttribute('data-pair');return;
    }
    host.setAttribute('data-pair',left+'>'+right);host.removeAttribute('data-all');
    host.innerHTML='<p class="cmp-audit">差异加载中…</p>';
    api('GET','/api/agent/workflow/'+wfSessionId+'/comparison/'+sn+'/diff?left='+encodeURIComponent(left)+'&right='+encodeURIComponent(right)).then(function(r){
        if(!r.success)throw new Error(r.message||'读取失败');
        var d=r.data,labels={same:'同',changed:'改',only_left:'仅左',only_right:'仅右'};
        var h='<div class="cmp-diff-head">'+esc(d.left)+' → '+esc(d.right)
            +'（相同 '+d.stats.same+' 段 / 改动 '+d.stats.changed+' 段 / 仅左 '+d.stats.only_left
            +' / 仅右 '+d.stats.only_right+'）</div>';
        for(var i=0;i<d.rows.length;i++){
            var row=d.rows[i];
            h+='<div class="cmp-diff-row '+esc(row.kind)+'"><span class="cmp-diff-tag">'
              +(labels[row.kind]||'')+'</span>'+esc(row.text)+'</div>';
        }
        if(d.truncated)h+='<div class="cmp-diff-row">…（差异过长，仅显示前 '+d.rows.length+' 段）</div>';
        host.innerHTML=h;
    }).catch(function(e){host.innerHTML='<p class="cmp-tie">差异读取失败：'+esc(e.message)+'</p>'});
}

function passwordPending() {
    return sessionStorage.getItem('must_change_password') === '1' || localStorage.getItem('must_change_password') === '1';
}

function setupNavigation() {
    const search = document.getElementById('navSearch');
    search.addEventListener('input', () => {
        const text = search.value.trim().toLowerCase();
        document.querySelectorAll('.nav-link').forEach(link => {
            link.hidden = !link.textContent.toLowerCase().includes(text);
        });
    });
    search.addEventListener('keydown', event => {
        if (event.key !== 'Enter' || event.isComposing) return;
        const first = document.querySelector('.nav-link:not([hidden])');
        if (first) first.click();
        else {
            document.getElementById('rSearchInput').value = search.value.trim();
            reportList.page = 1;
            switchTab('reports');
        }
        search.value = '';
        search.dispatchEvent(new Event('input'));
    });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            closeNotificationPanel();
            if (isMobileOpen) toggleMobileSidebar();
            closeUserCardMenu();
        }
        if (event.key === '/' && !event.ctrlKey && !event.metaKey &&
            !event.target.closest('input, textarea, select, [contenteditable]')) {
            event.preventDefault();
            if (isCollapsed) toggleCollapse();
            if (window.innerWidth < 768 && !isMobileOpen) toggleMobileSidebar();
            search.focus();
        }
        if ((event.key === 'Enter' || event.key === ' ') &&
            event.target.matches('[role="button"][tabindex="0"]:not(.wf-upload-dropzone)')) {
            event.preventDefault();
            event.target.click();
        }
    });
    document.querySelector('.mobile-toggle').setAttribute('aria-expanded', 'false');
}

document.addEventListener('DOMContentLoaded', function () {
    if (!getUser()) {
        location.href = '/login?redirect=' + encodeURIComponent(WBApi.safeRedirect(location.pathname + location.search + location.hash));
        return;
    }
    registerTabs();
    bindNavTabs();
    setupNavigation();
    initSpeechRecognition();
    initWfStepper();
    WBApi.onPasswordChangeRequired = function () {
        sessionStorage.setItem('must_change_password', '1');
        if (_currentTab !== 'settings') switchTab('settings');
        setLabel('pwdError', '首次登录，请先修改初始密码。');
        document.getElementById('pwdError').style.display = 'block';
    };
    if (passwordPending()) {
        currentUserData = getUser();
        updateAllUI();
        WBApi.onPasswordChangeRequired();
        return;
    }
    wfSessionId = new URLSearchParams(location.search).get('session') || sessionStorage.getItem(workflowSessionKey);
    if (wfSessionId && /^[a-zA-Z0-9_-]{1,100}$/.test(wfSessionId)) {
        sessionStorage.setItem(workflowSessionKey, wfSessionId);
        restoreWorkflow();
    } else wfSessionId = null;
    loadUserData();
    loadAiModels();
    switchTab(restoreTabFromHash(), null, {fromHash:true});
    if (_currentTab !== 'ai-chat') loadConversations();
    startNotificationPoll();
});

async function loadUserData() {
    try {
        const {data} = await WBApi.get('/api/client/me');
        currentUserData = data;
        updateAllUI();
    } catch (error) {
        if (error.code !== 'password_change_required') showApiError(error, {action:'读取资料'});
    }
}

async function refreshTokenDisplay() {
    try {
        const {data} = await WBApi.get('/api/client/token-stats');
        const total = data.total_tokens ?? 0;
        setLabel('sidebarTokenCount', total);
        setLabel('settingsTokens', total);
        setLabel('statUsage', total.toLocaleString());
        if (currentUserData) currentUserData.tokens_used = total;
        const byModel = data.by_model || [];
        const daily = data.daily_usage || [];
        const rows = byModel.map(row => `<tr><td>${esc(row.model)}</td><td>${Number(row.calls)}</td>
            <td>${Number(row.tokens).toLocaleString()}</td></tr>`).join('');
        document.getElementById('usageDetails').innerHTML = `<p>最近 30 天共使用
            ${daily.reduce((sum,row) => sum + Number(row.tokens || 0), 0).toLocaleString()} Token（北京时间）</p>
            ${rows ? `<table><caption>按模型统计的累计用量</caption><thead><tr><th>模型</th><th>调用次数</th><th>Token</th></tr></thead><tbody>${rows}</tbody></table>` : '暂无分模型用量记录'}`;
    } catch (error) {
        setLabel('usageDetails', '用量明细暂时不可用，请稍后重试。');
    }
}

function updateAllUI() {
    if (!currentUserData) return;
    const {username, role, avatar_url, created_at, tokens_used} = currentUserData;
    const label = role === 'admin' ? '管理员' : '普通用户';
    setLabel('sidebarUserName', username);
    setLabel('welcomeText', username + '，查看项目进度与近期活动。');
    setLabel('sidebarUserRole', label);
    setLabel('settingsRole', label);
    setLabel('settingsCreatedAt', created_at ? localDate(created_at) : '—');
    setLabel('settingsTokens', tokens_used);
    setLabel('sidebarTokenCount', tokens_used);
    document.getElementById('pwdUsername').value = username;
    const input = document.getElementById('editUsername');
    if (document.activeElement !== input) input.value = username;
    for (const id of ['userAvatar', 'settingsAvatar']) {
        const el = document.getElementById(id);
        el.textContent = username.charAt(0).toUpperCase();
        if (avatar_url && /^\/static\/avatars\/[a-z0-9_.-]+$/i.test(avatar_url)) {
            const img = document.createElement('img');
            img.alt = '头像';
            img.onerror = () => { el.textContent = username.charAt(0).toUpperCase(); };
            img.src = avatar_url;
            el.replaceChildren(img);
        }
    }
}

async function saveUsername() {
    const input = document.getElementById('editUsername');
    const username = input.value.trim();
    if (!currentUserData || !username) return showToast('请填写用户名。','error');
    if (username === currentUserData.username) return showToast('用户名未变化。','info');
    const button = input.parentNode.querySelector('button');
    button.disabled = true;
    try {
        const {data} = await WBApi.put('/api/client/profile', {username});
        Object.assign(currentUserData, data);
        WBApi.setUser({...getUser(), username:data.username});
        invalidateProjectData();
        updateAllUI();
        showToast('用户名已保存。');
    } catch (error) { showApiError(error); }
    finally { button.disabled = false; }
}

function handleLogout() {
    if (!confirm('确定退出当前账号吗？')) return;
    WBApi.clearAuth();
    location.href = '/login';
}

async function handleDeleteAccount() {
    if (!confirm('注销会永久删除账号、项目和答卷，确定继续吗？')) return;
    if (prompt('请输入“确认注销”以继续') !== '确认注销') return;
    const button = document.getElementById('deleteAccountBtn');
    button.disabled = true;
    try {
        const result = await WBApi.del('/api/client/account');
        if (!result.success) throw new Error(result.message || '账号注销失败');
        WBApi.clearAuth();
        location.href = '/';
    } catch (error) { showApiError(error); }
    finally { button.disabled = false; }
}

async function changeClientPassword() {
    const old = document.getElementById('oldPassword'), next = document.getElementById('newPassword');
    const confirmInput = document.getElementById('confirmNewPassword');
    const err = document.getElementById('pwdError'), ok = document.getElementById('pwdSuccess');
    const button = document.getElementById('pwdSaveBtn');
    err.style.display = ok.style.display = 'none';
    button.disabled = true;
    try {
        if (!old.value || !next.value || !confirmInput.value) throw new Error('请填写所有密码字段。');
        if (next.value !== confirmInput.value) throw new Error('两次输入的新密码不一致。');
        const forced = passwordPending();
        const {data} = await WBApi.put('/api/client/password', {old_password: old.value, new_password: next.value});
        if (!data.access_token) throw new Error('需要重新登录以继续操作。');
        WBApi.setToken(data.access_token, data.refresh_token);
        sessionStorage.removeItem('must_change_password');
        localStorage.removeItem('must_change_password');
        old.value = next.value = confirmInput.value = '';
        ok.textContent = '密码已修改。';
        ok.style.display = 'block';
        if (forced) location.reload();
    } catch (error) {
        err.textContent = error.message;
        err.style.display = 'block';
    } finally { button.disabled = false; }
}

        function handleAvatarUpload(e){var f=e.target.files[0];if(!f)return;if(!f.type.startsWith('image/')){showToast('仅支持图片','error');return}if(f.size>5242880){showToast('图片不能超过5MB','error');return}var fd=new FormData();fd.append('file',f);uploadApi('/api/client/avatar',fd).then(function(r){if(r.success){currentUserData.avatar_url=r.data.avatar_url;updateAllUI();showToast('头像更新成功')}}).catch(function(e){showApiError(e)});e.target.value=''}
function closeUserCardMenu() {
    document.getElementById('userCardMenu')?.classList.remove('show');
    document.getElementById('userCard')?.setAttribute('aria-expanded', 'false');
}
function toggleUserCardMenu(event) {
    event.stopPropagation();
    const menu = document.getElementById('userCardMenu');
    const expanded = menu.classList.toggle('show');
    document.getElementById('userCard').setAttribute('aria-expanded', String(expanded));
}
document.addEventListener('click', closeUserCardMenu);

        function toggleCollapse(){var s=document.getElementById('sidebar'),ic=document.getElementById('collapseIcon');isCollapsed=!isCollapsed;if(isCollapsed){s.classList.remove('expanded');s.classList.add('collapsed');ic.innerHTML='<polyline points="9 18 15 12 9 6"/>'}else{s.classList.remove('collapsed');s.classList.add('expanded');ic.innerHTML='<polyline points="15 18 9 12 15 6"/>'}}
        function toggleMobileSidebar(){var s=document.getElementById('sidebar'),o=document.getElementById('mobileOverlay');isMobileOpen=!isMobileOpen;document.querySelector('.mobile-toggle')?.setAttribute('aria-expanded',String(isMobileOpen));if(isMobileOpen){s.classList.add('open');o.classList.add('show')}else{s.classList.remove('open');o.classList.remove('show')}}
        /* ===== 模块生命周期 =====
         * 单一可见性机制：只用 .active class 控制，禁止同时写 style.display。
         * 进入时才拉数据，TTL 内不重复拉；离开时 abort 该模块在途请求。
         */
        var TAB_MODULES={};
        var _tabSignals={};

        function tabSignal(name){
            if(!_tabSignals[name])_tabSignals[name]=new AbortController();
            return _tabSignals[name].signal;
        }
        function abortTabRequests(name){
            var c=_tabSignals[name];
            if(c){try{c.abort()}catch(e){};delete _tabSignals[name]}
        }
        function isAbort(e){return !!e&&(e.code==='abort'||e.name==='AbortError')}

        function registerTabs(){
            TAB_MODULES={
                dashboard:{
                    mount:function(){loadDashboardData();loadRecentActivity()},
                    unmount:function(){abortTabRequests('dashboard')}
                },
                performance:{
                    mount:function(){initWfStepper();updateWfStepper();updateWorkflowControls()},
                    unmount:function(){}
                },
                reports:{
                    mount:function(){loadReports()},
                    unmount:function(){clearTimeout(reportList.timer);abortTabRequests('reports')}
                },
                questionnaire:{
                    mount:function(){loadQuestionnaireList()},
                    unmount:function(){abortTabRequests('questionnaire')}
                },
                'ai-chat':{
                    mount:function(){ClientChat.mount()},
                    unmount:function(){ClientChat.unmount()}
                },
                settings:{
                    mount:function(){if(currentUserData){document.getElementById('editUsername').value=currentUserData.username;updateAllUI()}},
                    unmount:function(){}
                },
                help:{mount:function(){},unmount:function(){}}
            };
        }

        function navLinkFor(tid){
            return document.querySelector('.nav-link[data-tab="'+tid+'"]');
        }

        function bindNavTabs(){
            document.querySelectorAll('.nav-link').forEach(function(link){
                var m=/switchTab\('([^']+)'/.exec(link.getAttribute('onclick')||'');
                if(m){
                    link.setAttribute('data-tab',m[1]);
                    link.setAttribute('role','tab');
                    link.addEventListener('keydown',function(e){
                        if(e.key==='Enter'||e.key===' '){e.preventDefault();switchTab(m[1],link)}
                    });
                }
            });
        }

        var _currentTab=null;

        function switchTab(tid,el,opts){
            opts=opts||{};
            try{
                if(!Object.hasOwn(TAB_MODULES,tid))return;
                if (passwordPending() && tid !== 'settings') { WBApi.onPasswordChangeRequired(); return; }
                var target=document.getElementById(tid);
                if(!target)return;
                if(_currentTab&&_currentTab!==tid){
                    var prev=TAB_MODULES[_currentTab];
                    if(prev&&prev.unmount)prev.unmount();
                }
                document.querySelectorAll('.nav-link').forEach(function(l){l.classList.remove('active');l.setAttribute('aria-selected','false')});
                var active=navLinkFor(tid)||el;
                if(active&&active.classList){active.classList.add('active');active.setAttribute('aria-selected','true')}
                document.querySelectorAll('.content-section').forEach(function(s){s.classList.remove('active')});
                target.classList.add('active');
                _currentTab=tid;

                /* hash 同步：可直达、可刷新恢复、支持前进后退 */
                if(!opts.fromHash){
                    var hash='#'+tid;
                    if(location.hash!==hash)history.pushState({tab:tid},'',hash);
                }

                var mod=TAB_MODULES[tid];
                if(mod&&mod.mount)mod.mount();

                if(window.innerWidth<768&&isMobileOpen)toggleMobileSidebar();
            }catch(e){console.error('switchTab error:',e)}
        }

        function restoreTabFromHash(){
            var tid=(location.hash||'').replace('#','');
            if(tid&&document.getElementById(tid)&&TAB_MODULES[tid])return tid;
            return 'dashboard';
        }

        window.addEventListener('popstate',function(){
            switchTab(restoreTabFromHash(),null,{fromHash:true});
        });
        window.addEventListener('hashchange',function(){
            var tid=(location.hash||'').replace('#','');
            if(tid&&Object.hasOwn(TAB_MODULES,tid)&&tid!==_currentTab)switchTab(tid,null,{fromHash:true});
        });

        /* ===== 统一轮询调度器 =====
         * 一次只跑一个定时器；document.hidden 时暂停，恢复可见立即补跑一次。
         */
        var PollScheduler=(function(){
            var tasks={},timer=null;
            function tick(force){
                var now=Date.now();
                Object.keys(tasks).forEach(function(name){
                    var t=tasks[name];
                    if(t.paused)return;
                    if(force||now-t.last>=t.interval){
                        t.last=now;
                        try{var r=t.fn();if(r&&r.catch)r.catch(function(){})}catch(e){console.warn('[poll]',name,e)}
                    }
                });
            }
            document.addEventListener('visibilitychange',function(){
                if(!document.hidden)tick(true);
            });
            return {
                register:function(name,fn,interval){tasks[name]={fn:fn,interval:interval,last:0}},
                pause:function(name){if(tasks[name])tasks[name].paused=true},
                resume:function(name){if(tasks[name])tasks[name].paused=false},
                start:function(){
                    if(timer)return;
                    tick(true);
                    timer=setInterval(function(){if(!document.hidden)tick(false)},5000);
                },
                stop:function(){if(timer){clearInterval(timer);timer=null}},
                runNow:function(){tick(true)}
            };
        })();

        /* ===== 通知 ===== */
let notifCollapsed = true, notificationRequest = 0;
const notificationLimit = 5;
function toggleNotificationPanel() {
    const panel = document.getElementById('notificationPanel');
    if (panel.classList.contains('show')) return closeNotificationPanel();
    panel.classList.add('show');
    document.getElementById('notificationOverlay').classList.add('show');
    document.getElementById('notificationBell').setAttribute('aria-expanded', 'true');
    panel.querySelector('button')?.focus();
    fetchNotifications();
}
function closeNotificationPanel() {
    const panel = document.getElementById('notificationPanel');
    if (!panel.classList.contains('show')) return;
    panel.classList.remove('show');
    document.getElementById('notificationOverlay').classList.remove('show');
    const bell = document.getElementById('notificationBell');
    bell.setAttribute('aria-expanded', 'false');
    bell.focus();
}
async function fetchNotifications() {
    const seq = ++notificationRequest;
    const list = document.getElementById('notificationList');
    try {
        const response = await WBApi.get('/api/client/notifications', {dedupe:false});
        if (seq !== notificationRequest) return;
        if (!response.success) throw new Error(response.message || '通知加载失败');
        const data = response.data;
        const count = data.unread_count || 0;
        const badge = document.getElementById('notificationBadge');
        badge.style.display = count ? 'flex' : 'none';
        badge.textContent = count > 99 ? '99+' : count;
        const rows = data.notifications || [];
        const visible = notifCollapsed ? rows.slice(0, notificationLimit) : rows;
        const expanded = new Set(Array.from(list.querySelectorAll('.ni-content.expanded'), n => n.id));
        const focused = list.contains(document.activeElement) && document.activeElement.id;
        let html = visible.map(item => {
            const id = Number(item.id);
            const open = expanded.has('nic_' + id);
            return `<div class="notification-item${item.is_read ? '' : ' unread'}">
                <button class="ni-title" id="nit_${id}" onclick="markNotificationRead(${id})"
                    title="${item.is_read ? '已读' : '标为已读'}">${esc(item.title)}</button>
                <div id="nic_${id}" class="ni-content${open ? ' expanded' : ''}">${esc(item.content)}</div>
                <button class="ni-expand-btn" id="nieb_${id}" aria-controls="nic_${id}" aria-expanded="${open}"
                    onclick="toggleNotificationContent(${id})">${open ? '收起' : '展开'}</button>
                <div class="ni-time">${esc(formatTimeStr(item.created_at))}
                    <button class="link-button" onclick="deleteNotification(${id})">删除</button>
                </div>
            </div>`;
        }).join('');
        if (rows.length > notificationLimit) {
            html += `<button class="link-button notification-more" id="notificationMore"
                aria-expanded="${!notifCollapsed}" onclick="notifCollapsed=!notifCollapsed;fetchNotifications()">
                ${notifCollapsed ? '展开更多（共 ' + rows.length + ' 条）' : '收起'}</button>`;
        }
        list.innerHTML = html || '<p class="notification-empty">暂无通知</p>';
        if (focused) document.getElementById(focused)?.focus({preventScroll:true});
    } catch (error) {
        if (seq === notificationRequest && !isAbort(error)) {
            list.innerHTML = '<p class="notification-empty">加载通知失败。<button class="link-button" onclick="fetchNotifications()">重新加载</button></p>';
        }
    }
}
async function markNotificationRead(id) {
    try {
        const result = await WBApi.put('/api/client/notifications/' + id + '/read');
        if (!result.success) throw new Error(result.message || '未能标为已读');
        await fetchNotifications();
    } catch (error) { showApiError(error); }
}
function toggleNotificationContent(id) {
    const expanded = document.getElementById('nic_' + id).classList.toggle('expanded');
    const button = document.getElementById('nieb_' + id);
    button.textContent = expanded ? '收起' : '展开';
    button.setAttribute('aria-expanded', String(expanded));
}
        function markAllNotificationsRead(){
            api('PUT','/api/client/notifications/read-all').then(function(r){if(r&&r.success){showToast('已全部标记为已读');fetchNotifications()}}).catch(function(e){showApiError(e)})
        }
        function deleteNotification(id){
            if(!confirm('确认删除此通知？'))return;
            api('DELETE','/api/client/notifications/'+id).then(function(r){if(r&&r.success)fetchNotifications()}).catch(function(e){showToast('删除失败','error')})
        }
        function clearAllNotifications(){
            if(!confirm('确认清空所有通知？此操作不可撤销。'))return;
            api('DELETE','/api/client/notifications').then(function(r){if(r&&r.success){showToast(r.message);fetchNotifications()}}).catch(function(e){showToast('清空失败','error')})
        }
        function formatTimeStr(iso){if(!iso)return'';try{var d=new Date(iso),now=new Date(),diff=now-d;if(diff<60000)return'刚刚';if(diff<3600000)return Math.floor(diff/60000)+'分钟前';if(diff<86400000)return Math.floor(diff/3600000)+'小时前';if(diff<604800000)return Math.floor(diff/86400000)+'天前';return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')+' '+String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0')}catch(e){return iso}}
        function startNotificationPoll(){
            PollScheduler.register('notifications',function(){
                /* 有 SSE 连接时不轮询，避免与流式事件重复 */
                if(window.WF_STREAM_ACTIVE)return;
                return fetchNotifications();
            },APP_CONFIG.poll.notifications);
            PollScheduler.register('token',refreshTokenDisplay,APP_CONFIG.poll.token);
            PollScheduler.register('chatStatus',checkAiChatStatus,APP_CONFIG.poll.chatStatus);
            PollScheduler.start();
        }
        function stopNotificationPoll(){PollScheduler.stop()}
        window.addEventListener('beforeunload',function(){stopNotificationPoll()});
