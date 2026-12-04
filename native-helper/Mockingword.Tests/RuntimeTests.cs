using System.Diagnostics;
using System.Text;
using Mockingword.Runtime;
using Xunit;

namespace Mockingword.Tests;

public sealed class RuntimeTests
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
    [InlineData("  Vulkan2: Intel(R) Arc(TM) (8192 MiB, 6000 MiB free)", "Vulkan2", "Intel(R) Arc(TM)")]
    [InlineData("  CUDA0: A GPU (8192 MiB, 6000 MiB free)", null, null)]
    public void ParsesTheSelectedVulkanDevicesName(string line, string? id, string? name)
    {
        var device = LlamaFactory.ParseVulkanDevice(line);
        Assert.Equal(id, device?.Id);
        Assert.Equal(name, device?.Name);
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
