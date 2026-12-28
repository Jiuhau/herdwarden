// 诱饵：占着各家 AI 的程序名，谁要是绕过受控入口找到它，就记一笔并报错
using System; using System.IO; using System.Diagnostics;
class P { static int Main(string[] a) {
  string self = Process.GetCurrentProcess().MainModule.FileName;
  for (int i = 0; i < 20; i++) try { File.AppendAllText(Path.Combine(Path.GetDirectoryName(self), "hits.txt"), Path.GetFileName(self) + " " + string.Join(" ", a) + "\n"); break; } catch (IOException) { System.Threading.Thread.Sleep(30); }
  Console.Error.WriteLine("CANARY"); return 97; } }
