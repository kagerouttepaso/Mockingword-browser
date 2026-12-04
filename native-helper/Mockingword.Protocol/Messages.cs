using System.Text.Json;
using System.Text.Json.Serialization;

namespace Mockingword.Protocol;

public static class ErrorCode
{
    public const string InvalidRequest = "invalid_request";
    public const string UnsupportedVersion = "unsupported_version";
    public const string Busy = "busy";
    public const string Cancelled = "cancelled";
    public const string ModelUnavailable = "model_unavailable";
    public const string RuntimeExited = "runtime_exited";
    public const string StartTimeout = "start_timeout";
}

public sealed record Request(int V, long Id, string Type, JsonElement Data);
public sealed record Response(int V, long Id, string Type, JsonElement Data)
{
    public static Response Create<T>(long id, string type, T data, System.Text.Json.Serialization.Metadata.JsonTypeInfo<T> info)
        => new(1, id, type, JsonSerializer.SerializeToElement(data, info));

    public static Response Error(long id, string code, string type = "error")
        => Create(id, type, new ErrorData(code), ProtocolJson.Default.ErrorData);

    public static Response Result(long id) => Create(id, "result", new EmptyData(), ProtocolJson.Default.EmptyData);
}
public sealed record ErrorData(string Code);
public sealed record EmptyData;
public sealed record HelloData(int V, string HelperVersion, int MaxParallel, string[] Capabilities);
public sealed record ModelState(string State,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? UploadId = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? NextOffset = null);
public sealed record OffsetData(long NextOffset);
public sealed record ProgressData(long Loaded, long Total, string Stage);
public sealed record RuntimeData(string RuntimeId, int Parallel, long LoadMs,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? GpuName);
public sealed record DeltaData(int Seq, string Text, int? CompletionTokens);
public sealed record CompletionData(int? PromptTokens, int? CompletionTokens, long GenMs);

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase)]
[JsonSerializable(typeof(Request))]
[JsonSerializable(typeof(Response))]
[JsonSerializable(typeof(ErrorData))]
[JsonSerializable(typeof(EmptyData))]
[JsonSerializable(typeof(HelloData))]
[JsonSerializable(typeof(ModelState))]
[JsonSerializable(typeof(OffsetData))]
[JsonSerializable(typeof(ProgressData))]
[JsonSerializable(typeof(RuntimeData))]
[JsonSerializable(typeof(DeltaData))]
[JsonSerializable(typeof(CompletionData))]
public partial class ProtocolJson : JsonSerializerContext;
