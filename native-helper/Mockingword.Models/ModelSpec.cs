using System.Text.RegularExpressions;

namespace Mockingword.Models;

public sealed record ModelSpec(string Name, Uri Url, long Size, string Sha256);

public static partial class ModelSource
{
    internal const long MaxSize = 9_007_199_254_740_991L;
    [GeneratedRegex(@"\A/pfnet/plamo-3-translate-(0\.8b|2b)-GGUF/resolve/[a-f0-9]{40}/plamo-3-translate-\1-Q4_K_M\.gguf\z",
        RegexOptions.CultureInvariant)]
    private static partial Regex FixedPath();

    public static bool Accepts(ModelSpec model) =>
        IsSha256(model.Sha256) && model.Size is > 0 and <= MaxSize &&
        IsHttps(model.Url) && model.Url.IdnHost == "huggingface.co" &&
        model.Url.Query.Length == 0 && FixedPath().IsMatch(model.Url.AbsolutePath) &&
        string.Equals(model.Name, FixedPath().Match(model.Url.AbsolutePath).Groups[1].Value, StringComparison.OrdinalIgnoreCase);

    internal static bool AllowsRedirect(Uri url) => IsHttps(url) && url.IdnHost is
        "huggingface.co" or "cdn-lfs.huggingface.co" or "cdn-lfs.hf.co" or "cdn-lfs-us-1.huggingface.co"
        or "cas-bridge.xethub.hf.co" or "transfer.xethub.hf.co" or "us.aws.cdn.hf.co";

    private static bool IsHttps(Uri url) => url.IsAbsoluteUri && url.Scheme == "https" &&
        url.IsDefaultPort && url.UserInfo.Length == 0 && url.Fragment.Length == 0;

    public static bool IsSha256(string hash) => hash.Length == 64 &&
        hash.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');
}

public sealed class ModelException : IOException;
public sealed record UploadStart(string? UploadId);
public sealed record ModelLease(string Path, Stream File) : IDisposable
{
    public void Dispose() => File.Dispose();
}

internal sealed class ModelDeadline : IDisposable
{
    private readonly CancellationTokenSource total;
    private readonly CancellationTokenSource stalled = new();
    private readonly CancellationTokenSource linked;
    private readonly ITimer timer;

    public ModelDeadline(TimeProvider clock, CancellationToken cancellation, TimeSpan elapsed = default)
    {
        total = new CancellationTokenSource(TimeSpan.FromMinutes(20) - elapsed > TimeSpan.Zero
            ? TimeSpan.FromMinutes(20) - elapsed : TimeSpan.Zero, clock);
        linked = CancellationTokenSource.CreateLinkedTokenSource(total.Token, stalled.Token, cancellation);
        timer = clock.CreateTimer(_ =>
        {
            try { stalled.Cancel(); }
            catch (ObjectDisposedException) { }
        }, null, TimeSpan.FromSeconds(30), Timeout.InfiniteTimeSpan);
    }

    public CancellationToken Token => linked.Token;
    public void Progress() => timer.Change(TimeSpan.FromSeconds(30), Timeout.InfiniteTimeSpan);

    public void Dispose()
    {
        timer.Dispose();
        linked.Dispose();
        stalled.Dispose();
        total.Dispose();
    }
}
