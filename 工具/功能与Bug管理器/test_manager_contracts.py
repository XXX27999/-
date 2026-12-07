"""1.8.0 后端契约：分类/待验证/多层功能树/深树删除/旧库迁移/67 条业务迁移/OMP 任务名。

全部使用临时数据库，不启动真实 OMP、不触发 UAC、不写正式库。
运行：python -m unittest test_manager_contracts -v
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import types
import unittest
from unittest import mock
import urllib.error
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parent))

import mcp_server
import migrate_20261201_feature_categories as migrations
import server as manager_server
from store import (CATEGORIES, ManagerError, OLD_ATTACHMENTS_SQL, OLD_ITEMS_SQL, OLD_PROJECTS_SQL,
                   OLD_RECORDS_SQL, STATUSES, Store)


def make_old_database(path):
    """构造 1.7.0 线上同款旧库：旧 CHECK、旧触发器、记录/附件 BLOB。"""
    db = sqlite3.connect(path)
    try:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute(OLD_PROJECTS_SQL[0])
        db.execute(OLD_ITEMS_SQL[0])
        db.execute(OLD_RECORDS_SQL[0])
        db.execute(OLD_ATTACHMENTS_SQL[0])
        db.executescript("""
            CREATE INDEX items_project ON items(project_id);
            CREATE INDEX items_parent ON items(parent_id);
            CREATE INDEX records_item ON records(item_id);
            CREATE INDEX attachments_item ON attachments(item_id);
            CREATE INDEX attachments_record ON attachments(record_id,item_id);
            CREATE TRIGGER parent_feature_insert BEFORE INSERT ON items
            WHEN NEW.parent_id IS NOT NULL AND NOT EXISTS (
                SELECT 1 FROM items WHERE id=NEW.parent_id AND project_id=NEW.project_id AND kind='feature'
            ) BEGIN SELECT RAISE(ABORT,'parent must be a feature in the same project'); END;
            CREATE TRIGGER parent_feature_update BEFORE UPDATE ON items
            WHEN (NEW.parent_id IS NOT NULL AND NOT EXISTS (
                SELECT 1 FROM items WHERE id=NEW.parent_id AND project_id=NEW.project_id AND kind='feature'
            )) OR (NEW.kind!='feature' AND EXISTS (SELECT 1 FROM items WHERE parent_id=OLD.id))
            BEGIN SELECT RAISE(ABORT,'parent must remain a feature in the same project'); END;
        """)
        db.execute("INSERT INTO projects(id,name,path,description,created_at,updated_at,plan_url,plan_updated_at,plan_checked_at) VALUES('p','旧项目','C:/old','d','t0','t0','','','')")
        db.execute("INSERT INTO items(id,project_id,parent_id,kind,source,title,description,status,priority,created_at,updated_at,feedback_count) VALUES('f','p',NULL,'feature',NULL,'旧功能','d','todo','normal','t1','t1',0)")
        db.execute("INSERT INTO items(id,project_id,parent_id,kind,source,title,description,status,priority,created_at,updated_at,feedback_count) VALUES('b','p','f','bug','pie','旧Bug','d','done','high','t2','t2',1)")
        db.execute("INSERT INTO records(id,item_id,title,plan,result,verification,created_at,kind) VALUES('r1','b','方案','plan','result','verified','t3','solution')")
        db.execute("INSERT INTO records(id,item_id,title,plan,result,verification,created_at,kind) VALUES('r2','b','反馈','','feedback body','','t4','feedback')")
        db.execute("INSERT INTO attachments(id,item_id,record_id,filename,mime_type,size,created_at,content,purpose) VALUES('a1','b',NULL,'item.txt','text/plain',3,'t5',?,'attachment')", (b"abc",))
        db.execute("INSERT INTO attachments(id,item_id,record_id,filename,mime_type,size,created_at,content,purpose) VALUES('a2','b','r1','record.bin','application/octet-stream',4,'t6',?,'reference')", (b"wxyz",))
        db.commit()
    finally:
        db.close()


class StoreContractTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "manager.sqlite3"
        self.store = Store(self.path)
        self.project = self.store.create_project({"name": "P", "path": "C:/project"})

    def feature(self, title, parent_id=None, category=None):
        return self.store.create_item({"project_id": self.project["id"], "kind": "feature", "title": title,
                                       "parent_id": parent_id, "category": category})

    def test_category_enum_filter_none_and_pending_status(self):
        for category in CATEGORIES:
            item = self.feature("分类-" + category, category=category)
            self.assertEqual(category, item["category"])
        plain = self.feature("未分类")
        self.assertIsNone(plain["category"])
        pending = self.feature("待验证功能")
        updated = self.store.update_item(pending["id"], {"status": "pending_verification"})
        self.assertEqual("pending_verification", updated["status"])
        self.assertEqual({item["id"] for item in self.store.items(category="gameplay")}, {
            item["id"] for item in self.store.items() if item["category"] == "gameplay"})
        self.assertEqual({plain["id"], pending["id"]},
                         {item["id"] for item in self.store.items(category="none")})
        self.assertEqual([pending["id"]], [item["id"] for item in self.store.items(status="pending_verification")])
        with self.assertRaises(ManagerError):
            self.feature("坏分类", category="invalid")
        with self.assertRaises(ManagerError):
            self.store.items(category="invalid")
        exported = self.store.export()
        self.assertEqual(2, exported["version"])
        self.assertIn("category", exported["items"][0])

    def test_feature_tree_rules_cycles_and_kind_change(self):
        a = self.feature("A")
        b = self.feature("B", parent_id=a["id"])
        c = self.feature("C", parent_id=b["id"])
        bug = self.store.create_item({"project_id": self.project["id"], "kind": "bug", "title": "BUG",
                                      "parent_id": c["id"], "source": "pie"})
        other_project = self.store.create_project({"name": "P2", "path": "C:/project2"})
        other = self.store.create_item({"project_id": other_project["id"], "kind": "feature", "title": "X"})
        for label, identity, payload in (
            ("self", a["id"], {"parent_id": a["id"]}),
            ("cycle", a["id"], {"parent_id": c["id"]}),
            ("cross", a["id"], {"parent_id": other["id"]}),
            ("bug-parent", a["id"], {"parent_id": bug["id"]}),
            ("kind-change", c["id"], {"kind": "bug", "source": "pie"}),
        ):
            with self.assertRaises(ManagerError, msg=label):
                self.store.update_item(identity, payload)
        moved = self.store.update_item(c["id"], {"parent_id": a["id"]})
        self.assertEqual(a["id"], moved["parent_id"])
        # 数据库触发器仍是最终防线：绕过 Store 直接 UPDATE 成环必须失败。
        with self.assertRaises(ManagerError):
            with self.store.connect() as db:
                db.execute("UPDATE items SET parent_id=? WHERE id=?", (b["id"], a["id"]))

    def test_records_attachments_preserved_then_cascade_and_deep_delete(self):
        parent = self.feature("父功能")
        child = self.feature("子功能", parent_id=parent["id"])
        bug = self.store.create_item({"project_id": self.project["id"], "kind": "bug", "title": "B",
                                      "parent_id": child["id"], "source": "pie"})
        record = self.store.create_record(bug["id"], {"title": "R", "plan": "p", "result": "r", "verification": "v"})
        self.store.create_record(bug["id"], {"title": "F", "plan": "", "result": "feedback", "verification": "",
                                             "kind": "feedback"})
        self.store.create_attachment(bug["id"], "item.txt", b"abc", "text/plain")
        self.store.create_attachment(bug["id"], "record.bin", b"wxyz", "application/octet-stream", record["id"])
        other = self.store.create_project({"name": "保留", "path": "C:/keep"})
        keep = self.store.create_item({"project_id": other["id"], "kind": "feature", "title": "保留条目"})
        self.store.create_record(keep["id"], {"title": "K", "plan": "", "result": "ok", "verification": "ok"})
        self.store.delete("items", parent["id"])
        self.assertEqual(0, len(self.store.items(project_id=self.project["id"])))
        self.assertEqual(1, len(self.store.items(project_id=other["id"])))
        with self.store.connect() as db:
            self.assertEqual(1, db.execute("SELECT COUNT(*) FROM records").fetchone()[0])
            self.assertEqual(1, db.execute("SELECT COUNT(*) FROM records WHERE item_id=?", (keep["id"],)).fetchone()[0])
            self.assertEqual(0, db.execute("SELECT COUNT(*) FROM attachments").fetchone()[0])
            self.assertEqual(1, db.execute("SELECT COUNT(*) FROM projects WHERE id=?", (other["id"],)).fetchone()[0])

        deep_root = self.feature("深树根")
        current = deep_root["id"]
        for index in range(120):
            current = self.feature(f"深树-{index}", parent_id=current)["id"]
        self.store.delete("items", deep_root["id"])
        self.assertEqual(0, len(self.store.items(project_id=self.project["id"])))

    def test_old_database_migrates_preserves_data_and_is_idempotent(self):
        old_path = Path(self.temp.name) / "old.sqlite3"
        make_old_database(old_path)
        migrated = Store(old_path)
        self.assertEqual("migrated", migrated.migration["state"])
        backup = Path(migrated.migration["backup"])
        self.assertTrue(backup.is_file())
        self.assertEqual([
            ("f", "feature", None, "todo", None, 0, "t1", "t1"),
            ("b", "bug", "pie", "done", None, 1, "t2", "t2"),
        ], [(row["id"], row["kind"], row["source"], row["status"], row["category"],
             row["feedback_count"], row["created_at"], row["updated_at"]) for row in migrated.items()])
        self.assertEqual([("r1", "solution", "result"), ("r2", "feedback", "feedback body")],
                         [(row["id"], row["kind"], row["result"]) for row in migrated.records("b")])
        self.assertEqual([("a1", "item.txt", 3, "attachment"), ("a2", "record.bin", 4, "reference")],
                         [(row["id"], row["filename"], row["size"], row["purpose"]) for row in migrated.attachments("b")])
        db = sqlite3.connect(old_path)
        try:
            self.assertEqual([], db.execute("PRAGMA foreign_key_check").fetchall())
            self.assertEqual("items", {row[2] for row in db.execute("PRAGMA foreign_key_list(records)")}.pop())
            self.assertEqual({"items", "records"},
                             {row[2] for row in db.execute("PRAGMA foreign_key_list(attachments)")})
            self.assertFalse(db.execute("SELECT 1 FROM sqlite_master WHERE name='items_new'").fetchone())
        finally:
            db.close()
        second = Store(old_path)
        self.assertEqual("target", second.migration["state"])
        self.assertIsNone(second.migration["backup"])
        self.assertEqual(1, len(list(old_path.parent.glob("old.sqlite3.bak-*"))))

    def test_unknown_schema_and_backup_failure_fail_closed(self):
        unknown_path = Path(self.temp.name) / "unknown.sqlite3"
        make_old_database(unknown_path)
        db = sqlite3.connect(unknown_path)
        db.execute("ALTER TABLE items ADD COLUMN surprise TEXT")
        db.commit()
        db.close()
        with self.assertRaises(ManagerError):
            Store(unknown_path)

        broken_path = Path(self.temp.name) / "broken.sqlite3"
        make_old_database(broken_path)
        with mock.patch("store.backup_database", side_effect=ManagerError("backup failed", 500)):
            with self.assertRaises(ManagerError):
                Store(broken_path)
        db = sqlite3.connect(broken_path)
        try:
            self.assertNotIn("category", {row[1] for row in db.execute("PRAGMA table_info(items)")})
            self.assertFalse(db.execute("SELECT 1 FROM sqlite_master WHERE name='items_new'").fetchone())
        finally:
            db.close()

    def test_lock_conflict_times_out(self):
        lock_path = Path(self.temp.name) / "lock.sqlite3"
        script = (
            "import sys,time; sys.path.insert(0, sys.argv[1]);"
            "from store import database_lock;"
            "db=sys.argv[2];"
            "ctx=database_lock(db, timeout=5); ctx.__enter__();"
            "print('locked', flush=True); time.sleep(3); ctx.__exit__(None,None,None)"
        )
        process = subprocess.Popen([sys.executable, "-c", script, str(Path(__file__).resolve().parent), str(lock_path)],
                                   stdout=subprocess.PIPE, text=True)
        try:
            self.assertEqual("locked", process.stdout.readline().strip())
            from store import database_lock
            with self.assertRaises(ManagerError):
                with database_lock(lock_path, timeout=0.2):
                    pass
        finally:
            process.wait(timeout=10)
            process.stdout.close()


class LanConfigTests(unittest.TestCase):
    def test_any_unavailable_address_disables_lan(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "lan.json"
            path.write_text(json.dumps({"enabled": True, "addresses": ["192.168.0.198", "100.124.23.13"],
                                        "allow_cidrs": ["192.168.0.0/24", "100.64.0.0/10"]}), encoding="utf-8")
            with mock.patch.object(manager_server, "local_ipv4_available",
                                   side_effect=lambda address: address == "192.168.0.198"):
                config, reason = manager_server.load_lan_config(path)
        self.assertIsNone(config)
        self.assertIn("100.124.23.13", reason)


class HttpContractTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        base = Path(self.temp.name)
        self.project_dir = base / "project"
        self.project_dir.mkdir()
        config = base / "omp.json"
        config.write_text(json.dumps({"approval_mode": "", "session_dir": "", "cwd": ""}),
                          encoding="utf-8")
        handoff_extension = base / "omp_handoff.ts"
        handoff_extension.write_text("// manager handoff loader\n", encoding="utf-8")
        self.patches = [
            mock.patch.object(manager_server, "OMP_CONFIG_PATH", config),
            mock.patch.object(manager_server, "desktop_omp_executable", return_value=base / "omp.exe"),
            mock.patch.object(manager_server, "HANDOFF_EXTENSION_PATH", handoff_extension),
            mock.patch.object(manager_server, "OMP_LAUNCH_PAYLOAD_DIR", base / "omp-launch"),
        ]
        for patch in self.patches:
            patch.start()
            self.addCleanup(patch.stop)
        # open-omp 现在在唯一 Tern 窗口新建对话：用假 Tern 运行器代替真实进程，避免测试创建真实标签页。
        self.calls = []

        def fake_new_tab(tern, window_key, cwd, payload_path):
            path = Path(payload_path)
            snapshot = json.loads(path.read_text(encoding="utf-8"))
            self.calls.append((snapshot["argv"], snapshot))
            return {"status": "created", "tab_id": 1, "block_id": 2, "detail": ""}

        self.patches.extend([
            mock.patch.object(manager_server, "tern_executable", return_value=base / "tern.com"),
            mock.patch.object(manager_server, "tern_inspect",
                              side_effect=lambda _exe: {"clients": [{"kind": "window", "window": ""}]}),
            mock.patch.object(manager_server, "run_tern_new_tab", side_effect=fake_new_tab),
        ])
        for patch in self.patches[4:]:
            patch.start()
            self.addCleanup(patch.stop)
        # 硬保护：任何真实进程启动都让测试失败。
        for name in ("run", "Popen"):
            guard = mock.patch.object(manager_server.subprocess, name,
                                      side_effect=AssertionError("测试中不得启动真实进程"))
            guard.start()
            self.addCleanup(guard.stop)
        self.store = Store(base / "manager.sqlite3")
        self.project = self.store.create_project({"name": "P", "path": str(self.project_dir)})
        # 交接运行目录隔离到临时目录，避免测试在 data/omp-handoff 下留下 run。
        handoff = manager_server.HandoffStore(self.store.database, doc_root=base / "handoff-docs",
                                              run_root=base / "runs")
        self.httpd = manager_server.Server(("127.0.0.1", 0), self.store, handoff=handoff)
        self.port = self.httpd.server_address[1]
        self.base_url = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self._stop)
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def _stop(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)

    def request(self, method, path, payload=None):
        data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
        request = urllib.request.Request(self.base_url + path, data=data, method=method,
                                         headers={"Content-Type": "application/json"} if data is not None else {})
        try:
            with self.opener.open(request, timeout=10) as response:
                return response.status, json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read().decode("utf-8"))

    def test_item_task_name_falls_back_to_title_and_explicit_empty_is_kept(self):
        item = self.store.create_item({"project_id": self.project["id"], "kind": "feature",
                                       "title": "默认任务标题", "category": "ui"})
        status, data = self.request("POST", f"/api/items/{item['id']}/open-omp", {})
        self.assertEqual(200, status, data)
        self.assertEqual("默认任务标题", data["task_name"])
        self.assertEqual("默认任务标题", self.calls[-1][1]["task_name"])
        status, data = self.request("POST", f"/api/items/{item['id']}/open-omp",
                                    {"task_name": "", "run_as_admin": False})
        self.assertEqual(200, status, data)
        self.assertIsNone(data["task_name"])
        self.assertEqual("", self.calls[-1][1]["task_name"])
        status, data = self.request("POST", f"/api/items/{item['id']}/open-omp",
                                    {"task_name": "  显式命名  "})
        self.assertEqual(200, status, data)
        self.assertEqual("显式命名", data["task_name"])
        status, data = self.request("POST", f"/api/projects/{self.project['id']}/open-omp", {})
        self.assertEqual(200, status, data)
        self.assertIsNone(data["task_name"])
        self.assertEqual("", self.calls[-1][1]["task_name"])

    def test_pending_verification_counts_as_pending_and_prompt_mentions_it(self):
        item = self.store.create_item({"project_id": self.project["id"], "kind": "feature",
                                       "title": "待验证任务", "status": "pending_verification"})
        status, data = self.request("POST", f"/api/projects/{self.project['id']}/open-omp", {})
        self.assertEqual(200, status, data)
        self.assertEqual(1, data["pending"])
        prompt = self.calls[-1][0][-1]
        self.assertIn("pending_verification", prompt)
        self.assertIn("PIE", prompt)
        self.assertIn("待验证", prompt)

    def test_health_exposes_1_8_0_enums(self):
        status, data = self.request("GET", "/api/health")
        self.assertEqual(200, status)
        self.assertEqual("1.8.0", data["version"])
        self.assertIn("pending_verification", data["statuses"])
        self.assertEqual(list(CATEGORIES), data["categories"])


class McpContractTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = Store(Path(self.temp.name) / "manager.sqlite3")
        self.project = self.store.create_project({"name": "P", "path": "C:/p"})

    def test_mcp_category_status_and_filter(self):
        created = mcp_server.dispatch(self.store, "create_item", {
            "project_id": self.project["id"], "kind": "feature", "title": "MCP",
            "category": "monetization", "status": "pending_verification"}, "http://127.0.0.1:18766")
        self.assertEqual("monetization", created["category"])
        self.assertEqual("pending_verification", created["status"])
        listed = mcp_server.dispatch(self.store, "list_items", {"category": "monetization"},
                                     "http://127.0.0.1:18766")
        self.assertEqual([created["id"]], [row["id"] for row in listed])
        with self.assertRaises(ManagerError):
            mcp_server.dispatch(self.store, "create_item", {
                "project_id": self.project["id"], "kind": "feature", "title": "坏", "category": "bad"},
                "http://127.0.0.1:18766")
        with self.assertRaises(ManagerError):
            mcp_server.dispatch(self.store, "update_item", {"id": created["id"], "status": "nope"},
                                "http://127.0.0.1:18766")


class BacklogMigrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "backlog.sqlite3"
        self.store = Store(self.path)
        self.backlog = migrations.load_backlog()

    def _seed(self):
        with self.store.connect() as db:
            db.execute("INSERT INTO projects(id,name,path,description,plan_url,plan_updated_at,plan_checked_at,created_at,updated_at) "
                       "VALUES(?,?,?,?,?,?,?,?,?)",
                       (migrations.PROJECT_ID, "ForgeTax", "C:/f", "d", "", "", "", "t0", "t0"))
            db.execute("INSERT INTO items(id,project_id,parent_id,kind,source,title,description,status,priority,feedback_count,category,created_at,updated_at) "
                       "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                       (migrations.PARENT_ID, migrations.PROJECT_ID, None, "feature", None, "游戏复刻",
                        "d", "done", "high", 0, None, "t0", "t0"))
            for index, row in enumerate(self.backlog):
                db.execute("INSERT INTO items(id,project_id,parent_id,kind,source,title,description,status,priority,feedback_count,category,created_at,updated_at) "
                           "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                           (row["id"], migrations.PROJECT_ID, migrations.PARENT_ID, "bug",
                            "pie" if index % 7 else "real_device", row["title"], "desc", "todo",
                            "normal", 0, None, f"t{index}", f"t{index}"))
            db.execute("INSERT INTO items(id,project_id,parent_id,kind,source,title,description,status,priority,feedback_count,category,created_at,updated_at) "
                       "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                       ("otheritem", migrations.PROJECT_ID, None, "feature", None, "其他功能",
                        "d", "todo", "normal", 0, None, "t9", "t9"))
            db.execute("INSERT INTO records(id,item_id,title,plan,result,verification,kind,created_at) "
                       "VALUES('rec1',?,'R','p','r','v','solution','t10')", (self.backlog[0]["id"],))
            db.execute("INSERT INTO records(id,item_id,title,plan,result,verification,kind,created_at) "
                       "VALUES('rec2',?,'FB','','fb','','feedback','t11')", (self.backlog[0]["id"],))
            db.execute("INSERT INTO attachments(id,item_id,record_id,filename,mime_type,size,purpose,created_at,content) "
                       "VALUES('att1',?,NULL,'a.txt','text/plain',3,'attachment','t12',?)",
                       (self.backlog[0]["id"], b"abc"))
            db.execute("INSERT INTO attachments(id,item_id,record_id,filename,mime_type,size,purpose,created_at,content) "
                       "VALUES('att2',?,'rec1','b.bin','application/octet-stream',4,'attachment','t13',?)",
                       (self.backlog[0]["id"], b"wxyz"))

    def test_67_exact_transition_and_idempotency(self):
        self._seed()
        result = migrations.apply(self.path)
        self.assertEqual(67, result["updated"])
        self.assertEqual(migrations.EXPECTED_COUNTS, result["counts"])
        self.assertTrue(Path(result["backup"]).is_file())
        rows = {row["id"]: row for row in self.store.items(project_id=migrations.PROJECT_ID)}
        targets = [rows[row["id"]] for row in self.backlog]
        self.assertTrue(all(row["kind"] == "feature" and row["source"] is None for row in targets))
        self.assertTrue(all(row["status"] == "todo" for row in targets))
        self.assertTrue(all(row["category"] == expected["category"]
                            for row, expected in zip(targets, self.backlog)))
        self.assertEqual("d", rows["otheritem"]["description"])
        self.assertEqual(2, len(self.store.records(self.backlog[0]["id"])))
        self.assertEqual(7, sum(row["size"] for row in self.store.attachments(self.backlog[0]["id"])))
        second = migrations.apply(self.path)
        self.assertEqual(0, second["updated"])
        self.assertEqual(67, second["already_target"])
        self.assertIsNone(second["backup"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
