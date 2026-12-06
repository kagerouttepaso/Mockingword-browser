using System.Diagnostics;
using System.Reflection;
using Mockingword.Hosting;
using Mockingword.Models;
using Mockingword.Runtime;
using Mockingword.Windows;

if (args.Length == 0)
    return 1;

try
{
    using var maintenance = new Maintenance();
    if (!maintenance.TryAdmit(args[0]))
        return 1;

    using var shutdown = new CancellationTokenSource();
    _ = WatchMaintenanceAsync(maintenance, shutdown);
    using var http = ModelStore.CreateDownloadClient();
    var models = new ModelStore(Path.Combine(Installation.DataDirectory, "models"), http);
    models.CleanInterruptedUploads();
    var factory = new LlamaFactory(Path.Combine(Installation.InstallDirectory, "llama", "llama-server.exe"),
        Path.Combine(Installation.DataDirectory, "keys"), new WindowsChildLauncher(), new WindowsLoopbackOwner(),
        new WindowsVulkanDeviceCatalog());
    var runtime = new RuntimeManager(factory);
    string version = typeof(NativeHost).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()!
        .InformationalVersion.Split('+')[0];
    var host = new NativeHost(Console.OpenStandardInput(), Console.OpenStandardOutput(), models, runtime,
        OpenUpdater, version);
    await host.RunAsync(shutdown.Token);
    await shutdown.CancelAsync();
    return 0;
}
catch
{
    return 1;
}

static bool OpenUpdater()
{
    if (!File.Exists(Installation.UpdaterPath))
        return false;
    using var updater = Process.Start(new ProcessStartInfo(Installation.UpdaterPath)
    {
        UseShellExecute = true,
        WorkingDirectory = Installation.InstallDirectory
    });
    return updater is not null;
}

static async Task WatchMaintenanceAsync(Maintenance maintenance, CancellationTokenSource shutdown)
{
    try
    {
        while (!maintenance.IsStopping)
            await Task.Delay(100, shutdown.Token);
        await shutdown.CancelAsync();
    }
    catch (OperationCanceledException) { }
}
