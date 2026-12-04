using System.Net;
using System.Net.Sockets;
using System.Text;
using Mockingword.Runtime;
using Xunit;

namespace Mockingword.Tests;

public sealed class LlamaHttpTests
{
    [Theory]
    [InlineData(2)]
    [InlineData(3)]
    public async Task CompletionRoutesPartialsOnTheHttpStreamAndChecksFinalSlot(int finalSlot)
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        int port = ((IPEndPoint)listener.LocalEndpoint).Port;
        using var budget = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var token = budget.Token;
        using var fake = new TestLlamaProcess();
        await using var server = new LlamaServer(fake, Task.CompletedTask, port, "test-key", new MatchOwner(), 3);
        var collected = new List<GenerationDelta>();
        var generation = server.GenerateAsync(2, RuntimeTests.Request, (delta, _) =>
        {
            collected.Add(delta);
            return ValueTask.CompletedTask;
        }, token);

        try
        {
            using var connection = await listener.AcceptTcpClientAsync(token);
            await using var stream = connection.GetStream();
            using var reader = new StreamReader(stream, Encoding.ASCII, leaveOpen: true);
            Assert.Equal("POST /completion HTTP/1.1", await reader.ReadLineAsync(token));
            bool authorization = false;
            string? line;
            while (!string.IsNullOrEmpty(line = await reader.ReadLineAsync(token)))
                authorization |= line.Equals("Authorization: Bearer test-key", StringComparison.OrdinalIgnoreCase);
            Assert.True(authorization);

            string sse =
                ": ping\r\n\r\n" +
                "data: {\"id_slot\":-1,\"stop\":false,\"content\":\"partial\",\"tokens_predicted\":2}\r\n\r\n" +
                "data: {\"id_slot\":" + finalSlot + ",\"stop\":true,\"content\":\"\",\"tokens_predicted\":2,\"tokens_evaluated\":3}\r\n\r\n";
            string headers = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: " +
                Encoding.UTF8.GetByteCount(sse) + "\r\n\r\n";
            await stream.WriteAsync(Encoding.UTF8.GetBytes(headers + sse), token);

            if (finalSlot == 2)
            {
                var result = await generation.WaitAsync(token);
                Assert.Equal(3, result.PromptTokens);
                Assert.Equal(2, result.CompletionTokens);
            }
            else
                await Assert.ThrowsAsync<RuntimeExitedException>(() => generation.WaitAsync(token));
            Assert.Equal(new GenerationDelta("partial", 2), Assert.Single(collected));
        }
        finally
        {
            fake.Stop();
            listener.Stop();
        }
    }

    private sealed class MatchOwner : ILoopbackOwner
    {
        public bool IsOwner(int pid, IPEndPoint server, IPEndPoint client) =>
            pid == 42 && server.Address.Equals(IPAddress.Loopback) && client.Address.Equals(IPAddress.Loopback);
    }

    private sealed class TestLlamaProcess : IChildProcess, IDisposable
    {
        private readonly TaskCompletionSource exit = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public int Id => 42;
        public Stream Output => Stream.Null;
        public Task Exited => exit.Task;
        public void Stop() => exit.TrySetResult();
        public void Dispose() => Stop();
        public ValueTask DisposeAsync() { Stop(); return ValueTask.CompletedTask; }
    }
}
