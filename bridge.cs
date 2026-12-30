using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace PcBridge {
    class Program {
        [DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        static extern bool SetCursorPos(int X, int Y);

        [DllImport("user32.dll")]
        static extern bool GetCursorPos(out POINT lpPoint);

        [DllImport("user32.dll")]
        static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, UIntPtr dwExtraInfo);

        [DllImport("user32.dll")]
        static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

        [DllImport("user32.dll")]
        static extern bool LockWorkStation();

        [DllImport("user32.dll")]
        static extern bool GetCursorInfo(out CURSORINFO pci);

        [DllImport("user32.dll")]
        static extern bool DrawIcon(IntPtr hDC, int X, int Y, IntPtr hIcon);

        [DllImport("user32.dll", SetLastError = true)]
        static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [StructLayout(LayoutKind.Sequential)]
        public struct INPUT {
            public uint type;
            public InputUnion u;
        }

        [StructLayout(LayoutKind.Explicit)]
        public struct InputUnion {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
            [FieldOffset(0)] public HARDWAREINPUT hi;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MOUSEINPUT {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct KEYBDINPUT {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct HARDWAREINPUT {
            public uint uMsg;
            public ushort wParamL;
            public ushort wParamH;
        }

        const uint INPUT_KEYBOARD = 1;
        const uint KEYEVENTF_UNICODE = 0x0004;

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT { public int X; public int Y; }

        [StructLayout(LayoutKind.Sequential)]
        public struct CURSORINFO {
            public int cbSize;
            public int flags;
            public IntPtr hCursor;
            public POINT ptScreenPos;
        }

        const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        const uint MOUSEEVENTF_LEFTUP = 0x0004;
        const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        const uint MOUSEEVENTF_WHEEL = 0x0800;

        const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        const uint KEYEVENTF_KEYUP = 0x0002;

        const int CURSOR_SHOWING = 0x00000001;

        static ImageCodecInfo jpegEncoder = null;
        static Bitmap cachedFullBmp = null;
        static Graphics cachedGFull = null;
        static Bitmap cachedSmallBmp = null;
        static Graphics cachedGSmall = null;
        static int lastTargetW = 0;
        static int lastTargetH = 0;
        static MemoryStream cachedMs = new MemoryStream(131072);
        static readonly object stdoutLock = new object();
        static readonly object screenshotReqLock = new object();
        static readonly AutoResetEvent screenshotSignal = new AutoResetEvent(false);
        static int pendingQuality = 60;
        static double pendingScale = 1.0;
        static bool allowCmd = false;

        static void WriteJsonLine(string line) {
            lock (stdoutLock) {
                Console.WriteLine(line);
            }
        }

        static void ScreenshotWorker() {
            while (true) {
                screenshotSignal.WaitOne();
                int q;
                double sc;
                lock (screenshotReqLock) {
                    q = pendingQuality;
                    sc = pendingScale;
                }
                try {
                    TakeFastScreenshot(q, sc);
                } catch (Exception ex) {
                    WriteJsonLine("{\"error\":" + EscapeJson(ex.Message) + "}");
                }
            }
        }

        static void Main(string[] args) {
            try { SetProcessDPIAware(); } catch {}
            allowCmd = Environment.GetEnvironmentVariable("PC_REMOTE_ALLOW_CMD") == "1";

            Console.InputEncoding = Encoding.UTF8;
            Console.OutputEncoding = Encoding.UTF8;

            foreach (var codec in ImageCodecInfo.GetImageEncoders()) {
                if (codec.FormatID == ImageFormat.Jpeg.Guid) {
                    jpegEncoder = codec;
                    break;
                }
            }

            Thread screenThread = new Thread(ScreenshotWorker);
            screenThread.IsBackground = true;
            screenThread.Start();

            WriteJsonLine("{\"status\":\"ready\"}");

            string line;
            while ((line = Console.ReadLine()) != null) {
                line = line.Trim();
                if (string.IsNullOrEmpty(line)) continue;
                try {
                    ProcessCommand(line);
                } catch (Exception ex) {
                    WriteJsonLine("{\"error\":" + EscapeJson(ex.Message) + "}");
                }
            }
        }

        static void ProcessCommand(string json) {
            var map = ParseSimpleJson(json);
            if (!map.ContainsKey("type")) return;

            string type = map["type"];

            switch (type) {
                case "mouse_move":
                case "m":
                    POINT cur;
                    GetCursorPos(out cur);
                    int dx = int.Parse(map.ContainsKey("dx") ? map["dx"] : "0");
                    int dy = int.Parse(map.ContainsKey("dy") ? map["dy"] : "0");
                    SetCursorPos(cur.X + dx, cur.Y + dy);
                    break;

                case "mouse_abs":
                    int ax = int.Parse(map["x"]);
                    int ay = int.Parse(map["y"]);
                    SetCursorPos(ax, ay);
                    break;

                case "mouse_down":
                    string btnDown = map.ContainsKey("btn") ? map["btn"] : "left";
                    if (btnDown == "right") mouse_event(MOUSEEVENTF_RIGHTDOWN, 0, 0, 0, UIntPtr.Zero);
                    else if (btnDown == "middle") mouse_event(MOUSEEVENTF_MIDDLEDOWN, 0, 0, 0, UIntPtr.Zero);
                    else mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
                    break;

                case "mouse_up":
                    string btnUp = map.ContainsKey("btn") ? map["btn"] : "left";
                    if (btnUp == "right") mouse_event(MOUSEEVENTF_RIGHTUP, 0, 0, 0, UIntPtr.Zero);
                    else if (btnUp == "middle") mouse_event(MOUSEEVENTF_MIDDLEUP, 0, 0, 0, UIntPtr.Zero);
                    else mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
                    break;

                case "mouse_click":
                    string btnClick = map.ContainsKey("btn") ? map["btn"] : "left";
                    if (btnClick == "right") {
                        mouse_event(MOUSEEVENTF_RIGHTDOWN, 0, 0, 0, UIntPtr.Zero);
                        mouse_event(MOUSEEVENTF_RIGHTUP, 0, 0, 0, UIntPtr.Zero);
                    } else if (btnClick == "middle") {
                        mouse_event(MOUSEEVENTF_MIDDLEDOWN, 0, 0, 0, UIntPtr.Zero);
                        mouse_event(MOUSEEVENTF_MIDDLEUP, 0, 0, 0, UIntPtr.Zero);
                    } else {
                        mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
                        mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
                    }
                    break;

                case "mouse_dblclick":
                    mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
                    mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
                    Thread.Sleep(20);
                    mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
                    mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
                    break;

                case "mouse_wheel":
                    int wheelDelta = int.Parse(map.ContainsKey("delta") ? map["delta"] : "0");
                    mouse_event(MOUSEEVENTF_WHEEL, 0, 0, (uint)wheelDelta, UIntPtr.Zero);
                    break;

                case "key_tap":
                    string key = map["key"].ToLower();
                    TapKey(key);
                    break;

                case "key_down":
                    string kd = map["key"].ToLower();
                    KeyDown(kd);
                    break;

                case "key_up":
                    string ku = map["key"].ToLower();
                    KeyUp(ku);
                    break;

                case "hotkey":
                    string combo = map["keys"];
                    ExecuteHotkey(combo);
                    break;

                case "type_text":
                    string text = map["text"];
                    SendUnicodeText(text);
                    break;

                case "system":
                    string action = map["action"].ToLower();
                    ExecuteSystemAction(action);
                    break;

                case "open_url":
                    string url = map["url"];
                    if (url.StartsWith("http://") || url.StartsWith("https://")) {
                        Process.Start(url);
                    }
                    break;

                case "launch":
                    string app = map["app"].ToLower();
                    LaunchApplication(app);
                    break;

                case "cmd":
                    if (!allowCmd) {
                        WriteJsonLine("{\"error\":\"Command execution is disabled\"}");
                        break;
                    }
                    string cmd = map["cmd"];
                    string cmdOutput = RunShellCommand(cmd);
                    WriteJsonLine("{\"status\":\"ok\",\"output\":" + EscapeJson(cmdOutput) + "}");
                    break;

                case "ping":
                    WriteJsonLine("{\"status\":\"pong\"}");
                    break;

                case "sys_info":
                    Rectangle bounds = Screen.PrimaryScreen.Bounds;
                    WriteJsonLine(string.Format(
                        "{{\"status\":\"ok\",\"type\":\"sys_info\",\"width\":{0},\"height\":{1},\"host\":{2},\"user\":{3}}}",
                        bounds.Width, bounds.Height,
                        EscapeJson(Environment.MachineName),
                        EscapeJson(Environment.UserName)
                    ));
                    break;

                case "screenshot":
                    int q = map.ContainsKey("quality") ? int.Parse(map["quality"]) : 60;
                    double sc = map.ContainsKey("scale") ? double.Parse(map["scale"], System.Globalization.CultureInfo.InvariantCulture) : 1.0;
                    lock (screenshotReqLock) {
                        pendingQuality = q;
                        pendingScale = sc;
                    }
                    screenshotSignal.Set();
                    break;

                default:
                    break;
            }
        }

        static void TakeFastScreenshot(int quality, double scale) {
            Rectangle bounds = Screen.PrimaryScreen.Bounds;
            if (scale <= 0.1 || scale > 1.0) scale = 1.0;

            int targetW = (int)(bounds.Width * scale);
            int targetH = (int)(bounds.Height * scale);

            // Initialize or recreate cached full-screen bitmap
            if (cachedFullBmp == null || cachedFullBmp.Width != bounds.Width || cachedFullBmp.Height != bounds.Height) {
                if (cachedGFull != null) { cachedGFull.Dispose(); cachedGFull = null; }
                if (cachedFullBmp != null) { cachedFullBmp.Dispose(); cachedFullBmp = null; }
                cachedFullBmp = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppRgb);
                cachedGFull = Graphics.FromImage(cachedFullBmp);
            }

            // Capture screen
            cachedGFull.CopyFromScreen(bounds.X, bounds.Y, 0, 0, bounds.Size);
            IntPtr hdc = IntPtr.Zero;
            try {
                CURSORINFO pci;
                pci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
                if (GetCursorInfo(out pci) && pci.flags == CURSOR_SHOWING) {
                    hdc = cachedGFull.GetHdc();
                    DrawIcon(hdc, pci.ptScreenPos.X - bounds.X, pci.ptScreenPos.Y - bounds.Y, pci.hCursor);
                }
            } catch {} finally {
                if (hdc != IntPtr.Zero) {
                    try { cachedGFull.ReleaseHdc(hdc); } catch {}
                }
            }

            cachedMs.SetLength(0);

            if (jpegEncoder != null) {
                using (EncoderParameters ep = new EncoderParameters(1))
                using (EncoderParameter epParam = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality)) {
                    ep.Param[0] = epParam;

                    if (targetW >= bounds.Width - 10 && targetH >= bounds.Height - 10) {
                        cachedFullBmp.Save(cachedMs, jpegEncoder, ep);
                        string b64 = Convert.ToBase64String(cachedMs.GetBuffer(), 0, (int)cachedMs.Length);
                        WriteJsonLine(string.Format(
                            "{{\"type\":\"screen\",\"width\":{0},\"height\":{1},\"data\":\"{2}\"}}",
                            bounds.Width, bounds.Height, b64
                        ));
                        return;
                    }

                    if (cachedSmallBmp == null || lastTargetW != targetW || lastTargetH != targetH) {
                        if (cachedGSmall != null) { cachedGSmall.Dispose(); cachedGSmall = null; }
                        if (cachedSmallBmp != null) { cachedSmallBmp.Dispose(); cachedSmallBmp = null; }
                        cachedSmallBmp = new Bitmap(targetW, targetH, PixelFormat.Format32bppRgb);
                        cachedGSmall = Graphics.FromImage(cachedSmallBmp);
                        cachedGSmall.InterpolationMode = InterpolationMode.Bilinear;
                        cachedGSmall.PixelOffsetMode = PixelOffsetMode.HighSpeed;
                        cachedGSmall.SmoothingMode = SmoothingMode.HighSpeed;
                        lastTargetW = targetW;
                        lastTargetH = targetH;
                    }

                    cachedGSmall.DrawImage(cachedFullBmp, 0, 0, targetW, targetH);
                    cachedSmallBmp.Save(cachedMs, jpegEncoder, ep);
                    string b64Small = Convert.ToBase64String(cachedMs.GetBuffer(), 0, (int)cachedMs.Length);
                    WriteJsonLine(string.Format(
                        "{{\"type\":\"screen\",\"width\":{0},\"height\":{1},\"data\":\"{2}\"}}",
                        bounds.Width, bounds.Height, b64Small
                    ));
                    return;
                }
            }

            // Fallback if no JPEG encoder
            if (targetW >= bounds.Width - 10 && targetH >= bounds.Height - 10) {
                cachedFullBmp.Save(cachedMs, ImageFormat.Jpeg);
                string b64 = Convert.ToBase64String(cachedMs.GetBuffer(), 0, (int)cachedMs.Length);
                WriteJsonLine(string.Format(
                    "{{\"type\":\"screen\",\"width\":{0},\"height\":{1},\"data\":\"{2}\"}}",
                    bounds.Width, bounds.Height, b64
                ));
                return;
            }

            if (cachedSmallBmp == null || lastTargetW != targetW || lastTargetH != targetH) {
                if (cachedGSmall != null) { cachedGSmall.Dispose(); cachedGSmall = null; }
                if (cachedSmallBmp != null) { cachedSmallBmp.Dispose(); cachedSmallBmp = null; }
                cachedSmallBmp = new Bitmap(targetW, targetH, PixelFormat.Format32bppRgb);
                cachedGSmall = Graphics.FromImage(cachedSmallBmp);
                cachedGSmall.InterpolationMode = InterpolationMode.Bilinear;
                cachedGSmall.PixelOffsetMode = PixelOffsetMode.HighSpeed;
                cachedGSmall.SmoothingMode = SmoothingMode.HighSpeed;
                lastTargetW = targetW;
                lastTargetH = targetH;
            }

            cachedGSmall.DrawImage(cachedFullBmp, 0, 0, targetW, targetH);
            cachedSmallBmp.Save(cachedMs, ImageFormat.Jpeg);

            string b64Fallback = Convert.ToBase64String(cachedMs.GetBuffer(), 0, (int)cachedMs.Length);
            WriteJsonLine(string.Format(
                "{{\"type\":\"screen\",\"width\":{0},\"height\":{1},\"data\":\"{2}\"}}",
                bounds.Width, bounds.Height, b64Fallback
            ));
        }

        static void ExecuteHotkey(string combo) {
            string[] parts = combo.ToLower().Split(new char[] { '+', ' ' }, StringSplitOptions.RemoveEmptyEntries);
            List<byte> pressed = new List<byte>();

            foreach (var part in parts) {
                byte vk = GetVirtualKey(part);
                if (vk != 0) {
                    keybd_event(vk, 0, 0, UIntPtr.Zero);
                    pressed.Add(vk);
                    Thread.Sleep(10);
                }
            }

            Thread.Sleep(20);

            for (int i = pressed.Count - 1; i >= 0; i--) {
                keybd_event(pressed[i], 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
            }
        }

        static void TapKey(string key) {
            KeyDown(key);
            Thread.Sleep(15);
            KeyUp(key);
        }

        static void KeyDown(string key) {
            byte vk = GetVirtualKey(key);
            if (vk != 0) keybd_event(vk, 0, 0, UIntPtr.Zero);
        }

        static void KeyUp(string key) {
            byte vk = GetVirtualKey(key);
            if (vk != 0) keybd_event(vk, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
        }

        static byte GetVirtualKey(string key) {
            switch (key.ToLower()) {
                case "enter": case "return": return 0x0D;
                case "esc": case "escape": return 0x1B;
                case "backspace": return 0x08;
                case "tab": return 0x09;
                case "space": return 0x20;
                case "shift": return 0x10;
                case "ctrl": case "control": return 0x11;
                case "alt": return 0x12;
                case "win": case "windows": return 0x5B;
                case "left": return 0x25;
                case "up": return 0x26;
                case "right": return 0x27;
                case "down": return 0x28;
                case "delete": case "del": return 0x2E;
                case "home": return 0x24;
                case "end": return 0x23;
                case "pageup": return 0x21;
                case "pagedown": return 0x22;
                case "volup": return 0xAF;
                case "voldown": return 0xAE;
                case "volmute": return 0xAD;
                case "mediaplay": return 0xB3;
                case "medianext": return 0xB0;
                case "mediaprev": return 0xB1;
                case "f1": return 0x70;
                case "f2": return 0x71;
                case "f3": return 0x72;
                case "f4": return 0x73;
                case "f5": return 0x74;
                case "f6": return 0x75;
                case "f7": return 0x76;
                case "f8": return 0x77;
                case "f9": return 0x78;
                case "f10": return 0x79;
                case "f11": return 0x7A;
                case "f12": return 0x7B;
                default:
                    if (key.Length == 1) {
                        char c = char.ToUpper(key[0]);
                        if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) {
                            return (byte)c;
                        }
                    }
                    return 0;
            }
        }

        static void ExecuteSystemAction(string action) {
            switch (action) {
                case "vol_up":
                    keybd_event(0xAF, 0, 0, UIntPtr.Zero);
                    keybd_event(0xAF, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
                    break;
                case "vol_up_5":
                    for (int i = 0; i < 5; i++) {
                        keybd_event(0xAF, 0, 0, UIntPtr.Zero);
                        keybd_event(0xAF, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
                        Thread.Sleep(5);
                    }
                    break;
                case "vol_down":
                    keybd_event(0xAE, 0, 0, UIntPtr.Zero);
                    keybd_event(0xAE, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
                    break;
                case "vol_down_5":
                    for (int i = 0; i < 5; i++) {
                        keybd_event(0xAE, 0, 0, UIntPtr.Zero);
                        keybd_event(0xAE, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
                        Thread.Sleep(5);
                    }
                    break;
                case "vol_mute":
                    keybd_event(0xAD, 0, 0, UIntPtr.Zero);
                    keybd_event(0xAD, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
                    break;
                case "media_play":
                    keybd_event(0xB3, 0, 0, UIntPtr.Zero);
                    keybd_event(0xB3, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
                    break;
                case "media_next":
                    keybd_event(0xB0, 0, 0, UIntPtr.Zero);
                    keybd_event(0xB0, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
                    break;
                case "media_prev":
                    keybd_event(0xB1, 0, 0, UIntPtr.Zero);
                    keybd_event(0xB1, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
                    break;
                case "lock":
                    LockWorkStation();
                    break;
                case "sleep":
                    Application.SetSuspendState(PowerState.Suspend, true, true);
                    break;
                case "shutdown":
                    Process.Start("shutdown", "/s /t 0");
                    break;
                case "restart":
                    Process.Start("shutdown", "/r /t 0");
                    break;
                case "desktop":
                    keybd_event(0x5B, 0, 0, UIntPtr.Zero);
                    keybd_event(0x44, 0, 0, UIntPtr.Zero);
                    keybd_event(0x44, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
                    keybd_event(0x5B, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
                    break;
            }
        }

        static void LaunchApplication(string app) {
            switch (app) {
                case "browser":
                    Process.Start("https://www.google.com");
                    break;
                case "youtube":
                    Process.Start("https://www.youtube.com");
                    break;
                case "facebook":
                    Process.Start("https://www.facebook.com");
                    break;
                case "google":
                    Process.Start("https://www.google.com");
                    break;
                case "explorer":
                    Process.Start("explorer");
                    break;
                case "notepad":
                    Process.Start("notepad");
                    break;
                case "calc":
                    Process.Start("calc");
                    break;
                case "taskmgr":
                    Process.Start("taskmgr");
                    break;
                case "cmd":
                    Process.Start("cmd");
                    break;
            }
        }

        static string RunShellCommand(string cmd) {
            try {
                ProcessStartInfo psi = new ProcessStartInfo("cmd.exe", "/c " + cmd) {
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                using (Process p = Process.Start(psi)) {
                    string stdout = p.StandardOutput.ReadToEnd();
                    string stderr = p.StandardError.ReadToEnd();
                    p.WaitForExit(5000);
                    return stdout + (string.IsNullOrEmpty(stderr) ? "" : "\nError:\n" + stderr);
                }
            } catch (Exception ex) {
                return "Failed to run command: " + ex.Message;
            }
        }

        static void SendUnicodeText(string text) {
            if (string.IsNullOrEmpty(text)) return;
            List<INPUT> inputs = new List<INPUT>();
            for (int i = 0; i < text.Length; i++) {
                char c = text[i];
                if (c == '\r') continue;
                if (c == '\n') {
                    INPUT down = new INPUT();
                    down.type = INPUT_KEYBOARD;
                    down.u.ki.wVk = 0x0D;
                    inputs.Add(down);

                    INPUT up = new INPUT();
                    up.type = INPUT_KEYBOARD;
                    up.u.ki.wVk = 0x0D;
                    up.u.ki.dwFlags = KEYEVENTF_KEYUP;
                    inputs.Add(up);
                    continue;
                }

                INPUT uDown = new INPUT();
                uDown.type = INPUT_KEYBOARD;
                uDown.u.ki.wScan = (ushort)c;
                uDown.u.ki.dwFlags = KEYEVENTF_UNICODE;
                inputs.Add(uDown);

                INPUT uUp = new INPUT();
                uUp.type = INPUT_KEYBOARD;
                uUp.u.ki.wScan = (ushort)c;
                uUp.u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
                inputs.Add(uUp);
            }
            if (inputs.Count > 0) {
                SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(INPUT)));
            }
        }

        static string EscapeSendKeys(string s) {
            StringBuilder sb = new StringBuilder();
            foreach (char c in s) {
                if (c == '+' || c == '^' || c == '%' || c == '~' || c == '(' || c == ')' || c == '{' || c == '}' || c == '[' || c == ']') {
                    sb.Append("{" + c + "}");
                } else {
                    sb.Append(c);
                }
            }
            return sb.ToString();
        }

        static string EscapeJson(string s) {
            if (s == null) return "null";
            StringBuilder sb = new StringBuilder("\"");
            foreach (char c in s) {
                switch (c) {
                    case '\\': sb.Append("\\\\"); break;
                    case '\"': sb.Append("\\\""); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < ' ') sb.AppendFormat("\\u{0:x4}", (int)c);
                        else sb.Append(c);
                        break;
                }
            }
            sb.Append("\"");
            return sb.ToString();
        }

        static Dictionary<string, string> ParseSimpleJson(string json) {
            var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            json = json.Trim();
            if (json.StartsWith("{")) json = json.Substring(1);
            if (json.EndsWith("}")) json = json.Substring(0, json.Length - 1);

            int i = 0;
            int len = json.Length;
            while (i < len) {
                while (i < len && (json[i] == ' ' || json[i] == ',' || json[i] == '\r' || json[i] == '\n')) i++;
                if (i >= len) break;
                if (json[i] != '"') break;
                i++;
                int keyStart = i;
                while (i < len && json[i] != '"') i++;
                string key = json.Substring(keyStart, i - keyStart);
                i++;

                while (i < len && json[i] != ':') i++;
                i++;

                while (i < len && (json[i] == ' ' || json[i] == '\t')) i++;
                if (i >= len) break;

                string val = "";
                if (json[i] == '"') {
                    i++;
                    StringBuilder sb = new StringBuilder();
                    while (i < len) {
                        if (json[i] == '\\' && i + 1 < len) {
                            i++;
                            if (json[i] == 'n') sb.Append('\n');
                            else if (json[i] == 'r') sb.Append('\r');
                            else if (json[i] == 't') sb.Append('\t');
                            else sb.Append(json[i]);
                        } else if (json[i] == '"') {
                            i++;
                            break;
                        } else {
                            sb.Append(json[i]);
                        }
                        i++;
                    }
                    val = sb.ToString();
                } else {
                    int valStart = i;
                    while (i < len && json[i] != ',' && json[i] != '}') i++;
                    val = json.Substring(valStart, i - valStart).Trim();
                }
                result[key] = val;
            }
            return result;
        }
    }
}
