using System.Buffers.Binary;
using System.Net;
using System.Runtime.InteropServices;

namespace Mockingword.Runtime;

public interface ILoopbackOwner
{
    bool IsOwner(int pid, IPEndPoint server, IPEndPoint client);
}

public sealed partial class WindowsLoopbackOwner : ILoopbackOwner
{
    public unsafe bool IsOwner(int pid, IPEndPoint server, IPEndPoint client)
    {
        uint length = 0;
        GetExtendedTcpTable(null, ref length, 0, 2, 4, 0); // TCP_TABLE_OWNER_PID_CONNECTIONS
        for (int attempt = 0; attempt < 3 && length is >= 4 and <= 32 * 1024 * 1024; attempt++)
        {
            var table = (byte*)NativeMemory.Alloc(length);
            try
            {
                if (GetExtendedTcpTable(table, ref length, 0, 2, 4, 0) != 0)
                    continue;
                int rows = *(int*)table;
                for (int index = 0; index < rows; index++)
                {
                    var row = (uint*)(table + 4 + 24 * index);
                    if (row[0] == 5 && row[1] == 0x0100007F && row[3] == 0x0100007F &&
                        BinaryPrimitives.ReverseEndianness((ushort)row[2]) == server.Port &&
                        BinaryPrimitives.ReverseEndianness((ushort)row[4]) == client.Port && row[5] == pid)
                        return true;
                }
                return false;
            }
            finally { NativeMemory.Free(table); }
        }
        return false;
    }

    [LibraryImport("iphlpapi")]
    private static unsafe partial uint GetExtendedTcpTable(byte* table, ref uint bytes, int sort, uint family,
        int tableClass, uint reserved);
}
