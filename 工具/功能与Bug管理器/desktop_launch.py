"""Tern 新标签页的固定启动器：把动态启动数据当数据读入，再以 Windows argv 直接启动 OMP。

Tern 的 `new tab -- COMMAND...` 会经登录 shell（PowerShell）把参数拼成一条命令行，
引号、`$`、`&`、换行等字符会被 shell 重新解析。因此管理器不把提示词、路径或任务名
拼进命令行，只把一个位于 data/omp-launch/ 的 JSON 载荷文件名交给本脚本；本脚本
按数据读入、校验来源目录，再用 `subprocess.Popen(argv)` 直接启动 OMP，全程不经过
任何 shell，也不对载荷内容做拼接。

载荷格式（由 server.py 写入 data/omp-launch/<run_id>.json）：
    {"exe": "...", "argv": ["<exe>", ...], "cwd": "...", "task_name": "..."}

`argv` 是完整 argv（首项必须等于 `exe`），启动器按原样传给 Popen，不再重复拼接可执行文件。

启动器保持与子进程同寿命：Tern 的块跟随启动器退出，OMP 的 TUI 仍共用同一控制台。
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import subprocess
import sys

PAYLOAD_DIR_NAME = "omp-launch"
# 载荷文件名只由管理器生成的 uuid4().hex 构成，不接受任意名称。
RUN_ID_PATTERN = re.compile(r"^[0-9a-f]{32}$")


def payload_dir():
    """管理器载荷目录：固定为本脚本所在目录下的 data/omp-launch（每次按当前 __file__ 解析）。"""
    return (Path(__file__).resolve().parent / "data" / PAYLOAD_DIR_NAME).resolve()


def payload_path(argument):
    """只接受管理器自己载荷目录下、以 run_id 命名的 .json 文件。

    父目录按本脚本所在目录解析为 data/omp-launch 后精确比对，不按目录名匹配；
    文件名只认 uuid4().hex 格式。其它路径一律拒绝，避免变成通用执行入口。
    """
    path = Path(argument).resolve()
    if path.suffix.lower() != ".json" or not RUN_ID_PATTERN.match(path.stem):
        raise SystemExit("desktop_launch: 只接受管理器载荷目录中的 <run_id>.json 文件：" + str(path))
    if path.parent != payload_dir():
        raise SystemExit("desktop_launch: 载荷不在管理器载荷目录中：" + str(path))
    return path


def load_payload(argument):
    """读入并校验载荷；返回 (exe, argv, cwd, task_name)。字段不全或 argv 首项不符即拒绝启动。"""
    path = payload_path(argument)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise SystemExit("desktop_launch: 载荷读取失败：" + str(exc)) from exc
    if not isinstance(data, dict):
        raise SystemExit("desktop_launch: 载荷必须是 JSON 对象")
    exe = data.get("exe")
    args = data.get("argv")
    cwd = data.get("cwd")
    task_name = data.get("task_name") or ""
    if not isinstance(exe, str) or not exe or not isinstance(args, list) or not isinstance(cwd, str):
        raise SystemExit("desktop_launch: 载荷字段不完整")
    if not all(isinstance(item, str) for item in args):
        raise SystemExit("desktop_launch: 载荷 argv 必须全是字符串")
    if not args:
        raise SystemExit("desktop_launch: 载荷 argv 不能为空")
    if args[0] != exe:
        raise SystemExit("desktop_launch: 载荷 argv 首项必须与 exe 一致（argv 是完整 argv）")
    return exe, args, cwd, str(task_name)


def main(argv):
    if len(argv) != 2:
        raise SystemExit("desktop_launch: 用法 desktop_launch.py <载荷文件>")
    _exe, args, cwd, task_name = load_payload(argv[1])
    # 登录 shell 可能带旧 OMP_TASK_NAME：显式覆盖或清除，避免旧任务名盖过本次任务名。
    env = dict(os.environ)
    if task_name:
        env["OMP_TASK_NAME"] = task_name
    else:
        env.pop("OMP_TASK_NAME", None)
    try:
        process = subprocess.Popen(args, cwd=cwd, env=env, close_fds=True)
    except OSError as exc:
        raise SystemExit("desktop_launch: 启动失败：" + str(exc)) from exc
    # 载荷只服务于本次启动，拉起进程后删除；删除失败不影响运行。
    try:
        Path(argv[1]).unlink()
    except OSError:
        pass
    try:
        return process.wait()
    except KeyboardInterrupt:
        return process.wait()


if __name__ == "__main__":
    sys.exit(main(sys.argv))
