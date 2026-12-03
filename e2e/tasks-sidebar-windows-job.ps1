# Own only this proof's Next tree, without console signals or taskkill /t races.
param([string]$Node, [string]$Next, [int]$Port, [string]$Evidence)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading.Tasks;

public static class TasksProofJob {
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int infoClass, byte[] info, int length);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    public static IntPtr Enter() {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception();
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION: LimitFlags at offset 16;
        // size differs with SIZE_T / pointer width. No breakaway flag.
        var limits = new byte[IntPtr.Size == 8 ? 144 : 112];
        BitConverter.GetBytes(0x2000).CopyTo(limits, 16); // KILL_ON_JOB_CLOSE
        if (SetInformationJobObject(job, 9, limits, limits.Length) &&
            AssignProcessToJobObject(job, GetCurrentProcess())) {
            activeJob = job;
            return job;
        }
        var error = new Win32Exception();
        CloseHandle(job);
        throw error;
    }

    public static void Run(string shell, string args) {
        var start = new ProcessStartInfo(shell, args) { UseShellExecute = false, CreateNoWindow = true };
        using (var child = Process.Start(start)) {
            Console.WriteLine("Next job: wrapper={0} child={1}", Process.GetCurrentProcess().Id, child.Id);
            var stopping = Task.Run(() => Console.ReadLine());
            while (!stopping.IsCompleted) {
                if (child.WaitForExit(100)) throw new Exception("Next exited before stop (exit " + child.ExitCode + "); see next-server.log");
            }
            Console.WriteLine("Next job: stopping owned process tree");
            Finish(activeJob, 0);
        }
    }

    private static IntPtr activeJob;

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint code);

    public static void Finish(IntPtr job, uint code) {
        if (!TerminateJobObject(job, code)) {
            var error = new Win32Exception();
            CloseHandle(job);
            throw error;
        }
    }
}
'@
# Join before spawning anything. The anonymous, non-inheritable job handle is
# held only here: closing it or losing this wrapper terminates all descendants.
$job = [TasksProofJob]::Enter()
try {
    # cmd gives Next real file handles, not the hidden wrapper's console handles.
    $env:TASKS_PROOF_NODE = $Node
    $env:TASKS_PROOF_NEXT = $Next
    $env:TASKS_PROOF_LOG = Join-Path $Evidence 'next-server.log'
    [TasksProofJob]::Run($env:ComSpec, ('/d /v:off /s /c ""%TASKS_PROOF_NODE%" "%TASKS_PROOF_NEXT%" dev -H 127.0.0.1 -p ' + $Port + ' >> "%TASKS_PROOF_LOG%" 2>&1"'))
} catch {
    [Console]::Error.WriteLine($_)
    [TasksProofJob]::Finish($job, 1)
    throw
}
