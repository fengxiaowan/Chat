# XiaoMi voice-key bridge (resident process).
# Reads "down" / "up" / "quit" from stdin and synthesizes holding / releasing Ctrl+Win,
# which is the global hotkey of WeChat's own voice input.
#
# Why this exists: WeChat's voice input has no public API, but it registers a GLOBAL
# hotkey. So instead of recording audio ourselves (mic permissions, gain, models...),
# we simply press the key for the user. Recording and recognition stay entirely inside
# the WeChat process.
#
# ASCII only: PowerShell 5.1 parses .ps1 as ANSI, non-ASCII comments get mangled.

$ErrorActionPreference = 'Stop'

$src = @'
using System;
using System.Runtime.InteropServices;

public static class XiaoMiKeys
{
    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct HARDWAREINPUT
    {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    // The union must start at offset 8 on x64 (DWORD type + 4 bytes padding) and be
    // as large as its biggest member (MOUSEINPUT = 32), so sizeof(INPUT) = 40.
    // A too-small struct makes SendInput fail with ERROR_INVALID_PARAMETER (87),
    // which is exactly what happened when this was declared as a plain sequential struct.
    [StructLayout(LayoutKind.Explicit)]
    struct INPUT
    {
        [FieldOffset(0)] public uint type;
        [FieldOffset(8)] public MOUSEINPUT mi;
        [FieldOffset(8)] public KEYBDINPUT ki;
        [FieldOffset(8)] public HARDWAREINPUT hi;
    }

    [DllImport("user32.dll", SetLastError = true)]
    static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    const uint INPUT_KEYBOARD = 1;
    const uint KEYEVENTF_KEYUP = 0x0002;
    const ushort VK_SHIFT = 0x10;
    const ushort VK_CONTROL = 0x11;
    const ushort VK_LWIN = 0x5B;

    public static int Size { get { return Marshal.SizeOf(typeof(INPUT)); } }

    static INPUT K(ushort vk, bool up)
    {
        INPUT i = new INPUT();
        i.type = INPUT_KEYBOARD;
        i.ki.wVk = vk;
        i.ki.dwFlags = up ? KEYEVENTF_KEYUP : 0;
        return i;
    }

    public static uint Down()
    {
        INPUT[] a = new INPUT[] { K(VK_CONTROL, false), K(VK_LWIN, false) };
        return SendInput((uint)a.Length, a, Marshal.SizeOf(typeof(INPUT)));
    }

    public static uint Up()
    {
        INPUT[] a = new INPUT[] { K(VK_LWIN, true), K(VK_CONTROL, true) };
        return SendInput((uint)a.Length, a, Marshal.SizeOf(typeof(INPUT)));
    }
}
'@

Add-Type -TypeDefinition $src -Language CSharp

# Whatever happens, release the keys on the way out. A stuck Win key makes the
# Start menu pop up at random and is very annoying to recover from.
try {
    while ($true) {
        $line = [Console]::In.ReadLine()
        if ($null -eq $line) { break }
        $cmd = $line.Trim().ToLower()
        if ($cmd -eq 'quit') { break }
        $sent = -1
        if ($cmd -eq 'down') { $sent = [XiaoMiKeys]::Down() }
        elseif ($cmd -eq 'up') { $sent = [XiaoMiKeys]::Up() }
        # Ack carries the SendInput return value: 2 means both key events landed,
        # 0 means the system rejected the injection (UIPI / integrity mismatch).
        # The trailing number is GetLastWin32Error: 5 = access denied (UIPI),
        # 87 = bad parameter (wrong struct size).
        $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
        [Console]::Out.WriteLine("ok $sent $err")
        [Console]::Out.Flush()
    }
}
finally {
    try { [void][XiaoMiKeys]::Up() } catch {}
}
