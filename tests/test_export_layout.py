"""用合成内容回读两种导出文件，不经过项目、数据库或在线模型。"""
import re

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from pypdf import PdfReader
import pytest

from backend.agents.tools.export_service import ExportService, ExportStyle


REPORT = r"""# **绩效评价** <甲>&乙
#### 四级标题
12. **重点**与说明
15) 复核 *原件*
- 数据来源
+ 附件 <b>原样</b>
* 证明材料
算式 3 * 4 * 5 和 A*B*C、2*3+4*5、2 ** 3 ** 4、x_1 + y_2
正文含 < > &，原文 --- 不要消失。
---
*报告由 Performance Eval Agent 自动生成*
"""

TABLE = r"""| **指标** | 说明 | 分数 |
| :--- | :---: | ---: |
| 预算\|决算 | **附件** <A&B> | 0 |
| 尾部\| | A*B*C | --- |
| 补充 | | 9 |
表后正文
"""


def word(tmp_path, content):
    path = ExportService.export_to_word(content, "排版", ExportStyle(heading1_font_size=18),
                                        str(tmp_path), include_title_page=False)
    return Document(path)


def pdf(tmp_path, content):
    path = ExportService.export_to_pdf(content, "排版", ExportStyle.classic(), str(tmp_path))
    return [page.extract_text() for page in PdfReader(path).pages]


def compact(text):
    return re.sub(r"\s+", "", text)


def test_word_heading_list_emphasis_and_divider(tmp_path):
    paragraphs = word(tmp_path, REPORT).paragraphs
    text = [p.text for p in paragraphs]
    assert paragraphs[0].style.name == "Heading 1"
    assert paragraphs[0].runs[0].font.size.pt == 18
    assert paragraphs[1].style.name == "Heading 4"
    assert text[:4] == ["绩效评价 <甲>&乙", "四级标题", "12. 重点与说明", "15) 复核 原件"]
    assert any(r.bold and r.text == "重点" for r in paragraphs[2].runs)
    assert text[4:7] == ["数据来源", "附件 <b>原样</b>", "证明材料"]
    assert all(p.style.name == "List Bullet" for p in paragraphs[4:7])
    assert text[7:9] == REPORT.splitlines()[7:9]
    assert "---" not in text
    assert any(p._p.find(".//" + qn("w:pBdr")) is not None for p in paragraphs)
    assert text[-1] == "报告由 Performance Eval Agent 自动生成"
    assert paragraphs[-1].runs[0].italic


def test_pdf_preserves_original_numbers_formulas_and_xml_text(tmp_path):
    text = compact("".join(pdf(tmp_path, REPORT)))
    assert "绩效评价<甲>&乙四级标题12.重点与说明15)复核原件" in text
    assert "•数据来源•附件<b>原样</b>•证明材料" in text
    assert compact(REPORT.splitlines()[7]) in text
    assert "正文含<>&，原文---不要消失。报告由PerformanceEvalAgent自动生成" in text
    assert text.count("---") == 1


def test_word_table_alignment_escapes_and_header(tmp_path):
    doc = word(tmp_path, TABLE)
    table, = doc.tables
    assert [[cell.text for cell in row.cells] for row in table.rows] == [
        ["指标", "说明", "分数"],
        ["预算|决算", "附件 <A&B>", "0"],
        ["尾部|", "A*B*C", "---"],
        ["补充", "", "9"],
    ]
    assert table.rows[0]._tr.find(".//" + qn("w:tblHeader")) is not None
    assert [c.paragraphs[0].alignment for c in table.rows[1].cells] == [
        WD_ALIGN_PARAGRAPH.LEFT, WD_ALIGN_PARAGRAPH.CENTER, WD_ALIGN_PARAGRAPH.RIGHT,
    ]
    assert doc.paragraphs[-1].text == "表后正文"


def test_pdf_table_separator_and_escaped_pipes(tmp_path):
    text = compact("".join(pdf(tmp_path, TABLE)))
    assert text == "指标说明分数预算|决算附件<A&B>0尾部|A*B*C---补充9表后正文"


def test_tables_without_outer_pipes_and_non_table_text(tmp_path):
    content = "事项 | 完成率\n:--- | ---:\n支付 | 98%\n\n|正文单行|\n说明 --- 保留\n"
    doc = word(tmp_path, content)
    table, = doc.tables
    assert [cell.text for cell in table.rows[1].cells] == ["支付", "98%"]
    assert [p.text for p in doc.paragraphs] == ["|正文单行|", "说明 --- 保留"]
    assert compact("".join(pdf(tmp_path, content))) == "事项完成率支付98%|正文单行|说明---保留"


def test_pdf_repeats_header_and_keeps_long_chinese_cells_across_pages(tmp_path):
    rows = [f"| 项目{i:03} | {'完整佐证材料' * 10} |" for i in range(65)]
    rows.append("| 附注 | 首段" + "现场核对记录" * 260 + "尾段 |")
    pages = pdf(tmp_path, "| 指标名称 | 核查说明 |\n| --- | --- |\n" + "\n".join(rows))
    assert len(pages) >= 3
    for page in pages:
        assert compact(page).startswith("指标名称核查说明")
        assert compact(page).count("指标名称核查说明") == 1
        assert compact(page) != "指标名称核查说明"
    text = compact("".join(pages)).replace("指标名称核查说明", "")
    assert re.findall(r"项目\d{3}", text) == [f"项目{i:03}" for i in range(65)]
    assert "附注首段" + "现场核对记录" * 260 + "尾段" in text


def test_pdf_accepts_one_extra_line_beyond_a_full_page(tmp_path):
    note = "附注首段" + "核" * 900 + "尾段"
    pages = pdf(tmp_path, "| 指标名称 | 核查说明 |\n| --- | --- |\n| 附注 | " + note[2:] + " |")
    assert compact("".join(pages)).replace("指标名称核查说明", "") == note


def test_custom_cover_and_formula_inside_emphasis_and_code(tmp_path):
    title = "绩效 <A&B> 2026"
    style = ExportStyle(font_name="SimHei", body_font_size=15, page_margin_left=3, line_spacing=2)
    body = "**比值 3 * 4 * 5** 和 `A*B*C`、__核验 <一>&二__"
    expected = "比值 3 * 4 * 5 和 A*B*C、核验 <一>&二"
    doc = Document(ExportService.export_to_word(body, "封面", style, str(tmp_path), title=title))
    assert title in [p.text for p in doc.paragraphs]
    assert doc.paragraphs[-1].text == expected
    assert doc.styles["Normal"].font.size.pt == 15
    assert doc.sections[0].left_margin.cm == pytest.approx(3, abs=0.01)
    assert doc.paragraphs[-1].paragraph_format.line_spacing == 2
    path = ExportService.export_to_pdf(body, "封面", style, str(tmp_path), title=title)
    cover, content = PdfReader(path).pages
    assert compact(title) in compact(cover.extract_text())
    assert compact(content.extract_text()) == compact(expected)


@pytest.mark.parametrize("symbol", ["***", "___", "- - -"])
def test_only_standalone_rules_become_dividers(tmp_path, symbol):
    content = f"前言\n{symbol}\n尾注"
    assert [p.text for p in word(tmp_path, content).paragraphs if p.text] == ["前言", "尾注"]
    assert compact("".join(pdf(tmp_path, content))) == "前言尾注"


def test_structured_score_table_keeps_literal_names_and_zero(tmp_path):
    path = ExportService.export_score_table_to_word(
        [{"level3_name": "**原始名称**", "score": 3, "score_obtained": 0, "score_reason": "A*B*C"}],
        "评分表", ExportStyle.classic(), str(tmp_path),
    )
    table, = Document(path).tables
    assert [c.text for c in table.rows[1].cells][2:] == ["**原始名称**", "3", "0", "A*B*C"]
    assert table.rows[0]._tr.find(".//" + qn("w:tblHeader")) is not None
