"""读写内置、私有和未归属的历史指标模板。"""
import json
import os
import tempfile
import threading
import uuid
from pathlib import Path

from fastapi import HTTPException
from loguru import logger

from backend.models.user_models import User, UserRole


TEMPLATES_DIR = Path(__file__).resolve().parents[2] / "templates"

# 预置经典模板
_DEFAULT_TEMPLATES = {
    "project_expenditure": {
        "name": "项目支出指标体系",
        "type": "项目支出",
        "description": "适用于项目支出绩效评价的通用指标体系模板",
        "level1_indicators": [
            {"name": "决策", "children": [
                {"name": "项目立项", "children": [
                    {"name": "立项依据充分性", "score": 3, "explanation": "项目立项是否符合法律法规、政策要求，立项程序是否规范"},
                    {"name": "立项程序规范性", "score": 3, "explanation": "项目申请、设立过程是否符合相关要求"},
                ]},
                {"name": "绩效目标", "children": [
                    {"name": "绩效目标合理性", "score": 3, "explanation": "项目绩效目标是否与实际工作内容相关，预期产出和效果是否符合正常业绩水平"},
                    {"name": "绩效指标明确性", "score": 3, "explanation": "绩效目标是否细化分解为具体的绩效指标，是否清晰、可衡量"},
                ]},
                {"name": "资金投入", "children": [
                    {"name": "预算编制科学性", "score": 3, "explanation": "预算编制是否经过科学论证，额度测算是否依据充分"},
                    {"name": "资金分配合理性", "score": 3, "explanation": "资金分配是否与项目实际需求相匹配"},
                ]},
            ]},
            {"name": "过程", "children": [
                {"name": "资金管理", "children": [
                    {"name": "资金到位率", "score": 4, "explanation": "实际到位资金与计划投入资金的比率"},
                    {"name": "资金使用合规性", "score": 4, "explanation": "资金使用是否符合财务管理制度规定"},
                ]},
                {"name": "组织实施", "children": [
                    {"name": "管理制度健全性", "score": 4, "explanation": "项目管理制度是否健全，执行是否有效"},
                    {"name": "制度执行有效性", "score": 4, "explanation": "项目实施是否符合管理规定"},
                ]},
            ]},
            {"name": "产出", "children": [
                {"name": "产出数量", "children": [
                    {"name": "实际完成率", "score": 10, "explanation": "实际产出数量与计划产出数量的比率"},
                ]},
                {"name": "产出质量", "children": [
                    {"name": "质量达标率", "score": 10, "explanation": "质量达标产出数与实际产出数的比率"},
                ]},
                {"name": "产出时效", "children": [
                    {"name": "完成及时性", "score": 5, "explanation": "实际完成时间与计划完成时间的比较"},
                ]},
                {"name": "产出成本", "children": [
                    {"name": "成本节约率", "score": 5, "explanation": "实际成本与计划成本的比较"},
                ]},
            ]},
            {"name": "效益", "children": [
                {"name": "项目效益", "children": [
                    {"name": "社会效益", "score": 12, "explanation": "项目实施对社会发展带来的影响"},
                    {"name": "经济效益", "score": 8, "explanation": "项目实施带来的直接或间接经济效益"},
                    {"name": "生态效益", "score": 5, "explanation": "项目实施对生态环境的影响"},
                    {"name": "可持续影响", "score": 6, "explanation": "项目实施后的可持续运行及发挥成效的情况"},
                ]},
                {"name": "满意度", "children": [
                    {"name": "服务对象满意度", "score": 5, "explanation": "项目服务对象或受益对象的满意程度"},
                ]},
            ]},
        ],
    },
    "department_overall": {
        "name": "部门整体指标体系",
        "type": "部门整体",
        "description": "适用于部门整体支出绩效评价的通用指标体系模板",
        "level1_indicators": [
            {"name": "部门决策", "children": [
                {"name": "目标设定", "children": [
                    {"name": "绩效目标合理性", "score": 3, "explanation": "部门设定的绩效目标是否合理"},
                    {"name": "绩效指标明确性", "score": 3, "explanation": "绩效指标是否明确、可衡量"},
                ]},
                {"name": "预算配置", "children": [
                    {"name": "人员经费合理性", "score": 3, "explanation": "人员经费占比是否合理"},
                    {"name": "公用经费合理性", "score": 3, "explanation": "公用经费安排的科学性"},
                    {"name": "项目支出合理性", "score": 4, "explanation": "重点项目支出保障程度"},
                ]},
            ]},
            {"name": "部门管理", "children": [
                {"name": "预算管理", "children": [
                    {"name": "预算执行率", "score": 4, "explanation": "部门整体预算执行情况"},
                    {"name": "结转结余率", "score": 3, "explanation": "部门资金结转结余控制情况"},
                ]},
                {"name": "资产管理", "children": [
                    {"name": "资产管理规范性", "score": 4, "explanation": "资产管理制度及执行情况"},
                ]},
                {"name": "业务管理", "children": [
                    {"name": "管理制度健全性", "score": 3, "explanation": "业务管理制度的完善程度"},
                ]},
            ]},
            {"name": "部门产出", "children": [
                {"name": "数量产出", "children": [
                    {"name": "重点工作完成率", "score": 15, "explanation": "部门年度重点工作实际完成情况"},
                ]},
                {"name": "质量产出", "children": [
                    {"name": "工作质量达标率", "score": 10, "explanation": "各项工作质量达标情况"},
                ]},
                {"name": "时效产出", "children": [
                    {"name": "工作完成及时性", "score": 5, "explanation": "各项工作是否按计划及时完成"},
                ]},
            ]},
            {"name": "部门效益", "children": [
                {"name": "履职效益", "children": [
                    {"name": "社会效益", "score": 15, "explanation": "部门履职对社会发展产生的综合效益"},
                    {"name": "服务对象满意度", "score": 10, "explanation": "服务对象的总体满意程度"},
                    {"name": "可持续影响", "score": 5, "explanation": "部门工作成效的长期可持续性"},
                ]},
            ]},
        ],
    },
}


def _get_templates_file() -> str:
    os.makedirs(TEMPLATES_DIR, exist_ok=True)
    return os.path.join(TEMPLATES_DIR, "indicator_templates.json")


_TEMPLATE_LOCK = threading.RLock()


def _load_templates() -> dict:
    """保留旧目录与内置 ID。读取失败时禁止以默认值覆盖原文件。"""
    try:
        with open(_get_templates_file(), encoding="utf-8") as f:
            custom = json.load(f)
        if not isinstance(custom, dict) or not all(isinstance(v, dict) for v in custom.values()):
            raise ValueError("invalid template catalogue")
    except FileNotFoundError:
        custom = {}
    except (OSError, ValueError) as exc:
        logger.error("指标模板库读取失败，已保留原文件 ({})", type(exc).__name__)
        raise HTTPException(status_code=500, detail="指标模板库读取失败，请联系管理员检查备份") from exc
    return {**custom, **_DEFAULT_TEMPLATES}


def visible_templates(user: User) -> dict:
    return {
        tid: item for tid, item in _load_templates().items()
        if tid in _DEFAULT_TEMPLATES or item.get("owner_id") == user.id
        or (user.role == UserRole.ADMIN and item.get("owner_id") is None)
    }


def template_nodes(nodes: list) -> list:
    """模板只复用层级、分配和标准，不复制原项目的事实、证据或得分。"""
    fields = {"id", "level", "parent_id", "order", "name", "score", "max_score",
              "explanation", "scoring_standard", "description"}
    result = []
    for node in nodes:
        clean = {key: value for key, value in node.items() if key in fields}
        if node.get("children"):
            clean["children"] = template_nodes(node["children"])
        result.append(clean)
    return result


def assign_missing_ids(nodes: list, prefix="template") -> None:
    """内置模板原本没有 ID，导入副本按树中位置补齐，排序时保留已有 ID。"""
    for index, node in enumerate(nodes, 1):
        path = f"{prefix}-{index}"
        if not node.get("id"):
            node["id"] = path
        if node.get("children"):
            assign_missing_ids(node["children"], path)


def _write_templates(templates: dict) -> None:
    path = Path(_get_templates_file())
    fd, name = tempfile.mkstemp(dir=path.parent, suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(templates, f, ensure_ascii=False, indent=2)
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def append_template(entry: dict) -> str:
    with _TEMPLATE_LOCK:
        templates = _load_templates()
        tid = uuid.uuid4().hex
        templates[tid] = entry
        _write_templates(templates)
        return tid


def remove_owned_templates(user_id: int) -> None:
    """注销后仅移除所有者已明确的自定义模板。"""
    with _TEMPLATE_LOCK:
        templates = _load_templates()
        kept = {tid: item for tid, item in templates.items()
                if tid in _DEFAULT_TEMPLATES or item.get("owner_id") != user_id}
        if len(kept) != len(templates):
            _write_templates(kept)
