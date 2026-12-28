"""每个任务的外壳：Paseo 启动任何 AI 都先经过这里，再进受控启动入口。

带任务编号时用同名作业对象当锁：上一轮的进程没死干净就不启动，保证同一会话只有一个写入方。
主程序一退出，它留下的后台进程跟着清掉；外壳被杀，整组也由系统清掉。
用法：agentjob.py <实例名> <数据目录> <账号> -- <启动入口...> [Paseo 追加的参数...]
"""
import json
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import winjob as j  # noqa: E402

DROP = ('HERDR_', 'DISPATCH_', 'AI_POOL_', 'PASEO_', 'AGENT_SCHED_', 'ANTHROPIC_', 'CLAUDE_CODE_SESSION', 'CLAUDE_CODE_CHILD',
        'CLAUDE_CODE_MESSAGING', 'CLAUDE_CODE_SSE_PORT', 'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT')


def note(folder, record):
    os.makedirs(folder, exist_ok=True)
    file = os.path.join(folder, f"{record['wrapper']['pid']}-{record['wrapper']['startedAt']}.json")
    with open(file + '.tmp', 'w', encoding='utf-8') as f:
        json.dump(record, f)
    os.replace(file + '.tmp', file)


def main():
    instance, data, account = sys.argv[1:4]
    cmd = sys.argv[sys.argv.index('--') + 1:]
    task = os.environ.get('AGENT_SCHED_TASK', '')
    if task and not task.replace('-', '').isalnum():
        print('任务编号不合法', file=sys.stderr)
        return 64
    end = time.monotonic() + 15
    while True:
        job, fresh = j.create_job(j.job_name(instance, task) if task else None)
        if fresh:
            break
        j.CloseHandle(job)
        if time.monotonic() > end:
            print('[调度程序] 这个任务上一轮的进程还没退干净，为避免两边同时写同一会话，不启动', file=sys.stderr)
            return 75
        time.sleep(0.1)
    j.join_job(job)
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith(DROP)}
    if os.environ.get('AGENT_SCHED_PATH'):  # 后台自己的 PATH 是缩减过的，AI 要用完整的
        env = {k: v for k, v in env.items() if k.upper() != 'PATH'}
        env['PATH'] = os.environ['AGENT_SCHED_PATH']
    # 后台任务及其子进程降为低于正常优先级，避免 CPU 满载时卡住用户窗口；调度、守护和底座保持正常档。
    flags = getattr(subprocess, 'BELOW_NORMAL_PRIORITY_CLASS', 0) if os.name == 'nt' else 0
    child = subprocess.Popen(cmd, stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr, env=env, creationflags=flags)
    if task:
        note(os.path.join(data, 'runs', task), {
            'task': task, 'account': account, 'at': int(time.time() * 1000),
            'wrapper': j.self_identity(), 'child': j.describe(child.pid)})
    code = child.wait()
    j.TerminateJobObject(job, code & 0xFFFFFFFF)  # 连自己一起结束，退出码就是主程序的
    return code


sys.exit(main())
