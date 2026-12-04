using System.Diagnostics;
using System.Runtime.InteropServices;
using Mockingword.Windows;
using Velopack;
using Velopack.Logging;
using Velopack.Sources;

namespace Mockingword.Installer;

internal static partial class Program
{
    private const string ReleaseSource = "https://github.com/kagerouttepaso/Mockingword-browser";
    private const string ReleaseChannel = "win";
    private const string Title = "Mockingword の更新";

    internal static int Main(string[] args)
    {
        using var maintenance = new Maintenance();
        if (IsFastHook(args))
        {
            BuildApp(maintenance, args).Run();
            return 0;
        }

        using var updater = Installation.CreateMutex("Updater");
        bool originCommand = args.Length > 0 && (args[0] is "--allow-origin" or "--reset-origins");
        if (!Maintenance.Take(updater, TimeSpan.Zero))
        {
            if (originCommand)
                Show("更新処理が終了してから、開発用拡張の接続許可を変更してください。");
            return originCommand ? 1 : 0;
        }
        try
        {
            bool restarted = false;
            BuildApp(maintenance, args).OnRestarted(_ => restarted = true).Run();
            var updates = new UpdateManager(new StableGithubSource(),
                new UpdateOptions { ExplicitChannel = ReleaseChannel });
            if (!updates.IsInstalled || updates.AppId != Installation.AppId)
            {
                Show("公式のインストーラーからネイティブヘルパーをインストールしてください。");
                return 1;
            }

            if (!ResumeReception(maintenance, updates.CurrentVersion?.ToString()))
            {
                Show("ネイティブヘルパーの保守処理が完了していません。保守処理が終了しても開けない場合は、公式のインストーラーを再実行してください。");
                return 1;
            }
            if (originCommand)
                return ChangeOrigins(maintenance, args);
            if (restarted)
            {
                Show($"ネイティブヘルパーを {updates.CurrentVersion} に更新しました。");
                return 0;
            }

            var available = updates.CheckForUpdates();
            if (available is null)
            {
                Show("利用できる更新はありません。");
                return 0;
            }

            var target = available.TargetFullRelease;
            if (target.PackageId != Installation.AppId || target.Version.IsPrerelease)
                throw new InvalidOperationException();
            string version = target.Version.ToString();
            if (!Confirm($"ネイティブヘルパーを {version} に更新しますか？\n更新中の翻訳はブラウザー内で続きます。"))
                return 0;

            // ダウンロード済みの場合も、固定配布元が提示した更新と照合してから適用する。
            updates.DownloadUpdates(available);
            var hosts = maintenance.Locked(() =>
            {
                if (maintenance.State() is not null)
                    throw new InvalidOperationException();
                maintenance.SetState(Maintenance.BeforeHandoff, version);
                return maintenance.LiveHosts();
            });
            try { WaitForHosts(hosts); }
            finally { foreach (var host in hosts) host.Dispose(); }

            maintenance.Locked(() =>
            {
                if (maintenance.State() is not { Phase: Maintenance.BeforeHandoff, Version: var pending } ||
                    pending != version)
                    throw new InvalidOperationException();
                maintenance.SetState(Maintenance.HandedOff, version);
                return true;
            });
            updates.WaitExitThenApplyUpdates(target, silent: false, restart: true);
            return 0;
        }
        catch
        {
            Show(originCommand ? "開発用拡張の接続許可を変更できませんでした。" :
                "更新を完了できませんでした。公式の配布ページから最新版を確認してください。");
            return 1;
        }
        finally { updater.ReleaseMutex(); }
    }

    private static int ChangeOrigins(Maintenance maintenance, string[] args)
    {
        bool reset = args is ["--reset-origins"];
        string? origin = args is ["--allow-origin", var id] ? Installation.OriginForId(id) : null;
        if (!reset && origin is null)
        {
            Show("使い方：--allow-origin <32文字の拡張 ID> または --reset-origins");
            return 1;
        }

        maintenance.Locked(() =>
        {
            if (maintenance.State() is not null)
                throw new InvalidOperationException();
            string[] origins = reset ? [Installation.StoreOrigin] :
                [.. (Installation.ReadOrigins() ?? [Installation.StoreOrigin]).Append(origin!).Distinct(StringComparer.Ordinal)];
            Installation.Register(origins);
            return true;
        });
        Show(reset ? "接続を許可する拡張を Chrome ウェブストア版のみに戻しました。" :
            "開発用拡張の接続を許可しました。ブラウザーで拡張機能を再読み込みしてください。");
        return 0;
    }

    private sealed class StableGithubSource() : GithubSource(ReleaseSource, null, prerelease: false)
    {
        public override async Task<VelopackAssetFeed> GetReleaseFeed(IVelopackLogger logger, string? appId,
            string channel, Guid? stagingId = null, VelopackAsset? latestLocalRelease = null)
        {
            var feed = await base.GetReleaseFeed(logger, appId, channel, stagingId, latestLocalRelease);
            return new VelopackAssetFeed
            {
                Assets = feed.Assets.Where(asset => asset.PackageId == Installation.AppId &&
                    !asset.Version.IsPrerelease).ToArray()
            };
        }
    }

    private static bool IsFastHook(string[] args) => args.Length >= 2 &&
        args[0].ToLowerInvariant() is "--veloapp-install" or "--veloapp-updated" or "--veloapp-obsolete" or
            "--veloapp-uninstall" or "--squirrel-install" or "--squirrel-updated" or "--squirrel-obsolete" or
            "--squirrel-uninstall";

    private static VelopackApp BuildApp(Maintenance maintenance, string[] args) =>
        VelopackApp.Build().SetArgs(args).SetAutoApplyOnStartup(false)
            .OnAfterInstallFastCallback(_ => maintenance.Locked(() =>
            {
                Installation.Register([Installation.StoreOrigin]);
                maintenance.ClearState();
                return true;
            }))
            .OnAfterUpdateFastCallback(_ => maintenance.Locked(() =>
            {
                Installation.Register(Installation.ReadOrigins() ?? [Installation.StoreOrigin]);
                return true;
            }))
            .OnBeforeUninstallFastCallback(_ => maintenance.Locked(() =>
            {
                // アンインストーラーのプロセス停止後に起動したホストにも状態を通知する。
                maintenance.SetState(Maintenance.Uninstalling);
                Installation.Unregister();
                return true;
            }));

    private static bool ResumeReception(Maintenance maintenance, string? installedVersion)
    {
        var timer = Stopwatch.StartNew();
        while (true)
        {
            var result = maintenance.Locked(() =>
            {
                var state = maintenance.State();
                if (state is null)
                    return (Ready: true, Wait: false);
                if (Maintenance.HasMaintenanceProcess())
                    return (Ready: false, Wait: true);
                if ((state.Phase == Maintenance.BeforeHandoff ||
                     state.Phase == Maintenance.HandedOff && state.Version == installedVersion) &&
                    Installation.RegistrationsMatch(installedVersion))
                {
                    maintenance.ClearState();
                    return (Ready: true, Wait: false);
                }
                return (Ready: false, Wait: false);
            });
            if (!result.Wait || timer.Elapsed >= TimeSpan.FromSeconds(10))
                return result.Ready;
            Thread.Sleep(100);
        }
    }

    private static void WaitForHosts(List<Process> hosts)
    {
        var timer = Stopwatch.StartNew();
        foreach (var host in hosts)
        {
            int remaining = Math.Max(0, 5000 - (int)timer.ElapsedMilliseconds);
            if (!host.WaitForExit(remaining))
                throw new TimeoutException();
        }
    }

    private static void Show(string text) => MessageBox(0, text, Title, 0x40);
    private static bool Confirm(string text) => MessageBox(0, text, Title, 0x124) == 6;

    [LibraryImport("user32", EntryPoint = "MessageBoxW", StringMarshalling = StringMarshalling.Utf16)]
    private static partial int MessageBox(nint window, string text, string caption, uint flags);
}
