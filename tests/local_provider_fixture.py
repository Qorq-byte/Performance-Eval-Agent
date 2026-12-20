"""仅用于本机合成资料验收的 OpenAI 兼容服务，无外部请求、不读取应用配置。

python tests/local_provider_fixture.py --port 18119
DEEPSEEK_BASE_URL=http://127.0.0.1:18119/v1
DEEPSEEK_API_KEY=offline-synthetic-key

除 GET /health 外均需上述测试密钥。GET /calls 返回最近 300 次调用的元数据。
POST /control {"step": 7, "error": "rate_limit", "count": 1} 令下一次步骤 7 返回 429。
POST /control {} 清除待模拟的故障。kind 可指定 workflow/refine/chat/logic/format 等调用类型。
"""
import argparse
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import re
from threading import Lock
import time
from urllib.parse import urlsplit


TEST_KEY = "offline-synthetic-key"
USAGE = {"prompt_tokens": 30, "completion_tokens": 15, "total_tokens": 45}
ERRORS = {"invalid": 400, "unauthorized": 401, "rate_limit": 429, "unavailable": 503}
FAILURES = set(ERRORS) | {"empty", "malformed", "truncated", "disconnect"}
STEP_ROLES = {
    1: "资料管理专员", 2: "资料分析专员", 3: "绩效评价指标体系设计师", 4: "绩效评价分值分配专家",
    5: "绩效评价评分标准制定专家", 6: "将指标体系、分值、评分标准整合", 7: "绩效评价评分专家",
    8: "报告的经验总结专家", 9: "绩效评价问题诊断专家", 10: "绩效评价改进建议专家",
    11: "绩效评价结论审定专家", 12: "撰写报告的**「项目基本情况」", 13: "撰写报告的**「绩效评价工作开展情况」",
    14: "绩效评价报告总编",
}
GROUPS = (
    ("决策", (("项目立项", 10), ("绩效目标", 5), ("资金投入", 5))),
    ("过程", (("资金管理", 15), ("组织实施", 10))),
    ("产出", (("产出数量", 10), ("产出质量", 10), ("产出时效", 5), ("产出成本", 5))),
    ("效益", (("项目效益", 25),)),
)


def _indicator_tree():
    roots = []
    for i, (label, groups) in enumerate(GROUPS, 1):
        top = {"id": f"L1_{i:02}", "name": label, "level": 1, "order": i, "children": [],
               "score": sum(value for _, value in groups)}
        roots.append(top)
        for j, (name, value) in enumerate(groups, 1):
            group = {"id": f"L2_{i:02}_{j:02}", "name": name, "level": 2, "order": j, "score": value,
                     "parent_id": top["id"], "children": []}
            top["children"].append(group)
            for k, suffix in enumerate(("范围", "依据"), 1):
                group["children"].append({
                    "id": f"L3_{i:02}_{j:02}_{k:02}", "name": name + suffix, "level": 3, "order": k,
                    "parent_id": group["id"], "score": value / 2, "children": [],
                    "explanation": f"核对{name}相关资料",
                    "scoring_standard": "材料齐备得满分，缺一项扣1分，扣完为止。",
                })
    return {"indicator_type": "项目支出指标体系", "level1_indicators": roots}


def _text(content):
    if isinstance(content, list):
        return "\n".join(p.get("text", "") for p in content if isinstance(p, dict) and isinstance(p.get("text"), str))
    return content if isinstance(content, str) else ""


def classify(system, human):
    if "Performance Eval Agent 的 AI 助手" in system:
        return "chat", None
    if "JSON 修复器" in system:
        for step, name in ((3, "三级绩效评价指标体系"), (4, "指标分值分配"), (7, "指标评分明细")):
            if name in human:
                return "repair", step
    if "定稿校对" in system:
        return "critique", 10 if "改进建议" in system else 9
    for number, marker in STEP_ROLES.items():
        if marker in system:
            return "workflow", number
    if match := re.match(r"依据证据及人工要求修订步骤\s*(\d+)", human):
        return "refine", int(match[1])
    if "报告逻辑校对专家" in human:
        return "logic", None
    if "报告格式审查专家" in human:
        return "format", None
    if "该模块的完整内容" in human:
        return "module", 12
    if "该三级指标的详细分析" in human:
        return "indicator", 7
    return "chat", None


def _read_tree(human):
    # 使用当前步骤真实传入的体系，便于测试重排、增删和模板导入后续跑。
    for match in re.finditer(r'\{\s*"(?:indicator_type|level1_indicators)"\s*:', human):
        try:
            tree, _ = json.JSONDecoder().raw_decode(human[match.start():])
        except ValueError:
            continue
        if tree.get("level1_indicators"):
            return tree
    return _indicator_tree()


def _step_text(step, human):
    if step == 2 and "云海市政道路建设工程项目" in human:
        # 仅回显测试夹具中实际送达的已知字段，方便检查从上传到步骤 2 的信息传递。
        records = re.findall(
            r"(?:总投资|已支出|专项债)\d+万元|建设周期\d+年|改造主路[\d.]+公里|安装路灯\d+盏"
            r"|支出进度\d+%|个别标段监理记录不完整", human)
        if records:
            return "## 合成项目资料摘要\n\n" + "，".join(dict.fromkeys(records)) + "。"
    if step == 3:
        return json.dumps(_indicator_tree(), ensure_ascii=False)
    if step in (4, 5, 6, 7):
        roots = _read_tree(human)["level1_indicators"]
        rows = [(top, group, leaf) for top in roots for group in top.get("children", [])
                for leaf in group.get("children", [])]
        if step == 4:
            return json.dumps({"scores": {node["id"]: node["score"] for row in rows for node in row}})
        if step == 5:
            return "\n".join(f"### {leaf['name']}\n{leaf.get('scoring_standard') or '核验完成情况分档计分。'}"
                             for _, _, leaf in rows)
        if step == 6:
            table = ["|一级指标|二级指标|三级指标|指标解释|分值|评分标准|", "|---|---|---|---|---|---|"]
            table.extend(f"|{top['name']}|{group['name']}|{leaf['name']}|核对材料|{leaf['score']}|"
                         f"{leaf.get('scoring_standard', '依材料完整性计分')}|" for top, group, leaf in rows)
            return "\n".join(table)
        # 只从证据区取实际编号，不能把提示词中给出的示例编号当成证据。
        ids = re.findall(r"\[(P\d+-\d+-\d+)\]", human.partition("## 可追溯证据")[2])
        scores = {}
        for i, (_, _, leaf) in enumerate(rows):
            if ids:
                scores[leaf["id"]] = {
                    "actual_score": max(0, float(leaf["score"]) - (1 if i == 0 else 0)),
                    "evidence_id": ids[i % len(ids)],
                    "reason": "合成材料缺一项，扣1分" if i == 0 else "已核对本次合成项目资料",
                }
            else:
                scores[leaf["id"]] = {"actual_score": "待核实", "evidence_id": "", "reason": "项目资料尚未提供"}
        return json.dumps({"scores": scores}, ensure_ascii=False) + "\n\n各项评分依据见台账。"
    notes = {
        1: "建议核对项目立项批复、预算执行表、进度台账及验收记录，标记缺失的文件与责任部门。",
        2: "将项目范围、资金来源、目标与验收进度分类汇总，分别核对申报计划与实际执行记录。",
        8: "定期对照进度与预算执行情况，逐项留存凭据，便于验收人员复查。",
        9: "项目立项范围的佐证材料尚待补全。应核对原始批复和实施记录，明确缺项原因。",
        10: "请项目单位补齐项目立项范围的依据，由复核人对照批复和执行清单核验，并留存记录。",
        11: "以系统评分台账为准，建议对缺项凭据进行核查，复核结果纳入后续跟踪。",
        12: "依据合成材料梳理项目背景、建设目标、实施主体和预算执行情况，缺少的原始凭证另行核对。",
        13: "本次评价采用材料核验和指标对照，依次复核权重分配、证据来源和汇总得分。",
        14: "项目评价报告汇总了材料核实情况、评分依据及整改建议，请项目单位复核。",
    }
    return (f"## 步骤 {step} 本机验收样本\n\n{notes.get(step, '核对材料后再确认。')}\n\n"
            "此内容由本机模拟服务生成，仅供流程测试。")


def synthetic_reply(kind, step, system, human):
    if kind == "refine":
        original = human.partition("【原文】\n")[2].partition("\n\n【修订要求】")[0]
        if step == 3:
            tree = _read_tree(original)
            tree["level1_indicators"][0]["name"] += "（复核）"
            return json.dumps(tree, ensure_ascii=False)
        return (original or "资料待核实。") + "\n\n复核补充（本机样本）\n请核对依据及资料覆盖范围，缺失项由项目单位补充。"
    if kind == "critique":
        missing, _, content = human.partition("## 当前正文\n")
        names = "、".join(re.findall(r"^- (.{1,80})$", missing, re.M))
        return f"{content}\n\n{names}仍需对照项目材料逐项核查。"
    if kind in ("workflow", "repair"):
        return _step_text(step, human)
    if kind == "chat":
        refs = re.findall(r"\[((?:R|S|P|F)\d+(?:-\d+)*)\]", system)
        source = f"（{refs[0]}）" if refs else ""
        return f"本机验收样本。建议先核对评分依据和缺失的项目材料{source}，再复核报告中的扣分理由。"
    return {
        "format": "格式校对（本机样本）\n请核对标题层级和表格列数，统一编号与单位。",
        "logic": "逻辑校对（本机样本）\n检查项目资料与评分记录是否对应，核实综合得分与台账。",
        "module": "本机验收模块\n核对项目立项背景和目标范围，按已提交的凭证梳理项目执行情况。",
        "indicator": "本机评分分析\n按所填分项复核材料依据和扣分情况，缺失资料应补充后再确认。",
    }[kind]


class FixtureServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, port=0, delay=1.0):
        if not 0.7 <= delay <= 60:
            raise ValueError("delay must be between 0.7 and 60 seconds")
        self.delay = delay
        self.lock = Lock()
        self.calls = deque(maxlen=300)
        self.counter = 0
        self.fault = {}
        super().__init__(("127.0.0.1", port), Handler)

    def configure(self, data):
        if set(data) - {"step", "kind", "count", "error"}:
            raise ValueError("Unexpected field")
        if data:
            if data.get("error") not in FAILURES:
                raise ValueError("Unknown error")
            if "kind" in data and data["kind"] not in {
                "workflow", "chat", "refine", "format", "logic", "module", "indicator", "critique", "repair",
            }:
                raise ValueError("Unknown kind")
            for key, limit in [("step", 14), ("count", 100)]:
                if key in data and (type(data[key]) is not int or not 1 <= data[key] <= limit):
                    raise ValueError("Invalid selection")
        with self.lock:
            self.fault = {"count": 1, **data} if data else {}
            return dict(self.fault)

    def record(self, payload, step, kind):
        with self.lock:
            failure = None
            if self.fault and self.fault.get("kind", kind) == kind and self.fault.get("step", step) == step:
                failure = self.fault["error"]
                self.fault["count"] -= 1
                if not self.fault["count"]:
                    self.fault = {}
            self.counter += 1
            # 不记录请求头、消息、附件、项目名、令牌或响应正文。
            model = payload["model"]
            entry = {"seq": self.counter, "kind": kind, "step": step, "stream": bool(payload.get("stream")),
                     "error": failure, "model": model if model in {"deepseek-chat", "deepseek-reasoner"} else "custom"}
            for field in ("temperature", "top_p", "max_tokens", "max_completion_tokens"):
                if type(payload.get(field)) in (float, int) and abs(payload[field]) <= 10**9:
                    entry[field] = payload[field]
            self.calls.append(entry)
            print(json.dumps(entry, ensure_ascii=True), flush=True)
            return entry


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 15

    def log_message(self, *args):
        # 默认 HTTP 日志会打印整个 URL 和查询参数。
        pass

    def _json(self, value, status=200):
        body = json.dumps(value, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        self.wfile.write(body)

    def _error(self, status, code):
        self._json({"error": {"message": f"Local fixture {code}", "type": "fixture_error",
                             "param": None, "code": code}}, status)

    def _authorized(self):
        if self.headers.get("Authorization") == "Bearer " + TEST_KEY:
            return True
        self._error(401, "synthetic_key_required")
        return False

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/health":
            self._json({"status": "ready", "fixture": True})
        elif self._authorized():
            if path == "/calls":
                with self.server.lock:
                    data = {"calls": list(self.server.calls), "pending": dict(self.server.fault)}
                self._json(data)
            elif path == "/v1/models":
                self._json({"object": "list", "data": [{"id": "deepseek-chat", "object": "model",
                                                       "owned_by": "offline", "created": 0}]})
            else:
                self._error(404, "unknown_path")

    def do_POST(self):
        if not self._authorized():
            return
        try:
            size = int(self.headers.get("Content-Length", 0))
            if not 0 < size <= 8 * 1024 * 1024:
                return self._error(413, "invalid_size")
            payload = json.loads(self.rfile.read(size))
            if not isinstance(payload, dict):
                return self._error(400, "invalid_payload")
            path = urlsplit(self.path).path
            if path == "/control":
                return self._json({"pending": self.server.configure(payload)})
            if path != "/v1/chat/completions":
                return self._error(404, "unknown_path")
            return self._complete(payload)
        except (TypeError, ValueError, IndexError, KeyError, AttributeError, RecursionError):
            self._error(400, "invalid_payload")
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True

    def _complete(self, payload):
        model = payload["model"]
        if not isinstance(model, str) or not re.fullmatch(r"[\w./:-]{1,120}", model):
            return self._error(400, "invalid_model")
        messages = payload["messages"]
        if (not isinstance(messages, list) or not messages or not all(isinstance(m, dict) for m in messages)
                or type(payload.get("stream", False)) is not bool):
            return self._error(400, "invalid_messages")
        system = "\n".join(_text(m.get("content")) for m in messages if m.get("role") in ("system", "developer"))
        human = _text(messages[-1].get("content"))
        kind, step = classify(system, human)
        call = self.server.record(payload, step, kind)
        failure = call["error"]
        if failure in ERRORS:
            return self._error(ERRORS[failure], failure)
        text = synthetic_reply(kind, step, system, human)
        finish = "stop"
        if failure == "empty":
            text = ""
        elif failure == "malformed":
            text = '{"scores":'
        elif failure == "truncated":
            text, finish = text[:len(text) // 2], "length"
        meta = {"id": f"chatcmpl-local-{call['seq']}", "model": model, "created": int(time.time())}
        if not call["stream"]:
            time.sleep(self.server.delay)
            if failure == "disconnect":
                self.close_connection = True
                return
            return self._json({**meta, "object": "chat.completion", "usage": USAGE, "choices": [
                {"index": 0, "message": {"role": "assistant", "content": text}, "finish_reason": finish},
            ]})
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        meta["object"] = "chat.completion.chunk"
        for index in range(5):
            time.sleep(self.server.delay / 5)
            delta = {"content": text[len(text) * index // 5:len(text) * (index + 1) // 5]}
            if index == 0:
                delta["role"] = "assistant"
            self._event({**meta, "choices": [{"index": 0, "delta": delta, "finish_reason": None}]})
            if failure == "disconnect":
                return
        self._event({**meta, "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]})
        self._event({**meta, "choices": [], "usage": USAGE})
        self._event(None)
        self.wfile.write(b"0\r\n\r\n")

    def _event(self, value):
        text = "[DONE]" if value is None else json.dumps(value, ensure_ascii=False)
        body = f"data: {text}\n\n".encode()
        self.wfile.write(f"{len(body):x}\r\n".encode() + body + b"\r\n")
        self.wfile.flush()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=18119)
    parser.add_argument("--delay", type=float, default=1.0)
    args = parser.parse_args()
    with FixtureServer(args.port, args.delay) as server:
        print(f"Local synthetic provider http://127.0.0.1:{server.server_port}/v1", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
