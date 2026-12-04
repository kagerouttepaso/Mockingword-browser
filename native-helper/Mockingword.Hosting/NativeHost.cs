using System.Text;
using System.Text.Json;
using Mockingword.Models;
using Mockingword.Protocol;
using Mockingword.Runtime;

namespace Mockingword.Hosting;

public sealed class NativeHost(Stream input, Stream output, ModelStore models, RuntimeManager runtime,
    Func<bool> openUpdater, string version, TimeProvider? time = null)
{
    private const int RequestLimit = 64;
    private const int RequestIdRangeLimit = 1024;
    private const int InputBudget = 4 * 1024 * 1024;
    private readonly TimeProvider clock = time ?? TimeProvider.System;
    private readonly IdleTimer idle = new(time ?? TimeProvider.System);
    private readonly CancellationTokenSource stopping = new();
    private readonly CancellationTokenSource stopWriter = new();
    private readonly object gate = new();
    private readonly Dictionary<long, Pending> requests = [];
    private readonly List<(long First, long Last)> seen = [];
    private Outbox outbox = null!;
    private int inputBytes;
    private int aborts;
    private bool handshaken;

    public async Task RunAsync(CancellationToken shutdown = default)
    {
        outbox = new Outbox(output, Stop, clock);
        using var onShutdown = shutdown.Register(Stop);
        var writer = Task.Run(() => outbox.WriteAsync(stopWriter.Token));
        var reading = Task.Run(ReadAsync);
        _ = Task.Run(WatchIdleAsync);
        await Task.WhenAny(reading, Task.Delay(Timeout.Infinite, stopping.Token));
        Stop();

        // Job は既に閉じている。通知とファイルの片付けはそれぞれ期限を持つ。
        outbox.Finish();
        using var cleanupLimit = new CancellationTokenSource(TimeSpan.FromSeconds(3), clock);
        var cleanup = Task.Run(async () =>
        {
            await Task.WhenAll(runtime.DisposeAsync().AsTask(), models.DisposeAsync().AsTask());
        });
        try { await writer.WaitAsync(TimeSpan.FromSeconds(1), clock, cleanupLimit.Token); }
        catch (TimeoutException) { _ = stopWriter.CancelAsync(); }
        catch (OperationCanceledException) { }
        try { await cleanup.WaitAsync(cleanupLimit.Token); }
        catch (Exception error) when (error is OperationCanceledException or IOException or UnauthorizedAccessException) { }
    }

    private void Stop()
    {
        runtime.Stop();
        _ = stopping.CancelAsync();
    }

    private async Task ReadAsync()
    {
        try
        {
            using var greeting = new CancellationTokenSource(TimeSpan.FromSeconds(5), clock);
            using var first = CancellationTokenSource.CreateLinkedTokenSource(stopping.Token, greeting.Token);
            while (!stopping.IsCancellationRequested)
            {
                var token = handshaken ? stopping.Token : first.Token;
                var frame = await Framing.ReadAsync(input, token, clock).WaitAsync(token);
                if (frame is null)
                    return;
                Receive(frame.Value.Request, frame.Value.Bytes);
            }
        }
        catch (FrameException error)
        {
            Post(error.Id == 0 ? Response.Error(0, error.Code, "fatal") : Response.Error(error.Id, error.Code));
        }
        catch (OperationCanceledException) { }
        catch (IOException) { }
    }

    private void Receive(Request request, int bytes)
    {
        lock (gate)
        {
            if (stopping.IsCancellationRequested)
                return;
            if (!RememberId(request.Id))
                throw new FrameException(ErrorCode.InvalidRequest);
            if (!handshaken)
            {
                if (request.Type != "hello" || !TryIdleMinutes(request.Data, out int minutes))
                    throw new FrameException(ErrorCode.InvalidRequest);
                idle.Configure(minutes);
                handshaken = true;
                Post(Response.Create(request.Id, "result", new HelloData(1, version, RuntimeSettings.MaxParallel,
                    ["model.delete", "update.open"]), ProtocolJson.Default.HelloData));
                return;
            }

            if (request.Type == "cancel")
            {
                Cancel(request);
                return;
            }
            if (request.Type == "model.upload.abort")
            {
                if (!TryText(request.Data, "uploadId", out var uploadId))
                    Post(Response.Error(request.Id, ErrorCode.InvalidRequest));
                else if (aborts >= RequestLimit)
                    Post(Response.Error(request.Id, ErrorCode.Busy));
                else
                {
                    aborts++;
                    _ = AbortAsync(request.Id, uploadId);
                }
                return;
            }
            if (requests.Count >= RequestLimit || inputBytes + bytes > InputBudget)
            {
                Post(Response.Error(request.Id, ErrorCode.Busy));
                return;
            }

            idle.Check(busy: true);
            var pending = new Pending(request.Id, bytes, clock.GetTimestamp(), stopping.Token);
            requests.Add(request.Id, pending);
            inputBytes += bytes;
            if (request.Type is "runtime.prepare" or "model.delete" or "complete")
                _ = ProcessAsync(request, pending);
            else
                _ = Task.Run(() => ProcessAsync(request, pending));
        }
    }

    private bool RememberId(long id)
    {
        // 欠番や順不同を受け入れつつ、連続する ID は一つの範囲で保持する。
        int next = seen.FindIndex(range => range.Last >= id);
        if (next < 0) next = seen.Count;
        if (next < seen.Count && seen[next].First <= id)
            return false;
        bool joinsPrevious = next > 0 && seen[next - 1].Last + 1 == id;
        bool joinsNext = next < seen.Count && id + 1 == seen[next].First;
        if (joinsPrevious && joinsNext)
        {
            seen[next - 1] = (seen[next - 1].First, seen[next].Last);
            seen.RemoveAt(next);
        }
        else if (joinsPrevious)
            seen[next - 1] = (seen[next - 1].First, id);
        else if (joinsNext)
            seen[next] = (id, seen[next].Last);
        else if (seen.Count < RequestIdRangeLimit)
            seen.Insert(next, (id, id));
        else
            return false;
        return true;
    }

    private static bool TryIdleMinutes(JsonElement data, out int minutes) =>
        TryInt(data, "idleMinutes", 0, 60, out minutes);

    private void Cancel(Request request)
    {
        if (!Property(request.Data, "targetId", out var target) || target.ValueKind != JsonValueKind.Number ||
            !target.TryGetInt64(out long id) || id is <= 0 or > Framing.MaxId)
        {
            Post(Response.Error(request.Id, ErrorCode.InvalidRequest));
            return;
        }
        if (requests.TryGetValue(id, out var pending) && !pending.Terminal)
        {
            pending.Terminal = true;
            Post(Response.Error(id, ErrorCode.Cancelled));
            pending.Cancel();
        }
        Post(Response.Result(request.Id));
    }

    private async Task AbortAsync(long id, string uploadId)
    {
        try
        {
            await models.AbortAsync(uploadId);
            Post(Response.Result(id));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        { Post(Response.Error(id, ErrorCode.ModelUnavailable)); }
        finally
        {
            lock (gate)
            {
                aborts--;
                idle.Check(IsBusy());
            }
        }
    }

    private async Task ProcessAsync(Request request, Pending pending)
    {
        Response reply;
        try
        {
            reply = await ExecuteAsync(request, pending);
        }
        catch (Exception error)
        {
            string code = error switch
            {
                RuntimeStartTimeoutException => ErrorCode.StartTimeout,
                OperationCanceledException when pending.Token.IsCancellationRequested => ErrorCode.Cancelled,
                RuntimeBusyException => ErrorCode.Busy,
                RuntimeExitedException or System.ComponentModel.Win32Exception => ErrorCode.RuntimeExited,
                ContextFullException or ArgumentException or JsonException or FormatException => ErrorCode.InvalidRequest,
                IOException or HttpRequestException or UnauthorizedAccessException or OperationCanceledException => ErrorCode.ModelUnavailable,
                _ => ErrorCode.InvalidRequest
            };
            reply = Response.Error(request.Id, code);
        }

        string? aborted = null;
        lock (gate)
        {
            if (!pending.Terminal && !stopping.IsCancellationRequested)
            {
                pending.Terminal = true;
                Post(reply);
            }
            else if (request.Type == "model.upload.begin" && TryText(reply.Data, "uploadId", out var id))
                aborted = id;
            requests.Remove(request.Id);
            inputBytes -= pending.Bytes;
            idle.Check(IsBusy());
        }
        pending.Dispose();
        if (aborted is not null)
            await models.AbortAsync(aborted);
    }

    private async Task<Response> ExecuteAsync(Request request, Pending pending)
    {
        var data = request.Data;
        var token = pending.Token;
        token.ThrowIfCancellationRequested();
        long id = request.Id;
        Response Invalid() => Response.Error(id, ErrorCode.InvalidRequest);
        Response State(string state, string? uploadId = null, long? offset = null) =>
            Response.Create(id, "result", new ModelState(state, uploadId, offset), ProtocolJson.Default.ModelState);
        void Progress(string stage, long loaded, long total)
        {
            lock (gate)
                if (!pending.Terminal && !stopping.IsCancellationRequested)
                    outbox.TryPost(Framing.Encode(Response.Create(id, "progress", new ProgressData(loaded, total, stage),
                        ProtocolJson.Default.ProgressData)), control: false);
        }

        switch (request.Type)
        {
            case "configure":
                if (!TryIdleMinutes(data, out int minutes)) return Invalid();
                idle.Configure(minutes);
                return Response.Result(id);

            case "model.ensure":
                if (!TryText(data, "source", out var source) || source is not ("opfs" or "download")) return Invalid();
                if (!TryModel(data, out var ensured)) return Response.Error(id, ErrorCode.ModelUnavailable);
                return State(await models.EnsureAsync(ensured, source == "download", Progress, token)
                    ? "ready" : "uploadRequired");

            case "model.upload.begin":
                if (!TryModel(data, out var uploaded)) return Response.Error(id, ErrorCode.ModelUnavailable);
                var begin = await models.BeginAsync(uploaded, Progress, clock.GetElapsedTime(pending.Received), token);
                return begin.UploadId is null ? State("ready") : State("uploading", begin.UploadId, 0);

            case "model.upload.chunk":
                if (!TryText(data, "uploadId", out var uploadId)) return Invalid();
                if (!Property(data, "offset", out var position) || position.ValueKind != JsonValueKind.Number ||
                    !position.TryGetInt64(out long offset) || offset < 0 ||
                    !TryText(data, "bytes", out var encoded) || encoded.Length > (ModelStore.ChunkLimit + 2) / 3 * 4 ||
                    !TryDecodeChunk(encoded, out var bytes))
                {
                    await models.AbortAsync(uploadId);
                    return Invalid();
                }
                long next = await models.ChunkAsync(uploadId, offset, bytes, token);
                return Response.Create(id, "result", new OffsetData(next), ProtocolJson.Default.OffsetData);

            case "model.upload.end":
                if (!TryText(data, "uploadId", out uploadId)) return Invalid();
                await models.CommitAsync(uploadId, token);
                return State("ready");

            case "model.delete":
                if (!TryHash(data, out var hash)) return Invalid();
                await runtime.DeleteModelAsync(hash,
                    (release, cancellation) => models.DeleteAsync(hash, release, cancellation), token);
                return Response.Result(id);

            case "runtime.prepare":
                if (!TryHash(data, out hash) || !TryInt(data, "parallel", 1, RuntimeSettings.MaxParallel, out int parallel) ||
                    !TryInt(data, "ubatch", 128, 2048, out int ubatch))
                    return Invalid();
                var loaded = await runtime.PrepareAsync(new RuntimeSettings(hash, parallel, ubatch), async cancellation =>
                {
                    var lease = await models.OpenVerifiedAsync(hash, cancellation);
                    return new RuntimeModel(lease.Path, lease);
                }, clock.GetElapsedTime(pending.Received), token);
                return Response.Create(id, "result", new RuntimeData(loaded.Id, loaded.Parallel, loaded.LoadMs, loaded.GpuName),
                    ProtocolJson.Default.RuntimeData);

            case "complete":
                if (!TryText(data, "runtimeId", out var runtimeId) || !TryText(data, "prompt", out var prompt) ||
                    !TryInt(data, "maxTokens", 1, 4096, out int maxTokens) ||
                    !Property(data, "temperature", out var temp) || temp.ValueKind != JsonValueKind.Number ||
                    !temp.TryGetDouble(out double temperature) || !double.IsFinite(temperature) || temperature is < 0 or > 2 ||
                    !Property(data, "cachePrompt", out var cache) || cache.ValueKind is not (JsonValueKind.True or JsonValueKind.False) ||
                    !TryStops(data, out var stops))
                    return Invalid();
                var result = await runtime.CompleteAsync(runtimeId, new(prompt, maxTokens, temperature, stops, cache.GetBoolean()),
                    (part, cancellation) => SendDeltaAsync(pending, part, cancellation), token);
                return Response.Create(id, "result", new CompletionData(result.PromptTokens, result.CompletionTokens, result.GenMs),
                    ProtocolJson.Default.CompletionData);

            case "update.open":
                return openUpdater() ? Response.Result(id) : Response.Error(id, ErrorCode.InvalidRequest);

            default:
                return Invalid();
        }
    }

    private async ValueTask SendDeltaAsync(Pending pending, GenerationDelta delta, CancellationToken token)
    {
        using var frames = Framing.DeltaFrames(pending.Id, pending.Seq, delta.Text,
            pending.CompletionTokens, delta.CompletionTokens).GetEnumerator();
        while (true)
        {
            // フレームを組み立てる前に空きを待つ。取消・終端と同じロックで順序を確定する。
            await outbox.WaitForDataSpaceAsync(Framing.BodyLimit + 3, token);
            lock (gate)
            {
                token.ThrowIfCancellationRequested();
                if (pending.Terminal)
                    return;
                if (!outbox.HasDataSpace(Framing.BodyLimit + 3))
                    continue;
                if (!frames.MoveNext())
                    break;
                if (!outbox.TryPost(frames.Current.Frame, control: false))
                    throw new IOException();
                pending.Seq++;
                if (frames.Current.Last)
                    break;
            }
        }
        pending.CompletionTokens = delta.CompletionTokens;
    }

    private void Post(Response reply) => outbox.TryPost(Framing.Encode(reply), control: true);

    private bool IsBusy() => requests.Count != 0 || aborts != 0 || models.HasUploads || runtime.IsBusy;

    private async Task WatchIdleAsync()
    {
        try
        {
            while (!stopping.IsCancellationRequested)
            {
                lock (gate)
                {
                    if (handshaken && idle.Check(IsBusy()))
                    {
                        Post(Response.Create(0, "idle", new EmptyData(), ProtocolJson.Default.EmptyData));
                        Stop();
                        return;
                    }
                }
                await Task.Delay(TimeSpan.FromMilliseconds(100), clock, stopping.Token);
            }
        }
        catch (OperationCanceledException) { }
    }

    private static bool Property(JsonElement data, string name, out JsonElement value)
    {
        value = default;
        return data.ValueKind == JsonValueKind.Object && data.TryGetProperty(name, out value);
    }

    private static bool TryText(JsonElement data, string name, out string value)
    {
        value = string.Empty;
        if (!Property(data, name, out var item) || item.ValueKind != JsonValueKind.String)
            return false;
        value = item.GetString()!;
        return true;
    }

    private static bool TryInt(JsonElement data, string name, int min, int max, out int value)
    {
        value = 0;
        return Property(data, name, out var item) && item.ValueKind == JsonValueKind.Number &&
            item.TryGetInt32(out value) && value >= min && value <= max;
    }

    private static bool TryHash(JsonElement data, out string hash) =>
        TryText(data, "sha256", out hash) && ModelSource.IsSha256(hash);

    private static bool TryModel(JsonElement data, out ModelSpec model)
    {
        model = null!;
        if (!Property(data, "model", out var description) ||
            !TryText(description, "name", out var name) || !TryText(description, "url", out var address) ||
            !Uri.TryCreate(address, UriKind.Absolute, out var url) || !TryHash(description, out var hash) ||
            !Property(description, "size", out var size) || size.ValueKind != JsonValueKind.Number ||
            !size.TryGetInt64(out long length))
            return false;
        model = new ModelSpec(name, url, length, hash);
        return ModelSource.Accepts(model);
    }

    private static bool TryStops(JsonElement data, out string[] stops)
    {
        stops = [];
        if (!Property(data, "stop", out var items) || items.ValueKind != JsonValueKind.Array || items.GetArrayLength() > 16)
            return false;
        stops = new string[items.GetArrayLength()];
        int index = 0;
        foreach (var item in items.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String || item.GetString() is not string text ||
                Encoding.UTF8.GetByteCount(text) > 256)
                return false;
            stops[index++] = text;
        }
        return true;
    }

    private static bool TryDecodeChunk(string encoded, out byte[] bytes)
    {
        bytes = new byte[Math.Min(encoded.Length / 4 * 3, ModelStore.ChunkLimit)];
        if (!Convert.TryFromBase64String(encoded, bytes, out int written) || written == 0)
            return false;
        if (written != bytes.Length)
            Array.Resize(ref bytes, written);
        return true;
    }

    private sealed class Pending(long id, int bytes, long received, CancellationToken shutdown) : IDisposable
    {
        private readonly CancellationTokenSource cancel = CancellationTokenSource.CreateLinkedTokenSource(shutdown);
        private Task? cancellation;
        internal long Id { get; } = id;
        internal int Bytes { get; } = bytes;
        internal long Received { get; } = received;
        internal CancellationToken Token => cancel.Token;
        internal bool Terminal { get; set; }
        internal int Seq { get; set; } = 1;
        internal int? CompletionTokens { get; set; }
        internal void Cancel() => cancellation = cancel.CancelAsync();
        public void Dispose()
        {
            if (cancellation is null || cancellation.IsCompleted)
                cancel.Dispose();
            else
                _ = cancellation.ContinueWith(_ => cancel.Dispose(), TaskScheduler.Default);
        }
    }
}
