"""Run the pinned upstream runner independently of ACB's turn loop on uncompressed controls."""
import json
from pathlib import Path
import runpy
import sys
import tempfile


class Fixed:
    def reset(self, system, instruction):
        self.messages = [dict(role="system", content=system), dict(role="user", content=instruction)]

    def on_user_turn(self, text):
        self.messages.append(dict(role="user", content=text))
        self.messages.append(dict(role="assistant", content="READY_FOR_NEXT_OP"))
        return self.messages[-1]["content"]

    def context(self):
        return self.messages


bridge = runpy.run_path(str(Path(__file__).resolve().parents[1] / "workers" / "contextbench_bridge.py"))
sys.addaudithook(bridge["offline"])
with tempfile.TemporaryDirectory(prefix="acb-reference-") as temp:
    root = Path(temp)
    bridge["install"](Path(sys.argv[1]), root)
    from contextbench.runner import run

    for i, task in enumerate(json.load(sys.stdin)):
        case = root / str(i)
        case.mkdir()
        for key in ("meta", "gold"):
            (case / (key + ".json")).write_text(json.dumps(task[key]), encoding="utf-8")
        (case / "chunks.jsonl").write_text("".join(json.dumps(op) + "\n" for op in task["ops"]), encoding="utf-8")
        result = run(Fixed(), case, out_dir=case / "ref")
        assert result["rewards"]["grader_valid"] and result["rewards"]["tokens_verified"]
        print(json.dumps([result[k] for k in ("terminated_by", "n_ops_delivered", "reward", "peak_tokens")]))
