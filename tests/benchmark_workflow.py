"""Offline workflow microbenchmarks. Run with python -m tests.benchmark_workflow
in a source-only copy without a local .env. No model, server or database needed.
"""
from pathlib import Path
from statistics import median
from time import perf_counter_ns


def measure(label, operation):
    operation()
    samples = []
    for _ in range(9):
        start = perf_counter_ns()
        operation()
        samples.append(round((perf_counter_ns() - start) / 1_000_000, 3))
    print(f"{label}: {median(samples):.3f} ms (median), {samples}")


def main():
    if (Path.cwd() / ".env").exists() or (Path(__file__).resolve().parents[1] / ".env").exists():
        raise SystemExit("Use a source-only copy without .env for this benchmark.")

    from backend.services import progress_bus as bus, workflow_evidence as evidence

    def deltas():
        sid = "measure"
        bus.begin(sid)
        try:
            bus.attach_consumer(sid)
            for _ in range(3000):
                bus.push_delta(sid, 1, "新增八个测试字符")
            if len(bus.drain_deltas(sid)) != 3000:
                raise RuntimeError("lost deltas")
        finally:
            bus.clear(sid)

    lines = "\n".join(
        f"第{i}批验收，预算支付进度{(i * 13) % 100}%，合同价款{i}万元，完成目标质量绩效。"
        for i in range(1000)
    )
    state = {"session_id": "measure", "all_raw_texts": {"固定验收.txt": lines}}

    def retrieve():
        if not evidence.retrieve_step_evidence(None, state, 2):
            raise RuntimeError("empty evidence")

    measure("3000 deltas", deltas)
    measure("Step 2 retrieval (1000 lines, warm)", retrieve)


if __name__ == "__main__":
    main()
