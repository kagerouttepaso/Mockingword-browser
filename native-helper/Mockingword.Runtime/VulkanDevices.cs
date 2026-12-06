using System.Runtime.InteropServices;
using System.Text;

namespace Mockingword.Runtime;

public enum VulkanDeviceType
{
    Other = 0,
    IntegratedGpu = 1,
    DiscreteGpu = 2,
    VirtualGpu = 3,
    Cpu = 4
}

public readonly record struct VulkanDevice(string Id, string Name, long TotalMiB, long FreeMiB);

public interface IVulkanDeviceCatalog
{
    IReadOnlyDictionary<string, VulkanDeviceType> GetDeviceTypes();
}

public sealed partial class WindowsVulkanDeviceCatalog : IVulkanDeviceCatalog
{
    private const uint StructureTypeApplicationInfo = 0;
    private const uint StructureTypeInstanceCreateInfo = 1;
    private const uint ApiVersion12 = (1u << 22) | (2u << 12); // VK_MAKE_API_VERSION(0, 1, 2, 0)
    private const int Success = 0;
    private const int Incomplete = 5;
    private const int PropertiesBufferSize = 1024;
    private const int DeviceTypeOffset = 16;
    private const int DeviceNameOffset = 20;
    private const int MaxDeviceNameLength = 256;

    public IReadOnlyDictionary<string, VulkanDeviceType> GetDeviceTypes() =>
        GetDeviceTypes(vkCreateInstance, vkDestroyInstance, EnumerateDeviceTypes);

    internal unsafe static IReadOnlyDictionary<string, VulkanDeviceType> GetDeviceTypes(CreateInstance createInstance,
        Action<nint, nint> destroyInstance, Func<nint, IReadOnlyDictionary<string, VulkanDeviceType>> enumerateDeviceTypes)
    {
        nint instance = 0;
        try
        {
            var applicationInfo = new VkApplicationInfo
            {
                StructureType = StructureTypeApplicationInfo,
                ApiVersion = ApiVersion12
            };
            var createInfo = new VkInstanceCreateInfo
            {
                StructureType = StructureTypeInstanceCreateInfo,
                ApplicationInfo = (nint)(&applicationInfo)
            };
            if (createInstance(in createInfo, 0, out var createdInstance) != Success || createdInstance == 0)
                return new Dictionary<string, VulkanDeviceType>();

            instance = createdInstance;
            return enumerateDeviceTypes(instance);
        }
        catch (Exception error) when (IsLoaderError(error))
        {
            return new Dictionary<string, VulkanDeviceType>();
        }
        finally
        {
            if (instance != 0)
            {
                try { destroyInstance(instance, 0); }
                catch (Exception error) when (IsLoaderError(error)) { }
            }
        }
    }

    private static bool IsLoaderError(Exception error) =>
        error is DllNotFoundException or EntryPointNotFoundException or BadImageFormatException;

    private static unsafe IReadOnlyDictionary<string, VulkanDeviceType> EnumerateDeviceTypes(nint instance)
    {
        var result = new Dictionary<string, VulkanDeviceType>(StringComparer.Ordinal);
        uint count = 0;
        int status = vkEnumeratePhysicalDevices(instance, ref count, null);
        if ((status != Success && status != Incomplete) || count == 0 || count > 64)
            return result;

        var devices = new nint[count];
        fixed (nint* devicesPtr = devices)
        {
            status = vkEnumeratePhysicalDevices(instance, ref count, devicesPtr);
            if (status != Success && status != Incomplete)
                return result;
        }

        var ambiguousNames = new HashSet<string>(StringComparer.Ordinal);
        Span<byte> properties = stackalloc byte[PropertiesBufferSize];
        fixed (byte* propertiesPtr = properties)
        {
            for (int i = 0; i < count && i < devices.Length; i++)
            {
                properties.Clear();
                vkGetPhysicalDeviceProperties(devices[i], propertiesPtr);
                uint rawType = *(uint*)(propertiesPtr + DeviceTypeOffset);
                var type = rawType <= (uint)VulkanDeviceType.Cpu
                    ? (VulkanDeviceType)rawType
                    : VulkanDeviceType.Other;

                var nameBytes = properties.Slice(DeviceNameOffset, MaxDeviceNameLength);
                int terminator = nameBytes.IndexOf((byte)0);
                if (terminator >= 0)
                    nameBytes = nameBytes[..terminator];
                string name = Encoding.UTF8.GetString(nameBytes).Trim();
                if (name.Length == 0 || ambiguousNames.Contains(name))
                    continue;

                // 同じ名前に異なる種別が返る場合、名前だけでは照合できない。
                if (!result.TryAdd(name, type) && result[name] != type)
                {
                    result.Remove(name);
                    ambiguousNames.Add(name);
                }
            }
        }
        return result;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct VkApplicationInfo
    {
        public uint StructureType;
        public nint Next;
        public nint ApplicationName;
        public uint ApplicationVersion;
        public nint EngineName;
        public uint EngineVersion;
        public uint ApiVersion;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct VkInstanceCreateInfo
    {
        public uint StructureType;
        public nint Next;
        public uint Flags;
        public nint ApplicationInfo;
        public uint EnabledLayerCount;
        public nint EnabledLayerNames;
        public uint EnabledExtensionCount;
        public nint EnabledExtensionNames;
    }

    internal delegate int CreateInstance(in VkInstanceCreateInfo createInfo, nint allocator, out nint instance);

    [LibraryImport("vulkan-1.dll")]
    private static partial int vkCreateInstance(in VkInstanceCreateInfo createInfo, nint allocator, out nint instance);

    [LibraryImport("vulkan-1.dll")]
    private static partial void vkDestroyInstance(nint instance, nint allocator);

    [LibraryImport("vulkan-1.dll")]
    private static unsafe partial int vkEnumeratePhysicalDevices(nint instance, ref uint physicalDeviceCount,
        nint* physicalDevices);

    [LibraryImport("vulkan-1.dll")]
    private static unsafe partial void vkGetPhysicalDeviceProperties(nint physicalDevice, byte* properties);
}
