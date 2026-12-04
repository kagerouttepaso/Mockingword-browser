using System.Buffers.Binary;
using System.Text;
using System.Text.Json;
using Mockingword.Protocol;
using Xunit;

namespace Mockingword.Tests;

public sealed class ProtocolTests
{
    [Theory]
    [InlineData(999_999, true)]
    [InlineData(1_000_000, false)]
    public async Task ChecksBodySizeBeforeReadAndAfterEscaping(int size, bool valid)
    {
        const string request = """{"v":1,"id":1,"type":"test","data":{"text":""";
        const string suffix = "\"}}";
        using var stream = new MemoryStream();
        var header = new byte[4];
        BinaryPrimitives.WriteInt32LittleEndian(header, size);
        stream.Write(header);
        if (valid)
            stream.Write(Encoding.UTF8.GetBytes(request + "\"" + new string('x', size - request.Length - 1 - suffix.Length) + suffix));
        stream.Position = 0;
        if (valid)
            Assert.Equal(size, (await Framing.ReadAsync(stream, default))!.Value.Bytes);
        else
        {
            await Assert.ThrowsAsync<FrameException>(() => Framing.ReadAsync(stream, default));
            Assert.Equal(4, stream.Position);
        }

        Response Format(string value) => Response.Create(1, "delta", new DeltaData(1, value, null), ProtocolJson.Default.DeltaData);
        int overhead = Framing.Encode(Format("")).Length - 4;
        string escaped = new('\u3042', (size - overhead) / 6);
        escaped += new string('a', (size - overhead) % 6);
        if (valid)
            Assert.Equal(size, BinaryPrimitives.ReadInt32LittleEndian(Framing.Encode(Format(escaped))));
        else
            Assert.Throws<FrameException>(() => Framing.Encode(Format(escaped)));
    }

    [Fact]
    public void DeltaPreservesCodePointsSequenceAndTokenCounts()
    {
        string text = string.Concat(Enumerable.Repeat("🧪\\\"\n日本語", 75_000));
        var parts = Framing.DeltaFrames(3, 7, text, 4, 9).ToArray();
        Assert.True(parts.Length > 1);
        var rebuilt = new StringBuilder();
        for (int i = 0; i < parts.Length; i++)
        {
            var (frame, last) = parts[i];
            Assert.InRange(frame.Length, 5, Framing.BodyLimit + 3);
            using var json = JsonDocument.Parse(frame.AsMemory(4));
            var data = json.RootElement.GetProperty("data");
            Assert.Equal(7 + i, data.GetProperty("seq").GetInt32());
            Assert.Equal(i == parts.Length - 1, last);
            Assert.Equal(last ? 9 : 4, data.GetProperty("completionTokens").GetInt32());
            rebuilt.Append(data.GetProperty("text").GetString());
        }
        Assert.Equal(text, rebuilt.ToString());
    }

    [Fact]
    public async Task PartialHeaderTimesOut()
    {
        using var input = new FrameInput();
        input.Send([1]);
        var clock = new TestClock();
        var read = Framing.ReadAsync(input, default, clock);
        await input.Waiting.Task.WaitAsync(TimeSpan.FromSeconds(2));
        clock.Advance(TimeSpan.FromSeconds(5));
        await Assert.ThrowsAsync<FrameException>(() => read.WaitAsync(TimeSpan.FromSeconds(2)));
    }

    [Fact]
    public async Task InvalidEscapedSurrogateEndsConnectionEvenInAnUnknownField()
    {
        using var input = new FrameInput();
        input.Send("""{"v":1,"id":1,"type":"hello","data":{"extra":"\uD800"}}""");
        await Assert.ThrowsAsync<FrameException>(() => Framing.ReadAsync(input, default));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RejectsPartialBodyAndInvalidUtf8(bool invalidUtf8)
    {
        using var input = new MemoryStream(invalidUtf8 ? [1, 0, 0, 0, 0xff] : [4, 0, 0, 0, (byte)'{']);
        await Assert.ThrowsAsync<FrameException>(() => Framing.ReadAsync(input, default));
    }
}
