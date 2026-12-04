using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace Mockingword.Runtime;

public sealed partial class LlamaFactory(string executable, string keyDirectory,
    IChildLauncher launcher, ILoopbackOwner owner) : IInferenceFactory
{
    public async Task<IInferenceServer> StartAsync(RuntimeSettings settings, string modelPath,
        CancellationToken cancellation)
    {
        var (device, gpuName) = await FindDeviceAsync(cancellation);
        using var identity = WindowsIdentity.GetCurrent();
        var user = identity.User ?? throw new RuntimeExitedException();
        var security = new FileSecurity();
        security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        security.AddAccessRule(new FileSystemAccessRule(user, FileSystemRights.FullControl, AccessControlType.Allow));
        Directory.CreateDirectory(keyDirectory);
        string key = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        var keyFile = new FileInfo(Path.Combine(keyDirectory, Guid.NewGuid().ToString("N") + ".key"));
        bool keyRemoved = false;
        try
        {
            await using (var file = keyFile.Create(FileMode.CreateNew, FileSystemRights.Write, FileShare.None,
                4096, FileOptions.Asynchronous, security))
            {
                await file.WriteAsync(Encoding.ASCII.GetBytes(key + "\n"), cancellation);
            }

            while (true)
            {
                cancellation.ThrowIfCancellationRequested();
                int port = ChoosePort();
                var child = launcher.Start(executable,
                [
                    "-m", modelPath, "--device", device, "-ngl", "all",
                    "--host", "127.0.0.1", "--port", port.ToString(),
                    "--api-key-file", keyFile.FullName, "--no-ui", "--no-ui-mcp-proxy", "--verbosity", "4",
                    "--slots", "--no-context-shift", "--swa-full",
                    "-np", settings.SlotCount.ToString(), "-c", (RuntimeSettings.SlotContext * settings.SlotCount).ToString(),
                    "-b", Math.Max(2048, settings.Ubatch).ToString(), "-ub", settings.Ubatch.ToString()
                ]);
                using var stop = cancellation.Register(child.Stop);
                var state = new StartupLog(device);
                var logs = ReadLinesAsync(child.Output, state.Observe);
                var server = new LlamaServer(child, logs, port, key, owner, settings.SlotCount, gpuName);
                bool ready = false;
                try
                {
                    while (!child.Exited.IsCompleted)
                    {
                        if (await server.HealthyAsync(cancellation))
                        {
                            // ヘルスチェックが先行した場合は、パイプのログ読み取りを待つ。
                            using var gpuCheck = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
                            gpuCheck.CancelAfter(TimeSpan.FromSeconds(2));
                            await state.GpuReady.Task.WaitAsync(gpuCheck.Token);
                            cancellation.ThrowIfCancellationRequested();
                            if (child.Exited.IsCompleted)
                                throw new RuntimeExitedException();
                            keyFile.Delete();
                            keyRemoved = true;
                            ready = true;
                            return server;
                        }
                        await Task.WhenAny(child.Exited, Task.Delay(100, cancellation)).WaitAsync(cancellation);
                    }
                    await logs.WaitAsync(cancellation);
                    if (!state.PortConflict)
                        throw new RuntimeExitedException();
                }
                catch (OperationCanceledException) when (!cancellation.IsCancellationRequested)
                {
                    throw new RuntimeExitedException();
                }
                finally
                {
                    if (!ready)
                    {
                        server.Stop();
                        await server.DisposeAsync();
                    }
                }
            }
        }
        finally { if (!keyRemoved) keyFile.Delete(); }
    }

    private async Task<(string Id, string Name)> FindDeviceAsync(CancellationToken cancellation)
    {
        await using var child = launcher.Start(executable, ["--list-devices"]);
        using var stop = cancellation.Register(child.Stop);
        (string Id, string Name)? device = null;
        await ReadLinesAsync(child.Output, line =>
        {
            device ??= ParseVulkanDevice(line);
        }).WaitAsync(cancellation);
        await child.Exited.WaitAsync(cancellation);
        return device ?? throw new RuntimeExitedException();
    }

    private static int ChoosePort()
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        try { return ((IPEndPoint)listener.LocalEndpoint).Port; }
        finally { listener.Stop(); }
    }

    private static async Task ReadLinesAsync(Stream output, Action<string> consume)
    {
        using var reader = new StreamReader(output, leaveOpen: true);
        while (await reader.ReadLineAsync() is { } line)
            consume(line);
    }

    internal static (string Id, string Name)? ParseVulkanDevice(string line)
    {
        var match = VulkanLine().Match(line);
        return match.Success ? (match.Groups[1].Value, match.Groups[2].Value) : null;
    }

    [GeneratedRegex(@"^\s+(Vulkan[0-9]+): (.+) \([0-9]+ MiB, [0-9]+ MiB free\)$", RegexOptions.CultureInvariant)]
    private static partial Regex VulkanLine();
    [GeneratedRegex(@"offloaded [1-9][0-9]*/[1-9][0-9]* layers to GPU", RegexOptions.CultureInvariant)]
    private static partial Regex OffloadedLayers();

    private sealed class StartupLog(string device)
    {
        private bool offloaded;
        private bool buffer;
        public bool PortConflict { get; private set; }
        public TaskCompletionSource GpuReady { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public void Observe(string line)
        {
            PortConflict |= line.Contains("couldn't bind HTTP server socket", StringComparison.OrdinalIgnoreCase)
                || line.Contains("could not bind to port", StringComparison.OrdinalIgnoreCase);
            if (GpuReady.Task.IsCompleted)
                return;
            offloaded |= OffloadedLayers().IsMatch(line);
            string label = device + " model buffer size";
            int index = line.IndexOf(label, StringComparison.Ordinal);
            if (index >= 0)
            {
                var amount = line.AsSpan(index + label.Length).TrimStart().TrimStart('=').TrimStart();
                int end = amount.IndexOf(' ');
                buffer |= end > 0 && double.TryParse(amount[..end], System.Globalization.CultureInfo.InvariantCulture,
                    out var size) && size > 0;
            }
            if (offloaded && buffer)
                GpuReady.TrySetResult();
        }
    }
}

internal sealed class LlamaServer : IInferenceServer
{
    private readonly IChildProcess child;
    private readonly Task logs;
    private readonly HttpClient generations;
    private readonly HttpClient control;
    public Task Exited => child.Exited;
    public string? GpuName { get; }

    public LlamaServer(IChildProcess child, Task logs, int port, string key, ILoopbackOwner owner, int slots,
        string? gpuName = null)
    {
        this.child = child;
        this.logs = logs;
        GpuName = gpuName;
        control = CreateClient(slots + 1);
        generations = CreateClient(slots);

        HttpClient CreateClient(int connections)
        {
            var handler = new SocketsHttpHandler
            {
                UseProxy = false, UseCookies = false, AllowAutoRedirect = false, MaxResponseDrainSize = 0,
                MaxConnectionsPerServer = connections,
                ConnectCallback = async (_, cancellation) =>
                {
                    var address = new IPEndPoint(IPAddress.Loopback, port);
                    var socket = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp);
                    try
                    {
                        await socket.ConnectAsync(address, cancellation);
                        if (!owner.IsOwner(child.Id, address, (IPEndPoint)socket.LocalEndPoint!) || child.Exited.IsCompleted)
                            throw new HttpRequestException();
                        return new NetworkStream(socket, ownsSocket: true);
                    }
                    catch
                    {
                        socket.Dispose();
                        throw;
                    }
                }
            };
            return new HttpClient(handler)
            {
                BaseAddress = new Uri($"http://127.0.0.1:{port}"),
                Timeout = Timeout.InfiniteTimeSpan,
                DefaultRequestHeaders = { Authorization = new AuthenticationHeaderValue("Bearer", key) }
            };
        }
    }

    public async Task<bool> HealthyAsync(CancellationToken cancellation)
    {
        using var check = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        check.CancelAfter(TimeSpan.FromSeconds(2));
        try
        {
            using var response = await control.GetAsync("/health", check.Token);
            if (response.StatusCode != HttpStatusCode.OK)
                return false;
            var health = await response.Content.ReadFromJsonAsync(LlamaJson.Default.Health, check.Token);
            return health?.Status == "ok";
        }
        catch (Exception error) when (error is HttpRequestException ||
            error is OperationCanceledException && !cancellation.IsCancellationRequested)
        { return false; }
    }

    public async Task<SlotState> SlotAsync(int slot, CancellationToken cancellation)
    {
        var slots = await control.GetFromJsonAsync("/slots", LlamaJson.Default.SlotArray, cancellation);
        var state = slots?.SingleOrDefault(item => item.Id == slot) ?? throw new RuntimeExitedException();
        if (state.IsProcessing is not bool processing || state.NCtx is <= 0)
            throw new RuntimeExitedException();
        return new(state.IdTask, processing, state.NCtx);
    }

    public async Task<int> CountTokensAsync(string prompt, CancellationToken cancellation)
    {
        using var response = await control.PostAsJsonAsync("/tokenize", new Tokenize(prompt, true, true),
            LlamaJson.Default.Tokenize, cancellation);
        response.EnsureSuccessStatusCode();
        var tokens = await response.Content.ReadFromJsonAsync(LlamaJson.Default.Tokenized, cancellation);
        return tokens?.Tokens?.Length ?? throw new RuntimeExitedException();
    }

    public async Task<GenerationResult> GenerateAsync(int slot, Generation generation,
        Func<GenerationDelta, CancellationToken, ValueTask> delta, CancellationToken cancellation)
    {
        var start = System.Diagnostics.Stopwatch.StartNew();
        using var request = new HttpRequestMessage(HttpMethod.Post, "/completion")
        {
            Content = JsonContent.Create(new Completion(slot, generation.Prompt, generation.MaxTokens,
                generation.Temperature, generation.Stop, generation.CachePrompt, true), LlamaJson.Default.Completion)
        };
        using var response = await generations.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellation);
        response.EnsureSuccessStatusCode();
        if (response.Content.Headers.ContentType?.MediaType != "text/event-stream")
            throw new RuntimeExitedException();
        await using var body = await response.Content.ReadAsStreamAsync(cancellation);
        using var reader = new StreamReader(body, new UTF8Encoding(false, true));
        var data = new StringBuilder();
        while (await reader.ReadLineAsync(cancellation) is { } line)
        {
            if (line.StartsWith("data:", StringComparison.Ordinal))
            {
                if (line.Length + data.Length > 4 * 1024 * 1024)
                    throw new RuntimeExitedException();
                if (data.Length != 0)
                    data.Append('\n');
                data.Append(line.AsSpan(5).TrimStart(' '));
            }
            if (line.Length != 0 || data.Length == 0)
                continue;
            var item = JsonSerializer.Deserialize(data.ToString(), LlamaJson.Default.CompletionEvent);
            data.Clear();
            if (item is not { IdSlot: int eventSlot, Stop: bool final, Content: string text } ||
                // b12144 の途中応答は id_slot が -1。終端応答は実際の割当先を返す。
                (eventSlot != slot && (final || eventSlot != -1)) ||
                item.TokensPredicted is < 0 || item.TokensEvaluated is < 0)
                throw new RuntimeExitedException();
            if (item.Truncated)
                throw new ContextFullException();
            if (text.Length > 0 || !final && item.TokensPredicted > 0)
                await delta(new(text, item.TokensPredicted), cancellation);
            if (final)
                return new(item.TokensEvaluated, item.TokensPredicted, start.ElapsedMilliseconds);
        }
        throw new RuntimeExitedException();
    }

    public void Stop()
    {
        child.Stop();
    }

    public async ValueTask DisposeAsync()
    {
        generations.Dispose();
        control.Dispose();
        await child.Exited;
        try { await logs; }
        finally { await child.DisposeAsync(); }
    }
}

internal sealed record Health(string Status);
internal sealed record Slot(int Id, int NCtx, bool? IsProcessing, int? IdTask);
internal sealed record Tokenize(string Content, bool AddSpecial, bool ParseSpecial);
internal sealed record Tokenized(int[] Tokens);
internal sealed record Completion(int IdSlot, string Prompt, [property: JsonPropertyName("n_predict")] int MaxTokens,
    double Temperature, string[] Stop, bool CachePrompt, bool Stream);
internal sealed record CompletionEvent(int? IdSlot, bool? Stop, string? Content, int? TokensPredicted,
    int? TokensEvaluated, bool Truncated);

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.SnakeCaseLower)]
[JsonSerializable(typeof(Health))]
[JsonSerializable(typeof(Slot[]))]
[JsonSerializable(typeof(Tokenize))]
[JsonSerializable(typeof(Tokenized))]
[JsonSerializable(typeof(Completion))]
[JsonSerializable(typeof(CompletionEvent))]
internal partial class LlamaJson : JsonSerializerContext;
