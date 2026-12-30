// Minimal raw-IP pipe over a Wintun adapter.
//
// stdout: repeated [uint32 little-endian length][raw IP packet]
// stdin : repeated [uint32 little-endian length][raw IP packet]
//
// All diagnostics go to stderr. The parent process owns routing and the
// encrypted tunnel; this helper only creates the TUN adapter and moves packets
// between Wintun and the pipes.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

internal static class WintunPipe
{
    private const string Dll = "wintun.dll";
    private const uint WintunSessionCapacity = 0x400000; // 4 MiB
    private const uint ErrorNoMoreItems = 259;
    private const uint WaitObject0 = 0;
    private const uint Infinite = 0xFFFFFFFF;
    private const int MaxPacket = 65535;

    [DllImport(Dll, SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr WintunCreateAdapter(string name, string tunnelType, IntPtr requestedGuid);

    [DllImport(Dll, SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr WintunOpenAdapter(string name);

    [DllImport(Dll, SetLastError = true)]
    private static extern void WintunCloseAdapter(IntPtr adapter);

    [DllImport(Dll, SetLastError = true)]
    private static extern IntPtr WintunStartSession(IntPtr adapter, uint capacity);

    [DllImport(Dll, SetLastError = true)]
    private static extern void WintunEndSession(IntPtr session);

    [DllImport(Dll, SetLastError = true)]
    private static extern IntPtr WintunGetReadWaitEvent(IntPtr session);

    [DllImport(Dll, SetLastError = true)]
    private static extern IntPtr WintunReceivePacket(IntPtr session, out uint packetSize);

    [DllImport(Dll, SetLastError = true)]
    private static extern void WintunReleaseReceivePacket(IntPtr session, IntPtr packet);

    [DllImport(Dll, SetLastError = true)]
    private static extern IntPtr WintunAllocateSendPacket(IntPtr session, uint packetSize);

    [DllImport(Dll, SetLastError = true)]
    private static extern void WintunSendPacket(IntPtr session, IntPtr packet);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    private static IntPtr adapter;
    private static IntPtr session;
    private static Stream stdout;
    private static Stream stdin;
    private static readonly object StopLock = new object();
    private static bool stopping;

    private static void Log(string text)
    {
        Console.Error.WriteLine("[wintun] " + text);
        Console.Error.Flush();
    }

    private static void Stop()
    {
        lock (StopLock)
        {
            if (stopping) return;
            stopping = true;
            try
            {
                if (session != IntPtr.Zero) WintunEndSession(session);
            }
            catch { }
            session = IntPtr.Zero;
            try
            {
                if (adapter != IntPtr.Zero) WintunCloseAdapter(adapter);
            }
            catch { }
            adapter = IntPtr.Zero;
        }
    }

    private static byte[] ReadExact(Stream stream, int length)
    {
        var buffer = new byte[length];
        int offset = 0;
        while (offset < length)
        {
            int read = stream.Read(buffer, offset, length - offset);
            if (read <= 0) return null;
            offset += read;
        }
        return buffer;
    }

    private static int ReadFrame(Stream stream, out byte[] packet)
    {
        packet = null;
        var header = ReadExact(stream, 4);
        if (header == null) return -1;
        uint length = (uint)header[0] | ((uint)header[1] << 8)
            | ((uint)header[2] << 16) | ((uint)header[3] << 24);
        if (length == 0) return 0;
        if (length > MaxPacket)
        {
            throw new InvalidDataException("incoming frame too large: " + length);
        }
        packet = ReadExact(stream, (int)length);
        return packet == null ? -1 : (int)length;
    }

    private static void WriteFrame(Stream stream, byte[] packet, int length)
    {
        var header = new byte[4];
        header[0] = (byte)(length & 0xFF);
        header[1] = (byte)((length >> 8) & 0xFF);
        header[2] = (byte)((length >> 16) & 0xFF);
        header[3] = (byte)((length >> 24) & 0xFF);
        lock (stream)
        {
            stream.Write(header, 0, 4);
            stream.Write(packet, 0, length);
            stream.Flush();
        }
    }

    private static void StdinLoop()
    {
        try
        {
            while (true)
            {
                byte[] packet;
                int length = ReadFrame(stdin, out packet);
                if (length < 0) break;
                if (length == 0) continue;
                IntPtr sendPacket = WintunAllocateSendPacket(session, (uint)length);
                if (sendPacket == IntPtr.Zero)
                {
                    throw new IOException("WintunAllocateSendPacket failed: " + Marshal.GetLastWin32Error());
                }
                Marshal.Copy(packet, 0, sendPacket, length);
                WintunSendPacket(session, sendPacket);
            }
        }
        catch (Exception error)
        {
            Log("stdin loop stopped: " + error.Message);
        }
        finally
        {
            Stop();
        }
    }

    private static void MainLoop()
    {
        try
        {
            IntPtr waitEvent = WintunGetReadWaitEvent(session);
            if (waitEvent == IntPtr.Zero)
            {
                throw new IOException("WintunGetReadWaitEvent failed: " + Marshal.GetLastWin32Error());
            }
            while (true)
            {
                uint size;
                IntPtr packet = WintunReceivePacket(session, out size);
                if (packet == IntPtr.Zero)
                {
                    int error = Marshal.GetLastWin32Error();
                    if (error == (int)ErrorNoMoreItems)
                    {
                        uint wait = WaitForSingleObject(waitEvent, Infinite);
                        if (wait != WaitObject0) throw new IOException("WaitForSingleObject failed: " + wait);
                        continue;
                    }
                    throw new IOException("WintunReceivePacket failed: " + error);
                }
                try
                {
                    if (size > 0 && size <= MaxPacket)
                    {
                        var data = new byte[(int)size];
                        Marshal.Copy(packet, data, 0, (int)size);
                        WriteFrame(stdout, data, (int)size);
                    }
                }
                finally
                {
                    WintunReleaseReceivePacket(session, packet);
                }
            }
        }
        catch (Exception error)
        {
            if (!stopping) Log("receive loop stopped: " + error.Message);
        }
        finally
        {
            Stop();
        }
    }

    private static int Main(string[] args)
    {
        string name = null;
        int parentPid = 0;
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--name" && i + 1 < args.Length)
            {
                name = args[++i];
            }
            else if (args[i] == "--parent-pid" && i + 1 < args.Length)
            {
                int.TryParse(args[++i], out parentPid);
            }
            else if (args[i] == "--help")
            {
                Console.Error.WriteLine("wintun-pipe --name <adapter-name> [--parent-pid <pid>]");
                return 0;
            }
        }
        if (string.IsNullOrWhiteSpace(name))
        {
            Console.Error.WriteLine("usage: wintun-pipe --name <adapter-name> [--parent-pid <pid>]");
            return 2;
        }

        try
        {
            adapter = WintunCreateAdapter(name, "PetitPlanet", IntPtr.Zero);
            if (adapter == IntPtr.Zero)
            {
                int error = Marshal.GetLastWin32Error();
                if (error == 183)
                {
                    adapter = WintunOpenAdapter(name);
                }
                if (adapter == IntPtr.Zero)
                {
                    throw new IOException("WintunCreateAdapter failed: " + error
                        + (error == 5 ? " (run as Administrator)" : ""));
                }
            }
            session = WintunStartSession(adapter, WintunSessionCapacity);
            if (session == IntPtr.Zero)
            {
                throw new IOException("WintunStartSession failed: " + Marshal.GetLastWin32Error());
            }
            stdin = Console.OpenStandardInput();
            stdout = Console.OpenStandardOutput();
            Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e)
            {
                e.Cancel = true;
                Stop();
            };
            AppDomain.CurrentDomain.ProcessExit += delegate { Stop(); };
            if (parentPid > 0)
            {
                var watcher = new Thread(delegate()
                {
                    try
                    {
                        Process.GetProcessById(parentPid).WaitForExit();
                    }
                    catch { }
                    Stop();
                    Environment.Exit(0);
                });
                watcher.IsBackground = true;
                watcher.Name = "parent-watch";
                watcher.Start();
            }
            Log("ready adapter=" + name);
            var inputThread = new Thread(StdinLoop);
            inputThread.IsBackground = true;
            inputThread.Name = "wintun-stdin";
            inputThread.Start();
            MainLoop();
            return 0;
        }
        catch (Exception error)
        {
            Log("fatal: " + error.Message);
            Stop();
            return 1;
        }
    }
}
