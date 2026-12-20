/* 仅生成报告用到的 Markdown 结构。正文中的 HTML、链接和图片原样显示为文字。 */
function renderReportMarkdown(text) {
    const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
    const output = [];
    const emphasis = /\*\*([^*\n]+)\*\*|\*([^*\n]+)\*/g;
    const inline = value => esc(value).replace(emphasis,
        (_, strong, italic) => strong ? '<strong>' + strong + '</strong>' : '<em>' + italic + '</em>');
    const cells = row => row.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/g)
        .map(cell => cell.trim().replace(/\\\|/g, '|'));
    const listPattern = /^\s*([-*+]|\d+[.)])\s+(.+)$/;
    const listTag = match => /\d/.test(match[1]) ? 'ol' : 'ul';
    const tableRow = (values, tag) => '<tr>' +
        values.map(value => '<' + tag + '>' + inline(value) + '</' + tag + '>').join('') + '</tr>';
    const isFence = line => /^\s*~{3}|^\s*\x60{3}/.test(line);

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        const heading = line.match(/^(#{1,6})\s+(.+)$/);
        if (heading) {
            const tag = 'h' + heading[1].length;
            output.push('<' + tag + '>' + inline(heading[2]) + '</' + tag + '>');
        } else if (isFence(line)) {
            const content = [];
            while (++i < lines.length && !isFence(lines[i])) content.push(lines[i]);
            output.push('<pre><code>' + esc(content.join('\n')) + '</code></pre>');
        } else if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(line)) {
            output.push('<hr>');
        } else if (line.includes('|') && lines[i + 1]?.includes('|')
            && cells(lines[i + 1]).every(value => /^:?-+:?$/.test(value))) {
            const header = cells(line);
            i++;
            output.push('<div class="report-table" tabindex="0" role="region" aria-label="报告表格"><table><thead>' +
                tableRow(header, 'th') + '</thead><tbody>');
            while (lines[i + 1]?.includes('|')) output.push(tableRow(cells(lines[++i]), 'td'));
            output.push('</tbody></table></div>');
        } else if (listPattern.test(line)) {
            const match = line.match(listPattern);
            const tag = listTag(match);
            const start = tag === 'ol' ? ' start="' + parseInt(match[1], 10) + '"' : '';
            output.push('<' + tag + start + '><li>' + inline(match[2]) + '</li>');
            while (i + 1 < lines.length) {
                const next = lines[i + 1].match(listPattern);
                if (!next || listTag(next) !== tag) break;
                output.push('<li>' + inline(next[2]) + '</li>');
                i++;
            }
            output.push('</' + tag + '>');
        } else if (line.startsWith('> ')) {
            output.push('<blockquote>' + inline(line.slice(2)) + '</blockquote>');
        } else {
            output.push('<p>' + inline(line) + '</p>');
        }
    }
    return output.join('');
}
