namespace Mockingword.Models;

public interface IModelFiles
{
    void CreateDirectory(string path);
    IEnumerable<string> EnumerateParts(string directory);
    bool Exists(string path);
    IDisposable OpenLock(string path);
    Stream OpenRead(string path);
    Stream OpenPart(string path);
    Task FlushToDiskAsync(Stream file, CancellationToken cancellation);
    void Place(string source, string destination);
    void Delete(string path);
}

internal sealed class DiskModelFiles : IModelFiles
{
    public void CreateDirectory(string path) => Directory.CreateDirectory(path);
    public IEnumerable<string> EnumerateParts(string directory) => Directory.EnumerateFiles(directory, "*.part");
    public bool Exists(string path) => File.Exists(path);
    public IDisposable OpenLock(string path) => new FileStream(path, FileMode.OpenOrCreate,
        FileAccess.ReadWrite, FileShare.None);
    public Stream OpenRead(string path) => new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read,
        ModelStore.ChunkLimit, FileOptions.Asynchronous | FileOptions.SequentialScan);
    public Stream OpenPart(string path) => new FileStream(path, FileMode.Create, FileAccess.Write,
        FileShare.None, ModelStore.ChunkLimit, FileOptions.Asynchronous | FileOptions.SequentialScan);

    public async Task FlushToDiskAsync(Stream file, CancellationToken cancellation)
    {
        await file.FlushAsync(cancellation);
        ((FileStream)file).Flush(flushToDisk: true);
    }

    public void Place(string source, string destination) => File.Move(source, destination, overwrite: true);
    public void Delete(string path) => File.Delete(path);
}
