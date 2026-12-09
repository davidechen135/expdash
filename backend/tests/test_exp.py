import os
import time

os.environ["EXPDASH_MOCK"] = "1"

from fastapi.testclient import TestClient

from app.api_exp import parse_discover, rule_matches


def test_rule_matches():
    assert rule_matches({"server": "thor", "path": "/home/nvidia/alice/dial/"}, "thor", "/home/nvidia/alice/dial/logs/a.log")
    assert not rule_matches({"server": "b300", "path": "/dial/"}, "thor", "/x/dial/a")
    assert rule_matches({"path": "re:ablation_\\d+"}, "thor", "/r/ablation_1208.json")
    assert not rule_matches({"path": "re:("}, "thor", "/r/x")


def test_parse_discover():
    out = "@@W\t/data/alice\nD\t/data/alice/a\tlogs\t100\nD\t/data/alice/a\tcheckpoints\t200\nD\t/data/alice/a/sub\tlogs\t50\nD\t/data/alice/known/x\tlogs\t9\n@@END\n"
    c = parse_discover(out, ["/data/alice/known"])
    assert [x["root"] for x in c] == ["/data/alice/a"] and c[0]["markers"] == ["logs", "checkpoints"] and c[0]["mtime"] == 200


def test_experiment_and_discovery_api():
    from app.main import app

    with TestClient(app) as c:
        for _ in range(40):
            if c.get("/api/results").json()["results"]:
                break
            time.sleep(0.25)
        sug = c.get("/api/experiments/suggest").json()
        assert sug and sug[0]["rules"]
        assert sug[0]["name"] == "DIAL" and {r["server"] for r in sug[0]["rules"]} == {"b300", "thor"}
        rules = [r for r in sug[0]["rules"] if r["server"] == "b300"]
        eid = c.post("/api/experiments", json={"name": "DIAL", "rules": rules}).json()["id"]
        d = c.get(f"/api/experiments/{eid}").json()
        assert d["counts"]["runs"] > 0 and len(d["servers"]) >= 1
        res = c.get("/api/results").json()["results"]
        other = next(r for r in res if not any(rule_matches(x, r["server"], r["path"]) for x in rules))
        c.post(f"/api/experiments/{eid}/members", json={"type": "result", "server": other["server"], "key": other["path"]})
        d2 = c.get(f"/api/experiments/{eid}").json()
        assert any(r["manual"] for r in d2["results"])
        assert c.delete(f"/api/experiments/{eid}/members", params={"type": "run", "server": d["runs"][0]["server"], "key": d["runs"][0]["path"]}).status_code == 400
        assert any(e["id"] == eid for e in c.get("/api/experiments").json())
        assert c.delete(f"/api/experiments/{eid}").json()["ok"]

        disc = {d["server"]: d for d in c.get("/api/discover").json()}
        cand = disc["b300"]["candidates"][0]
        assert cand["name"] == "pi0_finetune" and cand["checkpoint_dirs"] == ["checkpoints"]
        assert c.post("/api/projects/local", json={"server": "b300", "name": "evil", "root": "/etc"}).status_code == 403
        assert c.post("/api/projects/local", json={"server": "b300", "name": "evil", "root": "/data/alice/../../etc"}).status_code == 403
        assert c.post("/api/projects/local", json={"server": "b300", "name": "x", "root": "/data/alice/x", "log_dirs": ["../.."]}).status_code == 422
        pid = c.post("/api/projects/local", json={"server": "b300", "name": "pi0", "root": cand["root"], "log_dirs": cand["log_dirs"],
                                                  "checkpoint_dirs": cand["checkpoint_dirs"]}).json()["id"]
        assert any(p["name"] == "pi0" for p in c.get("/api/projects").json())
        assert c.post("/api/projects/local", json={"server": "b300", "name": "pi0", "root": cand["root"]}).status_code == 409
        assert c.delete(f"/api/projects/local/{pid}").json()["ok"]
        assert not any(p["name"] == "pi0" for p in c.get("/api/projects").json())
