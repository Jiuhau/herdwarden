// 薄命令的外壳：把命令行原样交给同目录 .launch 文件里写的程序和脚本。
// 做成 exe 是因为 cmd、PowerShell、Git Bash 和各种程序的直接启动都认它，参数里的引号、& % 换行也不会变形。
// 用 Windows 自带的 .NET Framework 编译器生成，只能用 C# 5 语法。
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;

static class Launch {
    [DllImport("kernel32.dll")] static extern IntPtr GetCommandLineW();
    [DllImport("kernel32.dll")] static extern uint GetConsoleCP();
    [DllImport("kernel32.dll")] static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, ref JobLimits info, int size);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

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

    static int Main() {
        string self = Process.GetCurrentProcess().MainModule.FileName;
        try {
            string[] target = File.ReadAllLines(Path.ChangeExtension(self, ".launch"));
            var start = new ProcessStartInfo(target[0], "\"" + target[1] + "\"" + Tail(Marshal.PtrToStringUni(GetCommandLineW())));
            start.UseShellExecute = false;
            start.CreateNoWindow = GetConsoleCP() == 0; // 自己没有控制台时，别让子进程弹出一个
            Console.CancelKeyPress += delegate(object s, ConsoleCancelEventArgs e) { e.Cancel = true; }; // Ctrl+C 由子进程处理

            // 外壳被强杀时，子进程一起结束
            IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
            var limits = new JobLimits { Flags = 0x2000 };
            SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(JobLimits)));
            using (var child = Process.Start(start)) {
                AssignProcessToJobObject(job, child.Handle);
                child.WaitForExit();
                return child.ExitCode;
            }
        } catch (Exception e) {
            Console.Error.WriteLine("[Herdwarden] 薄命令启动失败，没有执行，也没有改走原版：" + e.Message);
            return 1;
        }
    }
}
