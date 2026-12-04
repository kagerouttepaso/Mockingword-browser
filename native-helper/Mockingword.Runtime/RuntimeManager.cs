namespace Mockingword.Runtime;

public sealed record RuntimeSettings(string Sha256, int Parallel, int Ubatch)
{
    public const int MaxParallel = 16;
    public const int SlotContext = 4096;
    public int SlotCount => Parallel + 1;
}
public sealed record RuntimeModel(string Path, IDisposable Lease);
public sealed record RuntimeInfo(string Id, int Parallel, long LoadMs, string? GpuName);
public sealed record Generation(string Prompt, int MaxTokens, double Temperature, string[] Stop, bool CachePrompt);
public sealed record GenerationDelta(string Text, int? CompletionTokens);
public sealed record GenerationResult(int? PromptTokens, int? CompletionTokens, long GenMs);
public readonly record struct SlotState(int? TaskId, bool Processing, int Context);
public sealed class RuntimeBusyException : Exception;
public sealed class RuntimeExitedException : Exception;
public sealed class RuntimeStartTimeoutException : TimeoutException;
public sealed class ContextFullException : Exception;

public interface IInferenceServer : IAsyncDisposable
{
    Task Exited { get; }
    string? GpuName { get; }
    void Stop();
    Task<SlotState> SlotAsync(int slot, CancellationToken cancellation);
    Task<int> CountTokensAsync(string prompt, CancellationToken cancellation);
    Task<GenerationResult> GenerateAsync(int slot, Generation generation,
        Func<GenerationDelta, CancellationToken, ValueTask> delta, CancellationToken cancellation);
}

public interface IInferenceFactory
{
    Task<IInferenceServer> StartAsync(RuntimeSettings settings, string modelPath, CancellationToken cancellation);
}

public sealed class RuntimeManager(IInferenceFactory factory, TimeProvider? time = null) : IAsyncDisposable
{
    private readonly TimeProvider clock = time ?? TimeProvider.System;
    private readonly SemaphoreSlim transitions = new(1);
    private readonly object gate = new();
    private readonly CancellationTokenSource lifetime = new();
    private Session? current;

    public bool IsBusy
    {
        get { lock (gate) return current?.Active > 0; }
    }

    public async Task<RuntimeInfo> PrepareAsync(RuntimeSettings settings,
        Func<CancellationToken, Task<RuntimeModel>> openModel, TimeSpan elapsed, CancellationToken cancellation)
    {
        if (elapsed >= TimeSpan.FromSeconds(120))
            throw new RuntimeStartTimeoutException();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(120) - elapsed, clock);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellation, lifetime.Token, timeout.Token);
        long start = clock.GetTimestamp();
        var token = linked.Token;
        try
        {
            await transitions.WaitAsync(token);
            try
            {
                Session? old;
                lock (gate)
                {
                    old = current;
                    if (old is { Accepting: true } && old.Settings == settings && !old.Server.Exited.IsCompleted)
                        return old.Info;
                    if (old is not null)
                        old.Accepting = false;
                }
                await Task.Yield();
                if (old is not null)
                {
                    try { await old.Drained.Task.WaitAsync(TimeSpan.FromSeconds(5), clock, token); }
                    catch (TimeoutException) { }
                    finally { old.Stop(); }
                    await old.Shutdown.WaitAsync(token);
                }
                token.ThrowIfCancellationRequested();
                var model = await openModel(token);
                Session? session = null;
                try
                {
                    var server = await factory.StartAsync(settings, model.Path, token);
                    var info = new RuntimeInfo(Guid.NewGuid().ToString("N"), settings.Parallel,
                        (long)(clock.GetElapsedTime(start) + elapsed).TotalMilliseconds, server.GpuName);
                    session = new Session(settings, info, server, model.Lease);
                    lock (gate)
                    {
                        current = session;
                        if (token.IsCancellationRequested)
                            session.Accepting = false;
                        token.ThrowIfCancellationRequested();
                    }
                    _ = MonitorExitAsync(session);
                    return info;
                }
                catch
                {
                    if (session is null)
                        model.Lease.Dispose();
                    else
                        session.Stop();
                    throw;
                }
            }
            finally { transitions.Release(); }
        }
        catch (OperationCanceledException) when (timeout.IsCancellationRequested && !cancellation.IsCancellationRequested)
        { throw new RuntimeStartTimeoutException(); }
    }

    public async Task<GenerationResult> CompleteAsync(string id, Generation generation,
        Func<GenerationDelta, CancellationToken, ValueTask> delta, CancellationToken cancellation)
    {
        Session session;
        lock (gate)
        {
            if (current is null || current.Info.Id != id || current.Server.Exited.IsCompleted)
                throw new RuntimeExitedException();
            if (!current.Accepting)
                throw new RuntimeBusyException();
            session = current;
            if (session.Active++ == 0)
                session.Drained = new(TaskCreationOptions.RunContinuationsAsynchronously);
        }

        await Task.Yield();
        using var admitted = CancellationTokenSource.CreateLinkedTokenSource(cancellation, session.Token);
        int slot = -1;
        try
        {
            await session.Available.WaitAsync(admitted.Token);
            lock (gate) slot = session.Free.Dequeue();
            return await GenerateAsync(session, slot, generation, delta, admitted.Token, cancellation);
        }
        catch (OperationCanceledException) when (session.Token.IsCancellationRequested && !cancellation.IsCancellationRequested)
        { throw new RuntimeExitedException(); }
        finally
        {
            lock (gate)
            {
                if (slot >= 0)
                {
                    session.Free.Enqueue(slot);
                    session.Available.Release();
                }
                if (--session.Active == 0)
                    session.Drained.TrySetResult();
            }
        }
    }

    private async Task<GenerationResult> GenerateAsync(Session session, int slot, Generation request,
        Func<GenerationDelta, CancellationToken, ValueTask> delta, CancellationToken admitted, CancellationToken user)
    {
        using var total = new CancellationTokenSource(TimeSpan.FromSeconds(180), clock);
        using var stalled = new CancellationTokenSource();
        using var watchdog = clock.CreateTimer(_ =>
        {
            try { stalled.Cancel(); }
            catch (ObjectDisposedException) { }
        }, null, TimeSpan.FromSeconds(30), Timeout.InfiniteTimeSpan);
        using var work = CancellationTokenSource.CreateLinkedTokenSource(admitted, total.Token, stalled.Token);
        var token = work.Token;
        bool sent = false;
        SlotState baseline = default;
        try
        {
            do
            {
                baseline = await session.Server.SlotAsync(slot, token);
                if (baseline.Processing)
                    await Task.Delay(TimeSpan.FromMilliseconds(25), clock, token);
            } while (baseline.Processing);
            int promptTokens = await session.Server.CountTokensAsync(request.Prompt, token);
            if (promptTokens + request.MaxTokens >= baseline.Context)
                throw new ContextFullException();
            token.ThrowIfCancellationRequested();
            sent = true;
            return await session.Server.GenerateAsync(slot, request, async (part, flush) =>
            {
                watchdog.Change(TimeSpan.FromSeconds(30), Timeout.InfiniteTimeSpan);
                await delta(part, flush);
            }, token);
        }
        catch (OperationCanceledException) when (user.IsCancellationRequested)
        {
            if (sent && !session.Token.IsCancellationRequested)
                await RecoverAsync(session, slot, baseline);
            throw;
        }
        catch (ContextFullException) { throw; }
        catch
        {
            session.Stop();
            throw new RuntimeExitedException();
        }
    }

    private async Task RecoverAsync(Session session, int slot, SlotState baseline)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5), clock);
        using var recovery = CancellationTokenSource.CreateLinkedTokenSource(timeout.Token, session.Token);
        try
        {
            while (true)
            {
                var observed = await session.Server.SlotAsync(slot, recovery.Token);
                // b12144 は、空きスロットにも直前のタスク ID を保持する。
                if (!observed.Processing && observed.TaskId is int task && task != baseline.TaskId)
                    return;
                await Task.Delay(TimeSpan.FromMilliseconds(50), clock, recovery.Token);
            }
        }
        catch { session.Stop(); }
    }

    private async Task MonitorExitAsync(Session session)
    {
        await session.Server.Exited;
        session.Stop();
    }

    public async Task DeleteModelAsync(string sha256, Func<Func<CancellationToken, Task>, CancellationToken, Task> delete,
        CancellationToken cancellation)
    {
        await transitions.WaitAsync(cancellation);
        try
        {
            await Task.Yield();
            // 同じ順序で実行状態の排他とモデルファイルのロックを取る。
            await delete(async token =>
            {
                Session? old;
                lock (gate)
                {
                    old = current;
                    if (old?.Settings.Sha256 != sha256)
                        return;
                    old.Accepting = false;
                    old.Stop();
                }
                await old.Shutdown.WaitAsync(token);
            }, cancellation);
        }
        finally { transitions.Release(); }
    }

    public void Stop()
    {
        _ = lifetime.CancelAsync();
        lock (gate) current?.Stop();
    }

    public async ValueTask DisposeAsync()
    {
        Stop();
        await transitions.WaitAsync();
        try
        {
            if (current is { } old)
                await old.Shutdown;
        }
        finally { transitions.Release(); }
    }

    private sealed class Session
    {
        private readonly CancellationTokenSource disconnected = new();
        private readonly TaskCompletionSource shutdown = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly IDisposable lease;
        private int stopped;

        public Session(RuntimeSettings settings, RuntimeInfo info, IInferenceServer server, IDisposable lease)
        {
            Settings = settings;
            Info = info;
            Server = server;
            this.lease = lease;
            Free = new Queue<int>(Enumerable.Range(0, settings.SlotCount));
            Available = new SemaphoreSlim(settings.SlotCount);
            Drained.TrySetResult();
        }

        public RuntimeSettings Settings { get; }
        public RuntimeInfo Info { get; }
        public IInferenceServer Server { get; }
        public Task Shutdown => shutdown.Task;
        public CancellationToken Token => disconnected.Token;
        public Queue<int> Free { get; }
        public SemaphoreSlim Available { get; }
        public bool Accepting { get; set; } = true;
        public int Active { get; set; }
        public TaskCompletionSource Drained { get; set; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public void Stop()
        {
            if (Interlocked.Exchange(ref stopped, 1) != 0)
                return;
            _ = disconnected.CancelAsync();
            Server.Stop();
            _ = CloseAsync();
        }

        private async Task CloseAsync()
        {
            try
            {
                await Server.Exited;
                await Server.DisposeAsync();
                lease.Dispose();
                shutdown.TrySetResult();
            }
            catch (Exception error)
            {
                lease.Dispose();
                shutdown.TrySetException(error);
            }
        }
    }
}
