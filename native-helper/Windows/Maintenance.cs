using System.Diagnostics;
using System.Text.Json;

namespace Mockingword.Windows;

internal sealed class Maintenance : IDisposable
{
    internal const string BeforeHandoff = "update_before_handoff";
    internal const string HandedOff = "update_handed_off";
    internal const string Uninstalling = "uninstall";
    private readonly Mutex gate = Installation.CreateMutex("Maintenance");
    private static string StateFile => Path.Combine(Installation.CoordinationDirectory, "state.json");

    internal static bool Take(Mutex mutex, TimeSpan timeout)
    {
        try { return mutex.WaitOne(timeout); }
        catch (AbandonedMutexException) { return true; }
    }

    internal T Locked<T>(Func<T> operation)
    {
        if (!Take(gate, TimeSpan.FromSeconds(2)))
            throw new TimeoutException();
        try
        {
            Directory.CreateDirectory(Installation.CoordinationDirectory);
            return operation();
        }
        finally { gate.ReleaseMutex(); }
    }

    internal MaintenanceState? State() => File.Exists(StateFile)
        ? JsonSerializer.Deserialize(File.ReadAllBytes(StateFile), InstallJson.Default.MaintenanceState)
            ?? throw new IOException()
        : null;

    internal void SetState(string phase, string? version = null) => Installation.WriteAtomic(StateFile,
        JsonSerializer.SerializeToUtf8Bytes(new MaintenanceState(phase, version), InstallJson.Default.MaintenanceState));

    internal void ClearState() => File.Delete(StateFile);

    internal bool TryAdmit(string origin)
    {
        using var updater = Installation.CreateMutex("Updater");
        // 更新側と同じ順で Mutex を取る。更新の照会・取得中にもホストは受付できる。
        bool updaterStopped = Take(updater, TimeSpan.Zero);
        try
        {
            return Locked(() =>
            {
                if (Installation.ReadOrigins()?.Contains(origin, StringComparer.Ordinal) != true)
                    return false;
                var state = State();
                if (state is not null)
                {
                    if (!updaterStopped || state.Phase != BeforeHandoff || !Installation.RegistrationsMatch() ||
                        HasMaintenanceProcess())
                        return false;
                    ClearState();
                }
                foreach (var existing in LiveHosts())
                    existing.Dispose();
                using var process = Process.GetCurrentProcess();
                var record = new HostProcess(process.Id, process.StartTime.ToUniversalTime().Ticks);
                Installation.WriteAtomic(Path.Combine(Installation.CoordinationDirectory, $"host-{process.Id}.json"),
                    JsonSerializer.SerializeToUtf8Bytes(record, InstallJson.Default.HostProcess));
                return true;
            });
        }
        finally { if (updaterStopped) updater.ReleaseMutex(); }
    }

    internal bool IsStopping => File.Exists(StateFile);

    internal List<Process> LiveHosts()
    {
        var processes = new List<Process>();
        try
        {
            foreach (string file in Directory.EnumerateFiles(Installation.CoordinationDirectory, "host-*.json"))
            {
                var record = JsonSerializer.Deserialize(File.ReadAllBytes(file), InstallJson.Default.HostProcess);
                var process = record is null ? null : OpenProcess(record);
                if (process is null)
                    File.Delete(file);
                else
                    processes.Add(process);
            }
            return processes;
        }
        catch
        {
            foreach (var process in processes)
                process.Dispose();
            throw;
        }
    }

    private static Process? OpenProcess(HostProcess record)
    {
        Process? process = null;
        try
        {
            process = Process.GetProcessById(record.Id);
            // ハンドルを開いてから開始時刻を照合し、PID 再利用の影響を避ける。
            _ = process.Handle;
            if (!process.HasExited && process.StartTime.ToUniversalTime().Ticks == record.StartUtcTicks)
                return process;
        }
        catch (Exception error) when (error is ArgumentException or InvalidOperationException) { }
        catch
        {
            process?.Dispose();
            throw;
        }
        process?.Dispose();
        return null;
    }

    internal static bool HasMaintenanceProcess()
    {
        var processes = Process.GetProcessesByName("Update");
        try
        {
            foreach (var process in processes)
            {
                try
                {
                    if (Installation.SamePath(process.MainModule?.FileName, Installation.UpdateExe))
                        return true;
                }
                catch (InvalidOperationException) { }
                catch (System.ComponentModel.Win32Exception) { }
            }
            return false;
        }
        finally
        {
            foreach (var process in processes) process.Dispose();
        }
    }

    public void Dispose() => gate.Dispose();
}
