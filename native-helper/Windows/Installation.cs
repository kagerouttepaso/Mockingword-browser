using System.Diagnostics;
using System.Security.Principal;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.Win32;

namespace Mockingword.Windows;

internal static class Installation
{
    internal const string AppId = "MockingwordHelper";
    internal const string HostName = "com.mockingword.helper";
    private const string OriginPrefix = "chrome-extension://";
    private const int ExtensionIdLength = 32;
    internal const string StoreOrigin = OriginPrefix + "ncpkibiacmcngnnfeglekhnpbefdijmp/";
    internal const string HostExe = "MockingwordHelper.exe";
    internal const string UpdaterExe = "MockingwordUpdater.exe";
    internal static string DataDirectory => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), AppId);
    internal static string InstallDirectory => Path.TrimEndingDirectorySeparator(AppContext.BaseDirectory);
    // Velopack が更新で差し替える current の外に許可リストを保持する。
    internal static string ManifestPath => Path.Combine(DataDirectory, HostName + ".json");
    internal static string HostPath => Path.Combine(InstallDirectory, HostExe);
    internal static string UpdaterPath => Path.Combine(InstallDirectory, UpdaterExe);
    internal static string UpdateExe => Path.Combine(Path.GetDirectoryName(InstallDirectory)!, "Update.exe");
    internal static string CoordinationDirectory => Path.Combine(DataDirectory, "maintenance");

    private static readonly string[] BrowserKeys =
    [
        @"Software\Google\Chrome", @"Software\Chromium", @"Software\BraveSoftware\Brave-Browser", @"Software\Microsoft\Edge"
    ];
    private static string Registration(string browser) => browser + @"\NativeMessagingHosts\" + HostName;

    internal static bool RegistrationsMatch(string? expectedVersion = null)
    {
        if (!File.Exists(HostPath) || !File.Exists(UpdaterPath) || ReadOrigins() is null)
            return false;
        var host = FileVersionInfo.GetVersionInfo(HostPath);
        var updater = FileVersionInfo.GetVersionInfo(UpdaterPath);
        string? product = host.ProductVersion?.Split('+')[0];
        if (product is null || product != updater.ProductVersion?.Split('+')[0] ||
            expectedVersion is not null && product != expectedVersion)
            return false;
        return BrowserKeys.All(browser =>
        {
            using var entry = Registry.CurrentUser.OpenSubKey(Registration(browser));
            return SamePath(entry?.GetValue(null) as string, ManifestPath);
        });
    }

    internal static string? OriginForId(string id) =>
        id.Length == ExtensionIdLength && id.All(letter => letter is >= 'a' and <= 'p') ? OriginPrefix + id + "/" : null;

    private static bool ValidOrigins(string[]? origins) =>
        origins is [StoreOrigin, ..] &&
        origins.All(origin => origin?.Length == OriginPrefix.Length + ExtensionIdLength + 1 &&
            origin == OriginForId(origin[OriginPrefix.Length..^1])) &&
        origins.Distinct(StringComparer.Ordinal).Count() == origins.Length;

    internal static string[]? ReadOrigins() => ReadOrigins(ManifestPath, HostPath);

    internal static string[]? ReadOrigins(string manifestPath, string hostPath)
    {
        try
        {
            var manifest = JsonSerializer.Deserialize(File.ReadAllBytes(manifestPath), InstallJson.Default.NativeManifest);
            return manifest is not null && manifest.Name == HostName && manifest.Type == "stdio" &&
                SamePath(manifest.Path, hostPath) && ValidOrigins(manifest.AllowedOrigins)
                ? manifest.AllowedOrigins : null;
        }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException or JsonException)
        {
            return null;
        }
    }

    internal static void Register(string[] origins)
    {
        if (!File.Exists(HostPath) || !ValidOrigins(origins))
            throw new IOException();
        foreach (string browser in BrowserKeys)
        {
            using var entry = Registry.CurrentUser.CreateSubKey(Registration(browser));
            entry.SetValue(string.Empty, ManifestPath, RegistryValueKind.String);
        }
        var manifest = new NativeManifest(HostName, "Mockingword のネイティブヘルパー", HostPath, "stdio", origins);
        WriteAtomic(ManifestPath, JsonSerializer.SerializeToUtf8Bytes(manifest, InstallJson.Default.NativeManifest));
    }

    internal static void Unregister()
    {
        foreach (string browser in BrowserKeys)
        {
            using var entry = Registry.CurrentUser.OpenSubKey(Registration(browser), writable: true);
            if (SamePath(entry?.GetValue(null) as string, ManifestPath))
                entry!.DeleteValue(string.Empty, throwOnMissingValue: false);
        }
    }

    internal static bool SamePath(string? first, string second) =>
        string.Equals(first, second, StringComparison.OrdinalIgnoreCase);

    internal static void WriteAtomic(string path, byte[] content)
    {
        string temporary = path + ".tmp";
        try
        {
            File.WriteAllBytes(temporary, content);
            File.Move(temporary, path, overwrite: true);
        }
        finally { File.Delete(temporary); }
    }

    internal static Mutex CreateMutex(string name)
    {
        using var identity = WindowsIdentity.GetCurrent();
        return new Mutex(false, $@"Global\{AppId}.{identity.User!.Value}.{name}");
    }
}

internal sealed record NativeManifest(string Name, string Description, string Path, string Type,
    [property: JsonPropertyName("allowed_origins")] string[] AllowedOrigins);
internal sealed record MaintenanceState(string Phase, string? Version);
internal sealed record HostProcess(int Id, long StartUtcTicks);

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase)]
[JsonSerializable(typeof(NativeManifest))]
[JsonSerializable(typeof(MaintenanceState))]
[JsonSerializable(typeof(HostProcess))]
internal partial class InstallJson : JsonSerializerContext;
