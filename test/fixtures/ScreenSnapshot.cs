using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

internal static class ScreenSnapshot
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Coord { public short X, Y; }
    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { public short Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    private struct ScreenInfo
    {
        public Coord Size, Cursor;
        public short Attributes;
        public Rect Window;
        public Coord Maximum;
    }

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetStdHandle(int kind);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetConsoleScreenBufferInfo(IntPtr output, out ScreenInfo info);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetConsoleMode(IntPtr handle, out int mode);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ReadConsoleOutputCharacter(IntPtr output, [Out] char[] text, int length, Coord origin, out int read);

    private static int Main(string[] args)
    {
        try
        {
            IntPtr output = GetStdHandle(-11), input = GetStdHandle(-10);
            ScreenInfo info;
            if (!GetConsoleScreenBufferInfo(output, out info))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            int columns = info.Window.Right - info.Window.Left + 1;
            int rows = info.Window.Bottom - info.Window.Top + 1;
            string[] lines = new string[rows];
            for (int row = 0; row < rows; row++)
            {
                char[] line = new char[columns];
                int read;
                if (!ReadConsoleOutputCharacter(output, line, columns,
                    new Coord { X = info.Window.Left, Y = (short)(info.Window.Top + row) }, out read))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                lines[row] = new string(line, 0, read).Replace('\0', ' ').TrimEnd();
            }
            int inputMode, outputMode;
            GetConsoleMode(input, out inputMode);
            GetConsoleMode(output, out outputMode);
            File.WriteAllText(args[0], new JavaScriptSerializer().Serialize(new
            {
                columns, rows, inputMode, outputMode,
                cursorX = info.Cursor.X, cursorY = info.Cursor.Y,
                lines
            }), new UTF8Encoding(false));
            return 0;
        }
        catch (Exception error) { Console.Error.WriteLine(error.Message); return 1; }
    }
}
