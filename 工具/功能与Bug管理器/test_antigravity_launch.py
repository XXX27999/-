"""测试功能与 Bug 管理器的 Antigravity 2.0 条目解决启动逻辑。"""
from __future__ import annotations

import json
from pathlib import Path
import tempfile
import unittest
import urllib.error

import server
from handoff import HandoffStore
from store import ManagerError, Store


class AntigravityLaunchTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.proj_dir = self.root / "pet_paradise"
        self.proj_dir.mkdir(parents=True)
        self.db_path = self.root / "manager.sqlite3"
        self.store = Store(self.db_path)
        self.project = self.store.create_project({
            "name": "pet_paradise",
            "path": str(self.proj_dir),
        })
        self.item = self.store.create_item({
            "project_id": self.project["id"],
            "kind": "bug",
            "title": "修复商店购买数量显示异常",
            "description": "打开商店时数量显示为 0",
            "priority": "high",
            "source": "pie",
        })

    def tearDown(self):
        self.tmp.cleanup()

    def test_find_antigravity_project_id_matches_uri(self):
        projects_dir = self.root / "agy_projects"
        projects_dir.mkdir()
        uri = self.proj_dir.resolve().as_uri()
        (projects_dir / "proj-1.json").write_text(json.dumps({
            "id": "proj-uuid-1234",
            "name": "pet_paradise",
            "projectResources": {
                "resources": [{"gitFolder": {"folderUri": uri}}]
            },
        }), encoding="utf-8")
        matched = server.find_antigravity_project_id(str(self.proj_dir), projects_dir=projects_dir)
        self.assertEqual(matched, "proj-uuid-1234")
        self.assertIsNone(server.find_antigravity_project_id(str(self.root / "other"), projects_dir=projects_dir))

    def test_launch_antigravity_item_success_and_prompt(self):
        daemon_dir = self.root / "daemon"
        daemon_dir.mkdir()
        (daemon_dir / "hub_57862.json").write_text(json.dumps({
            "pid": 1234,
            "httpPort": 57862,
            "csrfToken": "tok-abc",
            "lsVersion": "2.38.0",
        }), encoding="utf-8")

        projects_dir = self.root / "agy_projects"
        projects_dir.mkdir()
        (projects_dir / "proj-1.json").write_text(json.dumps({
            "id": "proj-uuid-1234",
            "projectResources": {
                "resources": [{"gitFolder": {"folderUri": self.proj_dir.resolve().as_uri()}}]
            },
        }), encoding="utf-8")

        calls = []

        def fake_caller(port, token, method, payload, timeout=5):
            calls.append((port, token, method, payload))
            if method == "ListConversations":
                return {"conversations": []}
            if method == "CreateConversation":
                return {"conversation": {"id": "conv-9999"}}
            raise AssertionError("unexpected method: " + method)

        handoff_store = HandoffStore(
            self.db_path,
            doc_root=self.root / "handoff_docs",
            run_root=self.root / "handoff_runs",
        )
        res = server.launch_antigravity_item(
            "http://127.0.0.1:18766",
            self.project,
            self.store,
            self.item,
            task_name="修复商店显示",
            view_plan=False,
            model="pro",
            daemon_dir=daemon_dir,
            projects_dir=projects_dir,
            caller=fake_caller,
            handoff=handoff_store,
        )
        self.assertTrue(res["created"])
        self.assertEqual(res["conversation_id"], "conv-9999")
        self.assertEqual(res["project_id"], "proj-uuid-1234")
        self.assertEqual(res["model"], "pro")
        self.assertTrue(res["run_id"])
        self.assertEqual(len(calls), 2)
        create_payload = calls[1][3]
        self.assertEqual(create_payload["title"], "修复商店显示")
        self.assertEqual(create_payload["projectId"], "proj-uuid-1234")
        self.assertEqual(create_payload["model"], "pro")
        self.assertEqual(create_payload["tags"], ["oasis-manager"])
        prompt_text = create_payload["prompt"][0]["text"]
        self.assertIn(self.item["id"], prompt_text)
        self.assertIn("http://127.0.0.1:18766", prompt_text)
        self.assertIn(f"/api/items/{self.item['id']}/records", prompt_text)
        self.assertIn(f"/api/items/{self.item['id']}/handoff", prompt_text)
        self.assertIn(f"X-Handoff-Run: {res['run_id']}", prompt_text)
        self.assertIn("X-Handoff-Capability:", prompt_text)
        self.assertTrue(handoff_store.document_path(self.item).is_file())

    def test_launch_antigravity_item_no_daemon_raises_503(self):
        daemon_dir = self.root / "empty_daemon"
        daemon_dir.mkdir()
        with self.assertRaises(ManagerError) as ctx:
            server.launch_antigravity_item(
                "http://127.0.0.1:18766",
                self.project,
                self.store,
                self.item,
                daemon_dir=daemon_dir,
            )
        self.assertEqual(ctx.exception.status, 503)

    def test_launch_antigravity_item_unreachable_daemon_raises_503(self):
        daemon_dir = self.root / "daemon"
        daemon_dir.mkdir()
        (daemon_dir / "hub_55097.json").write_text(json.dumps({
            "pid": 9999,
            "httpPort": 55097,
            "csrfToken": "dead-tok",
        }), encoding="utf-8")

        def failing_caller(port, token, method, payload, timeout=5):
            raise urllib.error.URLError("connection refused")

        with self.assertRaises(ManagerError) as ctx:
            server.launch_antigravity_item(
                "http://127.0.0.1:18766",
                self.project,
                self.store,
                self.item,
                daemon_dir=daemon_dir,
                caller=failing_caller,
            )
        self.assertEqual(ctx.exception.status, 503)

    def test_launch_parent_item_includes_descendant_children_and_handoff_scope(self):
        parent_feature = self.store.create_item({
            "project_id": self.project["id"],
            "kind": "feature",
            "title": "父条目：底座汇总",
            "description": "父条目",
        })
        child1 = self.store.create_item({
            "project_id": self.project["id"],
            "parent_id": parent_feature["id"],
            "kind": "feature",
            "title": "子条目A：主配置接入",
            "description": "子条目A",
        })
        grandchild = self.store.create_item({
            "project_id": self.project["id"],
            "parent_id": child1["id"],
            "kind": "feature",
            "title": "孙条目B：辅助验证",
            "description": "孙条目B",
        })

        daemon_dir = self.root / "daemon"
        daemon_dir.mkdir(exist_ok=True)
        (daemon_dir / "hub_57862.json").write_text(json.dumps({
            "pid": 1234,
            "httpPort": 57862,
            "csrfToken": "tok-abc",
        }), encoding="utf-8")

        calls = []

        def fake_caller(port, token, method, payload, timeout=5):
            calls.append((method, payload))
            if method == "ListConversations":
                return {"conversations": []}
            if method == "CreateConversation":
                return {"conversation": {"id": "conv-parent-1"}}
            raise AssertionError("unexpected method: " + method)

        handoff_store = HandoffStore(
            self.db_path,
            doc_root=self.root / "handoff_docs",
            run_root=self.root / "handoff_runs",
        )
        res = server.launch_antigravity_item(
            "http://127.0.0.1:18766",
            self.project,
            self.store,
            parent_feature,
            daemon_dir=daemon_dir,
            caller=fake_caller,
            handoff=handoff_store,
        )
        binding = handoff_store.binding(res["run_id"])
        self.assertEqual(
            binding["item_ids"],
            [parent_feature["id"], child1["id"], grandchild["id"]],
        )
        self.assertTrue(handoff_store.document_path(child1).is_file())
        self.assertTrue(handoff_store.document_path(grandchild).is_file())

        prompt_text = calls[1][1]["prompt"][0]["text"]
        self.assertIn("父子联动范围（强制）", prompt_text)
        self.assertIn(child1["id"], prompt_text)
        self.assertIn(grandchild["id"], prompt_text)
        self.assertIn("子条目A：主配置接入", prompt_text)

        omp_text = server.omp_prompt(
            "http://127.0.0.1:18766",
            self.project,
            item_id=parent_feature["id"],
            child_items=[child1, grandchild],
        )
        self.assertIn("父子联动范围（强制）", omp_text)
        self.assertIn(child1["id"], omp_text)
        self.assertIn(grandchild["id"], omp_text)


if __name__ == "__main__":
    unittest.main()
