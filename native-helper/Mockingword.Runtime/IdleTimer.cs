namespace Mockingword.Runtime;

public sealed class IdleTimer(TimeProvider clock)
{
    private readonly object gate = new();
    private int minutes = 10;
    private long? since;

    public void Configure(int value)
    {
        lock (gate) minutes = value;
    }

    public bool Check(bool busy)
    {
        lock (gate)
        {
            if (busy)
            {
                since = null;
                return false;
            }
            since ??= clock.GetTimestamp();
            return minutes > 0 && clock.GetElapsedTime(since.Value) >= TimeSpan.FromMinutes(minutes);
        }
    }
}
