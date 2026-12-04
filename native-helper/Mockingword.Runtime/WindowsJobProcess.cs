using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Mockingword.Runtime;

public interface IChildProcess : IAsyncDisposable
{
    int Id { get; }
    Stream Output { get; }
    Task Exited { get; }
    void Stop();
}

public interface IChildLauncher
{
    IChildProcess Start(string executable, IReadOnlyList<string> arguments);
}

public sealed class WindowsChildLauncher : IChildLauncher
{
    public IChildProcess Start(string executable, IReadOnlyList<string> arguments) =>
        WindowsJobProcess.Start(executable, arguments);
}

public sealed partial class WindowsJobProcess : IChildProcess
{
    private const int KillOnJobClose = 0x2000;
    private readonly SafeFileHandle job;
    private readonly ProcessWait process;

    private WindowsJobProcess(SafeFileHandle job, ProcessWait process, int id, Stream output)
    {
        this.job = job;
        this.process = process;
        Id = id;
        Output = output;
        var exit = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var wait = ThreadPool.RegisterWaitForSingleObject(process, (_, _) => exit.TrySetResult(),
            null, Timeout.Infinite, executeOnlyOnce: true);
        Exited = exit.Task;
        _ = Exited.ContinueWith(_ => wait.Unregister(null), TaskScheduler.Default);
    }

    public int Id { get; }
    public Stream Output { get; }
    public Task Exited { get; }
    public void Stop() => job.Dispose();

    public async ValueTask DisposeAsync()
    {
        Stop();
        await Exited;
        await Output.DisposeAsync();
        process.Dispose();
    }

    public static unsafe WindowsJobProcess Start(string executable, IReadOnlyList<string> arguments)
    {
        var job = CreateJobObject(0, 0);
        SafeFileHandle? reading = null;
        ProcessWait? process = null;
        try
        {
            Check(!job.IsInvalid);
            var limits = new JobLimits { Basic = new() { Flags = KillOnJobClose } };
            Check(SetInformationJobObject(job, 9, &limits, (uint)sizeof(JobLimits)));

            var security = new SecurityAttributes { Length = sizeof(SecurityAttributes), Inherit = 1 };
            Check(CreatePipe(out reading, out var writing, &security, 0));
            using var childOutput = writing;
            Check(SetHandleInformation(reading, 1, 0));
            using var childInput = CreateFile("NUL", 0x80000000, 3, &security, 3, 0x80, 0);
            Check(!childInput.IsInvalid);
            nint* standard = stackalloc nint[] { childInput.DangerousGetHandle(), writing.DangerousGetHandle() };
            nint assignedJob = job.DangerousGetHandle();

            nuint bytes = 0;
            InitializeProcThreadAttributeList(0, 2, 0, &bytes);
            nint attributes = (nint)NativeMemory.Alloc(bytes);
            try
            {
                Check(InitializeProcThreadAttributeList(attributes, 2, 0, &bytes));
                try
                {
                    Check(UpdateProcThreadAttribute(attributes, 0, 0x00020002, standard,
                        (nuint)(2 * sizeof(nint)), 0, 0)); // PROC_THREAD_ATTRIBUTE_HANDLE_LIST
                    Check(UpdateProcThreadAttribute(attributes, 0, 0x0002000D, &assignedJob,
                        (nuint)sizeof(nint), 0, 0)); // PROC_THREAD_ATTRIBUTE_JOB_LIST
                    var startup = new StartupEx
                    {
                        Info = new()
                        {
                            Size = (uint)sizeof(StartupEx), Flags = 0x100,
                            Input = standard[0], Output = standard[1], Error = standard[1]
                        },
                        Attributes = attributes
                    };
                    char[] command = (Quote(executable) + " " + string.Join(' ', arguments.Select(Quote)) + '\0').ToCharArray();
                    // llama.cpp と Vulkan が必要とする OS の設定だけを子に渡す。
                    string environment = ChildEnvironment(executable);
                    fixed (char* commandLine = command)
                    fixed (char* variables = environment)
                    {
                        Check(CreateProcess(executable, commandLine, 0, 0, 1, 0x08080404,
                            variables, Path.GetDirectoryName(executable)!, &startup, out var info));
                        process = new ProcessWait(info.Process);
                        using var thread = new SafeFileHandle(info.Thread, true);
                        if (!IsProcessInJob(info.Process, job, out int assigned) || assigned == 0)
                        {
                            TerminateProcess(info.Process, 1);
                            throw new Win32Exception();
                        }
                        Check(ResumeThread(thread) != uint.MaxValue);
                        var output = new FileStream(reading, FileAccess.Read);
                        return new WindowsJobProcess(job, process, info.ProcessId, output);
                    }
                }
                finally { DeleteProcThreadAttributeList(attributes); }
            }
            finally { NativeMemory.Free((void*)attributes); }
        }
        catch
        {
            job.Dispose();
            process?.Dispose();
            reading?.Dispose();
            throw;
        }
    }

    private static string ChildEnvironment(string executable)
    {
        string windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        var variables = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            ["SystemRoot"] = windows,
            ["WINDIR"] = windows,
            ["PATH"] = Path.GetDirectoryName(executable) + ";" + Path.Combine(windows, "System32"),
            ["TEMP"] = Path.GetTempPath(),
            ["TMP"] = Path.GetTempPath()
        };
        return string.Join('\0', variables.Select(pair => pair.Key + "=" + pair.Value)) + "\0\0";
    }

    private static string Quote(string argument)
    {
        var result = new System.Text.StringBuilder().Append('"');
        int slashes = 0;
        foreach (char character in argument)
        {
            if (character == '\\')
            {
                slashes++;
                continue;
            }
            result.Append('\\', character == '"' ? slashes * 2 + 1 : slashes);
            result.Append(character);
            slashes = 0;
        }
        return result.Append('\\', slashes * 2).Append('"').ToString();
    }

    private static void Check(bool success)
    {
        if (!success)
            throw new Win32Exception(Marshal.GetLastPInvokeError());
    }

    private sealed class ProcessWait : WaitHandle
    {
        public ProcessWait(nint handle) => SafeWaitHandle = new SafeWaitHandle(handle, true);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes { public int Length; public nint Descriptor; public int Inherit; }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long PerProcess, PerJob;
        public uint Flags;
        public nuint WorkingSetMin, WorkingSetMax;
        public uint ActiveProcessLimit;
        public nuint Affinity;
        public uint Priority, Scheduling;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobLimits
    {
        public BasicLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public nuint ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Startup
    {
        public uint Size;
        public nint Reserved, Desktop, Title;
        public uint X, Y, Width, Height, XChars, YChars, Fill, Flags;
        public ushort Show, ReservedSize;
        public nint ReservedPointer, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupEx { public Startup Info; public nint Attributes; }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo { public nint Process, Thread; public int ProcessId, ThreadId; }

    [LibraryImport("kernel32", EntryPoint = "CreateJobObjectW", SetLastError = true)]
    private static partial SafeFileHandle CreateJobObject(nint attributes, nint name);
    [LibraryImport("kernel32", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static unsafe partial bool SetInformationJobObject(SafeFileHandle job, int category, JobLimits* limits, uint length);
    [LibraryImport("kernel32", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static unsafe partial bool CreatePipe(out SafeFileHandle read, out SafeFileHandle write,
        SecurityAttributes* attributes, uint size);
    [LibraryImport("kernel32", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool SetHandleInformation(SafeFileHandle handle, uint mask, uint flags);
    [LibraryImport("kernel32", EntryPoint = "CreateFileW", StringMarshalling = StringMarshalling.Utf16, SetLastError = true)]
    private static unsafe partial SafeFileHandle CreateFile(string path, uint access, uint share,
        SecurityAttributes* attributes, uint disposition, uint flags, nint template);
    [LibraryImport("kernel32", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static unsafe partial bool InitializeProcThreadAttributeList(nint list, uint count, uint flags, nuint* bytes);
    [LibraryImport("kernel32", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static unsafe partial bool UpdateProcThreadAttribute(nint list, uint flags, nuint attribute,
        void* value, nuint size, nint previous, nint returnSize);
    [LibraryImport("kernel32")]
    private static partial void DeleteProcThreadAttributeList(nint list);
    [LibraryImport("kernel32", EntryPoint = "CreateProcessW", StringMarshalling = StringMarshalling.Utf16, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static unsafe partial bool CreateProcess(string application, char* commandLine, nint processAttributes,
        nint threadAttributes, int inherit, uint flags, char* environment, string directory,
        StartupEx* startup, out ProcessInfo info);
    [LibraryImport("kernel32", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool IsProcessInJob(nint process, SafeFileHandle job, out int assigned);
    [LibraryImport("kernel32")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool TerminateProcess(nint process, uint exitCode);
    [LibraryImport("kernel32", SetLastError = true)]
    private static partial uint ResumeThread(SafeFileHandle thread);
}
