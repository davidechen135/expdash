import os
import subprocess

os.environ["EXPDASH_MOCK"] = "1"

from fastapi.testclient import TestClient

from app.api_board import build_ls_script, build_read_script, parse_ls, parse_read


def _sh(script: str) -> bytes:
    return subprocess.run(["bash", "-c", script], capture_output=True, check=True).stdout


def test_guard_scripts(tmp_path):
    root = tmp_path / "work"
    (root / "sub").mkdir(parents=True)
    (root / "a.md").write_text("# hi\n")
    (root / "sub" / "v.bin").write_bytes(bytes(range(256)) * 10)
    outside = tmp_path / "secret.txt"
    outside.write_text("no")
    roots = [str(root) + "/"]
    ls = parse_ls(_sh(build_ls_script([str(root)], str(root))).decode())
    assert [i["name"] for i in ls["items"]] == ["sub", "a.md"] and ls["items"][0]["dir"]
    size, data = parse_read(_sh(build_read_script([str(root)], str(root / "sub" / "v.bin"), 10, 5)))
    assert size == 2560 and data == bytes(range(10, 15))
    for bad in (str(outside), str(tmp_path)):
        out = _sh(build_read_script(roots, bad, 0, 10))
        assert out.startswith(b"@@ERR denied"), out
    # a root's name being a prefix of another dir is not enough
    (tmp_path / "work2").mkdir()
    (tmp_path / "work2" / "x").write_text("x")
    assert _sh(build_read_script([str(root)], str(tmp_path / "work2" / "x"), 0, 1)).startswith(b"@@ERR denied")
    # whole-file reads have a cap
    assert b"@@ERR toolarge" in _sh(build_read_script([str(root)], str(root / "sub" / "v.bin"), 0, 100, whole_max=100))


def test_board_api_and_files():
    from app.main import app

    with TestClient(app) as c:
        bid = c.post("/api/boards", json={"name": "周报", "rows": [{"id": "r1", "h": 300, "cols": [{"id": "c1", "w": 1, "panel": {"type": "note", "text": "hi"}}]}]}).json()["id"]
        assert any(b["id"] == bid and b["panels"] == 1 for b in c.get("/api/boards").json())
        assert c.put(f"/api/boards/{bid}", json={"name": "周报2", "rows": []}).json()["ok"]
        assert c.get(f"/api/boards/{bid}").json()["name"] == "周报2"
        roots = c.get("/api/fs/roots").json()
        assert {r["server"] for r in roots} >= {"b300", "thor"}
        ls = c.get("/api/fs/ls", params={"server": "b300", "path": "/data/alice/dial/docs"}).json()
        assert "README.md" in [i["name"] for i in ls["items"]]
        r = c.get("/api/fs/raw", params={"server": "b300", "path": "/data/alice/dial/docs/README.md"})
        assert r.status_code == 200 and r.text.startswith("# DIAL") and "sandbox" in r.headers["content-security-policy"]
        r = c.get("/api/fs/raw", params={"server": "b300", "path": "/data/alice/dial/docs/plan.pdf"}, headers={"Range": "bytes=0-7"})
        assert r.status_code == 206 and r.content == b"%PDF-1.4" and "content-security-policy" not in r.headers
        assert c.get("/api/fs/raw", params={"server": "b300", "path": "/etc/passwd"}).status_code == 403
        assert c.get("/api/fs/raw", params={"server": "b300", "path": "/data/alice/../../etc/passwd"}).status_code == 400
        assert c.get("/api/fs/ls", params={"server": "local", "path": "/home"}).status_code == 403
        p = c.get("/api/fs/parse", params={"server": "b300", "path": "/data/alice/dial/docs/eval_summary.json"}).json()
        assert p["parsed"]["scalars"]
        up = c.post("/api/uploads", params={"name": "../evil name.md"}, content=b"# up\n").json()
        assert "/" not in up["name"] and up["size"] == 5
        r = c.get(f"/api/uploads/{up['id']}/raw")
        assert r.content == b"# up\n" and "sandbox" in r.headers["content-security-policy"]
        assert c.delete(f"/api/uploads/{up['id']}").json()["ok"]
        assert c.get(f"/api/uploads/{up['id']}/raw").status_code == 404
        assert c.delete(f"/api/boards/{bid}").json()["ok"]
