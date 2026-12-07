"""OMP 启动最小回归：普通/管理员分支、请求边界、可信 cwd、UAC 取消。

只做单元与进程内 HTTP 断言：不启动真实 OMP，不触发 UAC，不写真实数据库。
运行：python -m unittest test_omp_launch -v
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest import mock
import urllib.error
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parent))

import server as manager_server
from store import ManagerError, Store


def write_config(path, **extra):
    payload = {"approval_mode": "", "session_dir": "", "cwd": ""}
    payload.update(extra)
    Path(path).write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")


class LaunchArgumentTests(unittest.TestCase):
    """启动参数：prompt 作为单实参、任务名只进环境变量、载荷把动态文本当数据保存。"""

    def test_prompt_is_single_argument_and_task_name_only_in_env(self):
        with mock.patch.dict(os.environ, {"OMP_TASK_NAME": "父进程旧值"}):
            argv, env, cwd = manager_server.build_omp_launch(
                "C:/omp/omp.exe", "提示", approval_mode="", session_dir="", cwd="C:/工程", task_name="  新任务  ")
        self.assertEqual(["C:/omp/omp.exe", "提示"], argv)
        self.assertEqual("新任务", env["OMP_TASK_NAME"])
        self.assertEqual("C:/工程", cwd)

    def test_empty_task_name_clears_stale_manager_env(self):
        with mock.patch.dict(os.environ, {"OMP_TASK_NAME": "管理器旧值"}):
            argv, env, _cwd = manager_server.build_omp_launch(
                "C:/omp/omp.exe", "提示", approval_mode="", session_dir="", cwd="C:/工程", task_name="   ")
        self.assertEqual(["C:/omp/omp.exe", "提示"], argv)
        self.assertNotIn("OMP_TASK_NAME", env)

    def test_approval_session_extension_and_run_keep_order_before_prompt(self):
        argv, _env, _cwd = manager_server.build_omp_launch(
            "C:/omp/omp.exe", "提示", approval_mode="always-ask", session_dir="C:/会话", cwd="C:/工程",
            task_name="", extension_path="C:/ext/omp_handoff.ts", run_id="run-1")
        self.assertEqual(
            ["C:/omp/omp.exe", "--approval-mode=always-ask", "--session-dir", "C:/会话",
             "--extension", "C:/ext/omp_handoff.ts", "--manager-run=run-1", "提示"], argv)

    def test_payload_round_trips_special_characters_as_data(self):
        """中文、单双引号、$、&、反斜杠、换行与 % 在载荷中逐字保留，不经过任何命令行解析。"""
        prompt = '多行\n第二行 中文 "双引号" \'单引号\' $HOME & echo 危险 反\\斜杠 %PATH% ^caret ; pipe|'
        run_id = "fedcba9876543210fedcba9876543210"
        with tempfile.TemporaryDirectory() as tmp:
            payload_dir = Path(tmp) / "omp-launch"
            with mock.patch.object(manager_server, "OMP_LAUNCH_PAYLOAD_DIR", payload_dir):
                path = manager_server.write_launch_payload(
                    run_id, "C:/omp/omp.exe", ["C:/omp/omp.exe", prompt], "C:/工程 含空格/子目录", "任务 \"A\"")
            data = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual("C:/omp/omp.exe", data["exe"])
        self.assertEqual(["C:/omp/omp.exe", prompt], data["argv"])
        self.assertEqual("C:/工程 含空格/子目录", data["cwd"])
        self.assertEqual('任务 "A"', data["task_name"])
        self.assertEqual(run_id + ".json", path.name)
        self.assertFalse((Path(tmp) / "omp-launch" / (run_id + ".json.tmp")).exists())

    def test_desktop_omp_executable_prefers_tern_managed_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            local = Path(tmp) / "AppData" / "Local"
            managed = local / "Tern" / "omp" / "bin" / "omp.exe"
            managed.parent.mkdir(parents=True)
            managed.write_bytes(b"MZ")
            legacy = local / "omp" / "omp.exe"
            legacy.parent.mkdir(parents=True)
            legacy.write_bytes(b"MZ")
            with mock.patch.dict(os.environ, {"LOCALAPPDATA": str(local)}), \
                    mock.patch.object(manager_server.shutil, "which", return_value=None):
                self.assertEqual(managed.resolve(), manager_server.desktop_omp_executable())
            managed.unlink()
            with mock.patch.dict(os.environ, {"LOCALAPPDATA": str(local)}), \
                    mock.patch.object(manager_server.shutil, "which", return_value=None):
                self.assertEqual(legacy.resolve(), manager_server.desktop_omp_executable())

    def test_tern_command_is_single_powershell_expression_with_literal_args(self):
        parts = [Path("C:/Program Files/Python/python.exe"), Path("D:/知识库/工具 目录/desktop_launch.py"),
                 Path("D:/知识库/工具 目录/data/omp-launch/0123456789abcdef0123456789abcdef.json")]
        command = manager_server.build_tern_command(parts)
        self.assertTrue(command.startswith("& '"))
        # 每个路径都以完整单引号 literal 出现（按 Windows 规范化后的字符串比较）。
        for part in parts:
            self.assertIn("'" + str(part) + "'", command)
        # 单个表达式：3 个 literal，共 6 个单引号，参数之间只有空格。
        self.assertEqual(6, command.count("'"))
        self.assertEqual("& " + " ".join("'" + str(part) + "'" for part in parts), command)

    def test_powershell_quote_doubles_inner_quotes_and_keeps_metacharacters(self):
        self.assertEqual("'a''b'", manager_server.powershell_quote("a'b"))
        for raw in ("含 空格", "$HOME", "& echo", "反\\斜杠", "多行\n第二行"):
            self.assertEqual("'" + raw + "'", manager_server.powershell_quote(raw))

    def test_tern_new_tab_passes_one_expression_after_double_dash(self):
        completed = mock.Mock(returncode=0, stdout=b'{"tab": 7, "block": 8}', stderr=b"")
        with tempfile.TemporaryDirectory() as tmp:
            payload = Path(tmp) / "omp-launch" / "0123456789abcdef0123456789abcdef.json"
            payload.parent.mkdir()
            payload.write_text("{}", encoding="utf-8")
            with mock.patch.object(manager_server.subprocess, "run", return_value=completed) as run:
                result = manager_server.run_tern_new_tab(
                    Path("C:/Tern/tern.com"), "", Path("D:/工程 目录"), payload)
        self.assertEqual({"status": "created", "tab_id": 7, "block_id": 8, "detail": ""}, result)
        argv = run.call_args[0][0]
        self.assertEqual("--", argv[-2])
        command = argv[-1]
        self.assertTrue(command.startswith("& '"))
        self.assertEqual(1, command.count("& "))

    def test_tern_new_tab_nonzero_exit_is_unknown_not_failure(self):
        completed = mock.Mock(returncode=1, stdout=b"", stderr=b"boom")
        with tempfile.TemporaryDirectory() as tmp:
            payload = Path(tmp) / "x.json"
            with mock.patch.object(manager_server.subprocess, "run", return_value=completed):
                result = manager_server.run_tern_new_tab(Path("C:/Tern/tern.com"), "", Path("D:/工程"), payload)
        self.assertEqual("unknown", result["status"])
        self.assertIn("非零退出码", result["detail"])

    def test_tern_new_tab_launch_oserror_is_not_submitted(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(manager_server.subprocess, "run", side_effect=OSError("no such file")):
                with self.assertRaises(manager_server.LaunchNotSubmitted):
                    manager_server.run_tern_new_tab(Path("C:/Tern/tern.com"), "", Path("D:/工程"),
                                                    Path(tmp) / "x.json")

    def test_launcher_payload_path_uses_module_owned_data_dir(self):
        import desktop_launch
        with tempfile.TemporaryDirectory() as tmp:
            launcher = Path(tmp) / "desktop_launch.py"
            launcher.write_text("# launcher\n", encoding="utf-8")
            good = Path(tmp) / "data" / "omp-launch" / "0123456789abcdef0123456789abcdef.json"
            good.parent.mkdir(parents=True)
            good.write_text("{}", encoding="utf-8")
            with mock.patch.object(desktop_launch, "__file__", str(launcher)):
                self.assertEqual(good.resolve(), desktop_launch.payload_path(str(good)))
                for bad in (
                    Path(tmp) / "data" / "omp-launch" / "run.json",
                    Path(tmp) / "data" / "omp-launch" / "sub" / "0123456789abcdef0123456789abcdef.json",
                    Path(tmp) / "other" / "omp-launch" / "0123456789abcdef0123456789abcdef.json",
                    Path(tmp) / "data" / "omp-launch" / "0123456789abcdef0123456789abcdef.txt",
                ):
                    bad.parent.mkdir(parents=True, exist_ok=True)
                    bad.write_text("{}", encoding="utf-8")
                    with self.assertRaises(SystemExit):
                        desktop_launch.payload_path(str(bad))

    def test_launcher_passes_complete_argv_once(self):
        import desktop_launch
        with tempfile.TemporaryDirectory() as tmp:
            launcher = Path(tmp) / "desktop_launch.py"
            launcher.write_text("# launcher\n", encoding="utf-8")
            payload = Path(tmp) / "data" / "omp-launch" / "0123456789abcdef0123456789abcdef.json"
            payload.parent.mkdir(parents=True)
            payload.write_text(json.dumps({
                "exe": "C:/omp/omp.exe",
                "argv": ["C:/omp/omp.exe", "--session-dir", "C:/会话 目录", "提示 '单引号' & $HOME"],
                "cwd": "C:/工程 目录",
                "task_name": "任务",
            }, ensure_ascii=False), encoding="utf-8")
            fake_process = mock.Mock()
            fake_process.wait.return_value = 0
            with mock.patch.object(desktop_launch, "__file__", str(launcher)), \
                    mock.patch.object(desktop_launch.subprocess, "Popen", return_value=fake_process) as popen:
                self.assertEqual(0, desktop_launch.main(["desktop_launch.py", str(payload)]))
        args = popen.call_args[0][0]
        # 完整 argv 原样传入：可执行文件恰好一次，提示词是单一末参。
        self.assertEqual(["C:/omp/omp.exe", "--session-dir", "C:/会话 目录", "提示 '单引号' & $HOME"], args)
        self.assertEqual(1, args.count("C:/omp/omp.exe"))
        self.assertEqual("提示 '单引号' & $HOME", args[-1])
        self.assertEqual("任务", popen.call_args[1]["env"]["OMP_TASK_NAME"])

    def test_launcher_rejects_argv_whose_first_item_is_not_exe(self):
        import desktop_launch
        with tempfile.TemporaryDirectory() as tmp:
            launcher = Path(tmp) / "desktop_launch.py"
            launcher.write_text("# launcher\n", encoding="utf-8")
            payload = Path(tmp) / "data" / "omp-launch" / "0123456789abcdef0123456789abcdef.json"
            payload.parent.mkdir(parents=True)
            payload.write_text(json.dumps({"exe": "C:/omp/omp.exe", "argv": ["C:/other/omp.exe", "提示"],
                                           "cwd": "C:/工程"}), encoding="utf-8")
            with mock.patch.object(desktop_launch, "__file__", str(launcher)):
                with self.assertRaises(SystemExit):
                    desktop_launch.load_payload(str(payload))

    def test_payload_path_is_run_id_and_rejects_non_uuid(self):
        run_id = "0123456789abcdef0123456789abcdef"
        with tempfile.TemporaryDirectory() as tmp:
            payload_dir = Path(tmp) / "omp-launch"
            with mock.patch.object(manager_server, "OMP_LAUNCH_PAYLOAD_DIR", payload_dir):
                path = manager_server.write_launch_payload(
                    run_id, "C:/omp/omp.exe", ["C:/omp/omp.exe", "提示"], "C:/工程", "任务")
                self.assertEqual(run_id + ".json", path.name)
                self.assertEqual(payload_dir.resolve(), path.parent.resolve())
                for bad in ("run-abc", "0123456789abcdef", "../escape", "A" * 32):
                    with self.assertRaises(ManagerError):
                        manager_server.write_launch_payload(
                            bad, "C:/omp/omp.exe", ["C:/omp/omp.exe", "提示"], "C:/工程", "任务")
            # 只有合法 run_id 的载荷落盘，非法 run_id 不产生任何文件。
            self.assertEqual([run_id + ".json"], [item.name for item in payload_dir.iterdir()])


class DesktopWindowTests(unittest.TestCase):
    """窗口探测与固定启动器：无 Tern/无窗口 503、多窗口 409、首窗空键保留。"""

    def test_single_window_keeps_empty_key_for_first_window(self):
        self.assertEqual("", manager_server.tern_window_key({"clients": [{"kind": "window", "window": ""}]}))

    def test_single_window_with_key_is_returned(self):
        self.assertEqual("window 2", manager_server.tern_window_key(
            {"clients": [{"kind": "window", "window": "window 2"}]}))

    def test_cli_clients_are_ignored(self):
        data = {"clients": [{"kind": "cli", "window": ""}, {"kind": "window", "window": ""}]}
        self.assertEqual("", manager_server.tern_window_key(data))

    def test_no_window_is_503(self):
        for data in ({}, {"clients": []}, {"clients": [{"kind": "cli", "window": ""}]}):
            with self.assertRaises(ManagerError) as caught:
                manager_server.tern_window_key(data)
            self.assertEqual(503, caught.exception.status)

    def test_multiple_windows_is_409(self):
        data = {"clients": [{"kind": "window", "window": ""}, {"kind": "window", "window": "window 2"}]}
        with self.assertRaises(ManagerError) as caught:
            manager_server.tern_window_key(data)
        self.assertEqual(409, caught.exception.status)
        self.assertIn("多个 Tern 窗口", str(caught.exception))

    def test_launcher_rejects_paths_outside_payload_dir(self):
        import desktop_launch
        for bad in ("C:/tmp/other/x.json", "C:/tmp/omp-launch/x.txt", "C:/tmp/omp-launch/sub/x.json"):
            with self.assertRaises(SystemExit):
                desktop_launch.payload_path(bad)

    def test_launcher_requires_complete_payload(self):
        import desktop_launch
        with tempfile.TemporaryDirectory() as tmp:
            payload_dir = Path(tmp) / "omp-launch"
            payload_dir.mkdir()
            path = payload_dir / "run.json"
            for payload in ({"exe": "x", "argv": "not-a-list", "cwd": "c"},
                            {"exe": "", "argv": [], "cwd": "c"},
                            {"exe": "x", "argv": [1], "cwd": "c"}):
                path.write_text(json.dumps(payload), encoding="utf-8")
                with self.assertRaises(SystemExit):
                    desktop_launch.load_payload(str(path))


class PromptContentTests(unittest.TestCase):
    def setUp(self):
        self.project = {"id": "project-1", "plan_url": "https://example.com/plan",
                        "plan_updated_at": "v3", "plan_checked_at": "", "plan_changed_items": 2}

    def test_default_and_explicit_false_skip_plan_without_address_or_requirement(self):
        for kwargs in ({}, {"view_plan": False}):
            prompt = manager_server.omp_prompt(
                "http://127.0.0.1:18766", self.project, item_id="item-1", **kwargs)
            self.assertNotIn("https://example.com/plan", prompt)
            self.assertNotIn("必须先打开并通读", prompt)
            self.assertNotIn("先向用户索取策划案地址", prompt)
            self.assertIn("本次未启用查看同步策划案", prompt)
            self.assertIn("不要主动查看或同步策划案", prompt)
            self.assertIn("不以策划案读取作为任务前置", prompt)
            self.assertIn("按条目内容推进", prompt)
            self.assertIn("条目 ID item-1", prompt)
            self.assertIn("项目 ID：project-1", prompt)
            self.assertIn("进度交接（强制，独立于策划案开关）", prompt)
            self.assertIn("不能只凭记忆或上次会话", prompt)

    def test_explicit_true_keeps_original_plan_reading_chain(self):
        prompt = manager_server.omp_prompt(
            "http://127.0.0.1:18766", self.project, item_id="item-1", view_plan=True)
        self.assertIn("https://example.com/plan", prompt)
        self.assertIn("必须先打开并通读", prompt)
        self.assertIn("尚未记录人工核对策划案的时间", prompt)
        self.assertNotIn("本次未启用查看同步策划案", prompt)

    def test_true_on_unregistered_project_still_asks_for_plan_address(self):
        project = dict(self.project, plan_url="")
        prompt = manager_server.omp_prompt(
            "http://127.0.0.1:18766", project, view_plan=True)
        self.assertIn("先向用户索取策划案地址", prompt)
        self.assertNotIn("本次未启用查看同步策划案", prompt)


class TrustConfigTests(unittest.TestCase):
    def test_load_omp_config_keeps_only_valid_absolute_existing_dirs(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            good = base / "good"
            good.mkdir()
            missing = base / "missing"
            config_path = base / "omp.json"
            config_path.write_text(json.dumps({
                "cwd": str(good), "session_dir": "relative/dir", "approval_mode": "bogus",
            }, ensure_ascii=False), encoding="utf-8")
            config, notes = manager_server.load_omp_config(config_path)
        self.assertEqual(str(good), config["cwd"])
        self.assertEqual("", config["session_dir"])
        self.assertEqual("", config["approval_mode"])
        self.assertTrue(any("session_dir" in note for note in notes))
        self.assertTrue(any("approval_mode" in note for note in notes))
        self.assertFalse(missing.exists())

    def test_load_omp_config_missing_file_falls_back_to_defaults(self):
        with tempfile.TemporaryDirectory() as tmp:
            config, notes = manager_server.load_omp_config(Path(tmp) / "absent.json")
        self.assertEqual({"approval_mode": "", "session_dir": "", "cwd": ""}, config)
        self.assertTrue(notes)

    def test_load_omp_config_rejects_non_object(self):
        with tempfile.TemporaryDirectory() as tmp:
            config_path = Path(tmp) / "omp.json"
            config_path.write_text("[]", encoding="utf-8")
            config, notes = manager_server.load_omp_config(config_path)
        self.assertEqual("", config["approval_mode"])
        self.assertTrue(notes)


class OmpRouteTests(unittest.TestCase):
    """两条 open-omp 路由的窄回归：fake runner，不启动真实 Tern 或 OMP。"""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        base = Path(self.temp.name)
        self.project_dir = base / "project"
        self.project_dir.mkdir()
        self.other_dir = base / "other"
        self.other_dir.mkdir()
        self.exe = base / "omp.exe"
        self.exe.write_bytes(b"MZ")
        self.handoff_extension = base / "omp_handoff.ts"
        self.handoff_extension.write_text("// manager handoff loader\n", encoding="utf-8")
        self.handoff_extension_patch = mock.patch.object(
            manager_server, "HANDOFF_EXTENSION_PATH", self.handoff_extension)
        self.handoff_extension_patch.start()
        self.addCleanup(self.handoff_extension_patch.stop)

        self.config_path = base / "omp.json"
        write_config(self.config_path)
        self.config_patch = mock.patch.object(manager_server, "OMP_CONFIG_PATH", self.config_path)
        self.config_patch.start()
        self.addCleanup(self.config_patch.stop)

        self.payload_dir = base / "omp-launch"
        self.payload_patch = mock.patch.object(manager_server, "OMP_LAUNCH_PAYLOAD_DIR", self.payload_dir)
        self.payload_patch.start()
        self.addCleanup(self.payload_patch.stop)
        self.launcher = base / "desktop_launch.py"
        self.launcher.write_text("# fixed launcher placeholder\n", encoding="utf-8")
        self.launcher_patch = mock.patch.object(manager_server, "DESKTOP_LAUNCH_SCRIPT", self.launcher)
        self.launcher_patch.start()
        self.addCleanup(self.launcher_patch.stop)
        self.tern = base / "tern.com"
        self.tern.write_bytes(b"")
        self.tern_patch = mock.patch.object(manager_server, "tern_executable", return_value=self.tern.resolve())
        self.tern_patch.start()
        self.addCleanup(self.tern_patch.stop)
        self.exe_patch = mock.patch.object(manager_server, "desktop_omp_executable", return_value=self.exe.resolve())
        self.exe_patch.start()
        self.addCleanup(self.exe_patch.stop)

        # fake Tern：inspect 返回单窗口；new tab 记录参数并返回 tab/block。
        self.inspect_result = {"clients": [{"kind": "window", "window": ""}]}
        self.inspect_patch = mock.patch.object(
            manager_server, "tern_inspect", side_effect=lambda _exe: self.inspect_result)
        self.inspect_patch.start()
        self.addCleanup(self.inspect_patch.stop)
        self.tab_calls = []
        self.tab_result = {"status": "created", "tab_id": 101, "block_id": 202, "detail": ""}
        self.tab_error = None

        def fake_new_tab(tern, window_key, cwd, payload_path):
            # 真实链路里启动器读到载荷后即删除；这里在调用时快照内容，便于断言。
            path = Path(payload_path)
            snapshot = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else None
            self.tab_calls.append({"tern": str(tern), "window": window_key, "cwd": str(cwd),
                                   "payload": path, "payload_data": snapshot})
            if self.tab_error is not None:
                raise self.tab_error
            return dict(self.tab_result)

        self.tab_patch = mock.patch.object(manager_server, "run_tern_new_tab", side_effect=fake_new_tab)
        self.tab_patch.start()
        self.addCleanup(self.tab_patch.stop)
        # 禁止任何真实进程启动：subprocess.run 只允许被上面的 fake 替换后调用。
        self.run_patch = mock.patch.object(manager_server.subprocess, "run",
                                           side_effect=AssertionError("测试中不得启动真实进程"))
        self.run_patch.start()
        self.addCleanup(self.run_patch.stop)
        self.popen_patch = mock.patch.object(manager_server.subprocess, "Popen",
                                             side_effect=AssertionError("测试中不得启动真实进程"))
        self.popen_patch.start()
        self.addCleanup(self.popen_patch.stop)

        self.store = Store(base / "manager.sqlite3")
        self.store.handoff_doc_root = base / "handoff-docs"
        self.handoff = manager_server.HandoffStore(
            self.store.database, doc_root=base / "handoff-docs", run_root=base / "runs")
        self.project = self.store.create_project({"name": "测试项目", "path": str(self.project_dir)})
        self.other_project = self.store.create_project({"name": "未登记项目", "path": str(self.other_dir)})
        self.feature = self.store.create_item({
            "project_id": self.project["id"], "kind": "feature", "title": "功能"})
        self.other_feature = self.store.create_item({
            "project_id": self.other_project["id"], "kind": "feature", "title": "未登记功能"})

        self.httpd = manager_server.Server(("127.0.0.1", 0), self.store, handoff=self.handoff)
        self.port = self.httpd.server_address[1]
        self.base_url = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self._stop_server)
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def _stop_server(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)

    def get(self, path):
        request = urllib.request.Request(self.base_url + path)
        with self.opener.open(request, timeout=10) as response:
            return response.status, json.loads(response.read().decode("utf-8"))

    def post(self, path, payload, headers=None):
        request = urllib.request.Request(
            self.base_url + path,
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            method="POST",
            headers={"Content-Type": "application/json", **(headers or {})},
        )
        try:
            with self.opener.open(request, timeout=10) as response:
                return response.status, json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read().decode("utf-8"))

    def test_both_routes_create_tern_tab_and_keep_prompt_and_task_name(self):
        status, data = self.post(f"/api/projects/{self.project['id']}/open-omp", {})
        self.assertEqual(200, status, data)
        self.assertEqual("tern-desktop", data["launch_target"])
        self.assertEqual({"target": "tern", "admin": False, "version": 1}, data["desktop"])
        self.assertEqual(101, data["tab_id"])
        self.assertEqual(202, data["block_id"])
        self.assertTrue(data["created"])
        self.assertTrue(data["submitted"])
        self.assertTrue(data["confirmed"])
        self.assertNotIn("started", data)
        self.assertEqual("", data["window_key"])
        self.assertIsNone(data["pid"])
        self.assertFalse(data["run_as_admin"])
        self.assertEqual("inherit", data["approval_mode"])

        status, data = self.post(
            f"/api/items/{self.feature['id']}/open-omp", {"run_as_admin": False, "task_name": "  命名  "})
        self.assertEqual(200, status, data)
        self.assertEqual("命名", data["task_name"])
        self.assertEqual(2, len(self.tab_calls))
        self.assertEqual("", self.tab_calls[1]["window"])
        payload = self.tab_calls[1]["payload_data"]
        self.assertEqual("命名", payload["task_name"])
        self.assertIn(self.feature["id"], payload["argv"][-1])
        # 载荷由启动器读到后删除（Tern 标签页异步启动，服务端不提前删）；run 目录保留启动状态供核对。
        self.assertTrue(self.tab_calls[1]["payload"].exists())
        status_file = Path(self.temp.name) / "runs" / data["run_id"] / "launch-status.json"
        self.assertEqual("created", json.loads(status_file.read_text(encoding="utf-8"))["status"])

    def test_health_declares_desktop_launch_capability(self):
        status, data = self.get("/api/health")
        self.assertEqual(200, status)
        self.assertEqual("tern-desktop", data["launch_target"])
        self.assertEqual({"target": "tern", "admin": False, "version": 1}, data["desktop"])
        self.assertNotIn("elevated_cwds", data)

    def test_view_plan_defaults_off_and_explicit_true_keeps_plan_prompt(self):
        plan_url = "https://example.com/plan"
        self.store.update_project(self.project["id"], {"plan_url": plan_url})

        def prompt_of(call):
            return call["payload_data"]["argv"][-1]

        status, data = self.post(f"/api/projects/{self.project['id']}/open-omp", {})
        self.assertEqual(200, status, data)
        self.assertFalse(data["view_plan"])
        prompt = prompt_of(self.tab_calls[-1])
        self.assertNotIn(plan_url, prompt)
        self.assertIn("本次未启用查看同步策划案", prompt)
        self.assertNotIn("必须先打开并通读", prompt)

        status, data = self.post(f"/api/projects/{self.project['id']}/open-omp", {"view_plan": False})
        self.assertEqual(200, status, data)
        self.assertFalse(data["view_plan"])
        self.assertNotIn(plan_url, prompt_of(self.tab_calls[-1]))
        self.assertIn("本次未启用查看同步策划案", prompt_of(self.tab_calls[-1]))

        status, data = self.post(f"/api/projects/{self.project['id']}/open-omp", {"view_plan": True})
        self.assertEqual(200, status, data)
        self.assertTrue(data["view_plan"])
        prompt = prompt_of(self.tab_calls[-1])
        self.assertIn(plan_url, prompt)
        self.assertIn("必须先打开并通读", prompt)
        self.assertNotIn("本次未启用查看同步策划案", prompt)

        status, data = self.post(f"/api/items/{self.feature['id']}/open-omp", {})
        self.assertEqual(200, status, data)
        self.assertFalse(data["view_plan"])
        prompt = prompt_of(self.tab_calls[-1])
        self.assertIn("条目 ID " + self.feature["id"], prompt)
        self.assertNotIn(plan_url, prompt)
        self.assertIn("本次未启用查看同步策划案", prompt)

    def test_invalid_fields_and_types_are_rejected_before_launch(self):
        path = f"/api/projects/{self.project['id']}/open-omp"
        for payload in (
            {"run_as_admin": "true"},
            {"run_as_admin": 1},
            {"run_as_admin": None},
            {"view_plan": "true"},
            {"view_plan": 1},
            {"view_plan": None},
            {"elevated": True},
            {"task_name": 123},
            {"task_name": "a\nb"},
            {"task_name": "x" * 81},
        ):
            status, data = self.post(path, payload)
            self.assertEqual(400, status, payload)
            self.assertIn("error", data)
        self.assertFalse(self.tab_calls)

    def test_run_as_admin_is_rejected_on_both_routes_without_creating_run(self):
        for path in (f"/api/projects/{self.project['id']}/open-omp",
                     f"/api/items/{self.feature['id']}/open-omp"):
            status, data = self.post(path, {"run_as_admin": True}, {"Origin": self.base_url})
            self.assertEqual(409, status, data)
            self.assertIn("管理员", data["error"])
            self.assertIn("不会回退", data["error"])
        self.assertFalse(self.tab_calls)
        runs = Path(self.temp.name) / "runs"
        self.assertFalse(runs.exists() and any(runs.iterdir()))

    def test_no_tern_desktop_is_503_and_creates_no_run(self):
        self.inspect_result = None
        status, data = self.post(f"/api/projects/{self.project['id']}/open-omp", {})
        self.assertEqual(503, status, data)
        self.assertIn("Tern", data["error"])
        self.assertFalse(self.tab_calls)
        runs = Path(self.temp.name) / "runs"
        self.assertFalse(runs.exists() and any(runs.iterdir()))

    def test_no_real_window_is_503(self):
        self.inspect_result = {"clients": [{"kind": "cli", "window": ""}]}
        status, data = self.post(f"/api/projects/{self.project['id']}/open-omp", {})
        self.assertEqual(503, status, data)
        self.assertFalse(self.tab_calls)

    def test_multiple_windows_is_409_and_does_not_guess(self):
        self.inspect_result = {"clients": [{"kind": "window", "window": ""},
                                          {"kind": "window", "window": "window 2"}]}
        status, data = self.post(f"/api/projects/{self.project['id']}/open-omp", {})
        self.assertEqual(409, status, data)
        self.assertIn("多个 Tern 窗口", data["error"])
        self.assertFalse(self.tab_calls)
        runs = Path(self.temp.name) / "runs"
        self.assertFalse(runs.exists() and any(runs.iterdir()))

    def test_missing_omp_executable_is_checked_before_run_registration(self):
        with mock.patch.object(manager_server, "desktop_omp_executable",
                               side_effect=ManagerError("找不到 OMP 可执行文件", 503)):
            status, data = self.post(f"/api/projects/{self.project['id']}/open-omp", {})
        self.assertEqual(503, status, data)
        self.assertFalse(self.tab_calls)
        runs = Path(self.temp.name) / "runs"
        self.assertFalse(runs.exists() and any(runs.iterdir()))
        self.assertFalse(self.payload_dir.exists() and any(self.payload_dir.iterdir()))

    def test_missing_tern_cli_is_checked_before_run_registration(self):
        with mock.patch.object(manager_server, "tern_executable",
                               side_effect=ManagerError("找不到 Tern 桌面端可执行文件", 503)):
            status, data = self.post(f"/api/projects/{self.project['id']}/open-omp", {})
        self.assertEqual(503, status, data)
        self.assertFalse(self.tab_calls)
        runs = Path(self.temp.name) / "runs"
        self.assertFalse(runs.exists() and any(runs.iterdir()))

    def test_desktop_launch_rejects_reentrant_request_with_409(self):
        self.httpd.desktop_launch_lock.acquire()
        self.addCleanup(self.httpd.desktop_launch_lock.release)
        status, data = self.post(f"/api/projects/{self.project['id']}/open-omp", {})
        self.assertEqual(409, status, data)
        self.assertIn("正在创建", data["error"])
        self.assertFalse(self.tab_calls)
        runs = Path(self.temp.name) / "runs"
        self.assertFalse(runs.exists() and any(runs.iterdir()))

    def test_tern_cli_not_started_keeps_failed_audit_and_removes_payload(self):
        self.tab_error = manager_server.LaunchNotSubmitted("调用 Tern 新建标签页失败：no such file", 503)
        status, data = self.post(f"/api/projects/{self.project['id']}/open-omp", {})
        self.assertEqual(503, status, data)
        self.assertIn("Tern", data["error"])
        # 确定未提交：保留 run 与 failed 审计（不删审计），删除未被消费的载荷。
        runs = [path for path in (Path(self.temp.name) / "runs").iterdir() if path.is_dir()]
        self.assertEqual(1, len(runs))
        status_file = runs[0] / "launch-status.json"
        self.assertEqual("failed", json.loads(status_file.read_text(encoding="utf-8"))["status"])
        self.assertFalse(self.payload_dir.exists() and any(self.payload_dir.iterdir()))

    def test_submit_error_after_handoff_is_unknown_and_keeps_run_and_payload(self):
        # 非 LaunchNotSubmitted 的异常不能当“未创建”：保留 run 与载荷，标记 unknown，禁止重放。
        self.tab_error = ManagerError("Tern 调用结果不确定", 502)
        status, data = self.post(f"/api/projects/{self.project['id']}/open-omp", {})
        self.assertEqual(502, status, data)
        self.assertIn("未知", data["error"])
        runs = [path for path in (Path(self.temp.name) / "runs").iterdir() if path.is_dir()]
        self.assertEqual(1, len(runs))
        self.assertEqual("unknown", json.loads((runs[0] / "launch-status.json").read_text(encoding="utf-8"))["status"])
        self.assertEqual(1, len(list(self.payload_dir.glob("*.json"))))

    def test_unknown_launch_result_returns_run_id_and_keeps_payload(self):
        self.tab_result = {"status": "unknown", "tab_id": None, "block_id": None,
                           "detail": "Tern 新建标签页超时，可能已创建对话"}
        status, data = self.post(f"/api/projects/{self.project['id']}/open-omp", {})
        self.assertEqual(200, status, data)
        self.assertFalse(data["confirmed"])
        self.assertEqual("unknown", data["launch_status"])
        self.assertIsNone(data["tab_id"])
        self.assertTrue(data["run_id"])
        self.assertEqual(1, len(self.tab_calls))
        # 未知状态保留载荷与 run，交给用户确认；不重放、不另启。
        self.assertEqual(1, len(list(self.payload_dir.glob("*.json"))))
        status_file = Path(self.temp.name) / "runs" / data["run_id"] / "launch-status.json"
        self.assertEqual("unknown", json.loads(status_file.read_text(encoding="utf-8"))["status"])

    def test_handoff_identity_is_fixed_extension_and_opaque_run(self):
        status, data = self.post(f"/api/projects/{self.project['id']}/open-omp", {})
        self.assertEqual(200, status, data)
        run_id = data["run_id"]
        self.assertTrue(run_id)
        self.assertEqual(str(self.handoff_extension), data["handoff_extension"])
        argv = self.tab_calls[-1]["payload_data"]["argv"]
        extension_index = argv.index("--extension")
        self.assertEqual(str(self.handoff_extension), argv[extension_index + 1])
        self.assertIn("--manager-run=" + run_id, argv)
        binding = json.loads((Path(self.temp.name) / "runs" / run_id / "binding.json").read_text(encoding="utf-8"))
        self.assertEqual("project", binding["scope"])
        self.assertIsNone(binding["active_item_id"])
        self.assertEqual(self.project["id"], binding["project_id"])
        self.assertIn(self.feature["id"], binding["item_ids"])
        self.assertNotIn("path", binding)

        status, data = self.post(f"/api/items/{self.feature['id']}/open-omp", {})
        self.assertEqual(200, status, data)
        item_binding = json.loads(
            (Path(self.temp.name) / "runs" / data["run_id"] / "binding.json").read_text(encoding="utf-8"))
        self.assertEqual("item", item_binding["scope"])
        self.assertEqual([self.feature["id"]], item_binding["item_ids"])
        self.assertEqual(self.feature["id"], item_binding["active_item_id"])
        item_argv = self.tab_calls[-1]["payload_data"]["argv"]
        self.assertIn("--manager-run=" + data["run_id"], item_argv)

    def test_missing_handoff_extension_blocks_launch_without_run_leftover(self):
        missing = Path(self.temp.name) / "missing-handoff.ts"
        with mock.patch.object(manager_server, "HANDOFF_EXTENSION_PATH", missing):
            status, data = self.post(f"/api/items/{self.feature['id']}/open-omp", {})
        self.assertEqual(503, status, data)
        self.assertIn("交接扩展", data["error"])
        self.assertFalse(self.tab_calls)
        runs = Path(self.temp.name) / "runs"
        self.assertFalse(runs.exists() and any(runs.iterdir()))

    def test_new_launch_replays_pending_final_before_reading(self):
        old_run = self.handoff.register_run(
            base_url=self.base_url, database=self.store.database, project_id=self.project["id"],
            scope="item", item_ids=[self.feature["id"]], active_item_id=self.feature["id"])
        body = {
            "event_id": "old-final-1",
            "observed_at": "2026-12-04T15:00:00+08:00",
            "session_id": "session-old",
            "agent_id": "Main",
            "parent_agent_id": None,
            "base_seq": 0,
            "event_kind": "final",
            "confirmation_level": "model_confirmed",
            "done": "旧窗口完成",
            "changes": "无",
            "evidence": "无",
            "unverified": "未知",
            "unfinished": "无",
            "blocked": "无",
            "observation": "未知（最后观测 2026-12-04T15:00:00+08:00）",
            "next_steps": "继续",
        }
        self.handoff.enqueue(old_run["run_id"], self.feature["id"], body)
        self.assertEqual(0, self.handoff.latest(self.feature)["seq"])
        status, data = self.post(f"/api/items/{self.feature['id']}/open-omp", {})
        self.assertEqual(200, status, data)
        self.assertEqual(1, data["handoff_recovery"]["appended"])
        self.assertEqual(1, len(self.tab_calls))
        status, latest = self.get(f"/api/items/{self.feature['id']}/handoff")
        self.assertEqual(200, status)
        self.assertEqual(1, latest["seq"])
        self.assertEqual("旧窗口完成", latest["latest"]["sections"]["done"])
        status, data = self.post(f"/api/items/{self.feature['id']}/open-omp", {})
        self.assertEqual(200, status, data)
        self.assertEqual(0, data["handoff_recovery"]["appended"])
        self.assertEqual(0, data["handoff_recovery"]["duplicates"])
        self.assertEqual(1, self.handoff.latest(self.feature)["seq"])

    def test_launch_blocks_when_outbox_recovery_unavailable(self):
        with mock.patch.object(self.handoff, "recover_outboxes", side_effect=OSError("disk unavailable")):
            status, data = self.post(f"/api/items/{self.feature['id']}/open-omp", {})
        self.assertEqual(503, status, data)
        self.assertIn("恢复失败", data["error"])
        self.assertFalse(self.tab_calls)
        runs = Path(self.temp.name) / "runs"
        self.assertFalse(runs.exists() and any(runs.iterdir()))


if __name__ == "__main__":
    unittest.main(verbosity=2)
