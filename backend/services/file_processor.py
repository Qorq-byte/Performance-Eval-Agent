"""上传材料的本地文本提取。失败时返回可直接展示的说明，不回显异常或本机路径。"""
import codecs
import csv
from io import StringIO
from pathlib import Path
from zipfile import ZipFile

from loguru import logger


class _ParseError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


# 限制压缩后看似很小、解析时却需要一次展开大量 XML 的 Office 容器。
_MAX_OFFICE_BYTES = 256 * 1024 * 1024
_IMAGE_TYPES = {".jpg", ".jpeg", ".bmp", ".png"}
_EMPTY_HINTS = {
    ".pdf": "PDF 无可提取文字。如为扫描件，请先 OCR 识别再上传。",
    ".docx": "Word 正文和表格均无可读文字。如为扫描图片，请先 OCR 识别。",
    ".xlsx": "Excel 无可读单元格。若仅含公式，请重新计算并保存结果后上传。",
}


class FileProcessor:
    """单份材料解析失败不影响同批其他文件。"""

    @staticmethod
    def process_file(file_path: str) -> dict:
        path = Path(file_path)
        ext = path.suffix.lower()
        result = {
            "filename": path.name, "file_path": str(path), "file_type": ext,
            "content": "", "content_length": 0, "success": False, "error": None, "error_code": None,
        }
        handlers = {
            ".docx": FileProcessor._extract_docx,
            ".xlsx": FileProcessor._extract_excel,
            ".pdf": FileProcessor._extract_pdf,
            ".txt": FileProcessor._extract_txt,
            ".csv": FileProcessor._extract_csv,
            **{kind: FileProcessor._extract_image for kind in _IMAGE_TYPES},
        }
        try:
            if ext in {".doc", ".xls"}:
                raise _ParseError("legacy_format", f"旧版 {ext} 文件请用 Office 另存为 {ext}x 格式后重新上传。")
            if ext not in handlers:
                raise _ParseError("unsupported", "暂不支持该文件格式，请使用 PDF、DOCX、XLSX、文本或图片。")
            if not path.is_file():
                raise _ParseError("missing", "文件不存在或不可读取，请重新上传。")
            if ext in {".docx", ".xlsx"}:
                with ZipFile(path) as archive:
                    if sum(part.file_size for part in archive.infolist()) > _MAX_OFFICE_BYTES:
                        raise _ParseError("too_large", "Office 文件展开后超过 256 MB，请拆分材料后上传。")
            text = handlers[ext](str(path))
            if not text or not text.strip():
                hint = "图片 OCR 未识别出文字，请上传清晰原件。" if ext in _IMAGE_TYPES else "文件没有可读取的内容。"
                raise _ParseError("empty", _EMPTY_HINTS.get(ext, hint))
            result.update(content=text, content_length=len(text), success=True)
        except _ParseError as exc:
            result.update(error_code=exc.code, error=str(exc))
        except UnicodeDecodeError:
            result.update(error_code="encoding", error="文本编码无法识别，请转换为 UTF-8 后重新上传。")
        except Exception as exc:
            logger.warning("材料解析失败，格式 {}，异常类型 {}", ext, type(exc).__name__)
            hint = ("图片 OCR 失败，请检查图片及 Tesseract 中文和英文语言包。"
                    if ext in _IMAGE_TYPES else "文件解析失败，请检查格式、加密状态或文件是否损坏。")
            result.update(error_code="ocr_failed" if ext in _IMAGE_TYPES else "invalid_file", error=hint)
        return result

    @staticmethod
    def _extract_pdf(file_path: str) -> str:
        from pypdf import PdfReader

        pages = []
        with open(file_path, "rb") as stream:
            reader = PdfReader(stream)
            if reader.is_encrypted:
                raise _ParseError("encrypted", "PDF 已加密，请上传可直接读取的版本。")
            for number, page in enumerate(reader.pages, 1):
                # 跳过没有 /Contents 的空白页，保留后面非空页的实际页码。
                if hasattr(page, "get") and page.get("/Contents") is None:
                    continue
                text = page.extract_text()
                if text and text.strip():
                    pages.append(f"【PDF 第{number}页】\n{text}")
        return "\n\n".join(pages)

    @staticmethod
    def _extract_docx(file_path: str) -> str:
        from docx import Document
        from docx.table import Table

        def blocks(parent):
            table_number = 0
            for item in parent.iter_inner_content():
                if not isinstance(item, Table):
                    yield item.text
                    continue
                table_number += 1
                seen = set()
                for number, row in enumerate(item.rows, 1):
                    cells = []
                    for cell in row.cells:
                        # python-docx 会为合并单元格的每个网格位置返回相同的 XML 单元。
                        if cell._tc in seen:
                            cells.append("")
                            continue
                        seen.add(cell._tc)
                        cells.append(" ".join(t.strip() for t in blocks(cell) if t.strip()))
                    if any(cells):
                        yield f"【Word 表{table_number} 第{number}行】" + "\t".join(cells)

        return "\n".join(blocks(Document(file_path)))

    @staticmethod
    def _extract_excel(file_path: str) -> str:
        from openpyxl import load_workbook

        workbook = load_workbook(file_path, read_only=True, data_only=True, keep_links=False)
        try:
            lines = []
            for sheet in workbook.worksheets:
                # 略过空行或仅含格式的尾部区域，沿用源表行号与列位置。
                sheet.reset_dimensions()
                for number, row in enumerate(sheet.iter_rows(values_only=True), 1):
                    values = "\t".join("" if cell is None else str(cell) for cell in row)
                    if values.strip():
                        lines.append(f"【Excel {sheet.title} 第{number}行】{values}")
            return "\n".join(lines)
        finally:
            workbook.close()

    @staticmethod
    def _extract_image(file_path: str) -> str:
        # OCR 是可选运行时依赖，缺少可执行文件或语言包不应使所有上传失败。
        from PIL import Image
        import pytesseract

        with Image.open(file_path) as image:
            return pytesseract.image_to_string(image, lang="chi_sim+eng", timeout=60)

    @staticmethod
    def _extract_txt(file_path: str) -> str:
        data = Path(file_path).read_bytes()
        if data.startswith((codecs.BOM_UTF32_LE, codecs.BOM_UTF32_BE)):
            text = data.decode("utf-32")
        elif data.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
            text = data.decode("utf-16")
        else:
            try:
                text = data.decode("utf-8-sig")
            except UnicodeDecodeError:
                text = data.decode("gb18030")
        if "\x00" in text:
            raise _ParseError("invalid_file", "无法按文本读取，请确认文件格式或另存为 UTF-8。")
        return text.replace("\r\n", "\n").replace("\r", "\n")

    @staticmethod
    def _extract_csv(file_path: str) -> str:
        text = FileProcessor._extract_txt(file_path)
        if not any(cell.strip() for row in csv.reader(StringIO(text)) for cell in row):
            return ""
        return text

    @staticmethod
    def process_multiple_files(file_paths: list[str]) -> list[dict]:
        results = [FileProcessor.process_file(path) for path in file_paths]
        logger.info("批量处理材料，成功 {}/{}", sum(r["success"] for r in results), len(results))
        return results

    @staticmethod
    def extract_key_info(text: str, info_type: str) -> str:
        """按主题返回命中的原文行，不为缺失的信息拼接示例。"""
        terms = {
            "cost": ("预算", "支出", "资金", "金额", "成本"),
            "performance": ("绩效", "目标", "完成率", "产出", "效益"),
            "organization": ("单位", "机构", "部门", "负责人", "主管"),
        }.get(info_type, (info_type,))
        return "\n".join(line for line in (text or "").splitlines() if any(t and t in line for t in terms))
