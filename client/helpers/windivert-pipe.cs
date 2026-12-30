// WinDivert packet pipe used by the local process-scoped proxy.
//
// Outbound UDP packets matching the filter are removed from the local network
// path and written to stdout. Inbound IP packets received on stdin are
// injected back into the local stack.
//
// Frame format (both directions), little endian:
//   uint32 packetLength
//   uint32 ifIdx
//   uint32 subIfIdx
//   byte[] packet
//
// The filter is supplied by the Node parent. WinDivert's network layer does
// not support a processId predicate, so the parent derives the matching UDP
// source ports from the sockets owned by the game process and passes a
// source-port filter here.
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Diagnostics;

internal static class WinDivertPipe
{
    private const string Dll = "WinDivert.dll";
    private const int NetworkLayer = 0;
    private const int MaxPacket = 65535;
    private const int AddressSize = 80;
    private const int WaitObject0 = 0;
    private const uint Infinite = 0xFFFFFFFF;

    [DllImport(Dll, CallingConvention = CallingConvention.StdCall, SetLastError = true, CharSet = CharSet.Ansi)]
    private static extern IntPtr WinDivertOpen(string filter, int layer, short priority, ulong flags);

    [DllImport(Dll, CallingConvention = CallingConvention.StdCall, SetLastError = true)]
    private static extern bool WinDivertRecv(
        IntPtr handle, byte[] packet, uint packetLength, out uint recvLength, IntPtr address);

    [DllImport(Dll, CallingConvention = CallingConvention.StdCall, SetLastError = true)]
    private static extern bool WinDivertSend(
        IntPtr handle, byte[] packet, uint packetLength, out uint sendLength, IntPtr address);

    [DllImport(Dll, CallingConvention = CallingConvention.StdCall, SetLastError = true)]
    private static extern bool WinDivertClose(IntPtr handle);

    private static IntPtr handle = IntPtr.Zero;
    private static Stream stdin;
    private static Stream stdout;
    private static string filter;
    private static readonly object StopLock = new object();
    private static bool stopping;

    private static void Log(string text)
    {
        Console.Error.WriteLine("[windivert] " + text);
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
                if (handle != IntPtr.Zero) WinDivertClose(handle);
            }
            catch { }
            handle = IntPtr.Zero;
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

    private static int ReadFrame(Stream stream, out byte[] packet, out uint ifIdx, out uint subIfIdx)
    {
        packet = null;
        ifIdx = 0;
        subIfIdx = 0;
        var header = ReadExact(stream, 12);
        if (header == null) return -1;
        uint length = BitConverter.ToUInt32(header, 0);
        ifIdx = BitConverter.ToUInt32(header, 4);
        subIfIdx = BitConverter.ToUInt32(header, 8);
        if (length == 0) return 0;
        if (length > MaxPacket) throw new InvalidDataException("frame too large: " + length);
        packet = ReadExact(stream, (int)length);
        return packet == null ? -1 : (int)length;
    }

    private static void WriteFrame(Stream stream, byte[] packet, int length, uint ifIdx, uint subIfIdx)
    {
        var header = new byte[12];
        BitConverter.GetBytes((uint)length).CopyTo(header, 0);
        BitConverter.GetBytes(ifIdx).CopyTo(header, 4);
        BitConverter.GetBytes(subIfIdx).CopyTo(header, 8);
        lock (stream)
        {
            stream.Write(header, 0, header.Length);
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
                uint ifIdx;
                uint subIfIdx;
                int length = ReadFrame(stdin, out packet, out ifIdx, out subIfIdx);
                if (length < 0) break;
                if (length == 0) continue;
                IntPtr address = Marshal.AllocHGlobal(AddressSize);
                try
                {
                    for (int i = 0; i < AddressSize; i++) Marshal.WriteByte(address, i, 0);
                    // Layer=NETWORK(0), Event=NETWORK_PACKET(0), Outbound=0 => inbound.
                    Marshal.WriteInt32(address, 16, unchecked((int)ifIdx));
                    Marshal.WriteInt32(address, 20, unchecked((int)subIfIdx));
                    uint sent;
                    if (!WinDivertSend(handle, packet, (uint)length, out sent, address))
                    {
                        throw new IOException("WinDivertSend failed: " + Marshal.GetLastWin32Error());
                    }
                }
                finally
                {
                    Marshal.FreeHGlobal(address);
                }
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
        var packet = new byte[MaxPacket];
        IntPtr address = Marshal.AllocHGlobal(AddressSize);
        try
        {
            while (true)
            {
                uint received;
                for (int i = 0; i < AddressSize; i++) Marshal.WriteByte(address, i, 0);
                if (!WinDivertRecv(handle, packet, (uint)packet.Length, out received, address))
                {
                    int error = Marshal.GetLastWin32Error();
                    if (stopping) break;
                    throw new IOException("WinDivertRecv failed: " + error);
                }
                if (received == 0 || received > MaxPacket) continue;
                uint ifIdx = unchecked((uint)Marshal.ReadInt32(address, 16));
                uint subIfIdx = unchecked((uint)Marshal.ReadInt32(address, 20));
                var data = new byte[received];
                Buffer.BlockCopy(packet, 0, data, 0, (int)received);
                // Deliberately do not call WinDivertSend: the intercepted
                // outbound game packet is dropped locally and forwarded over
                // the remote tunnel instead.
                WriteFrame(stdout, data, (int)received, ifIdx, subIfIdx);
            }
        }
        catch (Exception error)
        {
            if (!stopping) Log("receive loop stopped: " + error.Message);
        }
        finally
        {
            Marshal.FreeHGlobal(address);
            Stop();
        }
    }

    private static int Main(string[] args)
    {
        int parentPid = 0;
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--filter" && i + 1 < args.Length)
            {
                filter = args[++i];
            }
            else if (args[i] == "--parent-pid" && i + 1 < args.Length)
            {
                int.TryParse(args[++i], out parentPid);
            }
            else if (args[i] == "--help")
            {
                Console.Error.WriteLine("windivert-pipe --filter <filter> [--parent-pid <pid>]");
                return 0;
            }
        }
        if (string.IsNullOrWhiteSpace(filter))
        {
            const string usage = "usage: windivert-pipe --filter <filter> [--parent-pid <pid>]";
            Console.Error.WriteLine(usage);
            return 2;
        }

        try
        {
            handle = WinDivertOpen(filter, NetworkLayer, 0, 0);
            if (handle == IntPtr.Zero || handle == new IntPtr(-1))
            {
                int error = Marshal.GetLastWin32Error();
                throw new IOException("WinDivertOpen failed: " + error
                    + (error == 5 ? " (run as Administrator)" : ""));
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
            Log("ready filter=" + filter);
            var inputThread = new Thread(StdinLoop);
            inputThread.IsBackground = true;
            inputThread.Name = "windivert-stdin";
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
