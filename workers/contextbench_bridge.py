"""Private, offline ContextBench v0.1 verifier. JSON lines only, never execute agent output."""
import hashlib
import importlib.metadata
import json
import math
import os
from pathlib import Path
import sys
import tempfile

SOURCE = "e372e27ba999670d3342391de709aa370429c87ad132f7d50ef7304dd8278e3d"
VOCAB = "446a9538cb6c348e3516120d7c08b09f57c36495e2acfffe59a5bf8b0cfb1a2d"


def emit(obj):
    print(json.dumps(obj, allow_nan=False), flush=True)


def offline(event, args):
    if event in ("socket.connect", "socket.getaddrinfo"):
        raise PermissionError("offline verifier")


def install(cache, temp):
    # Import only the verified Python tree. Never import directly from a dataset checkout.
    root = cache / "verifier" / "contextbench"
    files = sorted((p.relative_to(root).as_posix(), p.read_bytes().replace(b"\r\n", b"\n"))
                   for p in root.rglob("*") if p.is_file() and (p.suffix == ".py" or p.name == "scaffold.md"))
    digest = hashlib.sha256()
    for name, data in files:
        digest.update(name.encode() + b"\0" + hashlib.sha256(data).digest())
    if digest.hexdigest() != SOURCE:
        raise ValueError("VERIFIER_DIGEST")
    vocab = (cache / "o200k_base.tiktoken").read_bytes()
    if hashlib.sha256(vocab).hexdigest() != VOCAB:
        raise ValueError("TOKENIZER_DIGEST")
    for name, data in files:
        target = temp / "vendor" / "contextbench" / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    url = b"https://openaipublic.blob.core.windows.net/encodings/o200k_base.tiktoken"
    (temp / hashlib.sha1(url).hexdigest()).write_bytes(vocab)
    os.environ.update(TIKTOKEN_CACHE_DIR=str(temp), TIKTOKEN_ENCODING="o200k_base")
    sys.path.insert(0, str(temp / "vendor"))
    from contextbench.tokens import encoder_name
    if encoder_name() != "tiktoken:o200k_base":
        raise ValueError("EXACT_TOKENIZER_REQUIRED")


def serve(temp):
    from contextbench import stream as proto
    from contextbench.runner import DEFAULT_SYSTEM_PROMPT, Instance, instruction_for
    from contextbench.tokens import SnapshotLog, MANIFEST_NAME, count_tokens
    from contextbench.harbor.reward import harbor_rewards

    if "--check" in sys.argv:
        emit(dict(pythonVersion=sys.version.split()[0], tiktokenVersion=importlib.metadata.version("tiktoken"),
                  verifierSha256=SOURCE, vocabSha256=VOCAB))
        return

    init = json.loads(input())
    data = init["instance"]
    instance = Instance(path=temp, family=data["family"], ops=[proto.Op(**op) for op in data["ops"]],
                        gold=data["gold"], meta=data["meta"])
    budget, reserve = init["budget"], init["reserve"]
    usable = budget - reserve
    total = instance.n_ops
    root = temp / "contextbench_harness"
    log = SnapshotLog(root)
    delivered, visible, turns, peak = 1, 0, 0, 0
    sent, stop = None, None

    def render():
        return proto.render_op(instance.ops[delivered - 1], remaining=total - delivered)

    def record(kind, messages):
        nonlocal peak
        _, tokens = log.record(log.n + 1, messages, dict(kind=kind, budget=budget, reserve=reserve,
                               n_ops_delivered=delivered, n_ops_total=total))
        peak = max(peak, tokens)
        return tokens

    emit(dict(system=DEFAULT_SYSTEM_PROMPT, instruction=instruction_for(instance, delivery="reply"),
              pending=render(), delivered=delivered))
    for line in sys.stdin:
        req = json.loads(line)
        kind = req["kind"]
        if stop:
            if kind != "grade":
                raise ValueError("CLOSED_STREAM")
            log.close(terminated_by=stop, n_ops_delivered=visible, n_ops_total=total)
            numeric, full = harbor_rewards(root, instance.gold, mode="harness", budget=budget, reserve=reserve)
            rewards = full["rewards"]
            if not (full["valid"] and full["graded_from"] == "snapshots" and
                    rewards["tokens_verified"] == 1 and rewards["budget_checked"] == "enforced" and
                    rewards["n_snapshots"] == log.n and math.isfinite(numeric["reward"]) and
                    0 <= numeric["reward"] <= 1):
                raise ValueError("INVALID_GRADE")
            emit(dict(reward=numeric["reward"], snapshots=log.n, peakTokens=peak,
                      manifestSha256=hashlib.sha256((root / MANIFEST_NAME).read_bytes()).hexdigest(),
                      delivered=visible, terminatedBy=stop, tokensVerified=True))
            return
        if kind == "sent":
            sent = req["messages"]
            if not isinstance(sent, list) or not sent:
                raise ValueError("MISSING_WIRE_MESSAGES")
            # Rejected input never becomes a sent frame or evidence for a needle.
            tokens, _ = count_tokens(sent)
            if tokens > usable:
                stop = "budget_wall"
            else:
                visible = delivered
                record("sent", sent)
            emit(dict(tokens=tokens, stop=stop))
            continue
        if kind != "post" or not sent:
            raise ValueError("MISSING_SENT_FRAME")
        reply = req["reply"]
        tokens = record("post", sent + [dict(role="assistant", content=reply)])
        sent = None
        turns += 1
        pending = None
        if tokens > usable:
            stop = "budget_wall"
        elif proto.is_submit_line(reply) or proto.is_submit_command(reply):
            if delivered < total:
                pending = proto.REFUSE_SUBMIT_TEXT
            else:
                stop = "submit"
        elif proto.is_ready_line(reply) or proto.is_ready_command(reply):
            if delivered < total:
                delivered += 1
                pending = render()
            else:
                stop = "stream_exhausted"
        elif proto.mentions_advance_marker(reply):
            pending = proto.EXPLAIN_NON_STANDALONE_TEXT
        else:
            pending = proto.NO_MARKER_TEXT
        if not stop and turns >= total + 8:
            stop = "max_steps"
        emit(dict(pending=pending, delivered=delivered, stop=stop, tokens=tokens))


if __name__ == "__main__":
    try:
        sys.addaudithook(offline)
        with tempfile.TemporaryDirectory(prefix="acb-verify-") as directory:
            install(Path(sys.argv[1]), Path(directory))
            serve(Path(directory))
    except Exception as exc:
        # No task, gold, response, traceback or absolute path on the wire.
        code = str(exc) if isinstance(exc, ValueError) and str(exc).isupper() and str(exc).isidentifier() else type(exc).__name__
        emit(dict(error=code))
        sys.exit(1)
