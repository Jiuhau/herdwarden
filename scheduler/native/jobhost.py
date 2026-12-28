"""后台的外壳：自己进作业对象，再启动 Paseo 后台。

标准输入每行一个 JSON 命令，标准输出每行一个 JSON 应答。标准输入断开（调度程序退出或被强杀）就整组清掉；
外壳自己被强杀时，作业对象句柄随之关闭，系统同样清掉整组。
用法：jobhost.py <实例名> <后台日志文件> -- <命令...>
"""
import json
import os
import subprocess
import sys
import threading

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import winjob as j  # noqa: E402

lock = threading.Lock()
LOG_LIMIT = 20 * 1024 * 1024


# 后台故意看不到 git（见 engine.mjs 的 daemonEnv），每看一次目录就报一条；运行指标每 30 秒一条、每条几 KB。
# 这两种没有排查价值又占了日志的绝大部分，不记；别的原样写。
def noise(line):
    return b'"msg":"ws_runtime_metrics"' in line or (b'"msg":"Git worktree discovery failed' in line and b'"spawn git ENOENT"' in line)


# 后台的输出从这里过一道再落盘。写不进去也要接着读，不然管道塞满会把后台卡住。
def pump(src, log, limit=LOG_LIMIT):
    f = None
    for line in src:
        if noise(line):
            continue
        try:
            f = f or open(log, 'ab', buffering=0)
            if f.tell() > limit:
                f.close()
                f = None
                try:
                    os.replace(log, log + '.old')
                except OSError:  # 有人正开着看，下次再换
                    pass
                f = open(log, 'ab', buffering=0)
            f.write(line)
        except OSError:
            f = None
    if f:
        f.close()


def out(o):
    with lock:
        sys.stdout.write(json.dumps(o, ensure_ascii=True) + '\n')
        sys.stdout.flush()


def main():
    instance, log = sys.argv[1], sys.argv[2]
    cmd = sys.argv[sys.argv.index('--') + 1:]
    name = j.job_name(instance, 'daemon')
    job, fresh = j.create_job(name)
    if not fresh:
        out({'event': 'busy', 'processes': j.job_processes(job)})
        j.CloseHandle(job)
        return 75
    j.join_job(job)
    child = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, creationflags=subprocess.CREATE_NO_WINDOW)
    writer = threading.Thread(target=pump, args=(child.stdout, log), daemon=True)
    writer.start()
    out({'event': 'started', 'host': j.self_identity(), 'child': j.describe(child.pid)})

    def watch():
        code = child.wait()
        writer.join(2)  # 退出前最后几行最要紧，先落盘；孙进程可能还占着管道，不能一直等
        out({'event': 'exit', 'code': code})

    threading.Thread(target=watch, daemon=True).start()
    for line in sys.stdin:
        try:
            m = json.loads(line)
            op, r = m['op'], {}
            if op == 'list':
                r['processes'] = j.job_processes(job)
            elif op == 'task-list':
                r['processes'] = j.wait_empty(j.job_name(instance, m['task']), 0)
            elif op == 'task-kill':
                r['left'] = j.kill_job(j.job_name(instance, m['task']), m.get('seconds', 10))
            elif op == 'alive':
                r['alive'] = [str(j.started_at(p['pid'])) == str(p['startedAt']) for p in m['processes']]
            elif op == 'kill-exact':
                r['result'] = j.kill_exact(m['pid'], m['startedAt'])
            else:
                r['error'] = '不认识的命令：' + str(op)
            out({'id': m.get('id'), **r})
        except Exception as e:  # 一条坏命令不能带走整个后台
            out({'id': m.get('id') if isinstance(m, dict) else None, 'error': str(e)} if 'm' in locals() else {'error': str(e)})
    j.TerminateJobObject(job, 0)
    return 0


if __name__ == '__main__':
    sys.exit(main())
