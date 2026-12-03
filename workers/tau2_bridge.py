import json
import os
import re
import sys
from pathlib import Path

# Prevent LiteLLM from attempting remote GitHub cost-map fetches inside isolated/offline sandboxes
os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")

DOMAIN_SIMULATED_TIME_FALLBACKS = {
    "airline": "2024-05-15 15:00:00 EST",
}

_ISO_TIME_RE = re.compile(
    r"(?:current\s+(?:date(?:\s*[/&]\s*|\s+and\s+)?time|time|date)\s*(?:is|:)\s*)"
    r"([0-9]{4}-[0-9]{2}-[0-9]{2}(?:[ T][0-9]{2}:[0-9]{2}(?::[0-9]{2})?(?:\s*[A-Z]{2,5})?)?)",
    re.IGNORECASE,
)
_PHRASED_TIME_RE = re.compile(
    r"(?:current\s+(?:date(?:\s*[/&]\s*|\s+and\s+)?time|time|date)|today(?:'s date)?)\s*(?:is|:)\s*"
    r"([^\n.;]{4,64})",
    re.IGNORECASE,
)


def extract_simulated_time(policy_text: str, domain: str):
    """Extract the official simulated current time from domain policy, or fall back per domain."""
    text = str(policy_text or "")
    m = _ISO_TIME_RE.search(text)
    if m:
        return m.group(1).strip()
    m = _PHRASED_TIME_RE.search(text)
    if m:
        return m.group(1).strip().strip("`*_\"' ")
    return DOMAIN_SIMULATED_TIME_FALLBACKS.get(str(domain or "").strip().lower())


def main():
    from tau2.data_model.message import AssistantMessage, ToolCall, ToolMessage
    from tau2.data_model.tasks import Task
    from tau2.evaluator.evaluator_env import EnvironmentEvaluator
    from tau2.registry import registry

    _, domain, task_id = sys.argv
    tau2_data = Path(
        os.environ.get("TAU2_DATA_DIR")
        or (Path.cwd() / ".cache" / "datasets" / "tau2-bench" / "data")
    )
    tasks_path = tau2_data / "tau2" / "domains" / domain / "tasks.json"
    raw_tasks = json.loads(tasks_path.read_text(encoding="utf-8"))
    raw_task = next(t for t in raw_tasks if str(t["id"]) == str(task_id))
    task = Task.model_validate(raw_task)

    env_ctor = registry.get_env_constructor(domain)
    env = env_ctor()
    init_data = task.initial_state.initialization_data if task.initial_state else None
    init_actions = task.initial_state.initialization_actions if task.initial_state else None
    env.set_state(initialization_data=init_data, initialization_actions=init_actions, message_history=[])

    tools_out = []
    for t in env.get_tools():
        fn = t.openai_schema["function"]
        tools_out.append({
            "name": fn["name"],
            "description": fn.get("description", ""),
            "parameters": fn.get("parameters", {"type": "object", "properties": {}}),
        })

    policy_text = env.get_policy()
    simulated_time = extract_simulated_time(policy_text, domain)

    sys.stdout.write(json.dumps({
        "ok": True,
        "domain": domain,
        "task_id": task_id,
        "policy": policy_text,
        "simulated_time": simulated_time,
        "user_scenario": task.user_scenario.model_dump() if hasattr(task.user_scenario, "model_dump") else raw_task["user_scenario"],
        "evaluation_criteria": raw_task.get("evaluation_criteria", {}),
        "tools": tools_out,
    }, ensure_ascii=False) + "\n")
    sys.stdout.flush()

    trajectory = []
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = json.loads(line)
        op = req.get("op")
        if op == "tool":
            name = req["name"]
            args = req.get("args", {})
            call_id = req.get("call_id", "tc_1")
            try:
                res = env.use_tool(name, **args)
                out_str = res if isinstance(res, str) else json.dumps(res, ensure_ascii=False, default=str)
                trajectory.append(AssistantMessage(role="assistant", tool_calls=[ToolCall(id=call_id, name=name, arguments=args)]))
                trajectory.append(ToolMessage(id=call_id, role="tool", content=out_str, error=False))
                sys.stdout.write(json.dumps({"ok": True, "output": out_str}, ensure_ascii=False) + "\n")
            except Exception as e:
                err_str = f"Error: {e}"
                trajectory.append(AssistantMessage(role="assistant", tool_calls=[ToolCall(id=call_id, name=name, arguments=args)]))
                trajectory.append(ToolMessage(id=call_id, role="tool", content=err_str, error=True))
                sys.stdout.write(json.dumps({"ok": False, "output": err_str}, ensure_ascii=False) + "\n")
            sys.stdout.flush()
        elif op == "eval":
            reward_info = EnvironmentEvaluator.calculate_reward(
                environment_constructor=env_ctor,
                task=task,
                full_trajectory=trajectory,
                solo_mode=False,
                strict_replay=False,
            )
            db_match = bool(reward_info.db_check.db_match) if reward_info.db_check else (reward_info.reward == 1.0)
            sys.stdout.write(json.dumps({
                "ok": True,
                "db_match": db_match,
                "reward": reward_info.reward,
                "info": str(reward_info.info)[:300],
            }, ensure_ascii=False) + "\n")
            sys.stdout.flush()
            break


if __name__ == "__main__":
    main()
