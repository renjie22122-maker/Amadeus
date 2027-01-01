using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using System.Security.Cryptography;

// This bootstrapper lives in .desktop-runtime, outside the replaceable application build.
sealed class Launcher : Form
{
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr handle,int command);
    readonly string root;
    readonly Label status = new Label();
    readonly ProgressBar progress = new ProgressBar();
    readonly Button retry = new Button(), repair = new Button(), log = new Button();
    string logPath;
    bool busy;

    Launcher(string folder)
    {
        root = folder;
        Text = "Amadeus Desktop";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(480, 218);
        Font = new Font("Microsoft YaHei UI", 10);
        BackColor = Color.FromArgb(24,25,33);
        ForeColor = Color.WhiteSmoke;
        var title = new Label { Text = "Amadeus", Font = new Font("Segoe UI", 20, FontStyle.Bold) };
        title.SetBounds(24,16,410,42);
        status.SetBounds(27,66,426,52);
        progress.SetBounds(28,124,424,6);
        Controls.AddRange(new Control[]{title,status,progress});
        AddButton(log,"查看日志",28);
        AddButton(repair,"修复 / 更新",202);
        AddButton(retry,"重试",334);
        retry.Click += (s,e) => Start(false);
        repair.Click += (s,e) => Start(true);
        log.Click += (s,e) => {
            try { Process.Start("notepad.exe", "\"" + logPath + "\""); }
            catch(Exception ex) { MessageBox.Show(ex.Message); }
        };
        FormClosing += (s,e) => { if (busy && e.CloseReason == CloseReason.UserClosing) e.Cancel = true; };
    }
    void AddButton(Button button,string text,int x)
    {
        button.Text = text;
        button.SetBounds(x,154,118,38);
        button.FlatStyle = FlatStyle.Flat;
        button.FlatAppearance.BorderSize = 0;
        button.BackColor = Color.FromArgb(55,52,78);
        Controls.Add(button);
    }
    void Stage(string line)
    {
        if(line=="STAGE service") status.Text="正在启动后台服务，已有进程将继续复用…";
        if(line=="STAGE window") status.Text="正在打开桌面窗口…";
        if(line=="STAGE repair") status.Text="正在检查依赖并修复应用，可能需要几分钟…";
        if(line=="STAGE check") status.Text="正在检查本地服务…";
        if(line.StartsWith("[2/3]")) status.Text="正在构建并验证新版本…";
    }
    async void Start(bool maintenance)
    {
        if(busy) return;
        busy = true;
        retry.Enabled = repair.Enabled = log.Enabled = false;
        progress.Style = ProgressBarStyle.Marquee;
        status.Text = maintenance ? "正在准备修复…" : "正在打开 Amadeus…";
        try {
            var logs=Path.Combine(Environment.GetEnvironmentVariable("AGENTDEMO_DATA_DIR") ?? Path.Combine(root,".data"),"logs");
            Directory.CreateDirectory(logs);
            logPath=Path.Combine(logs,"desktop-start-"+DateTime.Now.ToString("yyyyMMdd-HHmmss-fff")+".log");
            File.WriteAllText(logPath,DateTime.Now.ToString("s")+Environment.NewLine,Encoding.UTF8);
            log.Enabled=true;
            var result=await System.Threading.Tasks.Task.Run(()=>Run(maintenance));
            if(result!=0){
                string details=File.ReadAllText(logPath);
                status.Text=details.Contains("already running") || details.Contains("active supervisor")
                    ? "服务正在运行。请先完成任务并停止服务，再进行维护。"
                    : details.Contains("Missing ") || details.Contains("Cannot find module")
                    ? "缺少启动文件，请点击“修复 / 更新”。"
                    : details.Contains("Node.js 24") ? "请先安装 Node.js 24 或更高版本。"
                    : details.Contains("not responding") || details.Contains("did not become ready")
                    ? "后台服务未就绪，请稍后重试或查看日志。"
                    : "启动失败。请查看日志，或修复后重试。";
            } else { busy=false; Close(); return; }
        } catch(Exception ex) { status.Text=ex.Message; }
        busy=false;
        progress.Style=ProgressBarStyle.Blocks;
        retry.Enabled=repair.Enabled=true;
    }
    int Run(bool maintenance)
    {
        var shell=Path.Combine(Environment.SystemDirectory,@"WindowsPowerShell\v1.0\powershell.exe");
        var script=Path.Combine(root,"Start-Amadeus-Desktop.ps1");
        using(var child=new Process()){
            child.StartInfo=new ProcessStartInfo(shell,"-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \""+script+"\""+(maintenance?" -Repair":"")){
                WorkingDirectory=root,UseShellExecute=false,CreateNoWindow=true,
                RedirectStandardOutput=true,RedirectStandardError=true,
                StandardOutputEncoding=Encoding.UTF8,StandardErrorEncoding=Encoding.UTF8
            };
            using(var file=new StreamWriter(logPath,true,Encoding.UTF8)){
                file.AutoFlush=true;
                return RunLogged(child,file,line=>BeginInvoke(new Action<string>(Stage),line));
            }
        }
    }
    // A background service can outlive the launch script and inherit its pipes.
    // Wait for the script itself and bound only the final stdout/stderr drain.
    internal static int RunLogged(Process child,TextWriter file,Action<string> stage)
    {
        object gate=new object();
        int ended=0;
        bool accepting=true;
        DataReceivedEventHandler record=(s,e)=>{
            if(e.Data==null){Interlocked.Increment(ref ended);return;}
            lock(gate){
                if(!accepting)return;
                file.WriteLine(e.Data);
                if(e.Data.StartsWith("STAGE ")||e.Data.StartsWith("[2/3]"))
                    stage(e.Data);
            }
        };
        child.OutputDataReceived+=record;
        child.ErrorDataReceived+=record;
        try {
            child.Start();
            child.BeginOutputReadLine(); child.BeginErrorReadLine();
            while(!child.WaitForExit(1000)){}
            SpinWait.SpinUntil(()=>Interlocked.CompareExchange(ref ended,0,0)==2,1500);
            return child.ExitCode;
        } finally {
            lock(gate){accepting=false;}
            child.OutputDataReceived-=record;
            child.ErrorDataReceived-=record;
        }
    }
    [STAThread]
    static void Main(string[] args)
    {
        var root=Directory.GetParent(Application.StartupPath).FullName;
        var key=BitConverter.ToString(SHA256.Create().ComputeHash(Encoding.UTF8.GetBytes(root.ToUpperInvariant())));
        bool first;
        using(var guard=new Mutex(true,@"Local\Amadeus-Launch-"+key,out first)){
            if(!first)return;
            Application.EnableVisualStyles();
            var window=new Launcher(root);
            window.Shown+=(s,e)=>{
                // A hidden PowerShell parent can pass SW_HIDE to the first ShowWindow call.
                ShowWindow(window.Handle,1);
                window.Start(args.Length==1 && args[0]=="--repair");
            };
            Application.Run(window);
        }
    }
}
