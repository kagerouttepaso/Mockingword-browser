using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using Mockingword.Runtime;
using Xunit;

namespace Mockingword.Tests;

public sealed class RuntimeTests(Xunit.Abstractions.ITestOutputHelper output)
{
    internal static readonly RuntimeSettings Settings = new("test", 1, 512);
    internal static readonly Generation Request = new("test", 10, 0, [], false);
    internal static Task<RuntimeModel> Open(CancellationToken _) => Task.FromResult(new RuntimeModel("test", new MemoryStream()));
    internal static ValueTask Ignore(GenerationDelta _, CancellationToken __) => ValueTask.CompletedTask;

    [Fact]
    public async Task ReusesSlotsOnlyAfterTheCancelledTaskHasFinished()
    {
        var factory = new FakeFactory();
        await using var runtime = new RuntimeManager(factory);
        var runtimeId = (await runtime.PrepareAsync(Settings, Open, default, default)).Id;
        using var first = new CancellationTokenSource();
        using var second = new CancellationTokenSource();
        var old = new[]
        {
            runtime.CompleteAsync(runtimeId, Request, Ignore, first.Token),
            runtime.CompleteAsync(runtimeId, Request, Ignore, second.Token)
        };
        await factory.Server.WaitForStartsAsync(2);
        await first.CancelAsync();
        await second.CancelAsync();
        await factory.Server.WaitForCancellationsAsync(2);
        var next = new[]
        {
            runtime.CompleteAsync(runtimeId, Request, Ignore, default),
            runtime.CompleteAsync(runtimeId, Request, Ignore, default)
        };
        await Task.WhenAll(old.Select(task => Assert.ThrowsAnyAsync<OperationCanceledException>(
            () => ReleaseSlotAndAwait(factory.Server, task))));
        await factory.Server.WaitForStartsAsync(4);
        factory.Server.Finish();
        await Task.WhenAll(next).WaitAsync(TimeSpan.FromSeconds(5));
        Assert.False(factory.Server.Exited.IsCompleted);
    }

    private static Task<GenerationResult> ReleaseSlotAndAwait(FakeServer server, Task<GenerationResult> task)
    {
        Assert.Equal(2, server.Started);
        server.AllowRecovery();
        return task;
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task UncertainSlotRecoveryStopsOnlyItsRuntime(bool alreadyIdleWithoutTaskEvidence)
    {
        var clock = new TestClock();
        var factory = new FakeFactory();
        await using var runtime = new RuntimeManager(factory, clock);
        var id = (await runtime.PrepareAsync(Settings, Open, default, default)).Id;
        var session = factory.Server;
        using var cancel = new CancellationTokenSource();
        if (alreadyIdleWithoutTaskEvidence) session.HideEvidence();
        var cancelled = runtime.CompleteAsync(id, Request, Ignore, cancel.Token);
        var peer = runtime.CompleteAsync(id, Request, Ignore, default);
        await session.WaitForStartsAsync(2);
        await cancel.CancelAsync();
        await session.RecoveryProbe.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.False(session.Exited.IsCompleted);
        clock.Advance(TimeSpan.FromSeconds(5));
        await session.Exited.WaitAsync(TimeSpan.FromSeconds(5));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => cancelled);
        await Assert.ThrowsAsync<RuntimeExitedException>(() => peer);
        var newId = (await runtime.PrepareAsync(Settings, Open, default, default)).Id;
        Assert.NotEqual(id, newId);
        Assert.False(factory.Server.Exited.IsCompleted);
    }

    [Fact]
    public async Task ModelSwitchStopsAdmissionBeforeWaitingForOldProcessExit()
    {
        var factory = new FakeFactory { DelayFirstExit = true };
        await using var runtime = new RuntimeManager(factory);
        var id = (await runtime.PrepareAsync(Settings, Open, default, default)).Id;
        var first = factory.Server;
        var old = runtime.CompleteAsync(id, Request, Ignore, default);
        await first.WaitForStartsAsync(1);
        var change = runtime.PrepareAsync(Settings with { Sha256 = "other" }, Open, default, default);
        try
        {
            await Assert.ThrowsAsync<RuntimeBusyException>(() => runtime.CompleteAsync(id, Request, Ignore, default));
            Assert.Same(first, factory.Server);
            first.Finish();
            await old.WaitAsync(TimeSpan.FromSeconds(5));
            await first.Stopped.Task.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.False(change.IsCompleted);
            Assert.Same(first, factory.Server);
        }
        finally { first.Exit(); }
        Assert.NotEqual(id, (await change.WaitAsync(TimeSpan.FromSeconds(5))).Id);
        await Assert.ThrowsAsync<RuntimeExitedException>(() => runtime.CompleteAsync(id, Request, Ignore, default));
    }

    [Fact]
    public async Task CancelledStartupBlocksNextPrepareUntilTheStartedProcessExits()
    {
        using var cancel = new CancellationTokenSource();
        var factory = new FakeFactory { DelayFirstExit = true, OnFirstStart = () => cancel.Cancel() };
        await using var runtime = new RuntimeManager(factory);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            runtime.PrepareAsync(Settings, Open, default, cancel.Token));
        var first = factory.Server;
        await first.Stopped.Task.WaitAsync(TimeSpan.FromSeconds(5));

        var opened = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var next = runtime.PrepareAsync(Settings, token =>
        {
            opened.SetResult();
            return Open(token);
        }, default, default);
        try
        {
            var completed = await Task.WhenAny(opened.Task, Task.Delay(100));
            Assert.NotSame(opened.Task, completed);
        }
        finally { first.Exit(); }
        await next.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.NotSame(first, factory.Server);
    }

    [Theory]
    [InlineData("  Vulkan2: Intel(R) Arc(TM) (8192 MiB, 6000 MiB free)", "Vulkan2", "Intel(R) Arc(TM)", 8192L, 6000L)]
    [InlineData("  CUDA0: A GPU (8192 MiB, 6000 MiB free)", null, null, null, null)]
    public void ParsesTheSelectedVulkanDevicesName(string line, string? id, string? name, long? totalMiB, long? freeMiB)
    {
        var device = LlamaFactory.ParseVulkanDevice(line);
        Assert.Equal(id, device?.Id);
        Assert.Equal(name, device?.Name);
        Assert.Equal(totalMiB, device?.TotalMiB);
        Assert.Equal(freeMiB, device?.FreeMiB);
    }

    [Fact]
    public void OrdersKnownDeviceTypesBeforeComparingMemory()
    {
        var devices = new VulkanDevice[]
        {
            new("Vulkan0", "CPU", 32768, 16000),
            new("Vulkan1", "Other", 16384, 12000),
            new("Vulkan2", "Virtual", 12288, 8000),
            new("Vulkan3", "Integrated", 7988, 7200),
            new("Vulkan4", "Discrete", 6144, 5800)
        };
        var types = new Dictionary<string, VulkanDeviceType>
        {
            ["CPU"] = VulkanDeviceType.Cpu,
            ["Other"] = VulkanDeviceType.Other,
            ["Virtual"] = VulkanDeviceType.VirtualGpu,
            ["Integrated"] = VulkanDeviceType.IntegratedGpu,
            ["Discrete"] = VulkanDeviceType.DiscreteGpu
        };
        Assert.Equal(devices.Reverse(), LlamaFactory.OrderVulkanDevices(devices, types));
    }

    [Fact]
    public void BreaksTiesAmongSameGpuTypeByFreeThenTotalMemoryThenEnumerationOrder()
    {
        var devices = new VulkanDevice[]
        {
            new("Vulkan0", "GPU A", 12288, 4000),
            new("Vulkan1", "GPU B", 8192, 6000),
            new("Vulkan2", "GPU C", 16384, 6000),
            new("Vulkan3", "GPU C", 16384, 6000)
        };
        var types = new Dictionary<string, VulkanDeviceType>
        {
            ["GPU A"] = VulkanDeviceType.DiscreteGpu,
            ["GPU B"] = VulkanDeviceType.DiscreteGpu,
            ["GPU C"] = VulkanDeviceType.DiscreteGpu
        };
        Assert.Equal(new[] { devices[2], devices[3], devices[1], devices[0] },
            LlamaFactory.OrderVulkanDevices(devices, types));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void KeepsEnumerationOrderWhenNoDeviceNameMatches(bool hasUnrelatedEntry)
    {
        var devices = new VulkanDevice[]
        {
            new("Vulkan0", "GPU A", 6144, 5800),
            new("Vulkan1", "GPU B", 7988, 7200)
        };
        var types = new Dictionary<string, VulkanDeviceType>();
        if (hasUnrelatedEntry)
            types["GPU C"] = VulkanDeviceType.DiscreteGpu;
        Assert.Equal(devices, LlamaFactory.OrderVulkanDevices(devices, types));
    }

    [Fact]
    public void TriesUnmatchedDevicesAfterKnownDiscreteGpuAndBeforeKnownIntegratedGpu()
    {
        var devices = new VulkanDevice[]
        {
            new("Vulkan0", "Integrated", 7988, 7200),
            new("Vulkan1", "Unmatched A", 6144, 5800),
            new("Vulkan2", "Unmatched B", 8192, 7500),
            new("Vulkan3", "Discrete", 4096, 3500)
        };
        var types = new Dictionary<string, VulkanDeviceType>
        {
            ["Integrated"] = VulkanDeviceType.IntegratedGpu,
            ["Discrete"] = VulkanDeviceType.DiscreteGpu
        };
        Assert.Equal(new[] { devices[3], devices[1], devices[2], devices[0] },
            LlamaFactory.OrderVulkanDevices(devices, types));
    }

    [Fact]
    public void FailedVulkanInstanceCreationDoesNotDestroyTheOutputHandle()
    {
        var types = WindowsVulkanDeviceCatalog.GetDeviceTypes(Create,
            (_, _) => throw new InvalidOperationException("失敗した破棄"),
            _ => throw new InvalidOperationException("失敗した列挙"));
        Assert.Empty(types);

        static int Create(in WindowsVulkanDeviceCatalog.VkInstanceCreateInfo info, nint allocator, out nint instance)
        {
            instance = 123;
            return -3; // VK_ERROR_INITIALIZATION_FAILED
        }
    }

    [Theory]
    [InlineData(null)]
    [InlineData(typeof(DllNotFoundException))]
    [InlineData(typeof(EntryPointNotFoundException))]
    [InlineData(typeof(BadImageFormatException))]
    public void RequestsVulkan12AndKeepsTheCatalogIfTheDestroyEntryPointFails(Type? loaderError)
    {
        int destroyCalls = 0;
        var expected = new Dictionary<string, VulkanDeviceType> { ["GPU"] = VulkanDeviceType.DiscreteGpu };
        var types = WindowsVulkanDeviceCatalog.GetDeviceTypes(Create, (instance, allocator) =>
        {
            Assert.Equal((nint)123, instance);
            Assert.Equal(nint.Zero, allocator);
            destroyCalls++;
            if (loaderError is not null)
                throw (Exception)Activator.CreateInstance(loaderError)!;
        }, instance =>
        {
            Assert.Equal((nint)123, instance);
            return expected;
        });
        Assert.Same(expected, types);
        Assert.Equal(1, destroyCalls);

        static int Create(in WindowsVulkanDeviceCatalog.VkInstanceCreateInfo info, nint allocator, out nint instance)
        {
            Assert.Equal(1u, info.StructureType);
            Assert.NotEqual(nint.Zero, info.ApplicationInfo);
            var application = Marshal.PtrToStructure<WindowsVulkanDeviceCatalog.VkApplicationInfo>(info.ApplicationInfo);
            Assert.Equal(0u, application.StructureType);
            Assert.Equal(0x00402000u, application.ApiVersion);
            instance = 123;
            return 0;
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task StartsIntegratedGpuAfterDiscreteGpuFails(bool portConflictFirst)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var launcher = new StartupLauncher();
        using var healthListener = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp);
        Task? respond = null;
        launcher.Launch = (device, port) =>
        {
            if (device == "Vulkan0")
            {
                healthListener.Bind(new IPEndPoint(IPAddress.Loopback, port));
                healthListener.Listen();
                respond = RespondHealthyAsync(healthListener, timeout.Token);
                return new StartupChild("Vulkan0 model buffer size = 42 MiB\noffloaded 1/1 layers to GPU\n");
            }

            string failure = portConflictFirst && launcher.Attempts.Count == 1
                ? "couldn't bind HTTP server socket" : "error loading model";
            return new StartupChild(failure, exited: true);
        };

        using var storage = new Scratch();
        await using var server = await launcher.Factory(storage.Path).StartAsync(Settings, "model", timeout.Token);
        try
        {
            await respond!;
            Assert.Equal("Integrated", server.GpuName);
            string[] expected = portConflictFirst ? ["Vulkan1", "Vulkan1", "Vulkan0"] : ["Vulkan1", "Vulkan0"];
            Assert.Equal(expected, launcher.Attempts);
            Assert.All(launcher.Children.SkipLast(1), child => Assert.True(child.Disposed));
            Assert.Empty(Directory.EnumerateFiles(storage.Path));
        }
        finally { server.Stop(); }
    }

    [Fact]
    public async Task ReportsRuntimeExitAfterEveryGpuFails()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var launcher = new StartupLauncher { Launch = (_, _) => new StartupChild("error loading model", exited: true) };
        using var storage = new Scratch();

        await Assert.ThrowsAsync<RuntimeExitedException>(() =>
            launcher.Factory(storage.Path).StartAsync(Settings, "model", timeout.Token));

        Assert.Equal(new[] { "Vulkan1", "Vulkan0" }, launcher.Attempts);
        Assert.All(launcher.Children, child => Assert.True(child.Disposed));
        Assert.Empty(Directory.EnumerateFiles(storage.Path));
    }

    [Fact]
    public async Task DoesNotTryNextGpuWhenStartupIsCancelled()
    {
        using var cancellation = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var launcher = new StartupLauncher
        {
            Launch = (_, _) =>
            {
                cancellation.Cancel();
                return new StartupChild("error loading model", exited: true);
            }
        };
        using var storage = new Scratch();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            launcher.Factory(storage.Path).StartAsync(Settings, "model", cancellation.Token));

        Assert.Equal("Vulkan1", Assert.Single(launcher.Attempts));
        Assert.True(Assert.Single(launcher.Children).Disposed);
        Assert.Empty(Directory.EnumerateFiles(storage.Path));
    }

    [Fact]
    public void WindowsVulkanCatalogReturnsValidDeviceTypesWhenVulkanIsPresent()
    {
        var types = new WindowsVulkanDeviceCatalog().GetDeviceTypes();
        output.WriteLine($"Detected {types.Count} Vulkan device(s):");
        foreach (var entry in types)
        {
            output.WriteLine($"  {entry.Key} => {entry.Value}");
            Assert.False(string.IsNullOrWhiteSpace(entry.Key));
            Assert.True(Enum.IsDefined(entry.Value));
        }
    }

    [Fact]
    public void IdleUsesMonotonicClockAndStartsAgainAfterActivity()
    {
        var clock = new TestClock();
        var idle = new IdleTimer(clock);
        idle.Configure(1);
        Assert.False(idle.Check(false));
        clock.Advance(TimeSpan.FromSeconds(59));
        Assert.False(idle.Check(false));
        Assert.False(idle.Check(true));
        clock.Advance(TimeSpan.FromMinutes(10));
        Assert.False(idle.Check(false));
        clock.Advance(TimeSpan.FromMinutes(1));
        Assert.True(idle.Check(false));
        idle.Configure(0);
        Assert.False(idle.Check(false));
    }

    [Fact]
    public async Task ClosingJobTerminatesTheChildAndItsDescendant()
    {
        const string sentinel = "descendant:";
        string shell = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");
        string program = "$child = Start-Process ping.exe -ArgumentList '-t','127.0.0.1' -WindowStyle Hidden -PassThru; " +
            "Write-Output ('descendant:' + $child.Id); Start-Sleep 60";
        await using var child = WindowsJobProcess.Start(shell, ["-NoProfile", "-Command", program]);
        using var fromChild = new StreamReader(child.Output, Encoding.UTF8, leaveOpen: true);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        string? line;
        do { line = await fromChild.ReadLineAsync(timeout.Token).AsTask().WaitAsync(timeout.Token); }
        while (line is not null && !line.StartsWith(sentinel, StringComparison.Ordinal));
        Assert.NotNull(line);
        using var descendant = Process.GetProcessById(int.Parse(line[sentinel.Length..]));
        _ = descendant.Handle;
        child.Stop();
        await child.Exited.WaitAsync(timeout.Token);
        await descendant.WaitForExitAsync(timeout.Token);
        Assert.True(descendant.HasExited);
    }

    private static async Task RespondHealthyAsync(Socket listener, CancellationToken cancellation)
    {
        using var connection = await listener.AcceptAsync(cancellation);
        await using var stream = new NetworkStream(connection);
        using var reader = new StreamReader(stream, Encoding.ASCII, leaveOpen: true);
        Assert.Equal("GET /health HTTP/1.1", await reader.ReadLineAsync(cancellation));
        while (!string.IsNullOrEmpty(await reader.ReadLineAsync(cancellation))) { }
        const string body = "{\"status\":\"ok\"}";
        string response = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: " +
            body.Length + "\r\n\r\n" + body;
        await stream.WriteAsync(Encoding.ASCII.GetBytes(response), cancellation);
    }

    private sealed class StartupLauncher : IChildLauncher, ILoopbackOwner, IVulkanDeviceCatalog
    {
        public Func<string, int, StartupChild> Launch { get; set; } = null!;
        public List<string> Attempts { get; } = [];
        public List<StartupChild> Children { get; } = [];

        public LlamaFactory Factory(string keyDirectory) => new("llama-server.exe", keyDirectory, this, this, this);

        public IChildProcess Start(string executable, IReadOnlyList<string> arguments)
        {
            if (arguments.SequenceEqual(["--list-devices"]))
                return new StartupChild("  Vulkan0: Integrated (8192 MiB, 7200 MiB free)\n" +
                    "  Vulkan1: Discrete (6144 MiB, 5800 MiB free)\n", exited: true);

            Assert.All(Children, child => Assert.True(child.Disposed));
            var args = arguments.ToList();
            string device = args[args.IndexOf("--device") + 1];
            int port = int.Parse(args[args.IndexOf("--port") + 1]);
            Assert.True(File.Exists(args[args.IndexOf("--api-key-file") + 1]));
            Attempts.Add(device);
            var process = Launch(device, port);
            Children.Add(process);
            return process;
        }

        public IReadOnlyDictionary<string, VulkanDeviceType> GetDeviceTypes() => new Dictionary<string, VulkanDeviceType>
        {
            ["Integrated"] = VulkanDeviceType.IntegratedGpu,
            ["Discrete"] = VulkanDeviceType.DiscreteGpu
        };

        public bool IsOwner(int pid, IPEndPoint server, IPEndPoint client) =>
            pid == StartupChild.ProcessId && IPAddress.IsLoopback(server.Address) && IPAddress.IsLoopback(client.Address);
    }

    private sealed class StartupChild : IChildProcess
    {
        private readonly TaskCompletionSource exit = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public const int ProcessId = 42;
        public int Id => ProcessId;
        public Stream Output { get; }
        public Task Exited => exit.Task;
        public bool Disposed { get; private set; }

        public StartupChild(string log, bool exited = false)
        {
            Output = new MemoryStream(Encoding.UTF8.GetBytes(log));
            if (exited)
                exit.SetResult();
        }

        public void Stop() => exit.TrySetResult();

        public async ValueTask DisposeAsync()
        {
            Stop();
            await Output.DisposeAsync();
            Disposed = true;
        }
    }
}

internal sealed class FakeFactory : IInferenceFactory
{
    public FakeServer Server { get; private set; } = null!;
    public bool DelayFirstExit { get; init; }
    public string? Delta { get; init; }
    public Action? OnFirstStart { get; init; }
    public Task<IInferenceServer> StartAsync(RuntimeSettings settings, string modelPath, CancellationToken cancellation)
    {
        var first = Server is null;
        Server = new FakeServer(DelayFirstExit && first, Delta);
        if (first) OnFirstStart?.Invoke();
        return Task.FromResult<IInferenceServer>(Server);
    }
}

internal sealed class FakeServer(bool delayExit, string? delta) : IInferenceServer
{
    private readonly SlotState[] slots = Enumerable.Repeat(new SlotState(null, false, 4096), 17).ToArray();
    private readonly TaskCompletionSource exited = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly TaskCompletionSource finish = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private int cancelled;
    private int started;
    private bool hideEvidence;
    public int Started => Volatile.Read(ref started);
    public Task Exited => exited.Task;
    public string GpuName => "Test Vulkan GPU";
    public TaskCompletionSource Stopped { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public TaskCompletionSource RecoveryProbe { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public void HideEvidence() => hideEvidence = true;

    public Task<SlotState> SlotAsync(int slot, CancellationToken cancellation)
    {
        cancellation.ThrowIfCancellationRequested();
        if (Volatile.Read(ref cancelled) > 0)
            RecoveryProbe.TrySetResult();
        lock (slots) return Task.FromResult(hideEvidence ? new SlotState(null, false, 4096) : slots[slot]);
    }

    public Task<int> CountTokensAsync(string prompt, CancellationToken cancellation) => Task.FromResult(1);

    public async Task<GenerationResult> GenerateAsync(int slot, Generation generation,
        Func<GenerationDelta, CancellationToken, ValueTask> onDelta, CancellationToken cancellation)
    {
        lock (slots)
        {
            Assert.False(slots[slot].Processing);
            slots[slot] = new(Interlocked.Increment(ref started), true, 4096);
        }
        try
        {
            if (delta is not null)
                await onDelta(new GenerationDelta(delta, 1), cancellation);
            await finish.Task.WaitAsync(cancellation);
            lock (slots) slots[slot] = slots[slot] with { Processing = false };
            return new(1, 1, 1);
        }
        catch (OperationCanceledException)
        {
            Interlocked.Increment(ref cancelled);
            throw;
        }
    }

    public Task WaitForStartsAsync(int count) => UntilAsync(() => Started >= count);
    public Task WaitForCancellationsAsync(int count) => UntilAsync(() => Volatile.Read(ref cancelled) >= count);

    private static async Task UntilAsync(Func<bool> predicate)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        while (!predicate()) await Task.Delay(5, timeout.Token);
    }

    public void Finish() => finish.TrySetResult();
    public void AllowRecovery()
    {
        lock (slots)
            for (int index = 0; index < slots.Length; index++)
                slots[index] = slots[index] with { Processing = false };
    }
    public void Exit() => exited.TrySetResult();
    public void Stop()
    {
        Stopped.TrySetResult();
        if (!delayExit) Exit();
    }
    public ValueTask DisposeAsync() => ValueTask.CompletedTask;
}
