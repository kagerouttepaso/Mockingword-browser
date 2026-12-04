using System.Buffers;
using System.Collections.Concurrent;
using System.Net;
using System.Security.Cryptography;

namespace Mockingword.Models;

public sealed class ModelStore(string directory, HttpClient http, TimeProvider? time = null,
    IModelFiles? storage = null) : IAsyncDisposable
{
    public const int ChunkLimit = 512 * 1024;
    private readonly IModelFiles files = storage ?? new DiskModelFiles();
    private readonly TimeProvider clock = time ?? TimeProvider.System;
    private readonly ConcurrentDictionary<string, Upload> uploads = new();
    private readonly CancellationTokenSource stopping = new();
    public bool HasUploads => !uploads.IsEmpty;

    public static HttpClient CreateDownloadClient() => new(new SocketsHttpHandler
    {
        AllowAutoRedirect = false, UseCookies = false, Credentials = null
    }) { Timeout = Timeout.InfiniteTimeSpan };

    public void CleanInterruptedUploads()
    {
        files.CreateDirectory(directory);
        foreach (string file in files.EnumerateParts(directory))
        {
            string hash = Path.GetFileNameWithoutExtension(file);
            if (!ModelSource.IsSha256(hash))
                continue;
            try
            {
                using var owner = OpenLock(hash);
                files.Delete(file);
            }
            catch (IOException) { } // 別プロセスによる転送はロックで保護される。
        }
    }

    public async Task<bool> EnsureAsync(ModelSpec model, bool download, Action<string, long, long> progress,
        CancellationToken cancellation)
    {
        if (!ModelSource.Accepts(model))
            throw new ModelException();
        using var deadline = new ModelDeadline(clock, cancellation);
        using var owner = await LockAsync(model.Sha256, deadline.Token);
        if (await VerifyAsync(model, deadline, (done, total) => progress("verify", done, total)))
            return true;
        if (!download)
            return false;

        string part = PartPath(model.Sha256);
        try
        {
            using var response = await DownloadAsync(model.Url, deadline.Token);
            if (response.Content.Headers.ContentLength is long length && length != model.Size)
                throw new ModelException();
            await using var content = await response.Content.ReadAsStreamAsync(deadline.Token);
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            await using (var file = files.OpenPart(part))
            {
                long size = await CopyAsync(content, file, hash, model.Size, deadline,
                    (done, total) => progress("download", done, total));
                Check(model, size, hash);
                await files.FlushToDiskAsync(file, deadline.Token);
            }
            Place(model, part, deadline.Token);
            return true;
        }
        finally
        {
            files.Delete(part);
        }
    }

    public async Task<UploadStart> BeginAsync(ModelSpec model, Action<string, long, long> progress,
        TimeSpan elapsed, CancellationToken cancellation)
    {
        if (!ModelSource.Accepts(model))
            throw new ModelException();
        var life = new ModelDeadline(clock, stopping.Token, elapsed);
        using var request = CancellationTokenSource.CreateLinkedTokenSource(life.Token, cancellation);
        IDisposable? owner = null;
        Upload? upload = null;
        try
        {
            owner = await LockAsync(model.Sha256, request.Token);
            using var inspection = new ModelDeadline(clock, request.Token, elapsed);
            void Report(long done, long total)
            {
                life.Progress();
                progress("verify", done, total);
            }
            if (await VerifyAsync(model, inspection, Report))
                return new(null);
            request.Token.ThrowIfCancellationRequested();

            string id = Guid.NewGuid().ToString("N");
            string part = PartPath(model.Sha256);
            upload = new Upload(model, id, part, owner, files.OpenPart(part), life, AbortUploadAsync);
            upload.Gate.Wait();
            try
            {
                uploads[id] = upload;
                upload.Expiration = life.Token.Register(() => _ = AbortAsync(id));
            }
            finally { upload.Gate.Release(); }
            return new(id);
        }
        finally
        {
            if (upload is null)
            {
                owner?.Dispose();
                life.Dispose();
            }
        }
    }

    public async Task<long> ChunkAsync(string id, long offset, byte[] bytes, CancellationToken cancellation)
    {
        var upload = Find(id);
        using var request = CancellationTokenSource.CreateLinkedTokenSource(cancellation, upload.Token);
        await upload.Gate.WaitAsync(request.Token);
        try
        {
            if (upload.Closed || offset != upload.Offset || bytes.Length is <= 0 or > ChunkLimit ||
                bytes.Length > upload.Model.Size - offset)
                throw new ModelException();
            await upload.File.WriteAsync(bytes, request.Token);
            upload.Hash.AppendData(bytes);
            upload.Offset += bytes.Length;
            upload.Life.Progress();
            return upload.Offset;
        }
        catch
        {
            Close(upload);
            throw;
        }
        finally
        {
            upload.Gate.Release();
        }
    }

    public async Task CommitAsync(string id, CancellationToken cancellation)
    {
        var upload = Find(id);
        using var request = CancellationTokenSource.CreateLinkedTokenSource(cancellation, upload.Token);
        await upload.Gate.WaitAsync(request.Token);
        try
        {
            if (upload.Closed)
                throw new ModelException();
            Check(upload.Model, upload.Offset, upload.Hash);
            await files.FlushToDiskAsync(upload.File, request.Token);
            await upload.File.DisposeAsync();
            Place(upload.Model, upload.Part, request.Token);
        }
        finally
        {
            try { Close(upload); }
            finally { upload.Gate.Release(); }
        }
    }

    public Task AbortAsync(string id) =>
        uploads.TryGetValue(id, out var upload) ? upload.AbortTask.Value : Task.CompletedTask;

    private async Task AbortUploadAsync(Upload upload)
    {
        upload.Abort();
        await upload.Gate.WaitAsync();
        try { Close(upload); }
        finally { upload.Gate.Release(); }
    }

    public async Task<ModelLease> OpenVerifiedAsync(string hash, CancellationToken cancellation)
    {
        using var deadline = new ModelDeadline(clock, cancellation);
        using var owner = await LockAsync(hash, deadline.Token);
        string path = ModelPath(hash);
        var file = files.OpenRead(path);
        try
        {
            if (file.Length is <= 0 or > ModelSource.MaxSize ||
                !await VerifyFileAsync(file, file.Length, hash, deadline, static (_, _) => { }))
                throw new ModelException();
            return new(path, file);
        }
        catch
        {
            await file.DisposeAsync();
            throw;
        }
    }

    public async Task DeleteAsync(string hash, Func<CancellationToken, Task> release, CancellationToken cancellation)
    {
        using var deadline = new ModelDeadline(clock, cancellation);
        using var owner = await LockAsync(hash, deadline.Token);
        await release(deadline.Token);
        // 読み込み中の別プロセスが共有削除を許していなければ、解放まで待つ。
        while (true)
        {
            deadline.Token.ThrowIfCancellationRequested();
            try { files.Delete(ModelPath(hash)); break; }
            catch (IOException error) when ((error.HResult & 0xffff) is 32 or 33)
            { await Task.Delay(TimeSpan.FromMilliseconds(100), clock, deadline.Token); }
        }
    }

    public async ValueTask DisposeAsync()
    {
        await stopping.CancelAsync();
        await Task.WhenAll(uploads.Keys.Select(AbortAsync));
        stopping.Dispose();
    }

    private Upload Find(string id) => uploads.TryGetValue(id, out var upload) ? upload : throw new ModelException();

    private void Close(Upload upload)
    {
        if (upload.Closed)
            return;
        upload.Closed = true;
        try
        {
            upload.File.Dispose();
            files.Delete(upload.Part);
        }
        finally
        {
            upload.Owner.Dispose();
            upload.Expiration.Dispose();
            upload.Hash.Dispose();
            upload.Life.Dispose();
            upload.DisposeAbort();
            uploads.TryRemove(upload.Id, out _);
        }
    }

    private async Task<HttpResponseMessage> DownloadAsync(Uri url, CancellationToken cancellation)
    {
        for (int redirects = 0; redirects <= 5; redirects++)
        {
            if (!ModelSource.AllowsRedirect(url))
                break;
            var response = await http.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, cancellation);
            if (response.StatusCode == HttpStatusCode.OK)
                return response;
            using (response)
            {
                if ((int)response.StatusCode is not (301 or 302 or 303 or 307 or 308) ||
                    response.Headers.Location is not { } target)
                    break;
                url = new Uri(url, target);
            }
        }
        throw new ModelException();
    }

    private async Task<bool> VerifyAsync(ModelSpec model, ModelDeadline deadline, Action<long, long> progress)
    {
        if (!files.Exists(ModelPath(model.Sha256)))
            return false;
        await using var file = files.OpenRead(ModelPath(model.Sha256));
        return await VerifyFileAsync(file, model.Size, model.Sha256, deadline, progress);
    }

    private static async Task<bool> VerifyFileAsync(Stream file, long expectedSize, string expectedHash, ModelDeadline deadline,
        Action<long, long> progress)
    {
        if (file.Length != expectedSize)
            return false;
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        long size = await CopyAsync(file, Stream.Null, hash, expectedSize, deadline, progress);
        return size == expectedSize && HashMatches(expectedHash, hash);
    }

    private static async Task<long> CopyAsync(Stream input, Stream output, IncrementalHash hash, long limit,
        ModelDeadline deadline, Action<long, long> progress)
    {
        byte[] buffer = ArrayPool<byte>.Shared.Rent(ChunkLimit);
        try
        {
            long size = 0;
            int read;
            while ((read = await input.ReadAsync(buffer.AsMemory(0, ChunkLimit), deadline.Token)) != 0)
            {
                size += read;
                if (size > limit)
                    throw new ModelException();
                await output.WriteAsync(buffer.AsMemory(0, read), deadline.Token);
                hash.AppendData(buffer, 0, read);
                deadline.Progress();
                progress(size, limit);
            }
            return size;
        }
        finally { ArrayPool<byte>.Shared.Return(buffer); }
    }

    private static void Check(ModelSpec model, long size, IncrementalHash hash)
    {
        if (size != model.Size || !HashMatches(model.Sha256, hash))
            throw new ModelException();
    }

    private static bool HashMatches(string expected, IncrementalHash hash) =>
        string.Equals(Convert.ToHexStringLower(hash.GetHashAndReset()), expected, StringComparison.Ordinal);

    private void Place(ModelSpec model, string part, CancellationToken cancellation)
    {
        cancellation.ThrowIfCancellationRequested();
        files.Place(part, ModelPath(model.Sha256));
    }

    private string ModelPath(string hash) => Path.Combine(directory, hash + ".gguf");
    private string PartPath(string hash) => Path.Combine(directory, hash + ".part");
    private IDisposable OpenLock(string hash)
    {
        if (!ModelSource.IsSha256(hash))
            throw new ModelException();
        return files.OpenLock(Path.Combine(directory, hash + ".lock"));
    }

    private async Task<IDisposable> LockAsync(string hash, CancellationToken cancellation)
    {
        files.CreateDirectory(directory);
        while (true)
        {
            cancellation.ThrowIfCancellationRequested();
            try { return OpenLock(hash); }
            catch (IOException error) when ((error.HResult & 0xffff) is 32 or 33)
            { await Task.Delay(TimeSpan.FromMilliseconds(50), clock, cancellation); }
        }
    }

    private sealed class Upload
    {
        private readonly CancellationTokenSource abort;

        public Upload(ModelSpec model, string id, string part, IDisposable owner, Stream file, ModelDeadline life,
            Func<Upload, Task> cleanup)
        {
            File = file;
            abort = CancellationTokenSource.CreateLinkedTokenSource(life.Token);
            Token = abort.Token;
            Model = model;
            Id = id;
            Part = part;
            Owner = owner;
            Life = life;
            AbortTask = new(() => Task.Run(() => cleanup(this)));
        }

        public ModelSpec Model { get; }
        public string Id { get; }
        public string Part { get; }
        public IDisposable Owner { get; }
        public ModelDeadline Life { get; }
        public Lazy<Task> AbortTask { get; }
        public CancellationToken Token { get; }
        public Stream File { get; }
        public IncrementalHash Hash { get; } = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        public SemaphoreSlim Gate { get; } = new(1);
        public CancellationTokenRegistration Expiration { get; set; }
        public long Offset { get; set; }
        public bool Closed { get; set; }

        public void Abort()
        {
            try { abort.Cancel(); }
            catch (ObjectDisposedException) { }
        }
        public void DisposeAbort() => abort.Dispose();
    }
}
