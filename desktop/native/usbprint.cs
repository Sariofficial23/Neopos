// Помощник печати по USB-кабелю для кассы NeoPos. Отдельная маленькая программа, а не часть кассы:
// если принтер завис или в нём кончилась бумага, ждёт только она, а касса продолжает работать.
//
//   usbprint list                 — JSON: принтеры на USB-портах и установленные принтеры Windows
//   usbprint id <путь>            — что принтер сообщает о себе (IEEE 1284: марка, модель, языки)
//   usbprint usb <путь>           — байты из stdin прямо в USB-принтер, драйвер не нужен
//   usbprint win <имя принтера>   — байты из stdin через очередь печати Windows без обработки (RAW)
//
// Ответ печати: «ok» или код ошибки. Собирается компилятором .NET Framework, который есть в каждой Windows 10/11
// (desktop/scripts/build-usbprint.mjs), поэтому синтаксис — C# 5.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

static class UsbPrint
{
    /// Сколько ждать, пока принтер примет очередную порцию. Дольше — значит, нет бумаги, открыта крышка или он выключен.
    const int StallMs = 8000;
    const int Chunk = 4096;

    static Guid PrinterInterface = new Guid("28d78fad-5a12-11d1-ae5b-0000f803a8c2");

    static int Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        string cmd = args.Length > 0 ? args[0] : "";
        try
        {
            if (cmd == "list") { Console.Write(List()); return 0; }
            if (args.Length < 2) { Console.Write("bad_args"); return 2; }
            if (cmd == "id") { Console.Write(DeviceId(args[1])); return 0; }
            if (cmd == "usb") { WriteUsb(args[1], ReadInput()); Console.Write("ok"); return 0; }
            if (cmd == "win") { WriteQueue(args[1], ReadInput()); Console.Write("ok"); return 0; }
            Console.Write("bad_args");
            return 2;
        }
        catch (PrintError e) { Console.Write(e.Message); return 1; }
        catch (Exception e) { Console.Write("error: " + e.Message); return 1; }
    }

    class PrintError : Exception { public PrintError(string code) : base(code) { } }

    static byte[] ReadInput()
    {
        using (Stream s = Console.OpenStandardInput())
        using (MemoryStream m = new MemoryStream()) { s.CopyTo(m); return m.ToArray(); }
    }

    // ───────────── Список ─────────────

    static string List()
    {
        StringBuilder o = new StringBuilder("{\"usb\":[");
        IntPtr set = SetupDiGetClassDevs(ref PrinterInterface, null, IntPtr.Zero, 0x12); // PRESENT | DEVICEINTERFACE
        if (set != new IntPtr(-1))
        {
            try
            {
                bool first = true;
                for (uint i = 0; ; i++)
                {
                    IfaceData d = new IfaceData();
                    d.cbSize = Marshal.SizeOf(typeof(IfaceData));
                    if (!SetupDiEnumDeviceInterfaces(set, IntPtr.Zero, ref PrinterInterface, i, ref d)) break;
                    DevInfo dev = new DevInfo();
                    dev.cbSize = Marshal.SizeOf(typeof(DevInfo));
                    string path = InterfacePath(set, ref d, ref dev);
                    if (path == null) continue;
                    if (!first) o.Append(',');
                    first = false;
                    o.Append("{\"path\":").Append(Q(path)).Append(",\"name\":").Append(Q(BusName(set, ref dev))).Append(",\"port\":").Append(Q(PortName(set, ref d))).Append('}');
                }
            }
            finally { SetupDiDestroyDeviceInfoList(set); }
        }
        o.Append("],\"win\":[");
        using (RegistryKey root = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Control\Print\Printers"))
        {
            bool first = true;
            if (root != null)
                foreach (string key in root.GetSubKeyNames())
                    using (RegistryKey k = root.OpenSubKey(key))
                    {
                        if (k == null) continue;
                        int attrs = k.GetValue("Attributes") is int ? (int)k.GetValue("Attributes") : 0;
                        if (!first) o.Append(',');
                        first = false;
                        o.Append("{\"name\":").Append(Q(k.GetValue("Name") as string ?? key)).Append(",\"port\":").Append(Q(k.GetValue("Port") as string ?? ""));
                        o.Append(",\"offline\":").Append((attrs & 0x400) != 0 ? "true" : "false").Append('}');
                    }
        }
        return o.Append("]}").ToString();
    }

    static string InterfacePath(IntPtr set, ref IfaceData d, ref DevInfo dev)
    {
        int need;
        SetupDiGetDeviceInterfaceDetail(set, ref d, IntPtr.Zero, 0, out need, ref dev);
        if (need <= 0) return null;
        IntPtr buf = Marshal.AllocHGlobal(need);
        try
        {
            Marshal.WriteInt32(buf, IntPtr.Size == 8 ? 8 : 6); // cbSize структуры SP_DEVICE_INTERFACE_DETAIL_DATA_W
            if (!SetupDiGetDeviceInterfaceDetail(set, ref d, buf, need, out need, ref dev)) return null;
            return Marshal.PtrToStringUni(new IntPtr(buf.ToInt64() + 4));
        }
        finally { Marshal.FreeHGlobal(buf); }
    }

    /// Имя, которое сообщает сам принтер при подключении кабеля.
    static string BusName(IntPtr set, ref DevInfo dev)
    {
        PropKey key = new PropKey();
        key.fmtid = new Guid("540b947e-8b40-45bc-a8a2-6a0b894cbda2");
        key.pid = 4; // DEVPKEY_Device_BusReportedDeviceDesc
        uint type; int need;
        byte[] buf = new byte[1024];
        if (!SetupDiGetDeviceProperty(set, ref dev, ref key, out type, buf, buf.Length, out need, 0) || need < 2) return "";
        return Encoding.Unicode.GetString(buf, 0, Math.Min(need, buf.Length)).TrimEnd('\0').Trim();
    }

    /// Порт, который Windows дала этому кабелю (USB001…): по нему находим принтер Windows, если драйвер установлен.
    static string PortName(IntPtr set, ref IfaceData d)
    {
        IntPtr h = SetupDiOpenDeviceInterfaceRegKey(set, ref d, 0, 0x20019); // KEY_READ
        if (h == new IntPtr(-1)) return "";
        using (RegistryKey k = RegistryKey.FromHandle(new SafeRegistryHandle(h, true)))
        {
            object n = k.GetValue("Port Number");
            string b = k.GetValue("Base Name") as string;
            return n is int && !string.IsNullOrEmpty(b) ? b + ((int)n).ToString("000") : "";
        }
    }

    static string Q(string s)
    {
        StringBuilder o = new StringBuilder("\"");
        foreach (char c in s ?? "")
            if (c == '"' || c == '\\') o.Append('\\').Append(c);
            else if (c < ' ') o.Append("\\u").Append(((int)c).ToString("x4"));
            else o.Append(c);
        return o.Append('"').ToString();
    }

    // ───────────── USB напрямую ─────────────

    static SafeFileHandle Open(string path, uint access)
    {
        SafeFileHandle h = CreateFile(path, access, 3, IntPtr.Zero, 3, 0x40000000, IntPtr.Zero); // SHARE_RW, OPEN_EXISTING, OVERLAPPED
        if (!h.IsInvalid) return h;
        int e = Marshal.GetLastWin32Error();
        throw new PrintError(e == 5 || e == 32 || e == 170 || e == 231 ? "printer_busy" : "printer_unplugged");
    }

    static void WriteUsb(string path, byte[] data)
    {
        using (SafeFileHandle h = Open(path, 0x40000000)) // GENERIC_WRITE
        {
            GCHandle pin = GCHandle.Alloc(data, GCHandleType.Pinned);
            try
            {
                for (int at = 0; at < data.Length; )
                {
                    IntPtr from = new IntPtr(pin.AddrOfPinnedObject().ToInt64() + at);
                    int size = Math.Min(Chunk, data.Length - at);
                    int done = Overlap(h, StallMs, delegate(ref NativeOverlapped ov) { return WriteFile(h, from, size, IntPtr.Zero, ref ov); });
                    if (done < 0) throw new PrintError(NoPaper(h) ? "printer_no_paper" : "printer_stalled");
                    if (done == 0) throw new PrintError("printer_stalled");
                    at += done;
                }
            }
            finally { pin.Free(); }
        }
    }

    delegate bool Start(ref NativeOverlapped ov);

    /// Запускает операцию и ждёт её не дольше ms. Возвращает число байт или −1, если принтер молчит.
    static int Overlap(SafeFileHandle h, int ms, Start start)
    {
        using (ManualResetEvent ev = new ManualResetEvent(false))
        {
            // Структура живёт в неуправляемой памяти: система пишет в неё, пока операция не закончится.
            IntPtr mem = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(NativeOverlapped)));
            try
            {
                NativeOverlapped init = new NativeOverlapped();
                init.EventHandle = ev.SafeWaitHandle.DangerousGetHandle();
                Marshal.StructureToPtr(init, mem, false);
                return Run(h, ms, ev, mem, start);
            }
            finally { Marshal.FreeHGlobal(mem); }
        }
    }

    static unsafe int Run(SafeFileHandle h, int ms, ManualResetEvent ev, IntPtr mem, Start start)
    {
        if (!start(ref *(NativeOverlapped*)mem))
        {
            int e = Marshal.GetLastWin32Error();
            if (e != 997) throw new PrintError("printer_unplugged"); // не ERROR_IO_PENDING
        }
        bool late = !ev.WaitOne(ms);
        if (late) CancelIo(h);
        int n;
        bool ok = GetOverlappedResult(h, mem, out n, true);
        if (late && !(ok && n > 0)) return -1;
        if (!ok) throw new PrintError("printer_unplugged");
        return n;
    }

    /// Ответ принтера на служебный запрос (IOCTL usbprint.sys) или null.
    static byte[] Ask(SafeFileHandle h, uint code, int size)
    {
        IntPtr buf = Marshal.AllocHGlobal(size);
        try
        {
            int n = Overlap(h, 1500, delegate(ref NativeOverlapped ov) { return DeviceIoControl(h, code, IntPtr.Zero, 0, buf, size, IntPtr.Zero, ref ov); });
            if (n <= 0) return null;
            byte[] r = new byte[n];
            Marshal.Copy(buf, r, 0, n);
            return r;
        }
        catch (PrintError) { return null; }
        finally { Marshal.FreeHGlobal(buf); }
    }

    static bool NoPaper(SafeFileHandle h)
    {
        byte[] s = Ask(h, 0x220030, 4); // IOCTL_USBPRINT_GET_LPT_STATUS
        return s != null && (s[0] & 0x20) != 0;
    }

    static string DeviceId(string path)
    {
        using (SafeFileHandle h = Open(path, 0xC0000000))
        {
            byte[] r = Ask(h, 0x220034, 1024); // IOCTL_USBPRINT_GET_1284_ID; первые два байта — длина
            return r == null || r.Length < 3 ? "" : Encoding.ASCII.GetString(r, 2, r.Length - 2).TrimEnd('\0');
        }
    }

    // ───────────── Очередь Windows ─────────────

    static void WriteQueue(string name, byte[] data)
    {
        IntPtr h;
        if (!OpenPrinter(name, out h, IntPtr.Zero)) throw new PrintError("printer_unplugged");
        try
        {
            DocInfo doc = new DocInfo();
            doc.name = "NeoPos";
            doc.type = "RAW";
            // Драйвер не принимает готовые команды (например, офисный принтер): касса напечатает через драйвер.
            if (StartDocPrinter(h, 1, doc) == 0) throw new PrintError(Marshal.GetLastWin32Error() == 1804 ? "raw_unsupported" : "printer_queue");
            try
            {
                int n;
                if (!StartPagePrinter(h) || !WritePrinter(h, data, data.Length, out n) || n != data.Length) throw new PrintError("printer_queue");
                EndPagePrinter(h);
            }
            finally { EndDocPrinter(h); }
        }
        finally { ClosePrinter(h); }
    }

    // ───────────── Windows API ─────────────

    [StructLayout(LayoutKind.Sequential)] struct IfaceData { public int cbSize; public Guid guid; public int flags; public IntPtr reserved; }
    [StructLayout(LayoutKind.Sequential)] struct DevInfo { public int cbSize; public Guid guid; public int inst; public IntPtr reserved; }
    [StructLayout(LayoutKind.Sequential)] struct PropKey { public Guid fmtid; public uint pid; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] class DocInfo { public string name; public string output; public string type; }

    [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr SetupDiGetClassDevs(ref Guid g, string e, IntPtr w, int flags);
    [DllImport("setupapi.dll", SetLastError = true)] static extern bool SetupDiEnumDeviceInterfaces(IntPtr s, IntPtr d, ref Guid g, uint i, ref IfaceData o);
    [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool SetupDiGetDeviceInterfaceDetail(IntPtr s, ref IfaceData d, IntPtr buf, int size, out int need, ref DevInfo dev);
    [DllImport("setupapi.dll", EntryPoint = "SetupDiGetDevicePropertyW", SetLastError = true)] static extern bool SetupDiGetDeviceProperty(IntPtr s, ref DevInfo d, ref PropKey k, out uint type, byte[] buf, int size, out int need, uint flags);
    [DllImport("setupapi.dll", SetLastError = true)] static extern IntPtr SetupDiOpenDeviceInterfaceRegKey(IntPtr s, ref IfaceData d, uint r, uint sam);
    [DllImport("setupapi.dll")] static extern bool SetupDiDestroyDeviceInfoList(IntPtr s);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern SafeFileHandle CreateFile(string p, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr t);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool WriteFile(SafeFileHandle h, IntPtr b, int n, IntPtr done, ref NativeOverlapped ov);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool DeviceIoControl(SafeFileHandle h, uint code, IntPtr i, int il, IntPtr o, int ol, IntPtr done, ref NativeOverlapped ov);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetOverlappedResult(SafeFileHandle h, IntPtr ov, out int n, bool wait);
    [DllImport("kernel32.dll")] static extern bool CancelIo(SafeFileHandle h);

    [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool OpenPrinter(string n, out IntPtr h, IntPtr d);
    [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)] static extern int StartDocPrinter(IntPtr h, int level, [In] DocInfo d);
    [DllImport("winspool.drv", SetLastError = true)] static extern bool StartPagePrinter(IntPtr h);
    [DllImport("winspool.drv", SetLastError = true)] static extern bool WritePrinter(IntPtr h, byte[] b, int n, out int done);
    [DllImport("winspool.drv")] static extern bool EndPagePrinter(IntPtr h);
    [DllImport("winspool.drv")] static extern bool EndDocPrinter(IntPtr h);
    [DllImport("winspool.drv")] static extern bool ClosePrinter(IntPtr h);
}
