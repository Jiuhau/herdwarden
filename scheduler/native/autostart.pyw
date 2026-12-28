"""登录时由计划任务用 pythonw 运行，不弹窗。真正的重试和日志在 autostart.mjs 的 run 里。
用法：autostart.pyw <node 路径> [设置文件]
设置文件只有测试会给：系统起的进程不带测试的环境变量，要在这里补上，不然会去读默认位置的账号名单，也没有测试总闸。
"""
import json
import os
import subprocess
import sys

env = dict(os.environ)
if len(sys.argv) > 2:
    env['AGENT_SCHED_SETTINGS'] = sys.argv[2]
    env['HERDWARDEN_WRITE_GUARD'] = '1'
    with open(sys.argv[2], encoding='utf-8-sig') as file:
        env['AGENTS_REGISTRY_FILE'] = json.load(file)['registry']
script = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'autostart.mjs')
sys.exit(subprocess.call([sys.argv[1], '--no-warnings', script, 'run'], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW))
