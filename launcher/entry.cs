// AI 网关入口的外壳，编出来叫 claude.exe、codex.exe 等。同名的 .launch 文件四行：node、entry.mjs、客户端名、原程序。
// 正常情况把命令行原样交给 node entry.mjs；node 或脚本不在了、脚本没起到 AI 就退了，直接开原程序，AI 照常启动。
// 脚本起 AI 之前建一个记号文件（路径在 HERDWARDEN_STARTED 里）：见到记号，退出码就是 AI 的，原样返回，不再开第二次。
// 做成 exe 是因为 cmd、PowerShell、Git Bash 都认它，参数里的引号、& % 换行不会变形。只能用 C# 5 语法。
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

static class Entry {
    [DllImport("kernel32.dll")] static extern IntPtr GetCommandLineW();
    [DllImport("kernel32.dll")] static extern uint GetConsoleCP();
    [DllImport("kernel32.dll")] static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, ref JobLimits info, int size);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll")] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string app, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes, bool inherit,
        uint flags, IntPtr environment, string directory, ref StartupInfo startup, out ProcessInfo process);
    [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out int code);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct StartupInfo {
        public int Size;
        public string Reserved, Desktop, Title;
        public int X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public short ShowWindow, Reserved2;
        public IntPtr Reserved3, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo {
        public IntPtr Process, Thread;
        public int ProcessId, ThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JobLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinSet, MaxSet;
        public uint Active;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
        public ulong Io1, Io2, Io3, Io4, Io5, Io6;
        public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
    }

    // 去掉命令行里的程序名，后面的一个字符都不动
    static string Tail(string line) {
        int i = 0;
        bool quoted = false;
        while (i < line.Length && (quoted || (line[i] != ' ' && line[i] != '\t'))) {
            if (line[i] == '"') quoted = !quoted;
            i++;
        }
        return line.Substring(i);
    }

    static bool cancelled;

    // 记号见到就删：开得久的话临时目录可能被清理，不能等退出时才看
    static bool Take(string mark) {
        if (!File.Exists(mark)) return false;
        try { File.Delete(mark); } catch (Exception) { }
        return true;
    }

    // 不用 .NET 的 Process：调用方没有控制台时它传不下标准输入输出，子进程会读到一个看不见的新控制台上一直等
    static int Run(string program, string arguments, string mark, out bool started) {
        var startup = new StartupInfo { Flags = 0x100 };
        startup.Size = Marshal.SizeOf(typeof(StartupInfo));
        startup.Input = GetStdHandle(-10);
        startup.Output = GetStdHandle(-11);
        startup.Error = GetStdHandle(-12);
        foreach (IntPtr handle in new[] { startup.Input, startup.Output, startup.Error }) SetHandleInformation(handle, 1, 1);
        // 自己没有控制台时，别让子进程弹出一个
        uint flags = 0x4u | (GetConsoleCP() == 0 ? 0x08000000u : 0u);
        // 外壳被强杀时直接子进程一起结束；AI 自己留下的后台进程不在这个组里（0x1000），和直接开原程序一样
        IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
        var limits = new JobLimits { Flags = 0x2000 | 0x1000 };
        SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(JobLimits)));
        ProcessInfo child;
        var command = new StringBuilder("\"" + program + "\" " + arguments);
        if (!CreateProcessW(null, command, IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, null, ref startup, out child))
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        AssignProcessToJobObject(job, child.Process); // 挂起着放进组，它开的第一个子进程就按上面的规矩走
        ResumeThread(child.Thread);
        started = mark == null;
        while (!started && WaitForSingleObject(child.Process, 100) == 258) started = Take(mark); // 258：还没退
        WaitForSingleObject(child.Process, 0xFFFFFFFF);
        if (!started) started = Take(mark);
        int code;
        GetExitCodeProcess(child.Process, out code);
        return code;
    }

    static string Original(string own, string client, string recorded) {
        foreach (string part in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';')) {
            string dir = part.Replace("\"", "");
            try {
                if (dir.Length == 0 || !Path.IsPathRooted(dir) || File.Exists(Path.Combine(dir, ".herdwarden-entry"))) continue;
                foreach (string extension in new[] { ".exe", ".cmd", ".bat" }) {
                    string file = Path.Combine(dir, client + extension);
                    if (File.Exists(file)) return file;
                }
            } catch (ArgumentException) { }
        }
        return recorded;
    }

    static int Main() {
        Console.CancelKeyPress += delegate(object s, ConsoleCancelEventArgs e) { e.Cancel = true; cancelled = true; }; // Ctrl+C 由子进程处理
        string self = Process.GetCurrentProcess().MainModule.FileName;
        string tail = Tail(Marshal.PtrToStringUni(GetCommandLineW()));
        string client = Path.GetFileNameWithoutExtension(self), recorded = "";
        try {
            string[] target = File.ReadAllLines(Path.ChangeExtension(self, ".launch"));
            client = target[2];
            recorded = target[3];
            if (File.Exists(target[0]) && File.Exists(target[1])) {
                string mark = Path.Combine(Path.GetTempPath(), "herdwarden-started-" + Guid.NewGuid().ToString("N"));
                Environment.SetEnvironmentVariable("HERDWARDEN_STARTED", mark);
                bool started;
                int code = Run(target[0], "\"" + target[1] + "\" " + client + " \"" + recorded + "\"" + tail, mark, out started);
                // 还没起到 AI 时用户按了 Ctrl+C，是不想开了
                if (started || cancelled || code == unchecked((int)0xC000013A)) return code;
                Console.Error.WriteLine("[Herdwarden] 网关脚本没起来（退出码 " + code + "）。");
            }
        } catch (Exception e) {
            Console.Error.WriteLine("[Herdwarden] 网关入口出错：" + e.Message);
        }
        try {
            Environment.SetEnvironmentVariable("HERDWARDEN_STARTED", null);
            bool ignored;
            string own = Path.GetDirectoryName(self), program = Original(own, client, recorded);
            string dead = Path.Combine(own, "gateway-unavailable.sock");
            string now = Environment.GetEnvironmentVariable("HERDR_SOCKET_PATH");
            if (!string.IsNullOrEmpty(now) && now != Environment.GetEnvironmentVariable("HERDWARDEN_GATEWAY"))
                Environment.SetEnvironmentVariable("HERDWARDEN_SOCKET", now);
            Environment.SetEnvironmentVariable("HERDR_SOCKET_PATH", dead);
            Environment.SetEnvironmentVariable("HERDWARDEN_GATEWAY", dead);
            Console.Error.WriteLine("[Herdwarden] 网关没接上，AI 照常启动，里面的 Herdr 命令会报错，不会改走直连。");
            string low = program.ToLowerInvariant();
            if (low.EndsWith(".cmd") || low.EndsWith(".bat"))
                return Run(Environment.GetEnvironmentVariable("ComSpec") ?? "cmd.exe", "/d /s /c \"\"" + program + "\"" + tail + "\"", null, out ignored);
            return Run(program, tail, null, out ignored);
        } catch (Exception e) {
            Console.Error.WriteLine("[Herdwarden] 原来的 " + client + " 没开起来：" + e.Message);
            return 9009;
        }
    }
}
