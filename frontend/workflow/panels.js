/* 两个工作流入口共用静态表单。服务端内容由各工具单独转义或写入 textContent。 */
(function () {
    const host = document.getElementById('workflow-tool-panels');
    if (!host) return;
    host.innerHTML = `
            <section id="indicator-panel" data-tool-panel class="card hidden">
                <h3>指标排序</h3>
                <p class="muted">每次只调整同级指标。调整后将保留已核分值，并标记下游待复核项。</p>
                <fieldset id="indicator-list" data-tool="reorder" aria-label="指标排序"></fieldset>
                <button class="btn btn-sm" data-tool="reorder" onclick="openIndicatorTree()">重新加载</button>
                <button class="btn btn-sm" onclick="document.getElementById('indicator-panel').classList.add('hidden')">收起</button>
            </section>
            <section id="scoring-panel" class="card hidden" aria-labelledby="scoring-title" style="margin-top:16px;">
                <h3 id="scoring-title">逐指标评分</h3>
                <p class="muted">只保存修改的指标。未核实的项目可留空，输入 0 表示确认零分。已核实的得分不能清空。</p>
                <fieldset id="score-rows" aria-label="指标得分及理由"></fieldset>
                <div class="panel-actions">
                    <button id="save-scores" class="btn btn-accent" onclick="saveIndicatorScores()">保存评分</button>
                    <button class="btn" onclick="openIndicatorScoring(true)">重新加载评分</button>
                    <button class="btn" onclick="document.getElementById('scoring-panel').classList.add('hidden')">收起</button>
                </div>
                <p id="score-result" role="status"></p>
            </section>

            <!-- Score Summary (Step 11) -->
            <div data-tool-panel id="score-summary-panel" class="card hidden" style="margin-top:16px;">
                <h3>评分汇总与等级判定</h3>
                <div id="score-summary-content"></div>
                <div id="score-chart" role="group" aria-label="一级指标得分率"></div>
            </div>

            <!-- Logic Verification (Step 10+) -->
            <section data-tool-panel id="quality-panel" class="card hidden" aria-labelledby="quality-title">
                <h3 id="quality-title">报告质量检查</h3>
                <p class="muted">按已保存的步骤检查内容和评分记录。修改项目后请重新检查。</p>
                <p id="quality-result" class="report-preview" role="status"></p>
                <div class="panel-actions">
                    <button class="btn btn-sm" data-tool="quality" onclick="openQualityPanel()">重新检查</button>
                    <button class="btn btn-sm" onclick="document.getElementById('quality-panel').classList.add('hidden')">收起</button>
                </div>
                <h4>多视角分析</h4>
                <p class="muted">基于第 7、9 步已保存的分析。生成会调用项目模型并消耗用量，结果仅供预览。</p>
                <div class="panel-actions">
                    <select id="analysis-view" aria-label="分析视角" data-tool="quality">
                        <option value="finance">财政部门</option><option value="congress">人大监督</option>
                        <option value="audit">审计部门</option><option value="management">项目管理方</option>
                        <option value="third_party">独立第三方</option>
                    </select>
                    <button class="btn btn-sm" data-tool="quality" onclick="previewPerspective()">生成视角分析</button>
                </div>
                <p id="perspective-output" class="report-preview" role="status"></p>
            </section>

            <div data-tool-panel id="logic-verification-panel" class="card hidden" style="margin-top:16px;">
                <h3 id="logic-verification-title">逻辑校对结果</h3>
                <div id="logic-verification-content" class="report-preview"></div>
            </div>

            <!-- Deduction Points (Step 9) -->
            <div data-tool-panel id="deduction-panel" class="card hidden" style="margin-top:16px;">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
                    <h3>📌 扣分点提取与选择</h3>
                    <button class="btn" aria-label="收起扣分点" onclick="document.getElementById('deduction-panel').classList.add('hidden')">✕</button>
                </div>
                <fieldset data-tool="deductions">
                <div id="deduction-list" style="max-height:300px; overflow-y:auto; margin-bottom:12px;"></div>
                <div style="margin-bottom:12px;">
                    <label for="manual-problem-input">手动添加问题</label>
                    <div style="display:flex; gap:8px;">
                        <input id="manual-problem-input" oninput="deductionsDirty = true" placeholder="输入问题描述..." style="flex:1;">
                        <button class="btn btn-accent" onclick="addManualProblem()">添加</button>
                    </div>
                    <div id="manual-problems-list" style="margin-top:8px;"></div>
                </div>
                <button class="btn btn-accent" onclick="confirmDeductions()">保存扣分点与问题</button>
                <button class="btn" onclick="extractDeductions(true)">重新加载</button>
                </fieldset>
            </div>

            <!-- Template Library (Step 3) -->
            <div data-tool-panel id="template-panel" class="card hidden" style="margin-top:16px;">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
                    <h3>📋 指标体系模板库</h3>
                    <button class="btn" aria-label="收起模板库" onclick="document.getElementById('template-panel').classList.add('hidden')">✕</button>
                </div>
                <fieldset data-tool="templates">
                <div id="template-list" style="max-height:300px; overflow-y:auto; margin-bottom:12px;"></div>
                <div class="two-col">
                    <label>模板名称<input id="template-name" maxlength="100"></label>
                    <label>模板类型<input id="template-type" placeholder="自定义" maxlength="80"></label>
                </div>
                <button class="btn btn-accent" onclick="saveCurrentAsTemplate()">保存当前指标为个人模板</button>
                </fieldset>
            </div>

            <section class="card hidden" id="module-panel" data-tool-panel aria-labelledby="module-title">
                <h3 id="module-title">基本情况模块</h3>
                <p class="muted" id="module-status" role="status">保存后可继续编辑或生成内容。复核后重新组装报告。</p>
                <fieldset data-tool="modules">
                    <div class="two-col">
                        <label>选择模块<select id="module-select" onchange="selectModule(this.value)"></select></label>
                        <label>模块名称<input id="module-name" maxlength="120" placeholder="如 项目合规性分析"></label>
                    </div>
                    <label>模块正文<textarea id="module-content" rows="7"></textarea></label>
                    <div class="panel-actions">
                        <button id="module-save" class="btn btn-accent" onclick="submitModule()">保存</button>
                        <button id="module-generate" class="btn" hidden onclick="submitModule('generate')">AI 生成并保存</button>
                        <button id="module-delete" class="btn btn-danger" hidden onclick="submitModule('delete')">删除模块</button>
                        <button class="btn" onclick="addCustomModule(true)">重新加载</button>
                        <button class="btn" onclick="document.getElementById('module-panel').classList.add('hidden')">收起</button>
                    </div>
                </fieldset>
            </section>

            <!-- Report Assembly (Step 14) -->
            <div data-tool-panel id="report-assembly-panel" class="card hidden" style="margin-top:16px;">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
                    <h3>📑 报告章节顺序 (支持拖拽排序)</h3>
                    <button class="btn" aria-label="收起报告组装" onclick="document.getElementById('report-assembly-panel').classList.add('hidden')">✕</button>
                </div>
                <p id="order-status" class="muted" role="status"></p>
                <section id="assembly-draft" hidden>
                    <h4>报告草稿 · 未替换已保存的报告</h4>
                    <pre id="assembly-draft-content" class="report-preview" tabindex="0" aria-label="组装草稿"></pre>
                </section>
                <fieldset data-tool="assembly">
                <div id="section-order-list" style="margin-bottom:12px;"></div>
                <div style="display:flex; gap:8px; flex-wrap:wrap;">
                    <button class="btn btn-accent" onclick="assembleReport()">组装报告</button>
                    <button class="btn" onclick="saveReportOrder()">只保存章节设置</button>
                    <button class="btn" data-tool="check" onclick="checkReportFormat()">校对已保存报告</button>
                    <button class="btn" onclick="openReportAssembly(true)">重新加载</button>
                </div>
                </fieldset>
            </div>

            <!-- Export Style (Cross-step) -->
            <div data-tool-panel id="export-style-panel" class="card hidden" style="margin-top:16px;">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
                    <h3>🎨 导出样式设置</h3>
                    <button class="btn" aria-label="收起导出样式" onclick="document.getElementById('export-style-panel').classList.add('hidden')">✕</button>
                </div>
                <p class="muted">字体用于 Word。PDF 使用内置中文字体，应用字号、行间距和页边距。</p>
                <fieldset data-tool="style" oninput="styleDirty = true">
                <div class="two-col">
                    <div>
                        <label for="export-font">Word 字体</label>
                        <select id="export-font">
                            <option value="SimSun">宋体 (SimSun)</option>
                            <option value="SimHei">黑体 (SimHei)</option>
                            <option value="KaiTi">楷体 (KaiTi)</option>
                            <option value="FangSong">仿宋 (FangSong)</option>
                        </select>
                    </div>
                    <div>
                        <label for="export-font-size">正文字号</label>
                        <input type="number" id="export-font-size" value="12" min="8" max="24">
                    </div>
                    <div>
                        <label for="export-line-spacing">行间距</label>
                        <input type="number" id="export-line-spacing" value="1.5" min="1.0" max="3.0" step="0.1">
                    </div>
                    <div>
                        <label for="export-page-margin">页边距（厘米）</label>
                        <input type="number" id="export-page-margin" value="2.5" min="1.0" max="5.0" step="0.1">
                    </div>
                </div>
                <div class="panel-actions">
                    <button class="btn btn-accent" onclick="saveExportStyle()">保存样式</button>
                    <button class="btn" onclick="openExportStyle(true)">重新加载</button>
                </div>
                </fieldset>
            </div>
    `;
})();
