using System.Buffers.Binary;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;

namespace Mockingword.Tests;

internal sealed class Scratch : IDisposable
{
    public string Path { get; } = Directory.CreateTempSubdirectory("mockingword-test-").FullName;
    public void Dispose() => Directory.Delete(Path, recursive: true);
}

internal sealed class TestClock : TimeProvider
{
    private long ticks;
    private readonly List<Timer> timers = [];
    public override long TimestampFrequency => TimeSpan.TicksPerSecond;
    public override long GetTimestamp() => Interlocked.Read(ref ticks);
    public override DateTimeOffset GetUtcNow() => DateTimeOffset.UnixEpoch.AddTicks(GetTimestamp());

    public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
    {
        var timer = new Timer(this, callback, state);
        lock (timers) timers.Add(timer);
        timer.Change(dueTime, period);
        return timer;
    }

    public void Advance(TimeSpan duration)
    {
        Interlocked.Add(ref ticks, duration.Ticks);
        Action[] due;
        lock (timers)
            due = timers.Where(timer => timer.Due <= ticks).Select(timer => timer.Fire()).ToArray();
        foreach (var callback in due) callback();
    }

    private sealed class Timer(TestClock clock, TimerCallback callback, object? state) : ITimer
    {
        private TimeSpan period;
        public long Due { get; private set; } = long.MaxValue;
        public bool Change(TimeSpan due, TimeSpan repeat)
        {
            lock (clock.timers)
            {
                period = repeat;
                Due = due == Timeout.InfiniteTimeSpan ? long.MaxValue : clock.GetTimestamp() + due.Ticks;
                return true;
            }
        }
        public Action Fire()
        {
            Change(period, period);
            return () => callback(state);
        }
        public void Dispose() { lock (clock.timers) clock.timers.Remove(this); }
        public ValueTask DisposeAsync() { Dispose(); return ValueTask.CompletedTask; }
    }
}

internal sealed class FrameInput : MemoryStream
{
    private readonly Channel<byte[]> input = Channel.CreateUnbounded<byte[]>();
    private byte[] current = [];
    private int offset;
    public TaskCompletionSource Waiting { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public void Send(string json)
    {
        byte[] body = Encoding.UTF8.GetBytes(json);
        byte[] frame = new byte[body.Length + 4];
        BinaryPrimitives.WriteInt32LittleEndian(frame, body.Length);
        body.CopyTo(frame, 4);
        Send(frame);
    }

    public void Send(byte[] bytes) => input.Writer.TryWrite(bytes);
    public void End() => input.Writer.TryComplete();

    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
    {
        if (offset == current.Length)
        {
            Waiting.TrySetResult();
            if (!await input.Reader.WaitToReadAsync(cancellationToken))
                return 0;
            current = await input.Reader.ReadAsync(cancellationToken);
            offset = 0;
        }
        int size = Math.Min(current.Length - offset, buffer.Length);
        current.AsMemory(offset, size).CopyTo(buffer);
        offset += size;
        return size;
    }
}

internal class FrameOutput : MemoryStream
{
    private readonly Channel<JsonElement> frames = Channel.CreateUnbounded<JsonElement>();
    private int writers;
    public bool Collided { get; private set; }

    public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
    {
        if (Interlocked.Increment(ref writers) != 1)
            Collided = true;
        try
        {
            await Task.Yield();
            int length = BinaryPrimitives.ReadInt32LittleEndian(buffer.Span);
            Xunit.Assert.Equal(length + 4, buffer.Length);
            using var document = JsonDocument.Parse(buffer[4..]);
            frames.Writer.TryWrite(document.RootElement.Clone());
        }
        finally { Interlocked.Decrement(ref writers); }
    }

    public async Task<JsonElement> NextAsync() =>
        await frames.Reader.ReadAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(5));

    public bool TryNext(out JsonElement frame) => frames.Reader.TryRead(out frame);
}

internal sealed class BlockedOutput : FrameOutput
{
    private int remaining;
    public TaskCompletionSource Blocked { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public TaskCompletionSource Release { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public BlockedOutput(int writesBeforeBlock) => remaining = writesBeforeBlock;

    public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
    {
        if (Interlocked.Decrement(ref remaining) < 0)
        {
            Blocked.TrySetResult();
            await Release.Task;
        }
        await base.WriteAsync(buffer, cancellationToken);
    }
}
