using System.Net;
using System.Security.Cryptography;
using Mockingword.Models;
using Xunit;

namespace Mockingword.Tests;

public sealed class ModelTests
{
    internal const string ModelUrl = "https://huggingface.co/pfnet/plamo-3-translate-0.8b-GGUF/resolve/e10c327b7a7ce84ffc427cb4b09360b781429fda/plamo-3-translate-0.8b-Q4_K_M.gguf";
    internal static ModelSpec Spec(byte[] body) =>
        new("0.8B", new Uri(ModelUrl), body.Length, Convert.ToHexStringLower(SHA256.HashData(body)));
    private static void Progress(string _, long __, long ___) { }

    [Fact]
    public async Task UploadVerifiesAndAtomicallyCommits_WithLeaseAndDeletion()
    {
        using var scratch = new Scratch();
        using var http = ModelStore.CreateDownloadClient();
        await using var store = new ModelStore(scratch.Path, http);
        var model = Spec([1, 2, 3, 4]);
        Assert.False(await store.EnsureAsync(model, false, Progress, default));
        var id = (await store.BeginAsync(model, Progress, default, default)).UploadId!;
        Assert.Equal(2, await store.ChunkAsync(id, 0, [1, 2], default));
        Assert.Empty(Directory.GetFiles(scratch.Path, "*.gguf"));
        Assert.Equal(4, await store.ChunkAsync(id, 2, [3, 4], default));
        await store.CommitAsync(id, default);
        Assert.Equal(new byte[] { 1, 2, 3, 4 }, await File.ReadAllBytesAsync(
            Path.Combine(scratch.Path, model.Sha256 + ".gguf")));
        Assert.Null((await store.BeginAsync(model, Progress, default, default)).UploadId);
        var lease = await store.OpenVerifiedAsync(model.Sha256, default);
        var deletion = store.DeleteAsync(model.Sha256, _ => Task.CompletedTask, default);
        Assert.False(deletion.IsCompleted);
        lease.Dispose();
        await deletion.WaitAsync(TimeSpan.FromSeconds(3));
        Assert.Empty(Directory.GetFiles(scratch.Path, "*.gguf"));
    }

    [Fact]
    public async Task DiscardsWrongShaAndUnexpectedOffset()
    {
        using var scratch = new Scratch();
        using var http = ModelStore.CreateDownloadClient();
        await using var store = new ModelStore(scratch.Path, http);
        var model = Spec([1]);
        var id = (await store.BeginAsync(model, Progress, default, default)).UploadId!;
        await store.ChunkAsync(id, 0, [2], default);
        await Assert.ThrowsAsync<ModelException>(() => store.CommitAsync(id, default));
        Assert.Empty(Directory.GetFiles(scratch.Path, "*.part"));
        id = (await store.BeginAsync(model, Progress, default, default)).UploadId!;
        await Assert.ThrowsAsync<ModelException>(() => store.ChunkAsync(id, 1, [1], default));
        Assert.Empty(Directory.GetFiles(scratch.Path, "*.part"));
        Assert.Empty(Directory.GetFiles(scratch.Path, "*.gguf"));
    }

    [Fact]
    public async Task LostAckEofAndNextStartupCleanOnlyUnownedParts()
    {
        using var scratch = new Scratch();
        using var http = ModelStore.CreateDownloadClient();
        await using var second = new ModelStore(scratch.Path, http);
        var first = new ModelStore(scratch.Path, http);
        var model = Spec([2, 3]);
        string part = Path.Combine(scratch.Path, model.Sha256 + ".part");
        var id = (await first.BeginAsync(model, Progress, default, default)).UploadId!;
        await first.ChunkAsync(id, 0, [2], default);
        second.CleanInterruptedUploads();
        Assert.True(File.Exists(part));
        await first.DisposeAsync();
        Assert.False(File.Exists(part));
        File.WriteAllBytes(part, [2]); // ホストを強制終了して残った未確定ファイルを再現する。
        second.CleanInterruptedUploads();
        Assert.False(File.Exists(part));
        Assert.False(await second.EnsureAsync(model, false, Progress, default));
    }

    [Fact]
    public async Task UploadHasOneDeadlineFromBeginThroughCommit()
    {
        using var scratch = new Scratch();
        using var http = ModelStore.CreateDownloadClient();
        var clock = new TestClock();
        await using var store = new ModelStore(scratch.Path, http, clock);
        var model = Spec([1, 2]);
        var id = (await store.BeginAsync(model, Progress, TimeSpan.FromMinutes(19.9), default)).UploadId!;
        await store.ChunkAsync(id, 0, [1], default);
        clock.Advance(TimeSpan.FromSeconds(7));
        var exception = await Record.ExceptionAsync(() => store.CommitAsync(id, default));
        Assert.True(exception is OperationCanceledException or ModelException);
        await store.AbortAsync(id);
        Assert.Empty(Directory.GetFiles(scratch.Path, "*.part"));
    }

    [Theory]
    [InlineData("https://cdn-lfs.hf.co/asset", true)]
    [InlineData("https://us.aws.cdn.hf.co/asset", true)]
    [InlineData("https://cdn-lfs.hf.co.example.test/asset", false)]
    [InlineData("http://cdn-lfs.hf.co/asset", false)]
    public async Task DownloadChecksRedirectAndHash(string redirect, bool valid)
    {
        using var scratch = new Scratch();
        var handler = new DownloadHandler(new Uri(redirect));
        using var http = new HttpClient(handler);
        await using var store = new ModelStore(scratch.Path, http);
        var model = Spec([7, 8]);
        Assert.True(ModelSource.Accepts(model));
        if (valid)
        {
            var progress = new List<long>();
            Assert.True(await store.EnsureAsync(model, true, (_, loaded, _) => progress.Add(loaded), default));
            Assert.Equal(new long[] { 2 }, progress);
        }
        else
            await Assert.ThrowsAsync<ModelException>(() => store.EnsureAsync(model, true, Progress, default));
        Assert.Equal(valid ? 2 : 1, handler.Calls);
    }

    [Fact]
    public async Task CorruptModelReportsVerificationAndDownloadAsSeparateStages()
    {
        using var scratch = new Scratch();
        using var http = new HttpClient(new DownloadHandler(new Uri("https://cdn-lfs.hf.co/asset")));
        await using var store = new ModelStore(scratch.Path, http);
        var model = Spec([7, 8]);
        var path = Path.Combine(scratch.Path, model.Sha256 + ".gguf");
        await File.WriteAllBytesAsync(path, [0, 0]);
        var progress = new List<(string Stage, long Loaded, long Total)>();

        Assert.True(await store.EnsureAsync(model, true, (stage, loaded, total) =>
            progress.Add((stage, loaded, total)), default));

        Assert.Equal([("verify", 2L, 2L), ("download", 2L, 2L)], progress);
        Assert.Equal(new byte[] { 7, 8 }, await File.ReadAllBytesAsync(path));
    }

    private sealed class DownloadHandler(Uri target) : HttpMessageHandler
    {
        public int Calls { get; private set; }
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Assert.False(request.Headers.Contains("Cookie"));
            Assert.Null(request.Headers.Authorization);
            Calls++;
            return Task.FromResult(Calls == 1
                ? new HttpResponseMessage(HttpStatusCode.Found) { Headers = { Location = target } }
                : new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent([7, 8]) });
        }
    }
}
