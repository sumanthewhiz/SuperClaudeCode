using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace SuperClaudeCode
{
    internal static class TerminalHost
    {
        [StructLayout(LayoutKind.Sequential)]
        private struct Size { public short X; public short Y; }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct Startup
        {
            public int cb;
            public IntPtr reserved, desktop, title;
            public int x, y, width, height, charsX, charsY, fill, flags;
            public short show, reservedSize;
            public IntPtr reservedBytes, input, output, error;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct ExtendedStartup { public Startup info; public IntPtr attributes; }

        [StructLayout(LayoutKind.Sequential)]
        private struct ProcessInfo { public IntPtr process, thread; public int processId, threadId; }

        private sealed class Launch
        {
            public Launch() { }
            public string command { get; set; }
            public string[] args { get; set; }
            public string cwd { get; set; }
            public int columns { get; set; }
            public int rows { get; set; }
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CreatePipe(out IntPtr read, out IntPtr write, IntPtr security, int size);
        [DllImport("kernel32.dll")]
        private static extern int CreatePseudoConsole(Size size, IntPtr input, IntPtr output, int flags, out IntPtr console);
        [DllImport("kernel32.dll")]
        private static extern int ResizePseudoConsole(IntPtr console, Size size);
        [DllImport("kernel32.dll")]
        private static extern void ClosePseudoConsole(IntPtr console);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
        [DllImport("kernel32.dll")]
        private static extern void DeleteProcThreadAttributeList(IntPtr list);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcess(string application, StringBuilder commandLine, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, int flags, IntPtr environment, string cwd, ref ExtendedStartup startup, out ProcessInfo process);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool ReadFile(IntPtr file, byte[] bytes, int count, out int read, IntPtr overlapped);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool WriteFile(IntPtr file, byte[] bytes, int count, out int written, IntPtr overlapped);
        [DllImport("kernel32.dll")]
        private static extern int WaitForSingleObject(IntPtr handle, int timeout);
        [DllImport("kernel32.dll")]
        private static extern bool GetExitCodeProcess(IntPtr process, out int code);
        [DllImport("kernel32.dll")]
        private static extern bool TerminateProcess(IntPtr process, int code);
        [DllImport("kernel32.dll")]
        private static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll")]
        private static extern IntPtr GetStdHandle(int kind);
        [DllImport("kernel32.dll")]
        private static extern bool SetStdHandle(int kind, IntPtr handle);

        private static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
        private static Size Dimensions(int columns, int rows)
        {
            return new Size { X = (short)Math.Max(2, Math.Min(500, columns)), Y = (short)Math.Max(2, Math.Min(300, rows)) };
        }

        private static string Quote(string value)
        {
            StringBuilder result = new StringBuilder("\"");
            int slashes = 0;
            foreach (char character in value)
            {
                if (character == '\\') { slashes++; continue; }
                result.Append('\\', character == '"' ? slashes * 2 + 1 : slashes);
                result.Append(character);
                slashes = 0;
            }
            result.Append('\\', slashes * 2);
            return result.Append('"').ToString();
        }

        private static byte[] ReadExactly(Stream stream, int count)
        {
            byte[] data = new byte[count];
            int offset = 0;
            while (offset < count)
            {
                int read = stream.Read(data, offset, count - offset);
                if (read == 0) return null;
                offset += read;
            }
            return data;
        }

        private static int Run()
        {
            Stream input = Console.OpenStandardInput();
            MemoryStream setup = new MemoryStream();
            int next;
            while ((next = input.ReadByte()) != -1 && next != 10)
            {
                if (setup.Length >= 1024 * 1024) throw new InvalidDataException("Launch configuration is too large.");
                setup.WriteByte((byte)next);
            }
            Launch launch = new JavaScriptSerializer().Deserialize<Launch>(Encoding.UTF8.GetString(setup.ToArray()));
            if (launch == null || String.IsNullOrEmpty(launch.command) || !Path.IsPathRooted(launch.command))
                throw new InvalidDataException("An absolute executable path is required.");

            IntPtr inputRead = IntPtr.Zero, inputWrite = IntPtr.Zero;
            IntPtr outputRead = IntPtr.Zero, outputWrite = IntPtr.Zero;
            IntPtr console = IntPtr.Zero, attributes = IntPtr.Zero;
            ProcessInfo process = new ProcessInfo();
            bool initialized = false;
            try
            {
                Check(CreatePipe(out inputRead, out inputWrite, IntPtr.Zero, 0));
                Check(CreatePipe(out outputRead, out outputWrite, IntPtr.Zero, 0));
                Marshal.ThrowExceptionForHR(CreatePseudoConsole(Dimensions(launch.columns, launch.rows), inputRead, outputWrite, 0, out console));
                IntPtr bytes = IntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref bytes);
                attributes = Marshal.AllocHGlobal(bytes);
                Check(InitializeProcThreadAttributeList(attributes, 1, 0, ref bytes));
                initialized = true;
                Check(UpdateProcThreadAttribute(attributes, 0, new IntPtr(0x00020016), console, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
                ExtendedStartup startup = new ExtendedStartup();
                startup.info.cb = Marshal.SizeOf(typeof(ExtendedStartup));
                startup.attributes = attributes;
                StringBuilder command = new StringBuilder(Quote(launch.command));
                foreach (string argument in launch.args ?? new string[0]) command.Append(' ').Append(Quote(argument));
                IntPtr savedInput = GetStdHandle(-10), savedOutput = GetStdHandle(-11), savedError = GetStdHandle(-12);
                try
                {
                    // The child must get console handles, not this host's framed transport pipes.
                    SetStdHandle(-10, IntPtr.Zero);
                    SetStdHandle(-11, IntPtr.Zero);
                    SetStdHandle(-12, IntPtr.Zero);
                    Check(CreateProcess(launch.command, command, IntPtr.Zero, IntPtr.Zero, false, 0x00080000, IntPtr.Zero, launch.cwd, ref startup, out process));
                }
                finally
                {
                    SetStdHandle(-10, savedInput);
                    SetStdHandle(-11, savedOutput);
                    SetStdHandle(-12, savedError);
                }
                CloseHandle(inputRead); inputRead = IntPtr.Zero;
                CloseHandle(outputWrite); outputWrite = IntPtr.Zero;
                CloseHandle(process.thread); process.thread = IntPtr.Zero;

                IntPtr child = process.process, incoming = inputWrite, outgoing = outputRead, terminal = console;
                Thread reader = new Thread(delegate()
                {
                    Stream output = Console.OpenStandardOutput();
                    byte[] buffer = new byte[65536];
                    int count;
                    bool discard = false;
                    while (ReadFile(outgoing, buffer, buffer.Length, out count, IntPtr.Zero) && count > 0)
                    {
                        if (discard) continue;
                        try { output.Write(buffer, 0, count); output.Flush(); }
                        catch (IOException) { discard = true; TerminateProcess(child, 130); }
                    }
                });
                reader.IsBackground = true;
                reader.Start();
                Thread writer = new Thread(delegate()
                {
                    try
                    {
                        while (true)
                        {
                            byte[] header = ReadExactly(input, 5);
                            if (header == null) break;
                            int length = BitConverter.ToInt32(header, 1);
                            if (length < 0 || length > 4 * 1024 * 1024) break;
                            byte[] body = ReadExactly(input, length);
                            if (body == null) break;
                            if (header[0] == 1)
                            {
                                int written;
                                if (!WriteFile(incoming, body, body.Length, out written, IntPtr.Zero) || written != body.Length) break;
                            }
                            else if (header[0] == 2 && length == 8)
                                ResizePseudoConsole(terminal, Dimensions(BitConverter.ToInt32(body, 0), BitConverter.ToInt32(body, 4)));
                            else break;
                        }
                    }
                    catch (IOException) { }
                    int code;
                    if (GetExitCodeProcess(child, out code) && code == 259) TerminateProcess(child, 130);
                });
                writer.IsBackground = true;
                writer.Start();
                WaitForSingleObject(child, -1);
                int exitCode;
                Check(GetExitCodeProcess(child, out exitCode));
                ClosePseudoConsole(console); console = IntPtr.Zero;
                reader.Join(5000);
                return exitCode;
            }
            finally
            {
                if (console != IntPtr.Zero) ClosePseudoConsole(console);
                if (initialized) DeleteProcThreadAttributeList(attributes);
                if (attributes != IntPtr.Zero) Marshal.FreeHGlobal(attributes);
                foreach (IntPtr handle in new IntPtr[] { inputRead, inputWrite, outputRead, outputWrite, process.thread, process.process })
                    if (handle != IntPtr.Zero) CloseHandle(handle);
            }
        }

        private static int Main()
        {
            try { return Run(); }
            catch (Exception error) { Console.Error.WriteLine("Terminal host: " + error.Message); return 1; }
        }
    }
}
