"""只构造本地合成材料，不依赖用户文件、外网或系统 OCR 可执行文件。"""
import csv
import sys
from types import SimpleNamespace

import pytest

from backend.services.file_processor import FileProcessor


def _parse(path):
    result = FileProcessor.process_file(str(path))
    assert result["filename"] == path.name and result["file_type"] == path.suffix.lower()
    assert result["file_path"] == str(path)
    assert result["content_length"] == len(result["content"])
    if result["success"]:
        assert result["content"].strip() and not result["error"] and not result["error_code"]
    else:
        assert not result["content"] and result["error"] and result["error_code"]
        assert str(path.parent) not in result["error"]
    return result


def test_word_table_only_document_is_readable(tmp_path):
    from docx import Document

    doc = Document()
    table = doc.add_table(rows=2, cols=2)
    table.cell(0, 0).text = "指标名称"
    table.cell(0, 1).text = "完成值"
    table.cell(1, 0).text = "验收数量"
    table.cell(1, 1).text = "0"
    path = tmp_path / "验收记录.DOCX"
    doc.save(path)
    result = _parse(path)
    assert result["success"]
    assert "指标名称\t完成值" in result["content"] and "验收数量\t0" in result["content"]


def test_word_preserves_order_and_merged_or_nested_cells(tmp_path):
    from docx import Document

    path = tmp_path / "预算说明.docx"
    doc = Document()
    doc.add_paragraph("段落在前")
    table = doc.add_table(rows=2, cols=2)
    table.cell(0, 0).merge(table.cell(0, 1)).text = "预算字段"
    table.cell(1, 0).text = "实际支出"
    table.cell(1, 1).add_table(rows=1, cols=1).cell(0, 0).text = "12.50 万元"
    doc.add_paragraph("段落在后")
    doc.save(path)
    result = _parse(path)
    content = result["content"]
    assert content.count("预算字段") == 1
    offsets = [content.index(term) for term in ["段落在前", "预算字段", "实际支出", "12.50 万元", "段落在后"]]
    assert offsets == sorted(offsets)


def test_xlsx_keeps_sheet_rows_zero_and_empty_column_positions(tmp_path):
    from openpyxl import Workbook

    path = tmp_path / "预算.R1.xlsx"
    workbook = Workbook()
    workbook.active.title = "空白页"
    sheet = workbook.create_sheet("汇总")
    sheet.append(["项目", "预算", "执行"])
    sheet.append([None, None, None])
    sheet.append(["道路", None, 0])
    workbook.save(path)
    workbook.close()
    content = _parse(path)["content"]
    assert "空白页" not in content and "汇总" in content
    assert "项目\t预算\t执行" in content and "道路\t\t0" in content
    assert "第3行" in content


@pytest.mark.parametrize("ext", ["xlsx", "docx", "pdf", "txt", "csv"])
def test_empty_materials_are_not_reported_as_success(tmp_path, ext):
    path = tmp_path / ("无数据." + ext)
    if ext == "xlsx":
        from openpyxl import Workbook
        workbook = Workbook()
        workbook.active.title = "有标题无数值"
        workbook.save(path)
        workbook.close()
    elif ext == "docx":
        from docx import Document
        doc = Document()
        doc.add_table(rows=1, cols=1)
        doc.save(path)
    elif ext == "pdf":
        from pypdf import PdfWriter
        writer = PdfWriter()
        writer.add_blank_page(width=200, height=200)
        with path.open("wb") as file:
            writer.write(file)
    else:
        path.write_text(",,\r\n,\"\"" if ext == "csv" else "\ufeff  \r\n", encoding="utf-8")
    result = _parse(path)
    assert not result["success"] and result["error_code"] == "empty"
    if ext == "pdf":
        assert "OCR" in result["error"]


@pytest.mark.parametrize(("ext", "target"), [("doc", ".docx"), ("xls", ".xlsx")])
def test_legacy_office_files_explain_conversion(tmp_path, ext, target):
    path = tmp_path / ("旧资料." + ext)
    path.write_bytes(b"test")
    result = _parse(path)
    assert result["error_code"] == "legacy_format" and target in result["error"]
    assert "另存为" in result["error"]


@pytest.mark.parametrize("encoding", ["utf-8-sig", "utf-16", "gb18030"])
@pytest.mark.parametrize("ext", ["txt", "csv"])
def test_text_encodings_preserve_chinese_and_csv_content(tmp_path, encoding, ext):
    path = tmp_path / ("测试." + ext)
    data = '部门,内容\n一部,"支出,元"\n二部,0'
    path.write_text(data, encoding=encoding)
    result = _parse(path)
    assert result["success"] and result["content"] == data
    if ext == "csv":
        assert list(csv.reader(result["content"].splitlines()))[1] == ["一部", "支出,元"]


def test_pdf_keeps_actual_page_numbers_and_skips_blank_pages(tmp_path, monkeypatch):
    path = tmp_path / "文本页.pdf"
    path.write_bytes(b"%PDF")
    pages = [SimpleNamespace(extract_text=lambda: "   "), SimpleNamespace(extract_text=lambda: "预算原文")]
    monkeypatch.setitem(sys.modules, "pypdf", SimpleNamespace(
        PdfReader=lambda *args, **kwargs: SimpleNamespace(pages=pages, is_encrypted=False)))
    result = _parse(path)
    assert result["success"] and "第2页" in result["content"]
    assert "第1页" not in result["content"]


def test_ocr_not_installed_is_visible_and_does_not_block_other_materials(tmp_path, monkeypatch):
    from PIL import Image

    image = tmp_path / "样本.png"
    Image.new("RGB", (10, 10), "white").save(image)
    text = tmp_path / "附件.txt"
    text.write_text("可读文本", encoding="utf-8")

    def no_ocr(*args, **kwargs):
        raise RuntimeError("private/path/to/program")

    monkeypatch.setitem(sys.modules, "pytesseract", SimpleNamespace(image_to_string=no_ocr))
    results = FileProcessor.process_multiple_files([str(image), str(text)])
    assert [row["success"] for row in results] == [False, True]
    assert "OCR" in results[0]["error"] and "private" not in results[0]["error"]
    assert results[1]["content"] == "可读文本"


@pytest.mark.parametrize("ext", ["txt", "docx", "xlsx", "exe", "jpg"])
def test_invalid_or_binary_files_fail_without_disclosing_details(tmp_path, ext):
    path = tmp_path / ("错误资料." + ext)
    path.write_bytes(b"\x00\x00\x10\x02invalid")
    assert not _parse(path)["success"]


def test_missing_material_reports_safe_message(tmp_path):
    result = _parse(tmp_path / "不存在.txt")
    assert result["error_code"] == "missing" and "不存在" in result["error"]
