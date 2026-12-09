"""Loopback-only HTTP API and bundled static UI. Python standard library only."""
from __future__ import annotations

import argparse
import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import json
import mimetypes
import os
from pathlib import Path
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import threading
import urllib.error
import urllib.request
from urllib.parse import parse_qs, quote, unquote, urlsplit
import webbrowser

from store import ATTACHMENT_PURPOSES, CATEGORIES, DEFAULT_DATABASE, ManagerError, ROOT, STATUSES, Store
from handoff import DEFAULT_DOC_ROOT as HANDOFF_DOC_ROOT, HandoffStore, now_iso

VERSION = "1.9.1"
DEFAULT_PORT = 18766
MAX_BODY = 256 * 1024 * 1024

# 局域网/Tailscale 只读访问：配置文件缺失即关闭；只接受真实网卡上的私有 IPv4 或 Tailscale CGNAT。
LAN_CONFIG_PATH = ROOT / "data" / "lan.json"
PRIVATE_V4_NETWORKS = tuple(ipaddress.ip_network(cidr) for cidr in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))
# Tailscale 地址来自 RFC6598 100.64.0.0/10（CGNAT），不属于 RFC1918，单独列出以免误判为公网。
TAILSCALE_V4_NETWORKS = (ipaddress.ip_network("100.64.0.0/10"),)
LAN_ADDRESS_NETWORKS = PRIVATE_V4_NETWORKS + TAILSCALE_V4_NETWORKS
LAN_STATIC_PATHS = frozenset({"/", "/index.html", "/app.js", "/styles.css"})

# OMP 启动配置：文件缺失或字段非法都回退默认（沿用 omp 全局审批配置、不额外指定会话目录），不阻断启动。
OMP_CONFIG_PATH = ROOT / "data" / "omp.json"
OMP_APPROVAL_MODES = ("always-ask", "always-ask-cached", "write", "yolo")
# 管理器专用交接扩展：只经 --extension 显式加载，不放进用户级自动发现目录。
HANDOFF_EXTENSION_PATH = ROOT / "omp_handoff.ts"
HANDOFF_HEADER_RUN = "X-Handoff-Run"
HANDOFF_HEADER_CAPABILITY = "X-Handoff-Capability"

# 桌面端启动：只向用户正在运行的唯一 Tern 窗口新建标签页，不再另开独立控制台。
LAUNCH_TARGET = "tern-desktop"
DESKTOP_CAPABILITY = {"target": "tern", "admin": False, "version": 1}
# 固定启动器把载荷当数据读入后以 Windows argv 直接启动 OMP，动态文本不经过登录 shell。
DESKTOP_LAUNCH_SCRIPT = ROOT / "desktop_launch.py"
OMP_LAUNCH_PAYLOAD_DIR = ROOT / "data" / "omp-launch"
# 载荷文件名只认管理器生成的 uuid4().hex，与 desktop_launch.py 的校验保持一致。
RUN_ID_PATTERN = re.compile(r"^[0-9a-f]{32}$")
TERN_PROBE_TIMEOUT = 20
TERN_NEW_TAB_TIMEOUT = 90


def local_ipv4_available(address):
    """绑定端口 0 验证 IPv4 是否真实挂在本机网卡；不发起网络流量。"""
    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        probe.bind((address, 0))
        return True
    except OSError:
        return False
    finally:
        probe.close()


LAN_ADDRESS_HINT = "必须是本机网卡上的私有 IPv4 或 Tailscale 100.64.0.0/10 地址"


def lan_address_list(raw, filename):
    """合并 addresses（新写法）与 address（旧写法），去重且保持顺序；返回 (列表, 错误)。"""
    values = raw.get("addresses")
    legacy = raw.get("address")
    if values is None and legacy is None:
        return None, f"{filename} 的 addresses 或 address 缺失"
    items = []
    if values is not None:
        if not isinstance(values, list) or not values:
            return None, f"{filename} 的 addresses 必须是非空数组"
        for item in values:
            if not isinstance(item, str) or not item.strip():
                return None, f"{filename} 的 addresses 含非法条目：{item!r}"
            items.append(item.strip())
    if legacy is not None:
        if not isinstance(legacy, str) or not legacy.strip():
            return None, f"{filename} 的 address 必须是字符串"
        items.append(legacy.strip())
    addresses = []
    for item in items:
        if item not in addresses:
            addresses.append(item)
    return addresses, ""


def lan_address_error(address):
    """逐项校验单个只读监听地址；通过返回空字符串，否则返回具体原因。"""
    try:
        ip = ipaddress.ip_address(address)
    except ValueError:
        return f"不是合法 IP：{address}"
    if ip.version != 4:
        return f"必须是 IPv4，拒绝 {address}"
    if not any(ip in network for network in LAN_ADDRESS_NETWORKS):
        return f"{LAN_ADDRESS_HINT}，拒绝 {address}"
    if not local_ipv4_available(address):
        return f"不是本机当前网卡地址：{address}"
    return ""


def load_lan_config(path=None):
    """读取 data/lan.json，返回 (配置, 关闭原因)。任何校验失败都不抛出。"""
    path = Path(path) if path is not None else LAN_CONFIG_PATH
    if not path.is_file():
        return None, f"未找到 {path.name}，局域网访问关闭"
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return None, f"{path.name} 读取失败：{exc}"
    if not isinstance(raw, dict):
        return None, f"{path.name} 必须是 JSON 对象"
    if raw.get("enabled") is not True:
        return None, f"{path.name} 未设置 enabled=true"
    addresses, problem = lan_address_list(raw, path.name)
    if problem:
        return None, problem
    for address in addresses:
        problem = lan_address_error(address)
        if problem:
            return None, f"addresses 中的 {address}：{problem}"
    raw_cidrs = raw.get("allow_cidrs")
    if not isinstance(raw_cidrs, list) or not raw_cidrs:
        return None, f"{path.name} 的 allow_cidrs 必须是非空数组"
    networks = []
    for item in raw_cidrs:
        if not isinstance(item, str) or not item.strip():
            return None, "allow_cidrs 含非法条目"
        try:
            networks.append(ipaddress.ip_network(item.strip(), strict=False))
        except ValueError:
            return None, f"allow_cidrs 含非法网段：{item}"
    # address 保留首个地址，兼容只读取单地址的既有调用方；新调用方用 addresses。
    return {"addresses": addresses, "address": addresses[0],
            "networks": tuple(networks), "allow_cidrs": [str(n) for n in networks]}, ""


def load_omp_config(path=None):
    """读取 data/omp.json，返回 (配置, 回退原因)。文件缺失、JSON 非法或字段非法都不抛出，回退默认。"""
    path = Path(path) if path is not None else OMP_CONFIG_PATH
    config = {"approval_mode": "", "session_dir": "", "cwd": ""}
    notes = []
    if not path.is_file():
        return config, [f"未找到 {path.name}，按默认启动"]
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return config, [f"{path.name} 读取失败：{exc}，按默认启动"]
    if not isinstance(raw, dict):
        return config, [f"{path.name} 必须是 JSON 对象，按默认启动"]
    for key in ("approval_mode", "session_dir", "cwd"):
        value = raw.get(key)
        if value is None:
            continue
        if not isinstance(value, str):
            notes.append(f"{path.name} 的 {key} 必须是字符串，已忽略")
            continue
        value = value.strip()
        if not value:
            continue
        if key == "approval_mode":
            if value not in OMP_APPROVAL_MODES:
                notes.append(f"{path.name} 的 approval_mode 非法：{value}，改为沿用 omp 全局配置")
                continue
            config[key] = value
            continue
        candidate = Path(value)
        if not candidate.is_absolute():
            notes.append(f"{path.name} 的 {key} 必须是绝对路径，已忽略：{value}")
            continue
        if not candidate.is_dir():
            notes.append(f"{path.name} 的 {key} 目录不存在，已忽略：{value}")
            continue
        config[key] = str(candidate)
    return config, notes


def omp_shared_session_dir():
    """用户日常 omp 的会话桶：%LOCALAPPDATA%\\omp 相对用户主目录编码成 -AppData-Local-omp；目录不存在返回 None。"""
    local_appdata = os.environ.get("LOCALAPPDATA")
    if not local_appdata:
        return None
    try:
        relative = (Path(local_appdata) / "omp").resolve().relative_to(Path.home().resolve())
    except (OSError, ValueError):
        return None
    if not relative.parts:
        return None
    bucket = Path.home() / ".omp" / "agent" / "sessions" / ("-" + "-".join(relative.parts))
    return str(bucket) if bucket.is_dir() else None


def lan_path_allowed(path):
    """局域网只读实例的路径白名单；其余路径（集成、导出、OMP、采集、反馈、策划案核对、写入）一律拒绝。"""
    if path in LAN_STATIC_PATHS:
        return True
    if not path.startswith("/api/"):
        return False
    segments = path.strip("/").split("/")[1:]
    if any(not segment for segment in segments):
        return False
    if segments == ["health"]:
        return True
    if len(segments) == 1 and segments[0] in ("projects", "items"):
        return True
    if len(segments) == 2 and segments[0] in ("projects", "items", "records", "attachments"):
        return True
    if len(segments) == 3 and segments[0] == "items" and segments[2] in ("records", "attachments"):
        return True
    if len(segments) == 3 and segments[0] == "attachments" and segments[2] == "content":
        return True
    return False


LAN_HIDDEN_PATH = "（内网只读已隐藏）"


def lan_project_row(row):
    """局域网只读视图：项目 path 只保留末级目录名，其余字段原样；不写回数据库。"""
    if not isinstance(row, dict):
        return row
    raw = row.get("path")
    name = Path(raw.strip()).name if isinstance(raw, str) else ""
    return row | {"path": name or LAN_HIDDEN_PATH}


def integration(base_url, database=DEFAULT_DATABASE):
    script = ROOT / "mcp_server.py"
    command = str(Path(sys.executable).resolve())
    args = ["-u", str(script), "--database", str(database)]
    config = {"mcpServers": {"oasis_feature_bug_manager": {"command": command, "args": args,
               "env": {"PYTHONIOENCODING": "utf-8", "PYTHONUNBUFFERED": "1"}}}}
    return {"base_url": base_url, "mcp_command": command, "mcp_args": args, "mcp_config": config,
            "skill_path": str(ROOT / "skills/oasis-feature-bug-manager/SKILL.md"),
            "log_skill_path": str(ROOT / "skills/pie-log-reader/SKILL.md"),
            "database_path": str(database), "export_url": base_url + "/api/export", "version": VERSION}


def desktop_omp_executable():
    """桌面端启动使用的 OMP：优先 Tern 托管的 OMP（%LOCALAPPDATA%\\Tern\\omp\\bin\\omp.exe），
    其次 PATH 上的 omp.exe，最后回退用户日常安装的 %LOCALAPPDATA%\\omp\\omp.exe。

    路径只由本机文件系统决定，不由 HTTP 客户端控制；优先托管版本是为了让 Tern 内新对话
    与 Tern 自身安装/更新的 OMP 保持一致。
    """
    local_appdata = os.environ.get("LOCALAPPDATA")
    candidates = []
    if local_appdata:
        candidates.append(Path(local_appdata) / "Tern" / "omp" / "bin" / "omp.exe")
    found = shutil.which("omp.exe")
    if found:
        candidates.append(Path(found))
    if local_appdata:
        candidates.append(Path(local_appdata) / "omp" / "omp.exe")
    for candidate in candidates:
        if candidate.is_file():
            return candidate.resolve()
    raise ManagerError(
        "找不到 OMP 可执行文件：请确认 Tern 已安装托管 OMP（默认 %LOCALAPPDATA%\\Tern\\omp\\bin\\omp.exe）"
        "或已安装 omp（默认 %LOCALAPPDATA%\\omp\\omp.exe）", 503)


def tern_executable():
    """定位桌面端 Tern 的 CLI 入口；找不到时明确报错，不回退终端或旧控制台。"""
    candidates = []
    local_appdata = os.environ.get("LOCALAPPDATA")
    if local_appdata:
        candidates.append(Path(local_appdata) / "Programs" / "Tern" / "tern.com")
        candidates.append(Path(local_appdata) / "Programs" / "Tern" / "tern.exe")
    for candidate in candidates:
        if candidate.is_file():
            return candidate.resolve()
    found = shutil.which("tern.com") or shutil.which("tern.exe")
    if found and Path(found).is_file():
        return Path(found).resolve()
    raise ManagerError(
        "找不到 Tern 桌面端可执行文件：请确认 Tern 已安装（默认 %LOCALAPPDATA%\\Programs\\Tern\\tern.com）", 503)


def tern_inspect(executable):
    """只读检查 Tern 守护进程与窗口；返回 inspect 的 JSON 对象，无守护进程时返回 None。"""
    try:
        completed = subprocess.run(
            [str(executable), "inspect", "--json"],
            capture_output=True, timeout=TERN_PROBE_TIMEOUT, check=False)
    except (OSError, subprocess.SubprocessError) as exc:
        raise ManagerError("无法调用 Tern 检查桌面窗口：" + str(exc), 503) from exc
    stdout = completed.stdout.decode("utf-8", "replace").strip()
    if completed.returncode != 0:
        if "no Tern is running" in stdout or "no Tern is running" in completed.stderr.decode("utf-8", "replace"):
            return None
        raise ManagerError("Tern 检查窗口失败：" + (stdout or completed.stderr.decode("utf-8", "replace").strip()), 503)
    if not stdout:
        return None
    try:
        data = json.loads(stdout)
    except ValueError as exc:
        raise ManagerError("Tern 返回的窗口信息不是有效 JSON：" + stdout[:200], 503) from exc
    if not isinstance(data, dict):
        raise ManagerError("Tern 返回的窗口信息格式不符", 503)
    return data


def tern_window_key(inspect_data):
    """从 inspect 结果取唯一真实窗口的键：无窗口 503，多窗口 409（不猜用户目标）。

    Tern 的窗口键来自 clients 中 kind=window 的条目；第一个窗口的键是空字符串，必须原样保留。
    """
    clients = inspect_data.get("clients") if isinstance(inspect_data, dict) else None
    keys = []
    for client in clients or []:
        if not isinstance(client, dict) or client.get("kind") != "window":
            continue
        key = client.get("window")
        if isinstance(key, str) and key not in keys:
            keys.append(key)
    if not keys:
        raise ManagerError("没有找到正在显示的 Tern 窗口：请先打开 Tern 桌面端再启动 OMP", 503)
    if len(keys) > 1:
        raise ManagerError(
            "检测到多个 Tern 窗口，无法确定在哪个窗口新建对话；请只保留一个 Tern 窗口后重试", 409)
    return keys[0]


def write_launch_payload(run_id, executable, argv, cwd, task_name):
    """把动态启动数据写成 JSON 载荷；文件名只含管理器生成的 run_id，动态文本不进入任何命令行。

    argv 是完整 argv（首项为 executable）；固定启动器按原样传给 Popen，不再重复拼接可执行文件。
    """
    run_text = str(run_id)
    if not RUN_ID_PATTERN.match(run_text):
        raise ManagerError("启动载荷的 run_id 非法：" + run_text, 500)
    OMP_LAUNCH_PAYLOAD_DIR.mkdir(parents=True, exist_ok=True)
    path = OMP_LAUNCH_PAYLOAD_DIR / (run_text + ".json")
    payload = {"exe": str(executable), "argv": [str(item) for item in argv],
               "cwd": str(cwd), "task_name": task_name or ""}
    temporary = path.with_suffix(".json.tmp")
    temporary.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    os.replace(temporary, path)
    return path


def log_launch_failure(run_id, reason):
    """启动失败写一行服务日志；run 绑定是否保留由调用方按是否已提交决定。"""
    sys.stderr.write("OMP 桌面启动失败 run=" + str(run_id) + "：" + str(reason) + "\n")


def record_launch_status(handoff, run_id, status, **fields):
    """把本次启动的生命周期状态写进 run 目录：created/unknown/failed，便于事后核对，不改交接语义。"""
    try:
        directory = handoff.run_dir(run_id)
        directory.mkdir(parents=True, exist_ok=True)
        payload = {"run_id": run_id, "status": status, "observed_at": now_iso(), **fields}
        path = directory / "launch-status.json"
        temporary = path.with_suffix(".json.tmp")
        temporary.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(temporary, path)
    except OSError:
        # 状态记录失败不影响主流程：启动结果仍以接口回包为准。
        pass


class LaunchNotSubmitted(ManagerError):
    """明确的本地未提交失败：Tern CLI 进程未能启动，确定没有创建对话。"""


def powershell_quote(value):
    """把一个路径/参数变成 PowerShell 单引号 literal：内部单引号写成两个单引号。"""
    return "'" + str(value).replace("'", "''") + "'"


def build_tern_command(parts):
    """构造 PowerShell 调用表达式：`& 'a' 'b'`，每个参数是完整单引号 literal。

    Tern 的 `new tab -- COMMAND...` 会把命令交给登录 shell（PowerShell）拼成一条命令行，
    因此这里只生成一个表达式字符串；调用方把它作为 `--` 后的单个参数传入，表达式内部
    的引号、`$`、`&`、空格、中文与反斜杠都只作为 literal 内容，不会被 shell 重新解析。
    """
    return "& " + " ".join(powershell_quote(part) for part in parts)


def run_tern_new_tab(tern, window_key, cwd, payload_path):
    """向唯一 Tern 窗口新建一个标签页运行固定启动器。

    返回 {"status": "created"|"unknown", "tab_id", "block_id", "detail"}：
    - created：Tern 明确返回了 tab/block 标识；
    - unknown：超时、CLI 非零退出或回包不是可解析的 tab/block，可能已经创建对话，
      调用方不得重放或另启；
    - 只有 Tern CLI 进程本身无法启动（确定没有提交）才抛 LaunchNotSubmitted。
    调用方已保证同一桌面端上的写入串行；这里只发一次请求。
    """
    command = build_tern_command([Path(sys.executable).resolve(), DESKTOP_LAUNCH_SCRIPT, payload_path])
    argv = [str(tern), "new", "tab", "--window", window_key, "--json", "--keep-open",
            "--cwd", str(cwd), "--", command]
    try:
        completed = subprocess.run(argv, capture_output=True, timeout=TERN_NEW_TAB_TIMEOUT, check=False)
    except subprocess.TimeoutExpired:
        return {"status": "unknown", "tab_id": None, "block_id": None,
                "detail": "Tern 新建标签页超时，可能已创建对话；不要重复点击，先检查 Tern 窗口"}
    except (OSError, subprocess.SubprocessError) as exc:
        raise LaunchNotSubmitted("调用 Tern 新建标签页失败：" + str(exc), 503) from exc
    stdout = completed.stdout.decode("utf-8", "replace").strip()
    if completed.returncode != 0:
        detail = stdout or completed.stderr.decode("utf-8", "replace").strip()
        return {"status": "unknown", "tab_id": None, "block_id": None,
                "detail": "Tern 新建标签页返回非零退出码，可能已创建对话：" + (detail or "未知错误")}
    try:
        data = json.loads(stdout)
    except ValueError:
        return {"status": "unknown", "tab_id": None, "block_id": None,
                "detail": "Tern 返回不是有效 JSON，可能已创建对话：" + stdout[:200]}
    tab_id = data.get("tab") if isinstance(data, dict) else None
    block_id = data.get("block") if isinstance(data, dict) else None
    if not isinstance(tab_id, int) or not isinstance(block_id, int):
        return {"status": "unknown", "tab_id": None, "block_id": None,
                "detail": "Tern 返回缺少 tab/block 标识，可能已创建对话：" + stdout[:200]}
    return {"status": "created", "tab_id": tab_id, "block_id": block_id, "detail": ""}


def plan_prompt_lines(project, view_plan=True):
    """策划案段落：开启时有登记地址必须先读、未登记必须索取；关闭时明确跳过，不保留地址与读取要求。"""
    if not view_plan:
        return [
            "本次未启用查看同步策划案：不要主动查看或同步策划案，不以策划案读取作为任务前置；按条目内容推进。",
            "如用户在本次会话中另行明确要求查看策划案，以用户的新指令为准。",
        ]
    url = (project.get("plan_url") or "").strip()
    if not url:
        return ["该项目未登记策划案在线文档地址：先向用户索取策划案地址并阅读，再开始实现；不得凭空实现。"]
    updated = (project.get("plan_updated_at") or "").strip()
    changed = int(project.get("plan_changed_items") or 0)
    lines = [
        f"项目策划案在线文档：{url}（用户已登记；管理器只存地址、不抓取正文，需要你自行打开阅读）。",
        "实现前必须先打开并通读该策划案，再开始改代码；完成后在管理器记录中写明本次实现与策划案一致，或写明差异点与原因。",
        f"策划案更新标记：{updated or '（用户未填写）'}。",
    ]
    if project.get("plan_checked_at"):
        lines.append(f"自上次人工核对（{project['plan_checked_at']}）后有 {changed} 条条目被实现或改动，策划案可能已漂移；先复核策划案再动手。")
    else:
        lines.append(f"该项目尚未记录人工核对策划案的时间，当前 {changed} 条条目都算实现后未核对；动手前先对照策划案复核现有实现。")
    return lines


def record_priority_lines():
    """固定记录优先级规则：任何启动范围都必须先分清最新反馈与历史方案，避免重复无效做法。"""
    return [
        "记录优先级（必须遵守）：",
        "1. 开始前通读该条目的全部记录，逐条区分 kind=solution 与 kind=feedback；不要只看最新一条就动手。",
        "2. 有二次反馈时，本次中心问题是最新一条 feedback（按 created_at 最新）描述的现象与复现步骤；更早的 feedback 与历史 solution 只作背景，不回头重做已解决或已验收的历史问题。",
        "3. 逐条阅读历史 solution 的 plan / result / verification，列出已尝试但失败、无效或被否决的做法及原因；新方案必须避开这些已知坑，不得重复提交同一方案。",
        "4. 动手修改前先用一条回复复述：最新反馈问题要点、历史方案清单与不可重复的做法、本次准备怎么做。",
        "5. 上述“只有验证后才追加记录”只约束 kind=solution 记录，不约束进度交接：进行中、被中断、没有验证结论时也必须留下进度交接。",
    ]


def handoff_prompt_lines(item_id=None):
    """交接要求独立于 view_plan：每次新请求实际读取最新，停止时按真实状态强制交接。"""
    scope = f"条目 ID {item_id}" if item_id else "项目内授权条目"
    return [
        "进度交接（强制，独立于策划案开关）：",
        f"本次会话由管理器启动并绑定了运行身份与授权范围（{scope}）。每次新请求开始时，管理器交接扩展会实际读取该条目的最新进度交接并注入上下文；你必须先阅读这段最新交接，历史用 manager_handoff 工具按需分页读取，不能只凭记忆或上次会话。",
        "项目级入口初始没有 active 条目：先用 manager_handoff 选择授权条目并读取最新交接，读到之前不得执行业务写、命令执行或派生业务任务。",
        "每次停止（无论任务完成度、玩家/PIE 状态如何）都必须有结构化进度交接：已做、改动、验证证据、未验证、未完成、阻塞、玩家/PIE/进程/资源当前观察（未观察写未知＋时间）、下一步。交接扩展会自动持久化；不要用“已停止”空壳代替，也不要编造验证成功。",
        "进度交接不是 solution 记录：它不改变条目状态、反馈计数或 updated_at，不能替代真实验证结论。",
    ]


def collect_descendant_items(store, project_id, parent_item_id):
    """按层级广度优先收集指定父条目下的全部子孙条目，防止环状引用。"""
    if not store or not project_id or not parent_item_id:
        return []
    all_items = store.items(project_id=project_id)
    by_parent = {}
    for row in all_items:
        pid = row.get("parent_id")
        if pid:
            by_parent.setdefault(pid, []).append(row)
    descendants = []
    seen = {parent_item_id}
    queue = list(by_parent.get(parent_item_id, []))
    while queue:
        cur = queue.pop(0)
        cid = cur.get("id")
        if not cid or cid in seen:
            continue
        seen.add(cid)
        descendants.append(cur)
        for nxt in by_parent.get(cid, []):
            if nxt.get("id") not in seen:
                queue.append(nxt)
    return descendants


def child_items_prompt_lines(base_url, parent_item_id, child_items, *, include_handoff=True):
    """为包含子条目的父条目生成附加范围与回写要求文本。"""
    if not child_items:
        return []
    lines = [
        f"父子联动范围（强制）：当前条目 ID {parent_item_id} 为父条目，底下共有 {len(child_items)} 个子条目。"
        "选择父条目启动解决时，必须连同其下全部子条目一并检查、实现缺口并同步更新状态：",
    ]
    for c in child_items:
        cid = c.get("id")
        ctitle = str(c.get("title") or "").replace("\r", " ").replace("\n", " ").strip()
        cstatus = c.get("status") or "todo"
        lines.append(
            f"  - 子条目 ID {cid}（当前状态：{cstatus}，标题：{ctitle}）｜详情：GET {base_url}/api/items/{cid}"
        )
    if include_handoff:
        lines.append(
            "子条目回写（强制）：父条目与上述每个子条目均已纳入本次授权范围；结束前除父条目外，"
            f"必须为每个子条目分别调用 POST {base_url}/api/items/<子条目id>/records 与 "
            f"POST {base_url}/api/items/<子条目id>/handoff（使用同一组 X-Handoff-Run / X-Handoff-Capability）并 GET 回读确认。"
        )
    else:
        lines.append(
            "子条目回写（强制）：上述每个子条目均已纳入本次授权范围；结束前必须同步为每个子条目追加验证记录并更新状态。"
        )
    return lines


def omp_prompt(base_url, project, item_id=None, pending=None, feedback_count=0, view_plan=False,
               child_items=None):
    """生成首条中文消息。只含服务自身地址、可信 ID、可信整数与已校验的策划案地址，不拼入数据库标题、正文。

    view_plan=False 时不带策划案地址与“先读策划案”要求，并明确要求本次跳过查看/同步。
    """
    project_id = project["id"]
    lines = [
        "你是由「绿洲功能与 Bug 管理器」启动的 OMP 交互会话。用户已在管理器页面点击按钮，授权你处理下面指定范围内的未完成问题。",
        f"管理器地址：{base_url}（本机固定地址，可用 GET /api/health 核对服务身份）。",
        f"项目 ID：{project_id}",
    ]
    if item_id:
        scope_text = (
            f"处理范围：处理父条目 ID {item_id} 及其下全部子条目。"
            if child_items else
            f"处理范围：只处理条目 ID {item_id}。"
        )
        lines.extend([
            f"{scope_text}先读取 GET {base_url}/api/items/{item_id}，再读取它的历史记录 GET {base_url}/api/items/{item_id}/records 和附件。",
            "该条目即使已经是已完成状态也可以复核；不要擅自回退状态，也不要处理授权范围外的其他条目或其他项目。",
            "状态语义：pending_verification（待验证）表示代码/资产已改但尚未完成 PIE 或实机验收，计入未完成，禁止当作已完成；只有真实执行并验证通过后才能标 done；未改完、失败或阻塞不得标为 pending_verification，应保持 todo/in_progress/blocked。",
            "PIE/实机运行态测试默认由用户自行执行；未获得用户明确 PIE 测试授权时，只做静态与逻辑检查，状态保持 pending_verification，并交付测试前置、进入路径、操作步骤、预期结果与失败反馈字段。",
        ])
        lines.extend(child_items_prompt_lines(base_url, item_id, child_items, include_handoff=False))
        if feedback_count > 0:
            lines.append(
                f"该条目已累计 {feedback_count} 条二次反馈；records 接口按 created_at 升序返回，最后一条 kind=feedback 即最新反馈，"
                "本次以它作为处理重心，不要把更早的问题当成待解决项。"
            )
    else:
        count = "" if pending is None else f"，当前共 {pending} 条"
        lines.extend([
            f"处理范围：该项目全部未完成条目{count}。先调用 GET {base_url}/api/items?project_id={project_id} 获取全量条目，只处理 status 不是 done 的条目（todo / in_progress / blocked / pending_verification）；不要处理已完成条目。",
            "不要依赖网页当前的筛选、折叠或截断列表，以上述接口返回为准。",
            "项目内每个条目都按同一记录优先级处理。",
        ])
    lines.extend(record_priority_lines())
    lines.extend(handoff_prompt_lines(item_id))
    lines.extend(plan_prompt_lines(project, view_plan=view_plan))
    lines.extend([
        "开始前读取条目描述、历史记录与附件，并查看工程内现有规则和相关代码。",
        "只有真正执行并验证通过后，才通过管理器 HTTP API 追加带验证结论的记录并更新状态；没有实际验证不得标记为已完成。游戏修改完成但尚未做 PIE/实机验收时，状态记为 pending_verification（待验证），不能说 done。",
        "PIE/实机运行态测试默认由用户自行执行；只有用户明确授权由 OMP 进行 PIE 测试时才启动，未授权时交付静态检查结果与可复现手工测试步骤。",
        "不要删除条目或其他项目数据，不要越到其他项目或其他条目。开始处理前先向用户复述本次范围。",
    ])
    return "\n".join(lines)


def build_omp_launch(executable, prompt, *, approval_mode, session_dir, cwd, task_name,
                     extension_path=None, run_id=None):
    """纯函数：算出 OMP 的 (argv, env, cwd)，不启动进程、不读写文件，便于无副作用测试。

    prompt 作为单个参数追加在最后，不经 shell；task_name 只进环境变量 OMP_TASK_NAME，
    留空时显式清除，避免继承管理器进程里的旧任务名。
    交接身份只走固定的 --extension 绝对路径与不透明 --manager-run=<run_id>，不依赖环境变量。
    """
    argv = [str(executable)]
    if approval_mode:
        argv.append("--approval-mode=" + approval_mode)
    if session_dir:
        argv.extend(["--session-dir", session_dir])
    if extension_path:
        argv.extend(["--extension", str(extension_path)])
    if run_id:
        argv.append("--manager-run=" + str(run_id))
    argv.append(prompt)
    name = (task_name or "").strip()
    env = dict(os.environ)
    if name:
        env["OMP_TASK_NAME"] = name
    else:
        # 留空必须回到 omp 自身默认命名，不能继承管理器进程里的旧任务名。
        env.pop("OMP_TASK_NAME", None)
    return argv, env, str(cwd)


def fallback_task_name(title):
    """条目级启动未显式提供 task_name 时，用条目标题作为默认任务名；清洗为单行并限长 80。"""
    name = "".join(" " if character in "\r\n\t" else character for character in (title or ""))
    return " ".join(name.split())[:80].strip()


def desktop_admin_unavailable():
    """管理员启动在 Tern 桌面端不可用：Tern 以普通用户运行，无法在既有窗口内提权。"""
    return ManagerError(
        "当前桌面端不能以管理员权限新建 OMP 对话：Tern 窗口由普通用户运行，管理器无法在其内提权。"
        "请取消管理员身份启动，用普通权限在 Tern 新对话中处理；不会回退为旧独立控制台。", 409)


def launch_omp(base_url, project, store, item=None, pending=None, task_name=None, run_as_admin=False,
               view_plan=False, handoff=None, extension_path=None):
    """在用户唯一的 Tern 桌面窗口中新建对话并启动托管 OMP；不再另开独立控制台。

    view_plan 缺省 False：提示词明确跳过查看/同步策划案；只有显式 True 才拼入原有策划案要求。
    交接：先注册不透明 run 与授权范围，启动器同样传固定扩展绝对路径与 --manager-run。
    动态提示词/路径/任务名只写入 JSON 载荷，由固定启动器以 Windows argv 直接启动 OMP，不经 shell。
    """
    if os.name != "nt":
        raise ManagerError("仅支持在 Windows 本机启动 OMP 交互会话", 501)
    raw = (project.get("path") or "").strip()
    if not raw or not os.path.isabs(raw):
        raise ManagerError("项目工程目录不是本机绝对路径：" + (raw or "（空）"), 400)
    project_dir = Path(raw)
    if not project_dir.is_dir():
        raise ManagerError("项目工程目录不存在：" + raw, 400)
    extension = Path(extension_path) if extension_path is not None else HANDOFF_EXTENSION_PATH
    if not extension.is_file():
        raise ManagerError("管理器专用交接扩展缺失：" + str(extension) + "；请先恢复该扩展再启动 OMP。", 503)
    handoff = handoff or HandoffStore(store.database)
    # 新会话启动前先重放已注册运行的待提交队列：旧窗口的 final 只在 outbox 里时，
    # 新窗口第一次读取就必须能看到它；重放按 (run,session,event) 幂等，重复启动不重复追加。
    try:
        recovery = handoff.recover_outboxes(store)
    except ManagerError:
        raise
    except OSError as exc:
        raise ManagerError(
            "交接待提交队列恢复失败，已阻止启动以免新会话在旧上下文上继续：" + str(exc), 503) from exc
    pending_recovery = int(recovery.get("failed") or 0)
    item_id = item["id"] if item else None
    child_items = collect_descendant_items(store, project["id"], item_id) if item else []
    authorized = (
        [item_id] + [c["id"] for c in child_items]
        if item else
        [row["id"] for row in store.items(project_id=project["id"])]
    )
    if run_as_admin:
        # 路由已提前拒绝；这里保留同一条防线，避免内部调用绕过。
        raise desktop_admin_unavailable()
    config, notes = load_omp_config()
    feedback_count = 0
    if item:
        feedback_count = sum(1 for row in store.records(item["id"]) if row.get("kind") == "feedback")
    prompt = omp_prompt(
        base_url, project, item_id, pending, feedback_count,
        view_plan=view_plan, child_items=child_items,
    )
    # 未显式配置 session_dir 时共享用户日常 omp 的会话桶，让 /resume 能直接看到管理器启动的会话。
    session_dir = config["session_dir"] or omp_shared_session_dir()
    name = (task_name or "").strip()
    cwd = Path(config["cwd"] or project_dir)
    approval_mode = config["approval_mode"]
    # 以下都是无副作用检查：必须在注册 run 之前完成，失败时不能留下空的运行绑定。
    executable = desktop_omp_executable()
    tern = tern_executable()
    inspect_data = tern_inspect(tern)
    if inspect_data is None:
        raise ManagerError("没有正在运行的 Tern 桌面端：请先打开 Tern 再启动 OMP（不会回退为旧独立控制台）", 503)
    window_key = tern_window_key(inspect_data)
    if item:
        handoff.init_item(item)
        for c in child_items:
            handoff.init_item(c)
    binding = handoff.register_run(base_url=base_url, database=store.database, project_id=project["id"],
                                   scope="item" if item else "project", item_ids=authorized,
                                   active_item_id=item_id)
    run_id = binding["run_id"]
    # 复用既有 build_omp_launch 处理 prompt/cwd/approval/session-dir/--extension/--manager-run；
    # 环境变量与 argv 都不直接用于 shell，任务名由固定启动器在拉起子进程时写入。
    argv, env, cwd = build_omp_launch(
        executable, prompt, approval_mode=approval_mode, session_dir=session_dir, cwd=cwd,
        task_name=name, extension_path=extension, run_id=run_id)
    launch_task_name = (env.get("OMP_TASK_NAME") or "").strip()
    # 载荷写入是本地动作，写不成时确定没有提交给 Tern，可以按 failed 收尾并清理 run。
    try:
        payload_path = write_launch_payload(run_id, executable, argv, cwd, launch_task_name)
    except (OSError, ManagerError) as exc:
        # 本地写载荷失败：确定没有提交给 Tern，记 failed 审计并保留 run 目录，不伪造成功回包。
        log_launch_failure(run_id, "写入启动载荷失败：" + str(exc))
        record_launch_status(handoff, run_id, "failed", stage="payload",
                             detail="写入启动载荷失败，未提交给 Tern")
        raise ManagerError("写入 OMP 启动载荷失败：" + str(exc), 500) from exc
    try:
        launch = run_tern_new_tab(tern, window_key, cwd, payload_path)
    except LaunchNotSubmitted as exc:
        # 只有 Tern CLI 进程本身无法启动才是“确定未提交”：记 failed 审计并保留 run，删除未消费载荷。
        log_launch_failure(run_id, str(exc))
        record_launch_status(handoff, run_id, "failed", stage="submit", window_key=window_key,
                             detail="Tern CLI 未能启动，未提交对话创建请求")
        with contextlib.suppress(OSError):
            payload_path.unlink()
        raise
    except ManagerError as exc:
        # 其它异常不再假设“未创建”：可能已提交，保留 run 与载荷，记 unknown 并禁止重放。
        log_launch_failure(run_id, str(exc))
        record_launch_status(handoff, run_id, "unknown", stage="submit", window_key=window_key,
                             detail="Tern 调用结果不确定：" + str(exc))
        raise ManagerError(str(exc) + "；对话是否已创建未知，请先检查 Tern 窗口，不要重复点击", exc.status) from exc
    # 载荷由启动器读到后自行删除：Tern 的标签页是异步启动的，这里提前删会让启动器读不到。
    # created/unknown 都保留 run 与载荷（unknown 交给用户确认，不重放、不另启）。
    record_launch_status(handoff, run_id, launch["status"], window_key=window_key,
                         tab_id=launch["tab_id"], block_id=launch["block_id"],
                         detail=launch["detail"] or None)
    return {"submitted": True, "created": launch["status"] == "created",
            "launch_target": LAUNCH_TARGET, "desktop": DESKTOP_CAPABILITY,
            "tab_id": launch["tab_id"], "block_id": launch["block_id"], "window_key": window_key,
            "confirmed": launch["status"] == "created", "launch_status": launch["status"],
            "launch_detail": launch["detail"] or None,
            "pid": None, "cwd": str(cwd), "executable": str(executable),
            "scope": "item" if item else "project", "pending": pending,
            "approval_mode": approval_mode or "inherit", "session_dir": session_dir or None,
            "task_name": name or None, "run_as_admin": False, "elevated": False,
            "view_plan": bool(view_plan), "run_id": run_id,
            "handoff_extension": str(extension),
            "handoff_recovery": recovery,
            "config_notes": notes,
            "message": "已提交在现有 Tern 窗口新建对话的请求（普通权限，审批沿用 omp 全局配置）；"
                       "CLI 回包只确认标签页与块已创建，OMP 是否就绪以 Tern 内实际画面为准，"
                       "管理器不保证问题已被修复。"
                       + (f"交接待提交队列仍有 {pending_recovery} 条未恢复，已保留等待下次重试。" if pending_recovery else "")}


ANTIGRAVITY_MODELS = ("", "flash", "flash_lite", "pro")


def antigravity_daemon_dir():
    """Antigravity 2.0 Language Server daemon 状态文件目录。"""
    return Path.home() / ".gemini" / "antigravity" / "daemon"


def antigravity_projects_dir():
    """Antigravity 2.0 项目注册目录。"""
    return Path.home() / ".gemini" / "config" / "projects"


def _normalize_local_path(value):
    """将 file:// URI 或 Windows 本地路径规范化为可比对的小写路径字符串。"""
    raw = str(value or "").strip()
    if not raw:
        return ""
    if raw.lower().startswith("file://"):
        parsed = urlsplit(raw)
        path_text = unquote(parsed.path or "")
        # file:///d:/... 在 Windows 上会多出前导 '/'
        if len(path_text) >= 3 and path_text[0] == "/" and path_text[2] == ":":
            path_text = path_text[1:]
        raw = path_text
    try:
        resolved = str(Path(raw).resolve())
    except OSError:
        resolved = raw
    return os.path.normcase(os.path.normpath(resolved)).rstrip("\\/")


def find_antigravity_project_id(project_path, projects_dir=None):
    """按工程本地路径匹配 Antigravity 2.0 的 projectId；未命中返回 None。"""
    target = _normalize_local_path(project_path)
    if not target:
        return None
    root = Path(projects_dir) if projects_dir is not None else antigravity_projects_dir()
    if not root.is_dir():
        return None
    for path in sorted(root.glob("*.json")):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict) or not data.get("id"):
            continue
        resources = ((data.get("projectResources") or {}).get("resources")) or []
        if not isinstance(resources, list):
            continue
        for res in resources:
            if not isinstance(res, dict):
                continue
            git_folder = res.get("gitFolder") or {}
            uri = git_folder.get("folderUri") or ""
            if uri and _normalize_local_path(uri) == target:
                return str(data["id"])
    return None


def discover_antigravity_daemons(daemon_dir=None):
    """读取 Antigravity 2.0 daemon 描述文件，按修改时间倒序返回。"""
    root = Path(daemon_dir) if daemon_dir is not None else antigravity_daemon_dir()
    if not root.is_dir():
        return []
    candidates = []
    for path in sorted(root.glob("hub_*.json"), key=lambda p: p.stat().st_mtime, reverse=True):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        port = data.get("httpPort")
        token = data.get("csrfToken")
        if isinstance(port, int) and port > 0 and isinstance(token, str) and token:
            candidates.append({
                "httpPort": port,
                "csrfToken": token,
                "pid": data.get("pid"),
                "lsVersion": data.get("lsVersion") or "",
            })
    return candidates


def call_antigravity_service(http_port, csrf_token, method, payload, timeout=5):
    """调用本机 Antigravity 2.0 ConversationService Connect HTTP+JSON 接口。"""
    url = f"http://127.0.0.1:{int(http_port)}/product.v1.ConversationService/{method}"
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": csrf_token,
        },
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8")
    return json.loads(raw) if raw else {}


def antigravity_prompt(base_url, project, item, feedback_count=0, view_plan=False,
                       handoff_run=None, handoff_seq=0, child_items=None):
    """生成发给 Antigravity 2.0 的中文首条任务提示词。"""
    project_id = project["id"]
    item_id = item["id"]
    project_dir = (project.get("path") or "").strip()
    scope_prefix = (
        f"处理范围：处理父条目 ID {item_id} 及其下全部 {len(child_items)} 个子条目。"
        if child_items else
        f"处理范围：只处理条目 ID {item_id}。"
    )
    lines = [
        "你是由「绿洲功能与 Bug 管理器」启动的 Antigravity 2.0 会话。用户已在管理器页面点击按钮，授权你解决下面指定条目。",
        f"管理器地址：{base_url}（本机固定地址，可用 GET /api/health 核对服务身份）。",
        f"项目 ID：{project_id}",
        f"工程目录：{project_dir}",
        f"{scope_prefix}先读取 GET {base_url}/api/items/{item_id}，再读取它的历史记录 GET {base_url}/api/items/{item_id}/records、最新交接 GET {base_url}/api/items/{item_id}/handoff 和附件。",
        "该条目即使已经是已完成状态也可以复核；不要擅自回退状态，也不要处理授权范围外的其他条目或其他项目。",
        "状态语义：pending_verification（待验证）表示代码/资产已改但尚未完成 PIE 或实机验收，计入未完成，禁止当作已完成；只有真实执行并验证通过后才能标 done；未改完、失败或阻塞不得标为 pending_verification，应保持 todo/in_progress/blocked。",
        "PIE/实机运行态测试默认由用户自行执行；未获得用户明确 PIE 测试授权时，只做静态与逻辑检查，状态保持 pending_verification，并交付测试前置、进入路径、操作步骤、预期结果与失败反馈字段。",
    ]
    lines.extend(child_items_prompt_lines(base_url, item_id, child_items, include_handoff=True))
    if feedback_count > 0:
        lines.append(
            f"该条目已累计 {feedback_count} 条二次反馈；records 接口按 created_at 升序返回，最后一条 kind=feedback 即最新反馈，"
            "本次以它作为处理重心，不要把更早的问题当成待解决项。"
        )
    lines.extend(record_priority_lines()[:5])
    lines.extend(plan_prompt_lines(project, view_plan=view_plan))
    lines.extend([
        "开始前读取条目描述、历史记录、最新交接与附件，并查看工程内现有规则和相关代码。",
        "结束前必须完成管理器双回写（缺一不可，且回写后需 GET 回读确认）：",
        f"1. 反馈方案回写（records）：调用 POST {base_url}/api/items/{item_id}/records，提交 JSON 字段 kind=\"solution\"、title、plan、result、verification、status（pending_verification / done / blocked；未完成 PIE/实机验收时只能写 pending_verification，不得标 done）。",
        f"2. 交接文档回写（handoff）：调用 POST {base_url}/api/items/{item_id}/handoff 追加结构化交接记录，禁止直接手改交接 .md 文件。提交 JSON 字段：event_id、observed_at（ISO 时间戳）、session_id、agent_id、base_seq（当前最新 seq={handoff_seq}，以实际 GET /handoff 返回为准）、event_kind（final / checkpoint / interrupted / error）、confirmation_level=\"model_confirmed\"，以及 8 个必填字符串小节：done、changes、evidence、unverified、unfinished、blocked、observation、next_steps（未观察到的运行态事实写“未知＋最后观测时间”）。",
    ])
    if handoff_run:
        lines.append(
            f"本次交接接口请求头凭据：X-Handoff-Run: {handoff_run['run_id']} ；X-Handoff-Capability: {handoff_run['capability']}"
        )
    lines.extend([
        "只有真正执行并验证通过后，才可将状态标记为 done；游戏修改完成但尚未做 PIE/实机验收时，状态记为 pending_verification（待验证），不能说 done。",
        "不要删除条目或其他项目数据，不要越到其他项目或其他条目。",
    ])
    return "\n".join(lines)


def launch_antigravity_item(base_url, project, store, item, task_name=None, view_plan=False,
                            model=None, daemon_dir=None, projects_dir=None, caller=None,
                            handoff=None):
    """通过 Antigravity 2.0 ConversationService 创建新对话并立即提交条目解决任务。"""
    raw_path = (project.get("path") or "").strip()
    if not raw_path or not os.path.isabs(raw_path):
        raise ManagerError("项目工程目录不是本机绝对路径：" + (raw_path or "（空）"), 400)
    if not Path(raw_path).is_dir():
        raise ManagerError("项目工程目录不存在：" + raw_path, 400)

    call = caller or call_antigravity_service
    daemons = discover_antigravity_daemons(daemon_dir=daemon_dir)
    if not daemons:
        raise ManagerError("未检测到 Antigravity 2.0 daemon 状态文件，请先启动 Antigravity 2.0", 503)

    active = None
    last_error = ""
    for candidate in daemons:
        try:
            call(candidate["httpPort"], candidate["csrfToken"], "ListConversations", {"pageSize": 1}, timeout=2)
            active = candidate
            break
        except (OSError, urllib.error.URLError, ValueError) as exc:
            last_error = str(exc)
            continue
    if active is None:
        raise ManagerError(
            "未检测到正在运行的 Antigravity 2.0 服务，请先打开 Antigravity 2.0"
            + (f"（最近探活失败：{last_error}）" if last_error else ""),
            503,
        )

    handoff = handoff or HandoffStore(store.database)
    child_items = collect_descendant_items(store, project["id"], item["id"])
    handoff.init_item(item)
    for c in child_items:
        handoff.init_item(c)
    latest_handoff = handoff.latest(item)
    handoff_seq = int(latest_handoff.get("seq") or 0)
    authorized_ids = [item["id"]] + [c["id"] for c in child_items]
    binding = handoff.register_run(
        base_url=base_url,
        database=store.database,
        project_id=project["id"],
        scope="item",
        item_ids=authorized_ids,
        active_item_id=item["id"],
    )

    feedback_count = sum(1 for row in store.records(item["id"]) if row.get("kind") == "feedback")
    prompt = antigravity_prompt(
        base_url,
        project,
        item,
        feedback_count=feedback_count,
        view_plan=view_plan,
        handoff_run=binding,
        handoff_seq=handoff_seq,
        child_items=child_items,
    )
    title = (task_name or "").strip()
    agy_project_id = find_antigravity_project_id(raw_path, projects_dir=projects_dir)

    payload = {
        "tags": ["oasis-manager"],
        "prompt": [{"text": prompt}],
    }
    if title:
        payload["title"] = title
    if agy_project_id:
        payload["projectId"] = agy_project_id
    if model:
        payload["model"] = model

    try:
        resp = call(active["httpPort"], active["csrfToken"], "CreateConversation", payload, timeout=10)
    except (OSError, urllib.error.URLError, ValueError) as exc:
        handoff.drop_run(binding["run_id"])
        raise ManagerError("调用 Antigravity 2.0 CreateConversation 失败：" + str(exc), 502) from exc

    conv = resp.get("conversation") if isinstance(resp, dict) else None
    conv_id = str((conv or {}).get("id") or "").strip()
    if not conv_id:
        handoff.drop_run(binding["run_id"])
        raise ManagerError("Antigravity 2.0 返回缺少 conversation.id", 502)

    return {
        "created": True,
        "conversation_id": conv_id,
        "title": title,
        "project_id": agy_project_id or "",
        "view_plan": bool(view_plan),
        "model": model or "",
        "ls_port": active["httpPort"],
        "run_id": binding["run_id"],
    }


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address, store, read_only=False, allow_networks=(), lan_address=None, handoff=None):
        super().__init__(address, Handler)
        self.store = store
        self.read_only = read_only
        self.lan_address = lan_address
        self.allow_networks = tuple(allow_networks)
        self.handoff = handoff or HandoffStore(store.database)
        # 相邻桌面创建请求必须串行：Tern 不接受并发 new tab，且 run/载荷顺序会被打乱。
        # 只锁这一条链路，不锁整个服务器，读接口与其它写接口照常并发。
        self.desktop_launch_lock = threading.Lock()
        self.antigravity_launch_lock = threading.Lock()
        # 只读实例的 base_url 仍固定指向 loopback：OMP 提示与集成信息不得使用内网地址
        self.base_url = (f"http://127.0.0.1:{self.server_address[1]}" if read_only
                         else f"http://{address[0]}:{self.server_address[1]}")


class Handler(BaseHTTPRequestHandler):
    server_version = "OasisManager/" + VERSION

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (self.log_date_time_string(), fmt % args))

    def respond(self, status, data, content_type="application/json; charset=utf-8", extra=None):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8") if not isinstance(data, bytes) else data
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Security-Policy", "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def read_body(self):
        if self.headers.get("Transfer-Encoding"):
            raise ManagerError("不支持分块请求，请提供 Content-Length", 411)
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError as exc:
            raise ManagerError("无效的 Content-Length") from exc
        if length < 0:
            raise ManagerError("无效的 Content-Length")
        if length > MAX_BODY:
            raise ManagerError("单次上传不得超过256 MiB，未截断或保存部分内容", 413)
        body = self.rfile.read(length)
        if len(body) != length:
            raise ManagerError("请求内容不完整")
        return body

    def read_json(self):
        if self.headers.get_content_type() != "application/json":
            raise ManagerError("JSON 接口需要 Content-Type: application/json", 415)
        try:
            result = json.loads(self.read_body().decode("utf-8"))
        except (ValueError, UnicodeError) as exc:
            raise ManagerError("请求不是有效的 UTF-8 JSON") from exc
        if not isinstance(result, dict):
            raise ManagerError("请求必须是 JSON 对象")
        return result

    def launch_desktop(self, action):
        """把相邻的桌面创建请求串行化：只锁 open-omp 链路，不锁整个服务器。

        Tern 不接受并发 new tab，且 run/载荷顺序会被打乱；这里用非阻塞方式直接拒绝重入，
        让并发点击得到一个明确 409，而不是排队后重复创建对话。
        """
        lock = self.server.desktop_launch_lock
        if not lock.acquire(blocking=False):
            raise ManagerError("已有 OMP 对话正在创建，请等待该请求返回后再试；不要重复点击", 409)
        try:
            return action()
        finally:
            lock.release()

    def launch_antigravity_locked(self, action):
        """串行化 Antigravity 2.0 对话创建，避免双击重复建会话。"""
        lock = self.server.antigravity_launch_lock
        if not lock.acquire(blocking=False):
            raise ManagerError("已有 Antigravity 2.0 对话正在创建，请等待返回后再试；不要重复点击", 409)
        try:
            return action()
        finally:
            lock.release()

    def read_open_antigravity_body(self):
        """启动 Antigravity 2.0 请求体：task_name、view_plan、model。"""
        body = self.read_json()
        unknown = sorted(set(body) - {"task_name", "view_plan", "model"})
        if unknown:
            raise ManagerError("启动 Antigravity 2.0 接口不接受字段：" + "、".join(unknown))
        if "task_name" not in body:
            name = None
        else:
            name = body["task_name"]
            if name is None:
                name = ""
            elif not isinstance(name, str):
                raise ManagerError("task_name 必须是字符串")
            name = name.strip()
            if "\r" in name or "\n" in name:
                raise ManagerError("task_name 不得包含换行")
            if len(name) > 80:
                raise ManagerError("task_name 不得超过 80 个字符")
        view_plan = body.get("view_plan", False)
        if not isinstance(view_plan, bool):
            raise ManagerError("view_plan 必须是布尔值")
        model = body.get("model", "")
        if model is None:
            model = ""
        elif not isinstance(model, str):
            raise ManagerError("model 必须是字符串")
        model = model.strip()
        if model not in ANTIGRAVITY_MODELS:
            raise ManagerError("不支持的 Antigravity 模型档位：" + model)
        return name, view_plan, model

    def read_open_omp_body(self):
        """启动 OMP 请求体：可选字符串 task_name、可选布尔 run_as_admin 与 view_plan，其它字段一律拒绝。

        task_name 字段缺省返回 None（由调用方决定是否回填条目标题）；显式空串/null 返回 ""，
        表示用户明确要求不传任务名，不能被后端回填覆盖。
        view_plan 缺省 False：不注入策划案地址与读取要求；只有显式 true 才保留原查看/同步链路。
        """
        body = self.read_json()
        unknown = sorted(set(body) - {"task_name", "run_as_admin", "view_plan"})
        if unknown:
            raise ManagerError("启动 OMP 接口不接受字段：" + "、".join(unknown))
        if "task_name" not in body:
            name = None
        else:
            name = body["task_name"]
            if name is None:
                name = ""
            elif not isinstance(name, str):
                raise ManagerError("task_name 必须是字符串")
            name = name.strip()
            if "\r" in name or "\n" in name:
                raise ManagerError("task_name 不得包含换行")
            if len(name) > 80:
                raise ManagerError("task_name 不得超过 80 个字符")
        run_as_admin = body.get("run_as_admin", False)
        if not isinstance(run_as_admin, bool):
            raise ManagerError("run_as_admin 必须是布尔值")
        view_plan = body.get("view_plan", False)
        if not isinstance(view_plan, bool):
            raise ManagerError("view_plan 必须是布尔值")
        return name, run_as_admin, view_plan

    def check_request(self):
        if self.server.read_only:
            return self.check_lan_request()
        expected_port = self.server.server_address[1]
        host = self.headers.get("Host", "")
        parsed = urlsplit("http://" + host)
        try:
            valid = parsed.hostname in ("127.0.0.1", "localhost") and parsed.port == expected_port and not parsed.username and not parsed.password
        except ValueError:
            valid = False
        if not valid or parsed.path or parsed.query or parsed.fragment:
            raise ManagerError("Host 不属于此本地服务", 403)
        if self.command not in ("GET", "HEAD"):
            origin = self.headers.get("Origin")
            if origin and origin != "http://" + host:
                raise ManagerError("拒绝跨源写入：请从管理器自身页面操作", 403)
            if self.headers.get("Sec-Fetch-Site") == "cross-site":
                raise ManagerError("拒绝跨站写入", 403)

    def check_lan_request(self):
        """局域网只读实例：真实对端、精确 Host、只读方法、同源 Origin，全部失败关闭。"""
        peer = self.client_address[0]
        try:
            peer_ip = ipaddress.ip_address(peer)
        except ValueError as exc:
            raise ManagerError("来源地址无效", 403) from exc
        if not any(peer_ip.version == network.version and peer_ip in network
                   for network in self.server.allow_networks):
            raise ManagerError("来源地址不在 allow_cidrs 允许范围", 403)
        expected_host = f"{self.server.lan_address}:{self.server.server_address[1]}"
        if self.headers.get("Host", "") != expected_host:
            raise ManagerError("Host 不属于此局域网只读服务", 403)
        if self.command not in ("GET", "HEAD"):
            raise ManagerError("局域网只读访问仅允许 GET/HEAD", 403)
        origin = self.headers.get("Origin")
        if origin and origin != "http://" + expected_host:
            raise ManagerError("拒绝跨源请求", 403)

    def require_loopback_peer(self):
        """交接接口只服务本机回环：内容含本机资源路径，不加入 LAN 白名单。"""
        try:
            peer = ipaddress.ip_address(self.client_address[0])
        except ValueError as exc:
            raise ManagerError("交接接口：来源地址无效", 403) from exc
        if not peer.is_loopback:
            raise ManagerError("交接接口只接受本机回环请求", 403)

    def handoff_run(self, item):
        run_id = (self.headers.get(HANDOFF_HEADER_RUN) or "").strip()
        capability = (self.headers.get(HANDOFF_HEADER_CAPABILITY) or "").strip()
        if not capability:
            authorization = self.headers.get("Authorization", "")
            if authorization.lower().startswith("bearer "):
                capability = authorization[7:].strip()
        return self.server.handoff.authorize(run_id, capability, item_id=item["id"],
                                             project_id=item["project_id"])

    def handle_handoff_latest(self, item_id, query):
        self.require_loopback_peer()
        if query:
            raise ManagerError("交接最新接口不接受查询参数")
        item = self.server.store.item(item_id)
        return self.server.handoff.latest(item)

    def handle_handoff_history(self, item_id, query):
        self.require_loopback_peer()
        unknown = sorted(set(query) - {"before_seq", "limit"})
        if unknown:
            raise ManagerError("交接历史接口不接受参数：" + "、".join(unknown))
        item = self.server.store.item(item_id)
        before = query.get("before_seq")
        try:
            before_seq = int(before) if before not in (None, "") else None
            limit = int(query.get("limit", "10"))
        except ValueError as exc:
            raise ManagerError("before_seq / limit 必须是整数", 400) from exc
        return self.server.handoff.history(item, before_seq=before_seq, limit=limit)

    def handle_handoff_append(self, item_id):
        self.require_loopback_peer()
        item = self.server.store.item(item_id)
        binding = self.handoff_run(item)
        record, duplicate = self.server.handoff.append(item, self.read_json(), run=binding)
        return {"duplicate": duplicate, "record": record, "run_id": binding["run_id"]}, (200 if duplicate else 201)

    def handle_request(self):
        try:
            self.check_request()
            parsed = urlsplit(self.path)
            path = unquote(parsed.path)
            if "\x00" in path or "\\" in path or any(part in (".", "..") for part in path.split("/")):
                raise ManagerError("URL 不允许目录穿越", 400)
            if self.server.read_only and not lan_path_allowed(path):
                raise ManagerError("局域网只读访问：此路径不开放", 403)
            query = parse_qs(parsed.query, keep_blank_values=True)
            if any(len(v) != 1 for v in query.values()):
                raise ManagerError("查询参数不得重复")
            query = {k: v[0] for k, v in query.items()}
            if path.startswith("/api/"):
                return self.api(path.strip("/").split("/")[1:], query)
            if self.command not in ("GET", "HEAD"):
                raise ManagerError("方法不允许", 405)
            relative = "index.html" if path == "/" else path.lstrip("/")
            web_root = (ROOT / "web").resolve()
            static = (web_root / relative).resolve()
            if not static.is_relative_to(web_root) or not static.is_file():
                raise ManagerError("页面不存在", 404)
            self.respond(200, static.read_bytes(), mimetypes.guess_type(static.name)[0] or "application/octet-stream")
        except ManagerError as exc:
            self.respond(exc.status, {"error": str(exc)})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except (OSError, sqlite3.Error, ValueError, TypeError) as exc:
            self.log_error("%s: %s", type(exc).__name__, exc)
            self.respond(500, {"error": "操作失败：" + str(exc)})
        except Exception as exc:
            self.log_error("%s: %s", type(exc).__name__, exc)
            self.respond(500, {"error": "服务内部错误，请查看启动终端日志"})

    def api(self, parts, query):
        store, method = self.server.store, self.command
        read = method in ("GET", "HEAD")
        if parts == ["health"] and read:
            if self.server.read_only:
                return self.respond(200, {"ok": True, "service": "oasis-feature-bug-manager",
                                          "version": VERSION, "read_only": True})
            return self.respond(200, {"ok": True, "service": "oasis-feature-bug-manager", "version": VERSION,
                                      "database_path": str(store.database), "max_upload_bytes": MAX_BODY,
                                      "attachment_purposes": list(ATTACHMENT_PURPOSES),
                                      "statuses": list(STATUSES), "categories": list(CATEGORIES),
                                      "handoff": "v1", "launch_target": LAUNCH_TARGET,
                                      "desktop": DESKTOP_CAPABILITY,
                                      "antigravity_launch": True})
        if parts == ["integration"] and read:
            return self.respond(200, integration(self.server.base_url, store.database))
        if parts == ["export"] and read:
            return self.respond(200, store.export())
        result, status = None, 200
        if parts == ["projects"]:
            if read:
                result = store.projects()
                if self.server.read_only:
                    result = [lan_project_row(row) for row in result]
            elif method == "POST":
                result, status = store.create_project(self.read_json()), 201
        elif len(parts) == 2 and parts[0] == "projects":
            if read:
                result = store.project(parts[1])
                if self.server.read_only:
                    result = lan_project_row(result)
            elif method == "PATCH":
                result = store.update_project(parts[1], self.read_json())
            elif method == "DELETE":
                result = store.delete("projects", parts[1])
        elif len(parts) == 3 and parts[0] == "projects" and parts[2] == "plan-checked" and method == "POST":
            if self.read_json():
                raise ManagerError("策划案核对接口只接受空 JSON 对象")
            result = store.mark_plan_checked(parts[1])
        elif len(parts) == 3 and parts[0] == "projects" and parts[2] == "open-omp" and method == "POST":
            task_name, run_as_admin, view_plan = self.read_open_omp_body()
            if run_as_admin:
                raise desktop_admin_unavailable()
            project = store.project(parts[1])
            pending = [row for row in store.items(project_id=project["id"]) if row["status"] != "done"]
            if not pending:
                raise ManagerError("该项目没有未完成的条目，不需要启动 OMP", 400)
            result = self.launch_desktop(
                lambda: launch_omp(self.server.base_url, project, store=store, pending=len(pending),
                                   task_name=task_name or "", run_as_admin=run_as_admin, view_plan=view_plan,
                                   handoff=self.server.handoff))
        elif parts == ["items"]:
            if read:
                result = store.items(**query)
            elif method == "POST":
                result, status = store.create_item(self.read_json()), 201
        elif len(parts) == 2 and parts[0] == "items":
            if read:
                result = store.item(parts[1])
            elif method == "PATCH":
                result = store.update_item(parts[1], self.read_json())
            elif method == "DELETE":
                result = store.delete("items", parts[1])
        elif len(parts) == 3 and parts[0] == "items" and parts[2] == "open-omp" and method == "POST":
            task_name, run_as_admin, view_plan = self.read_open_omp_body()
            if run_as_admin:
                raise desktop_admin_unavailable()
            item = store.item(parts[1])
            project = store.project(item["project_id"])
            name = fallback_task_name(item["title"]) if task_name is None else task_name
            result = self.launch_desktop(
                lambda: launch_omp(self.server.base_url, project, store=store, item=item,
                                   task_name=name, run_as_admin=run_as_admin, view_plan=view_plan,
                                   handoff=self.server.handoff))
        elif len(parts) == 3 and parts[0] == "items" and parts[2] == "open-antigravity" and method == "POST":
            task_name, view_plan, model = self.read_open_antigravity_body()
            item = store.item(parts[1])
            project = store.project(item["project_id"])
            name = fallback_task_name(item["title"]) if task_name is None else task_name
            result = self.launch_antigravity_locked(
                lambda: launch_antigravity_item(
                    self.server.base_url, project, store=store, item=item,
                    task_name=name, view_plan=view_plan, model=model,
                    handoff=self.server.handoff,
                ))
        elif len(parts) == 3 and parts[0] == "items" and parts[2] == "handoff":
            if read:
                result = self.handle_handoff_latest(parts[1], query)
            elif method == "POST":
                result, status = self.handle_handoff_append(parts[1])
        elif len(parts) == 4 and parts[0] == "items" and parts[2] == "handoff" and parts[3] == "history" and read:
            result = self.handle_handoff_history(parts[1], query)
        elif len(parts) == 3 and parts[0] == "items":
            identity, action = parts[1:]
            if action == "records":
                if read:
                    result = store.records(identity)
                elif method == "POST":
                    result, status = store.create_record(identity, self.read_json()), 201
            elif action == "feedback" and method == "POST":
                result, status = store.create_feedback(identity, self.read_json()), 201
            elif action == "attachments":
                if read:
                    result = store.attachments(identity)
                elif method == "POST":
                    if set(query) - {"filename", "record_id", "purpose"}:
                        raise ManagerError("无效的附件参数")
                    result = store.create_attachment(identity, query.get("filename"), self.read_body(),
                                                     self.headers.get("Content-Type", "application/octet-stream"),
                                                     query.get("record_id") or None, query.get("purpose") or "attachment")
                    status = 201
            elif action == "collect-pie-logs" and method == "POST":
                from pie_logs import collect
                result, status = collect(store, identity), 201
        elif len(parts) == 2 and parts[0] == "records":
            if read:
                result = store.record(parts[1])
            elif method == "PATCH":
                result = store.update_record(parts[1], self.read_json())
            elif method == "DELETE":
                result = store.delete("records", parts[1])
        elif len(parts) == 2 and parts[0] == "attachments":
            if read:
                result = store._attachment_metadata(store.attachment(parts[1]))
            elif method == "PATCH":
                result = store.update_attachment(parts[1], self.read_json())
            elif method == "DELETE":
                result = store.delete("attachments", parts[1])
        elif len(parts) == 3 and parts[0] == "attachments" and parts[2] == "content" and read:
            attachment = store.attachment(parts[1])
            mime = attachment["mime_type"]
            safe_inline = mime.split(";", 1)[0].lower() in ("image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "text/plain")
            disposition = "inline" if safe_inline and query.get("download") != "1" else "attachment"
            return self.respond(200, attachment["content"], mime,
                                {"Content-Disposition": f"{disposition}; filename=\"attachment\"; filename*=UTF-8''{quote(attachment['filename'], safe='')}",
                                 "Content-Security-Policy": "sandbox; default-src 'none'"})
        if result is None:
            raise ManagerError("API不存在或不支持此方法", 404)
        return self.respond(status, result)

    do_GET = handle_request
    do_HEAD = handle_request
    do_POST = handle_request
    do_PATCH = handle_request
    do_DELETE = handle_request
    do_OPTIONS = handle_request


def existing_server(base_url):
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(base_url + "/api/health", timeout=3) as response:
            health = json.load(response)
        return health if health.get("service") == "oasis-feature-bug-manager" else None
    except (OSError, ValueError):
        return None


def main():
    parser = argparse.ArgumentParser(description="和平精英绿洲起源 功能与Bug管理器")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--database", default=str(DEFAULT_DATABASE))
    parser.add_argument("--open-browser", action="store_true")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("port 应在1至65535之间")
    base_url = f"http://127.0.0.1:{args.port}"
    health = existing_server(base_url)
    if health:
        if not Path(health.get("database_path", "")).resolve() == Path(args.database).resolve():
            parser.exit(1, "此端口已有管理器，但使用其他数据库；请指定不同 --port，避免访问错误数据。\n")
        if args.open_browser:
            webbrowser.open(base_url)
        print("复用已运行实例：" + base_url)
        return
    try:
        store = Store(args.database)
    except ManagerError as exc:
        parser.exit(1, f"数据库初始化或结构迁移失败，HTTP 未监听：{exc}\n")
    if store.migration.get("backup"):
        print("数据库结构已升级；升级前备份：" + store.migration["backup"], flush=True)
    handoff = HandoffStore(store.database)
    try:
        initialized = handoff.init_all(store)
        print(f"条目交接文档：{initialized['items']} 个条目，新建 {initialized['created']} 份；"
              f"错误 {len(initialized['errors'])} 条", flush=True)
        recovered = handoff.recover_outboxes(store)
        if recovered["appended"] or recovered["duplicates"] or recovered["failed"]:
            print(f"交接 outbox 恢复：追加 {recovered['appended']}，重复 {recovered['duplicates']}，"
                  f"失败 {recovered['failed']}", flush=True)
        for error in handoff.init_errors[-5:]:
            print("交接初始化提示：" + error, flush=True)
    except (OSError, ManagerError) as exc:
        print("条目交接初始化失败（业务接口继续启动）：" + str(exc), flush=True)
    try:
        server = Server(("127.0.0.1", args.port), store, handoff=handoff)
    except OSError as exc:
        parser.exit(1, f"无法监听 {base_url}：{exc}。端口被其他程序占用时请使用 --port。\n")
    lan_config, lan_reason = load_lan_config()
    lan_servers = []
    if lan_config:
        for address in lan_config["addresses"]:
            try:
                lan_server = Server((address, args.port), store, read_only=True,
                                    allow_networks=lan_config["networks"], lan_address=address)
            except OSError as exc:
                print(f"只读监听失败（{address}:{args.port}）：{exc}；跳过该地址，其余监听继续。", flush=True)
                continue
            threading.Thread(target=lan_server.serve_forever, name=f"lan-readonly-{address}", daemon=True).start()
            lan_servers.append(lan_server)
    if args.open_browser:
        threading.Timer(0.3, webbrowser.open, args=(base_url,)).start()
    print("功能与Bug管理器：" + base_url, flush=True)
    print("数据库：" + str(server.store.database), flush=True)
    if lan_servers:
        for lan_server in lan_servers:
            print(f"局域网只读访问：http://{lan_server.lan_address}:{args.port}/"
                  f"（允许来源：{', '.join(lan_config['allow_cidrs'])}）", flush=True)
    elif lan_config:
        print("局域网只读访问未启用：配置中的地址全部监听失败", flush=True)
    else:
        print("局域网只读访问未启用：" + (lan_reason or "配置不完整"), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        for lan_server in lan_servers:
            lan_server.shutdown()
            lan_server.server_close()


if __name__ == "__main__":
    main()
