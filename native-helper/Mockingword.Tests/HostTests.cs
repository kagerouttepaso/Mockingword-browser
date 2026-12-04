using System.Text.Json;
using Mockingword.Hosting;
using Mockingword.Models;
using Mockingword.Runtime;
using Xunit;

namespace Mockingword.Tests;

public sealed class HostTests
{
    [Fact]
    public async Task ConcurrentCompletionsUseOneWriterAndTerminateOnce()
    {
        using var output = new FrameOutput();
        await using var host = new HostFixture(output);
        string id = await host.InitializeAsync(8);
        for (int i = 0; i < 8; i++)
            host.Complete(i + 10, id);
        await host.Factory.Server.WaitForStartsAsync(8);
        host.Factory.Server.Finish();
        var replies = new Dictionary<long, List<string>>();
        for (int i = 0; i < 16; i++)
        {
            var frame = await output.NextAsync();
            long requestId = frame.GetProperty("id").GetInt64();
            if (!replies.TryGetValue(requestId, out var sequence))
                replies[requestId] = sequence = [];
            sequence.Add(frame.GetProperty("type").GetString()!);
        }
        Assert.False(output.Collided);
        Assert.Equal(8, replies.Count);
        Assert.All(replies.Values, sequence => Assert.Equal(new[] { "delta", "result" }, sequence));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task InputLimitsReturnBusyForOnlyTheExcessRequest(bool limitBytes)
    {
        using var output = new FrameOutput();
        await using var host = new HostFixture(output);
        string id = await host.InitializeAsync(1);
        int active = limitBytes ? 4 : 64;
        for (int i = 0; i <= active; i++)
            host.Complete(i + 10, id, limitBytes ? 900_000 : 1);
        var received = new List<JsonElement>();
        JsonElement busy;
        do
        {
            busy = await output.NextAsync();
            received.Add(busy);
        }
        while (busy.GetProperty("type").GetString() != "error");
        Assert.Equal(10 + active, busy.GetProperty("id").GetInt64());
        Assert.Equal("busy", busy.GetProperty("data").GetProperty("code").GetString());
        host.Factory.Server.Finish();
        for (int index = received.Count; index < 2 * active + 1; index++)
            received.Add(await output.NextAsync());
        Assert.Equal(active, received.Count(frame => frame.GetProperty("type").GetString() == "result"));
        Assert.Single(received, frame => frame.GetProperty("type").GetString() == "error");
    }

    [Fact]
    public async Task CancelAndEofProceedWhileStdoutCannotWrite()
    {
        using var output = new BlockedOutput(2);
        await using var host = new HostFixture(output);
        string id = await host.InitializeAsync(1);
        host.Complete(10, id);
        host.Complete(11, id);
        await host.Factory.Server.WaitForStartsAsync(2);
        await output.Blocked.Task.WaitAsync(TimeSpan.FromSeconds(5));
        host.Input.Send("""{"v":1,"id":12,"type":"cancel","data":{"targetId":10} }""");
        await host.Factory.Server.WaitForCancellationsAsync(1);
        host.Input.End();
        await host.Factory.Server.Stopped.Task.WaitAsync(TimeSpan.FromSeconds(2));
        await host.Factory.Server.WaitForCancellationsAsync(2);
        output.Release.TrySetResult();
        await host.Done.WaitAsync(TimeSpan.FromSeconds(3));
        var frames = new List<JsonElement>();
        while (output.TryNext(out var frame)) frames.Add(frame);
        var responses = frames.Where(frame => frame.GetProperty("id").GetInt64() == 10).ToArray();
        Assert.Single(responses, frame => frame.GetProperty("type").GetString() == "error");
        Assert.Single(frames, frame => frame.GetProperty("id").GetInt64() == 12);
        Assert.False(output.Collided);
    }

    [Fact]
    public async Task EofClosesJobBeforeBlockedStdoutIsReleased()
    {
        using var output = new BlockedOutput(2);
        await using var host = new HostFixture(output);
        string id = await host.InitializeAsync(1);
        host.Complete(10, id);
        await output.Blocked.Task.WaitAsync(TimeSpan.FromSeconds(5));
        host.Input.End();
        await host.Factory.Server.Stopped.Task.WaitAsync(TimeSpan.FromSeconds(2));
        await host.Done.WaitAsync(TimeSpan.FromSeconds(3));
        output.Release.TrySetResult();
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RequestIdHistoryCompactsRangesAndRejectsDuplicatesOrExcessiveGaps(bool tooManyGaps)
    {
        using var output = new FrameOutput();
        await using var host = new HostFixture(output);
        await host.InitializeAsync(1);
        async Task ReplyAsync(int id)
        {
            host.Input.Send($$"""{"v":1,"id":{{id}},"type":"cancel","data":{"targetId":2} }""");
            var frame = await output.NextAsync();
            Assert.Equal(id, frame.GetProperty("id").GetInt64());
            Assert.Equal("result", frame.GetProperty("type").GetString());
        }

        int invalidId;
        if (tooManyGaps)
        {
            for (int id = 5; id <= 2049; id += 2)
                await ReplyAsync(id);
            invalidId = 2051;
        }
        else
        {
            for (int id = 5; id <= 1100; id++)
                await ReplyAsync(id);
            await ReplyAsync(3);
            await ReplyAsync(4);
            invalidId = 6;
        }
        host.Input.Send($$"""{"v":1,"id":{{invalidId}},"type":"cancel","data":{"targetId":2} }""");
        var fatal = await output.NextAsync();
        Assert.Equal("fatal", fatal.GetProperty("type").GetString());
        Assert.Equal("invalid_request", fatal.GetProperty("data").GetProperty("code").GetString());
    }

    [Fact]
    public async Task RepeatedAbortRequestsWaitForTheSameTransferCleanup()
    {
        using var output = new FrameOutput();
        var files = new BlockingDeleteFiles(".part");
        await using var host = new HostFixture(output, storage: files);
        await host.InitializeAsync(1);
        var model = ModelTests.Spec([1, 2]);
        string upload = (await host.Models.BeginAsync(model, static (_, _, _) => { }, default, default)).UploadId!;
        try
        {
            for (int id = 3; id <= 4; id++)
                host.Input.Send($$"""{"v":1,"id":{{id}},"type":"model.upload.abort","data":{"uploadId":"{{upload}}"} }""");
            await files.Deleting.Task.WaitAsync(TimeSpan.FromSeconds(5));
            host.Input.Send("""{"v":1,"id":5,"type":"cancel","data":{"targetId":2}}""");
            Assert.Equal(5L, (await output.NextAsync()).GetProperty("id").GetInt64());
            var cleanup = host.Models.AbortAsync(upload);
            Assert.Same(cleanup, host.Models.AbortAsync(upload));
            Assert.False(cleanup.IsCompleted);
        }
        finally { files.Release.TrySetResult(); }
        var replies = new[] { await output.NextAsync(), await output.NextAsync() };
        Assert.Equal([3L, 4L], replies.Select(frame => frame.GetProperty("id").GetInt64()).Order());
        Assert.All(replies, frame => Assert.Equal("result", frame.GetProperty("type").GetString()));
        Assert.Equal(1, files.Deletions);
        Assert.False(host.Models.HasUploads);
    }

    [Fact]
    public async Task DeleteBlocksReloadThroughFileRemoval()
    {
        using var output = new FrameOutput();
        var files = new BlockingDeleteFiles(".gguf");
        await using var host = new HostFixture(output, storage: files);
        await host.InitializeAsync(1);
        var old = host.Factory.Server;
        var hash = ModelTests.Spec([1]).Sha256;
        var openingLock = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var allowLock = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        files.BeforeNextLock = () =>
        {
            openingLock.SetResult();
            allowLock.Task.WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult();
        };
        host.Input.Send($$"""{"v":1,"id":3,"type":"model.delete","data":{"sha256":"{{hash}}"} }""");
        try
        {
            await openingLock.Task.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.False(old.Exited.IsCompleted);
            host.Input.Send($$"""{"v":1,"id":4,"type":"runtime.prepare","data":{"sha256":"{{hash}}","parallel":1,"ubatch":512} }""");
            host.Input.Send("""{"v":1,"id":5,"type":"cancel","data":{"targetId":2}}""");
            Assert.Equal(5L, (await output.NextAsync()).GetProperty("id").GetInt64());
            allowLock.SetResult();
            await files.Deleting.Task.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.True(old.Exited.IsCompleted);
            Assert.Same(old, host.Factory.Server);
        }
        finally
        {
            allowLock.TrySetResult();
            files.Release.TrySetResult();
        }
        var replies = new[] { await output.NextAsync(), await output.NextAsync() }
            .ToDictionary(frame => frame.GetProperty("id").GetInt64());
        Assert.Equal("result", replies[3].GetProperty("type").GetString());
        Assert.Equal("model_unavailable", replies[4].GetProperty("data").GetProperty("code").GetString());
        Assert.Same(old, host.Factory.Server);
    }

    [Fact]
    public async Task HelloDoesNotStartRuntimeAndIdleClosesConnection()
    {
        using var output = new FrameOutput();
        var clock = new TestClock();
        await using var host = new HostFixture(output, clock);
        host.Input.Send("""{"v":1,"id":1,"type":"hello","data":{"idleMinutes":1} }""");
        var hello = await output.NextAsync();
        Assert.Equal(16, hello.GetProperty("data").GetProperty("maxParallel").GetInt32());
        Assert.Null(host.Factory.Server);
        for (int minute = 0; minute < 20 && !host.Done.IsCompleted; minute++)
        {
            clock.Advance(TimeSpan.FromMinutes(1));
            await Task.Delay(20);
        }
        var idle = await output.NextAsync();
        Assert.Equal("idle", idle.GetProperty("type").GetString());
        Assert.Equal(0L, idle.GetProperty("id").GetInt64());
    }

    private sealed class HostFixture : IAsyncDisposable
    {
        private readonly Scratch scratch = new();
        private readonly HttpClient http = ModelStore.CreateDownloadClient();
        private readonly FrameOutput output;

        public HostFixture(FrameOutput output, TimeProvider? clock = null, IModelFiles? storage = null)
        {
            this.output = output;
            Models = new ModelStore(scratch.Path, http, clock, storage);
            var runtime = new RuntimeManager(Factory, clock);
            Done = new NativeHost(Input, output, Models, runtime, () => false, "test", clock).RunAsync();
        }

        public FrameInput Input { get; } = new();
        public ModelStore Models { get; }
        public FakeFactory Factory { get; } = new() { Delta = "訳" };
        public Task Done { get; }

        public async Task<string> InitializeAsync(int parallel)
        {
            var model = ModelTests.Spec([1]);
            var upload = (await Models.BeginAsync(model, static (_, _, _) => { }, default, default)).UploadId!;
            await Models.ChunkAsync(upload, 0, [1], default);
            await Models.CommitAsync(upload, default);
            Input.Send("""{"v":1,"id":1,"type":"hello","data":{"idleMinutes":0} }""");
            Assert.Equal(1L, (await output.NextAsync()).GetProperty("id").GetInt64());
            Input.Send($$"""{"v":1,"id":2,"type":"runtime.prepare","data":{"sha256":"{{model.Sha256}}","parallel":{{parallel}},"ubatch":512} }""");
            var response = await output.NextAsync();
            Assert.Equal("result", response.GetProperty("type").GetString());
            Assert.Equal("Test Vulkan GPU", response.GetProperty("data").GetProperty("gpuName").GetString());
            return response.GetProperty("data").GetProperty("runtimeId").GetString()!;
        }

        public void Complete(int requestId, string runtimeId, int size = 1)
        {
            string prompt = new('a', size);
            Input.Send($$"""{"v":1,"id":{{requestId}},"type":"complete","data":{"runtimeId":"{{runtimeId}}","prompt":"{{prompt}}","maxTokens":20,"temperature":0,"stop":[],"cachePrompt":false} }""");
        }

        public async ValueTask DisposeAsync()
        {
            Input.End();
            await Done.WaitAsync(TimeSpan.FromSeconds(5));
            Input.Dispose();
            http.Dispose();
            scratch.Dispose();
        }
    }

    private sealed class BlockingDeleteFiles(string extension) : IModelFiles
    {
        public Action? BeforeNextLock;
        public TaskCompletionSource Deleting { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Release { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public int Deletions { get; private set; }

        public void CreateDirectory(string path) => Directory.CreateDirectory(path);
        public IEnumerable<string> EnumerateParts(string directory) => Directory.EnumerateFiles(directory, "*.part");
        public bool Exists(string path) => File.Exists(path);
        public IDisposable OpenLock(string path)
        {
            Interlocked.Exchange(ref BeforeNextLock, null)?.Invoke();
            return File.Open(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
        }
        public Stream OpenRead(string path) => File.OpenRead(path);
        public Stream OpenPart(string path) => File.Create(path);
        public Task FlushToDiskAsync(Stream file, CancellationToken cancellation) => file.FlushAsync(cancellation);
        public void Place(string source, string destination) => File.Move(source, destination, overwrite: true);

        public void Delete(string path)
        {
            if (Path.GetExtension(path) == extension && File.Exists(path))
            {
                Deletions++;
                Deleting.TrySetResult();
                Release.Task.WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult();
            }
            File.Delete(path);
        }
    }
}
