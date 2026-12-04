using System.Threading.Channels;

namespace Mockingword.Hosting;

internal sealed class Outbox(Stream stdout, Action onBroken, TimeProvider clock)
{
    internal const int Capacity = 4 * 1024 * 1024;
    private const int ControlReserve = 1024 * 1024;
    private readonly object gate = new();
    private readonly Channel<byte[]> frames = Channel.CreateUnbounded<byte[]>(new() { SingleReader = true });
    private TaskCompletionSource space = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private int bytes;

    public bool TryPost(byte[] frame, bool control)
    {
        lock (gate)
        {
            if (bytes + frame.Length > Capacity - (control ? 0 : ControlReserve))
            {
                if (control)
                    onBroken();
                return false;
            }
            if (!frames.Writer.TryWrite(frame))
                return false;
            bytes += frame.Length;
            return true;
        }
    }

    public bool HasDataSpace(int length)
    {
        lock (gate) return bytes + length <= Capacity - ControlReserve;
    }

    public async Task WaitForDataSpaceAsync(int length, CancellationToken cancellation)
    {
        while (true)
        {
            Task next;
            lock (gate)
            {
                if (bytes + length <= Capacity - ControlReserve)
                    return;
                next = space.Task;
            }
            await next.WaitAsync(cancellation);
        }
    }

    public void Finish() => frames.Writer.TryComplete();

    public async Task WriteAsync(CancellationToken cancellation)
    {
        try
        {
            await foreach (var frame in frames.Reader.ReadAllAsync(cancellation))
            {
                using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5), clock);
                using var write = CancellationTokenSource.CreateLinkedTokenSource(cancellation, deadline.Token);
                // 標準出力の実装が取消に応じない場合も書き込み期限は独立して進む。
                await Task.Run(async () =>
                {
                    await stdout.WriteAsync(frame, write.Token);
                    await stdout.FlushAsync(write.Token);
                }).WaitAsync(write.Token);
                lock (gate)
                {
                    bytes -= frame.Length;
                    space.TrySetResult();
                    space = new(TaskCreationOptions.RunContinuationsAsynchronously);
                }
            }
        }
        catch { onBroken(); }
    }
}
