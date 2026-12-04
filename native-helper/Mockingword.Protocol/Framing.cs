using System.Buffers.Binary;
using System.Text;
using System.Text.Json;

namespace Mockingword.Protocol;

public sealed class FrameException(string code, long id = 0) : IOException(code)
{
    public string Code { get; } = code;
    public long Id { get; } = id;
}

public static class Framing
{
    public const int BodyLimit = 1_000_000;
    public const long MaxId = 9_007_199_254_740_991L;
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);

    public static async Task<(Request Request, int Bytes)?> ReadAsync(
        Stream stream, CancellationToken cancellation, TimeProvider? clock = null)
    {
        var header = new byte[4];
        if (await stream.ReadAsync(header.AsMemory(0, 1), cancellation) == 0)
            return null;

        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5), clock ?? TimeProvider.System);
        using var read = CancellationTokenSource.CreateLinkedTokenSource(cancellation, timeout.Token);
        try
        {
            await stream.ReadExactlyAsync(header.AsMemory(1), read.Token).AsTask().WaitAsync(read.Token);
            uint length = BinaryPrimitives.ReadUInt32LittleEndian(header);
            if (length is 0 or >= BodyLimit)
                throw new FrameException(ErrorCode.InvalidRequest);
            var body = new byte[length];
            await stream.ReadExactlyAsync(body, read.Token).AsTask().WaitAsync(read.Token);
            StrictUtf8.GetCharCount(body);
            ValidateEscapes(body);
            var request = JsonSerializer.Deserialize(body, ProtocolJson.Default.Request)
                ?? throw new FrameException(ErrorCode.InvalidRequest);
            if (request.Id is <= 0 or > MaxId)
                throw new FrameException(ErrorCode.InvalidRequest);
            if (request.V != 1)
                throw new FrameException(ErrorCode.UnsupportedVersion, request.Id);
            return (request, body.Length);
        }
        catch (Exception error) when (error is JsonException or DecoderFallbackException or EndOfStreamException or InvalidOperationException
                                      || error is OperationCanceledException && timeout.IsCancellationRequested)
        {
            throw new FrameException(ErrorCode.InvalidRequest);
        }
    }

    private static void ValidateEscapes(ReadOnlySpan<byte> body)
    {
        if (!body.Contains((byte)'\\'))
            return;
        var reader = new Utf8JsonReader(body);
        while (reader.Read())
            if (reader.TokenType is JsonTokenType.String or JsonTokenType.PropertyName && reader.ValueIsEscaped)
                _ = reader.GetString();
    }

    public static byte[] Encode(Response response)
    {
        var bytes = WireBody(response);
        if (bytes.Length >= BodyLimit)
            throw new FrameException(ErrorCode.InvalidRequest);
        return AddHeader(bytes);
    }

    private static byte[] WireBody(Response response) =>
        JsonSerializer.SerializeToUtf8Bytes(response, ProtocolJson.Default.Response);

    private static byte[] AddHeader(byte[] bytes)
    {
        var frame = new byte[bytes.Length + 4];
        BinaryPrimitives.WriteUInt32LittleEndian(frame, (uint)bytes.Length);
        bytes.CopyTo(frame, 4);
        return frame;
    }

    public static IEnumerable<(byte[] Frame, bool Last)> DeltaFrames(long id, int firstSequence, string text, int? previous, int? current)
    {
        byte[] Body(int sequence, string part, int? tokens) =>
            WireBody(Response.Create(id, "delta", new DeltaData(sequence, part, tokens), ProtocolJson.Default.DeltaData));

        int start = 0;
        int sequence = firstSequence;
        do
        {
            int end = start + Math.Min(BodyLimit - 1, text.Length - start);
            if (end < text.Length && char.IsLowSurrogate(text[end]))
                end--;
            var candidate = Body(sequence, text[start..end], end == text.Length ? current : previous);
            if (candidate.Length >= BodyLimit)
            {
                int low = start + 1;
                int high = end;
                int best = start;
                while (low <= high)
                {
                    int middle = low + (high - low) / 2;
                    int boundary = middle;
                    if (boundary < text.Length && char.IsLowSurrogate(text[boundary]))
                        boundary--;
                    var trial = Body(sequence, text[start..boundary], boundary == text.Length ? current : previous);
                    if (trial.Length < BodyLimit)
                    {
                        if (boundary > best)
                        {
                            best = boundary;
                            candidate = trial;
                        }
                        low = middle + 1;
                    }
                    else
                        high = middle - 1;
                }
                end = best;
            }
            yield return (AddHeader(candidate), end == text.Length);
            start = end;
            sequence++;
        } while (start < text.Length);
    }
}
