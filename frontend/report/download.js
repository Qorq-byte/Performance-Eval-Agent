/* 独立报告页、工作流页共用。WBApi 只在服务端明确允许强制导出且用户确认后重放。 */
async function downloadGeneratedReport(sessionId, format, revision, step) {
    const path = step && step !== 14 ? '/api/agent/workflow/export-step' : '/api/agent/workflow/export';
    const result = await WBApi.post(path, {
        session_id: sessionId, format, revision, step_number: step
    }, { long: true });
    const name = result.data?.file_name;
    if (!result.success || !name) throw new Error(result.detail || result.message || '未返回导出文件名');

    const response = await WBApi.blob('/api/agent/download/' + encodeURIComponent(name), { dedupe: false });
    const file = await response.blob();
    // 登录页或 JSON 错误即便错误地带上附件头，也不能冒充已完成的文档。
    const magic = new Uint8Array(await file.slice(0, 5).arrayBuffer());
    const signature = format === 'pdf' ? [37, 80, 68, 70, 45] : [80, 75, 3, 4];
    if (!signature.every((value, i) => magic[i] === value)
        || !name.toLowerCase().endsWith(format === 'pdf' ? '.pdf' : '.docx')) {
        throw new Error('未收到有效的报告文件，请重试。');
    }
    const link = document.createElement('a');
    const url = URL.createObjectURL(file);
    try {
        link.href = url;
        link.download = name;
        link.hidden = true;
        document.body.appendChild(link);
        link.click();
    } finally {
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
    }
    return name;
}
