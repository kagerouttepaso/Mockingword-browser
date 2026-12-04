using System.Text.Json;
using Mockingword.Windows;
using Xunit;

namespace Mockingword.Tests;

public sealed class InstallationTests
{
    private const string DevelopmentId = "abcdefghijklmnopabcdefghijklmnop";

    [Theory]
    [InlineData("abcdefghijklmnopabcdefghijklmn")]
    [InlineData("abcdefghijklmnopabcdefghijklmnopq")]
    [InlineData("abcdefghijklmnopabcdefghijklmnoq")]
    [InlineData("Abcdefghijklmnopabcdefghijklmnop")]
    [InlineData("chrome-extension://abcdefghijklmnopabcdefghijklmnop/")]
    public void RejectsInvalidExtensionIds(string id) => Assert.Null(Installation.OriginForId(id));

    [Fact]
    public void ReadsOnlyValidNativeMessagingRegistrations()
    {
        var directory = Directory.CreateTempSubdirectory();
        string manifest = Path.Combine(directory.FullName, Installation.HostName + ".json");
        string host = Path.Combine(directory.FullName, Installation.HostExe);
        var registration = new NativeManifest(Installation.HostName, "", host, "stdio", [Installation.StoreOrigin]);
        string developmentOrigin = Assert.IsType<string>(Installation.OriginForId(DevelopmentId));
        Assert.Equal("chrome-extension://" + DevelopmentId + "/", developmentOrigin);
        try
        {
            Assert.Null(Installation.ReadOrigins(manifest, host));
            Assert.Equal([Installation.StoreOrigin], Assert.IsType<string[]>(Read(registration)));
            Assert.Equal([Installation.StoreOrigin, developmentOrigin],
                Assert.IsType<string[]>(Read(registration with { AllowedOrigins = [Installation.StoreOrigin, developmentOrigin] })));
            Assert.Null(Read(registration with { AllowedOrigins = [developmentOrigin] }));
            Assert.Null(Read(registration with { AllowedOrigins = [Installation.StoreOrigin, developmentOrigin + "/"] }));
            Assert.Null(Read(registration with { AllowedOrigins = [Installation.StoreOrigin, "http://localhost/"] }));
            Assert.Null(Read(registration with { AllowedOrigins = [Installation.StoreOrigin, developmentOrigin, developmentOrigin] }));
            Assert.Null(Read(registration with { Path = manifest }));
            File.WriteAllText(manifest, "{");
            Assert.Null(Installation.ReadOrigins(manifest, host));
        }
        finally { directory.Delete(recursive: true); }

        string[]? Read(NativeManifest value)
        {
            File.WriteAllBytes(manifest, JsonSerializer.SerializeToUtf8Bytes(value, InstallJson.Default.NativeManifest));
            return Installation.ReadOrigins(manifest, host);
        }
    }
}
