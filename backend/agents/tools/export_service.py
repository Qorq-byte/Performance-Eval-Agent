"""
文档导出服务
支持PDF和Word格式导出，经典排版和自定义排版模式
"""
import os
import re
from typing import List, Dict, Any, Optional, Tuple
from datetime import datetime
from loguru import logger

from docx import Document
from docx.shared import Pt, Cm, RGBColor
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.oxml.ns import qn
from docx.oxml import OxmlElement


# 只处理成对的标记。乘式中的 2 * 3 * 4、A*B*C 和变量名中的下划线保留原样。
_INLINE = re.compile(
    r"`(?P<code>[^`\n]+)`"
    r"|(?<![a-zA-Z0-9_*])(?P<strong>\*\*|__)(?=\S)(?P<bold>.+?)(?<!\s)(?P=strong)(?![a-zA-Z0-9_*])"
    r"|(?<![\w*)])(?P<em>[*_])(?=[^\s*_])(?P<italic>[^*_\n]+?)(?<!\s)(?P=em)(?![\w*])"
)


def _inline_parts(text):
    """共享行内解析。原始文本到达具体格式的渲染器后才进行转义。"""
    start = 0
    for match in _INLINE.finditer(text):
        if match.start() > start:
            yield "text", text[start:match.start()]
        if match["bold"]:
            yield "bold", match["bold"]
        elif match["italic"]:
            yield "italic", match["italic"]
        else:
            yield "code", match["code"]
        start = match.end()
    if start < len(text):
        yield "text", text[start:]


def _cells(line):
    parts = re.split(r"(?<!\\)\|", line.strip())
    if parts and not parts[0]:
        parts.pop(0)
    if parts and not parts[-1]:
        parts.pop()
    return [part.strip().replace(r"\|", "|") for part in parts]


def _is_separator(cells):
    return bool(cells) and all(re.fullmatch(r":?-+:?", cell) for cell in cells)


def _table_data(lines):
    rows = [_cells(line) for line in lines]
    markers = rows.pop(1) if len(rows) > 1 and _is_separator(rows[1]) else []
    # 不齐的表格也保留全部单元格，两个格式使用相同的列数。
    columns = max(map(len, rows), default=0)
    for row in rows:
        row.extend([""] * (columns - len(row)))
    alignments = [None] * columns
    for i, marker in enumerate(markers[:columns]):
        if marker.endswith(":"):
            alignments[i] = "CENTER" if marker.startswith(":") else "RIGHT"
        elif marker.startswith(":"):
            alignments[i] = "LEFT"
    return rows, alignments


def _markdown_blocks(content):
    """同时供 Word 和 PDF 使用，避免两条导出路径对同一段落作不同判断。"""
    lines = [line.strip() for line in content.splitlines()]
    i = 0
    while i < len(lines):
        line = lines[i]
        i += 1
        if not line:
            continue
        if re.fullmatch(r"([-*_])(?:\s*\1){2,}", line):
            yield "rule", None
        elif heading := re.match(r"^(#{1,6})\s+(.+)", line):
            yield "heading", (len(heading[1]), heading[2])
        elif ("|" in line and i < len(lines) and "|" in lines[i]
              and _is_separator(_cells(lines[i]))):
            start = i - 1
            i += 1
            while i < len(lines) and "|" in lines[i]:
                if line.startswith("|") and not lines[i].startswith("|"):
                    break
                i += 1
            yield "table", lines[start:i]
        elif bullet := re.match(r"^[-*+]\s+(.+)", line):
            yield "bullet", bullet[1]
        elif re.match(r"^\d+[.)]\s+", line):
            yield "number", line
        else:
            yield "text", line


class ExportStyle:
    """排版样式配置"""

    def __init__(
        self,
        font_name: str = "微软雅黑",
        title_font_size: int = 22,
        heading1_font_size: int = 16,
        heading2_font_size: int = 14,
        body_font_size: int = 12,
        table_font_size: int = 10,
        line_spacing: float = 1.5,
        paragraph_spacing: float = 6,
        page_margin_top: float = 2.54,
        page_margin_bottom: float = 2.54,
        page_margin_left: float = 3.17,
        page_margin_right: float = 3.17,
        title_color: Tuple[int, int, int] = (0, 51, 102),
        heading_color: Tuple[int, int, int] = (0, 51, 102),
        table_header_color: Tuple[int, int, int] = (0, 51, 102),
        table_header_bg: Tuple[int, int, int] = (220, 230, 241),
    ):
        self.font_name = font_name
        self.title_font_size = title_font_size
        self.heading1_font_size = heading1_font_size
        self.heading2_font_size = heading2_font_size
        self.body_font_size = body_font_size
        self.table_font_size = table_font_size
        self.line_spacing = line_spacing
        self.paragraph_spacing = paragraph_spacing
        self.page_margin_top = page_margin_top
        self.page_margin_bottom = page_margin_bottom
        self.page_margin_left = page_margin_left
        self.page_margin_right = page_margin_right
        self.title_color = title_color
        self.heading_color = heading_color
        self.table_header_color = table_header_color
        self.table_header_bg = table_header_bg

    @classmethod
    def classic(cls) -> "ExportStyle":
        """经典排版模式"""
        return cls()

    @classmethod
    def from_dict(cls, config: Dict[str, Any]) -> "ExportStyle":
        """从字典创建（自定义排版）"""
        return cls(
            font_name=config.get("font_name", "微软雅黑"),
            title_font_size=config.get("title_font_size", 22),
            heading1_font_size=config.get("heading1_font_size", 16),
            heading2_font_size=config.get("heading2_font_size", 14),
            body_font_size=config.get("body_font_size", 12),
            table_font_size=config.get("table_font_size", 10),
            line_spacing=config.get("line_spacing", 1.5),
            paragraph_spacing=config.get("paragraph_spacing", 6),
            page_margin_top=config.get("page_margin_top", 2.54),
            page_margin_bottom=config.get("page_margin_bottom", 2.54),
            page_margin_left=config.get("page_margin_left", 3.17),
            page_margin_right=config.get("page_margin_right", 3.17),
        )


class ExportService:
    """文档导出服务"""

    EXPORT_DIR = "exports"

    @classmethod
    def ensure_export_dir(cls, base_dir: str = ".") -> str:
        """确保导出目录存在"""
        export_path = os.path.join(base_dir, cls.EXPORT_DIR)
        os.makedirs(export_path, exist_ok=True)
        return export_path

    @classmethod
    def export_to_word(
        cls,
        content: str,
        file_name: str,
        style: ExportStyle,
        base_dir: str = ".",
        title: Optional[str] = None,
        include_title_page: bool = True,
    ) -> str:
        """
        导出Word文档

        Args:
            content: Markdown或纯文本内容
            file_name: 输出文件名（不含扩展名）
            style: 排版样式
            base_dir: 基础目录
            title: 文档标题（可选）
            include_title_page: 是否包含封面页

        Returns:
            导出文件的完整路径
        """
        export_dir = cls.ensure_export_dir(base_dir)
        safe_name = cls._sanitize_filename(file_name)
        file_path = os.path.join(export_dir, f"{safe_name}.docx")

        doc = Document()

        # 页面设置
        cls._setup_page(doc, style)

        # 设置默认字体
        cls._setup_default_font(doc, style)

        # 封面页
        if include_title_page:
            cls._add_title_page(doc, title or file_name, style)
            doc.add_page_break()

        # 解析Markdown内容并添加
        cls._render_content(doc, content, style)

        doc.save(file_path)
        logger.info(f"Word文档已导出: {file_path}")
        return file_path

    @classmethod
    def export_indicator_table_to_word(
        cls,
        indicator_system: Dict[str, Any],
        file_name: str,
        style: ExportStyle,
        base_dir: str = ".",
        title: Optional[str] = None,
    ) -> str:
        """
        导出指标体系表格到Word

        表格列：一级指标、二级指标、三级指标、分值、指标解释、评分标准
        """
        export_dir = cls.ensure_export_dir(base_dir)
        safe_name = cls._sanitize_filename(file_name)
        file_path = os.path.join(export_dir, f"{safe_name}.docx")

        doc = Document()
        cls._setup_page(doc, style)
        cls._setup_default_font(doc, style)

        # 标题
        if title:
            cls._add_heading(doc, title, style, level=0)

        # 构建指标体系表格
        level1_indicators = indicator_system.get("level1_indicators", [])
        rows_data = []
        for l1 in level1_indicators:
            l1_name = f"{l1.get('name', '')}（{l1.get('score', '')}分）"
            for l2 in (l1.get("children", []) or []):
                l2_name = f"{l2.get('name', '')}（{l2.get('score', '')}分）"
                l3_list = l2.get("children", []) or []
                if l3_list:
                    for l3 in l3_list:
                        rows_data.append([
                            l1_name,
                            l2_name,
                            l3.get("name", ""),
                            str(l3.get("score", "")),
                            l3.get("explanation", "") or "",
                            l3.get("scoring_standard", "") or "",
                        ])
                        l1_name = ""  # 合并单元格用（简化处理）
                        l2_name = ""
                else:
                    rows_data.append([
                        l1_name, l2_name, "", "", "", ""
                    ])
                    l1_name = ""

        # 创建表格
        headers = ["一级指标", "二级指标", "三级指标", "分值", "指标解释", "评分标准"]
        cls._create_formatted_table(doc, headers, rows_data, style)

        doc.save(file_path)
        logger.info(f"指标体系表格已导出: {file_path}")
        return file_path

    @classmethod
    def export_score_table_to_word(
        cls,
        score_data: List[Dict[str, Any]],
        file_name: str,
        style: ExportStyle,
        base_dir: str = ".",
        title: Optional[str] = None,
    ) -> str:
        """
        导出评分表到Word

        表格列：一级指标、二级指标、三级指标、分值、得分、扣分原因
        """
        export_dir = cls.ensure_export_dir(base_dir)
        safe_name = cls._sanitize_filename(file_name)
        file_path = os.path.join(export_dir, f"{safe_name}.docx")

        doc = Document()
        cls._setup_page(doc, style)
        cls._setup_default_font(doc, style)

        if title:
            cls._add_heading(doc, title, style, level=0)

        headers = ["一级指标", "二级指标", "三级指标", "分值", "得分", "扣分原因"]
        rows_data = []
        for item in score_data:
            rows_data.append([
                item.get("level1_name", ""),
                item.get("level2_name", ""),
                item.get("level3_name", ""),
                str(item.get("score", "")),
                str(item.get("score_obtained", "")),
                item.get("score_reason", "") or "",
            ])

        cls._create_formatted_table(doc, headers, rows_data, style)

        doc.save(file_path)
        logger.info(f"评分表已导出: {file_path}")
        return file_path

    @classmethod
    def export_to_pdf(
        cls,
        content: str,
        file_name: str,
        style: ExportStyle,
        base_dir: str = ".",
        title: Optional[str] = None,
    ) -> str:
        """
        导出PDF文档（reportlab 实现，中文使用内置 STSong-Light 字体）
        """
        from reportlab.lib.pagesizes import A4
        from reportlab.lib.units import cm
        from reportlab.lib import colors
        from reportlab.lib.styles import ParagraphStyle
        from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, PageBreak, HRFlowable

        cls._register_pdf_font()

        export_dir = cls.ensure_export_dir(base_dir)
        safe_name = cls._sanitize_filename(file_name)
        file_path = os.path.join(export_dir, f"{safe_name}.pdf")

        doc = SimpleDocTemplate(
            file_path,
            pagesize=A4,
            topMargin=style.page_margin_top * cm,
            bottomMargin=style.page_margin_bottom * cm,
            leftMargin=style.page_margin_left * cm,
            rightMargin=style.page_margin_right * cm,
            title=title or file_name,
        )

        body = ParagraphStyle(
            "Body", fontName=cls.PDF_FONT, fontSize=style.body_font_size,
            leading=style.body_font_size * style.line_spacing,
            spaceAfter=style.paragraph_spacing, wordWrap="CJK",
        )
        item = ParagraphStyle("List", parent=body, leftIndent=2 * style.body_font_size,
                              firstLineIndent=-1.5 * style.body_font_size)
        heading = ParagraphStyle("Heading", parent=body, keepWithNext=True,
                                 textColor=colors.HexColor("#" + cls._rgb_to_hex(style.heading_color)))
        h1 = ParagraphStyle("H1", parent=heading, fontSize=style.heading1_font_size,
                            leading=style.heading1_font_size * 1.3, spaceBefore=14, spaceAfter=8)
        h2 = ParagraphStyle("H2", parent=heading, fontSize=style.heading2_font_size,
                            leading=style.heading2_font_size * 1.3, spaceBefore=10, spaceAfter=6)
        h3 = ParagraphStyle("H3", parent=heading, fontSize=style.body_font_size + 1,
                            leading=(style.body_font_size + 1) * 1.3, spaceBefore=8, spaceAfter=4)
        title_style = ParagraphStyle(
            "DocTitle", fontName=cls.PDF_FONT, fontSize=style.title_font_size,
            leading=style.title_font_size * 1.4, alignment=1, spaceAfter=24, wordWrap="CJK",
        )
        center = ParagraphStyle("Center", parent=body, alignment=1)

        elements = []

        # 封面页
        if title:
            elements.append(Spacer(1, 6 * cm))
            elements.append(Paragraph(cls._md_escape(title), title_style))
            elements.append(Spacer(1, 1 * cm))
            elements.append(Paragraph(datetime.now().strftime("%Y年%m月%d日"), center))
            elements.append(PageBreak())

        for kind, value in _markdown_blocks(content):
            if kind == "heading":
                level, text = value
                elements.append(Paragraph(cls._md_escape(cls._md_plain(text)), {1: h1, 2: h2}.get(level, h3)))
            elif kind == "rule":
                elements.append(HRFlowable(width="100%", thickness=0.5, color=colors.lightgrey,
                                           spaceBefore=4, spaceAfter=8))
            elif kind == "table":
                elements.extend(cls._pdf_table(value, style))
            else:
                prefix = "• " if kind == "bullet" else ""
                elements.append(Paragraph(prefix + cls._pdf_inline(value, style),
                                          item if kind in ("number", "bullet") else body))

        doc.build(elements)
        logger.info(f"PDF文档已导出: {file_path}")
        return file_path

    PDF_FONT = "STSong-Light"
    _pdf_font_registered = False

    @classmethod
    def _register_pdf_font(cls):
        """注册中文字体（幂等）"""
        if cls._pdf_font_registered:
            return
        from reportlab.pdfbase import pdfmetrics
        from reportlab.pdfbase.cidfonts import UnicodeCIDFont
        pdfmetrics.registerFont(UnicodeCIDFont(cls.PDF_FONT))
        cls._pdf_font_registered = True

    @staticmethod
    def _md_escape(text: str) -> str:
        """转义XML特殊字符，避免Paragraph解析错误"""
        return (
            text.replace("&", "&amp;")
                .replace("<", "&lt;")
                .replace(">", "&gt;")
        )

    @staticmethod
    def _md_plain(text: str) -> str:
        return "".join(part for _, part in _inline_parts(text))

    @classmethod
    def _pdf_inline(cls, text, style):
        # STSong-Light 没有粗斜体字形，用文本颜色区分强调，仅插入本地生成的标签。
        colors = {"bold": cls._rgb_to_hex(style.heading_color), "italic": "52677B"}
        parts = []
        for kind, part in _inline_parts(text):
            escaped = cls._md_escape(part)
            parts.append(f'<font color="#{colors[kind]}">{escaped}</font>' if kind in colors else escaped)
        return "".join(parts)

    @classmethod
    def _pdf_table(cls, lines: List[str], style: ExportStyle) -> List[Any]:
        """将Markdown表格行转换为 reportlab Table flowable"""
        from reportlab.lib import colors
        from reportlab.lib.styles import ParagraphStyle
        from reportlab.lib.enums import TA_CENTER, TA_LEFT, TA_RIGHT
        from reportlab.lib.units import cm
        from reportlab.platypus import Table, TableStyle, Paragraph, PageBreak

        class ReportTable(Table):
            def split(self, availWidth, availHeight):
                parts = super().split(availWidth, availHeight)
                if len(parts) > 1:
                    # 剩余空间可能只放得下一小段长行。续表应从新页开始，
                    # 否则重复表头会同时出现在当前页底部和下一页顶部。
                    parts.insert(1, PageBreak())
                return parts

        rows, alignments = _table_data(lines)
        if not rows or not rows[0]:
            return []

        cell_style = ParagraphStyle(
            "Cell", fontName=cls.PDF_FONT, fontSize=style.table_font_size,
            leading=style.table_font_size * 1.3, wordWrap="CJK",
        )
        header_style = ParagraphStyle(
            "CellHeader", parent=cell_style, textColor=colors.HexColor("#" + cls._rgb_to_hex(style.table_header_color)),
        )
        aligned = {"LEFT": TA_LEFT, "CENTER": TA_CENTER, "RIGHT": TA_RIGHT}
        cell_styles = [ParagraphStyle(f"Cell{i}", parent=cell_style, alignment=aligned.get(a, TA_LEFT))
                       for i, a in enumerate(alignments)]
        header_style.alignment = TA_CENTER
        data = []
        for r_i, row in enumerate(rows):
            data.append([
                Paragraph(cls._pdf_inline(c, style), header_style if r_i == 0 else cell_styles[i])
                for i, c in enumerate(row)
            ])

        # 固定列宽：避免表格总宽超过可用宽度导致 negative availWidth 布局错误
        # SimpleDocTemplate 的默认内容框左右各留有 6pt 内边距。
        usable_width = 21.0 * cm - (style.page_margin_left + style.page_margin_right) * cm - 12
        col_count = len(rows[0])
        col_widths = [usable_width / col_count] * col_count

        # 最小拆分片段保留一行文字和上下各 3pt 的留白，允许末页只余一行。
        table = ReportTable(data, colWidths=col_widths, hAlign="CENTER", repeatRows=1,
                            splitInRow=cell_style.leading + 6, spaceAfter=8)
        table.setStyle(TableStyle([
            ("GRID", (0, 0), (-1, -1), 0.5, colors.grey),
            ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor(
                "#%02X%02X%02X" % style.table_header_bg)),
            ("VALIGN", (0, 0), (-1, -1), "TOP"),
            ("TOPPADDING", (0, 0), (-1, -1), 3),
            ("BOTTOMPADDING", (0, 0), (-1, -1), 3),
        ]))
        return [table]

    # ─── 内部方法 ────────────────────────────────────

    @classmethod
    def _setup_page(cls, doc: Document, style: ExportStyle):
        """设置页面边距"""
        section = doc.sections[0]
        section.page_width = Cm(21)
        section.page_height = Cm(29.7)
        section.top_margin = Cm(style.page_margin_top)
        section.bottom_margin = Cm(style.page_margin_bottom)
        section.left_margin = Cm(style.page_margin_left)
        section.right_margin = Cm(style.page_margin_right)

    @classmethod
    def _setup_default_font(cls, doc: Document, style: ExportStyle):
        """设置文档默认字体"""
        style_obj = doc.styles['Normal']
        font = style_obj.font
        font.name = style.font_name
        font.size = Pt(style.body_font_size)
        # 设置中文字体
        style_obj.element.get_or_add_rPr().get_or_add_rFonts().set(qn('w:eastAsia'), style.font_name)

    @classmethod
    def _add_title_page(cls, doc: Document, title: str, style: ExportStyle):
        """添加封面页"""
        # 空行占位
        for _ in range(6):
            doc.add_paragraph()

        # 主标题
        title_para = doc.add_paragraph()
        title_para.alignment = WD_ALIGN_PARAGRAPH.CENTER
        title_run = title_para.add_run(title)
        title_run.font.size = Pt(style.title_font_size)
        title_run.font.name = style.font_name
        title_run.font.color.rgb = RGBColor(*style.title_color)
        title_run.bold = True
        title_run._element.get_or_add_rPr().get_or_add_rFonts().set(qn('w:eastAsia'), style.font_name)

        doc.add_paragraph()

        # 日期
        date_para = doc.add_paragraph()
        date_para.alignment = WD_ALIGN_PARAGRAPH.CENTER
        date_run = date_para.add_run(datetime.now().strftime("%Y年%m月%d日"))
        date_run.font.size = Pt(14)
        date_run.font.name = style.font_name

    @classmethod
    def _add_heading(
        cls, doc: Document, text: str, style: ExportStyle, level: int = 1
    ):
        """添加标题"""
        heading = doc.add_heading(text, level=level)
        for run in heading.runs:
            run.font.name = style.font_name
            if level in (1, 2):
                run.font.size = Pt(style.heading1_font_size if level == 1 else style.heading2_font_size)
            run.font.color.rgb = RGBColor(*style.heading_color)
            run._element.get_or_add_rPr().get_or_add_rFonts().set(qn('w:eastAsia'), style.font_name)

    @staticmethod
    def _word_inline(paragraph, text):
        for kind, part in _inline_parts(text):
            run = paragraph.add_run(part)
            if kind == "bold":
                run.bold = True
            elif kind == "italic":
                run.italic = True

    @classmethod
    def _render_content(cls, doc: Document, content: str, style: ExportStyle):
        """渲染Markdown内容到Word文档"""
        for kind, value in _markdown_blocks(content):
            if kind == "heading":
                level, text = value
                cls._add_heading(doc, cls._md_plain(text), style, level)
            elif kind == "table":
                cls._render_table(doc, value, style)
            elif kind == "rule":
                border = OxmlElement("w:pBdr")
                bottom = OxmlElement("w:bottom")
                bottom.set(qn("w:val"), "single")
                bottom.set(qn("w:sz"), "4")
                bottom.set(qn("w:color"), "CDD5DD")
                border.append(bottom)
                doc.add_paragraph()._p.get_or_add_pPr().append(border)
            else:
                para = doc.add_paragraph(style="List Bullet" if kind == "bullet" else None)
                cls._word_inline(para, value)
                para_format = para.paragraph_format
                if kind == "number":
                    # 保留源文档的起始序号、跳号及括号，换行后悬挂缩进。
                    para_format.left_indent = Pt(2 * style.body_font_size)
                    para_format.first_line_indent = Pt(-1.5 * style.body_font_size)
                para_format.line_spacing = style.line_spacing
                para_format.space_after = Pt(style.paragraph_spacing)

    @classmethod
    def _render_table(cls, doc: Document, lines: List[str], style: ExportStyle):
        """渲染Markdown表格"""
        rows, alignments = _table_data(lines)
        if rows:
            cls._create_formatted_table(doc, rows[0], rows[1:], style, alignments)

    @classmethod
    def _create_formatted_table(
        cls,
        doc: Document,
        headers: List[str],
        data: List[List[str]],
        style: ExportStyle,
        alignments: Optional[List[Optional[str]]] = None,
    ):
        """创建格式化表格"""
        if not headers:
            return

        cols = len(headers)
        table = doc.add_table(rows=1 + len(data), cols=cols)
        table.style = 'Table Grid'
        table.alignment = WD_TABLE_ALIGNMENT.CENTER
        table.autofit = False
        table.rows[0]._tr.get_or_add_trPr().append(OxmlElement("w:tblHeader"))

        for i, values in enumerate([headers, *data]):
            for j, (cell, value) in enumerate(zip(table.rows[i].cells, values)):
                text = str(value) if value is not None else ""
                if alignments is None:
                    cell.text = text  # 直接导出的指标、评分字段是原始数据
                else:
                    cls._word_inline(cell.paragraphs[0], text)
                cls._format_cell(cell, style, is_header=i == 0)
                if i and alignments is not None:
                    cell.paragraphs[0].alignment = getattr(WD_ALIGN_PARAGRAPH, alignments[j] or "LEFT")

    @classmethod
    def _format_cell(
        cls, cell, style: ExportStyle, is_header: bool = False
    ):
        """格式化单元格"""
        for paragraph in cell.paragraphs:
            paragraph.alignment = WD_ALIGN_PARAGRAPH.CENTER
            paragraph.paragraph_format.space_before = Pt(2)
            paragraph.paragraph_format.space_after = Pt(2)
            for run in paragraph.runs:
                run.font.size = Pt(style.table_font_size)
                run.font.name = style.font_name
                if is_header:
                    run.font.color.rgb = RGBColor(*style.table_header_color)
                    run.bold = True

        # 设置表头背景色
        if is_header:
            tc = cell._tc
            tcPr = tc.get_or_add_tcPr()
            shading = OxmlElement('w:shd')
            shading.set(qn('w:fill'), cls._rgb_to_hex(style.table_header_bg))
            shading.set(qn('w:val'), 'clear')
            tcPr.append(shading)

    @classmethod
    def _sanitize_filename(cls, name: str) -> str:
        """清理文件名中的非法字符"""
        illegal_chars = r'[\\/*?:"<>|]'
        safe = re.sub(illegal_chars, '_', name)
        return re.sub(r'[\x00-\x1f\x7f]', '_', safe).strip(" .")[:200]

    @classmethod
    def _rgb_to_hex(cls, rgb: Tuple[int, int, int]) -> str:
        """RGB转十六进制"""
        return f"{rgb[0]:02X}{rgb[1]:02X}{rgb[2]:02X}"


# 便捷函数
def export_report(
    content: str,
    project_name: str,
    report_type: str = "绩效评价报告",
    style_mode: str = "classic",
    custom_style: Optional[Dict[str, Any]] = None,
    format: str = "word",
    base_dir: str = ".",
) -> str:
    """
    便捷导出函数

    Args:
        content: 报告内容
        project_name: 项目名称
        report_type: 报告类型（用于文件命名）
        style_mode: 排版模式 "classic" 或 "custom"
        custom_style: 自定义样式配置
        format: 导出格式 "word" 或 "pdf"
        base_dir: 基础目录

    Returns:
        导出文件路径
    """
    if style_mode == "classic" or not custom_style:
        style = ExportStyle.classic()
    else:
        style = ExportStyle.from_dict(custom_style)

    file_name = f"{project_name}{report_type}"

    if format == "pdf":
        return ExportService.export_to_pdf(content, file_name, style, base_dir, title=report_type)
    else:
        return ExportService.export_to_word(content, file_name, style, base_dir, title=report_type)
