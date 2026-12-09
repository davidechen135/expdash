import json
from pathlib import Path

from app.results import extract, normalize_key, parse_number, summarize

FIX = Path(__file__).parent / "fixtures"


def table(p, name):
    return next(t for t in p["tables"] if t["name"] == name)


def test_parse_number():
    assert parse_number("146.5 ms") == (146.5, "ms")
    assert parse_number("70.2%") == (70.2, "%")
    assert parse_number("1,234") == (1234.0, "")
    assert parse_number("×2.5") == (2.5, "")
    assert parse_number("**0.62**") == (0.62, "")
    for bad in ("1,2", "12:30:01", "abc", "", None, True, float("nan"), "2026-12-08"):
        assert parse_number(bad) is None, bad


def test_dial_results_json():
    d = {"tasks": {f"gr1_unified/T{i}_GR1ArmsAndWaistFourierHands_Env": i / 10 for i in range(5)},
         "average_success_rate": {"overall": 0.2, "PnPClose": 0.3, "PnPOnly": 0.1}}
    p = extract("eval/results.json", json.dumps(d))
    t = table(p, "tasks")
    assert t["columns"] == ["value"] and t["rows"][1]["cells"]["value"] == 0.1
    assert p["scalars"]["average_success_rate.overall"] == 0.2
    assert summarize(p)["headline"][0]["key"].startswith("average_success_rate")


def test_real_thor_files():
    a = extract("ablation_1208_run1.json", (FIX / "thor_ablation_1208_run1.json").read_text())
    t = table(a, "results")
    assert t["total_rows"] == 22 and "median_ms" in t["numeric"] and "vs_E0.cos" in t["numeric"]
    assert a["strings"]["meta.device"] == "NVIDIA Thor"
    assert not any(x["name"].endswith("vs_E0") for x in a["tables"])  # no per-row sub-tables
    b = extract("bench_1208.txt", (FIX / "thor_bench_1208.txt").read_text())
    assert table(b, "lines")["rows"][0] == {"key": "ViT 224²", "cells": {"ms": 35.79, "note": "64"}}
    md = extract("ablation_1208.md", (FIX / "thor_ablation_1208.md").read_text())
    main = table(md, "主表")
    assert main["rows"][0]["key"] == "E0" and main["rows"][0]["cells"]["run1 ms"] == 146.5
    assert extract("env.txt", (FIX / "thor_env_1208.txt").read_text())["tables"] == []  # nvidia-smi box art isn't data


def test_csv_tsv_with_step_column():
    p = extract("m.csv", "step,loss,acc\n" + "\n".join(f"{i * 10},{1 / (i + 1):.3f},{i / 10}" for i in range(8)))
    t = p["tables"][0]
    assert t["x"] == "step" and t["numeric"] == ["step", "loss", "acc"] and t["total_rows"] == 8
    q = extract("r.tsv", "method\tsuccess\tlatency_ms\nours\t0.71\t55.2\nbaseline\t0.55\t146.5\n")
    assert [r["key"] for r in q["tables"][0]["rows"]] == ["ours", "baseline"]
    one = extract("final.csv", "acc,loss\n0.9,0.1\n")
    assert one["scalars"] == {"acc": 0.9, "loss": 0.1}


def test_jsonl_history_and_yaml():
    lines = "\n".join(json.dumps({"_step": i, "train/loss": 1 / (i + 1)}) for i in range(6))
    p = extract("wandb/history.jsonl", lines)
    assert p["tables"][0]["x"] == "_step" and p["scalars"]["last.train/loss"] == 1 / 6
    y = extract("cfg.yaml", "lr: 1e-4\nbatch_size: 32\nmodel: {name: qwen, layers: 36}\nseeds: [1, 2, 3]\n")
    assert y["scalars"]["lr"] == 1e-4 and y["scalars"]["model.layers"] == 36 and y["strings"]["model.name"] == "qwen"
    assert y["arrays"]["seeds"] == [1, 2, 3]


def test_text_key_values_and_sections():
    log = "\n".join(
        [f"Evaluating: gr1_unified/{t}_Env\nResults for gr1_unified/{t}_Env:\nSuccess rate: {r}\n{'=' * 20}" for t, r in (("A", 0.5), ("B", 0.75))]
        + ["Final average: 0.625", "throughput = 12.5 it/s"])
    p = extract("eval.log.txt", log)
    sec = table(p, "sections")
    assert [r["key"] for r in sec["rows"]] == ["A_Env", "B_Env"] and sec["rows"][1]["cells"]["Success rate"] == 0.75
    assert p["scalars"]["Final average"] == 0.625 and p["scalars"]["throughput"] == 12.5


def test_bad_input_never_raises():
    assert extract("x.json", "{not json")["format"] == "text"
    assert extract("x.yaml", ": : :\n  - [")["error"]
    assert extract("x.csv", "")["tables"] == []
    assert extract("x.json", "NaN")["scalars"] == {}


def test_normalize_key():
    assert normalize_key("gr1_unified/PnPCup_GR1ArmsAndWaistFourierHands_Env", [r"^gr1_unified[./]", r"_GR1\w+_Env$"]) == "pnpcup"
    assert normalize_key("VLM 前向 img224² bridge64") == normalize_key("VLM前向 img224²  bridge64")
