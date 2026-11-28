/* Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

// A desktop-local software pointer. Input comes only from the owning plugin's
// pipes. Recipients are resolved by visible pixel coordinates on the input
// desktop, never by a caller-supplied process, handle or Windows message.
internal static class DesktopPointer {
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 8192, RecursionLimit = 8 };
    const uint MoveMessage = 0x0200, WheelMessage = 0x020a;
    const string NoTarget = "指针所在位置没有可操作的可见窗口客户区。";
    const string Changed = "目标窗口、位置或桌面已经改变，请重新核对位置。";
    const string Unsupported = "当前桌面或窗口不支持独立鼠标输入。";
    const string Invalid = "鼠标控制指令无效。";

    sealed class PointerError : Exception { public PointerError(string message) : base(message) {} }
    static void Require(bool valid, string reason) { if (!valid) throw new PointerError(reason); }
    static string Safe(Exception error) { return error is PointerError ? error.Message : "独立鼠标无法完成操作。"; }
    static void Reply(object data) { Console.Out.WriteLine(Json.Serialize(data)); Console.Out.Flush(); }

    [StructLayout(LayoutKind.Sequential)] struct Rect {
        public int left, top, right, bottom;
        public Rectangle Bounds { get { return Rectangle.FromLTRB(left, top, right, bottom); } }
    }
    [StructLayout(LayoutKind.Sequential)] struct Paint {
        public IntPtr dc; public int erase; public Rect rect; public int restore, update;
        public int a,b,c,d,e,f,g,h;
    }
    delegate bool MonitorProc(IntPtr monitor, IntPtr dc, ref Rect area, IntPtr data);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("kernel32.dll")] static extern void SetLastError(uint code);
    [DllImport("user32.dll")] static extern IntPtr GetProcessWindowStation();
    [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint thread);
    [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder text, uint size, out uint needed);
    [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonitorProc callback, IntPtr data);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern IntPtr GetThreadDpiAwarenessContext();
    [DllImport("user32.dll")] static extern int GetAwarenessFromDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern IntPtr GetWindowDpiAwarenessContext(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern bool PhysicalToLogicalPointForPerMonitorDPI(IntPtr window, ref Point point);
    [DllImport("user32.dll", SetLastError=true)] static extern int MapWindowPoints(IntPtr from, IntPtr to, ref Point point, uint count);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint relation);
    [DllImport("user32.dll")] static extern IntPtr GetDesktopWindow();
    [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr window, out Rect bounds);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll", SetLastError=true)] static extern bool PostMessage(IntPtr window, uint message, IntPtr flags, IntPtr position);
    [DllImport("user32.dll")] static extern bool SetLayeredWindowAttributes(IntPtr window, uint key, byte alpha, uint flags);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr order, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll")] static extern bool InvalidateRect(IntPtr window, IntPtr rect, bool erase);
    [DllImport("user32.dll")] static extern bool UpdateWindow(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr BeginPaint(IntPtr window, out Paint paint);
    [DllImport("user32.dll")] static extern bool EndPaint(IntPtr window, ref Paint paint);

    static bool Named(IntPtr handle, string name) {
        var text = new StringBuilder(256); uint needed;
        return handle != IntPtr.Zero && GetUserObjectInformation(handle, 2, text, 512, out needed)
            && String.Equals(text.ToString(), name, StringComparison.OrdinalIgnoreCase);
    }
    static void CheckDesktop() {
        Require(Named(GetProcessWindowStation(), "WinSta0") && Named(GetThreadDesktop(GetCurrentThreadId()), "Default"), Unsupported);
        // A locked session or UAC consent desktop must not redirect work to the
        // user's now-hidden normal desktop. Never switch or attach to a desktop.
        IntPtr input = OpenInputDesktop(0, false, 1); // DESKTOP_READOBJECTS
        try { Require(Named(input, "Default"), "当前未处于可用的普通 Windows 输入桌面。"); }
        finally { if (input != IntPtr.Zero) CloseDesktop(input); }
    }
    static Rectangle[] Displays() {
        var monitors = new List<Rectangle>();
        MonitorProc collect = delegate(IntPtr id, IntPtr dc, ref Rect area, IntPtr data) {
            monitors.Add(area.Bounds); return monitors.Count <= 64;
        };
        Require(EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, collect, IntPtr.Zero) && monitors.Count > 0
            && monitors.All(r => r.Width > 0 && r.Height > 0), Unsupported);
        return monitors.OrderBy(r => r.X).ThenBy(r => r.Y).ThenBy(r => r.Width).ThenBy(r => r.Height).ToArray();
    }

    sealed class Overlay : NativeWindow, IDisposable {
        const int Width = 29, Height = 35, Hotspot = 3;
        bool paintFailed;
        public bool LayoutChanged { get; private set; }
        public Overlay() {
            CreateHandle(new CreateParams {
                Caption = "鲸鲸的独立鼠标", Style = unchecked((int)0x80000000), Width = Width, Height = Height,
                // LAYERED | TRANSPARENT | NOACTIVATE | TOOLWINDOW | TOPMOST
                ExStyle = 0x00080000 | 0x20 | 0x08000000 | 0x80 | 8
            });
            if (!SetLayeredWindowAttributes(Handle, 0x00ff00ff, 255, 1)) {
                DestroyHandle(); throw new PointerError("无法创建可穿透的独立指针。");
            }
        }
        public void MoveTo(Point p) {
            Require(SetWindowPos(Handle, new IntPtr(-1), p.X-Hotspot, p.Y-Hotspot, Width, Height,
                0x10 | 0x40 | 0x200), "无法显示独立指针。"); // NOACTIVATE | SHOWWINDOW | NOOWNERZORDER
            InvalidateRect(Handle, IntPtr.Zero, false); UpdateWindow(Handle);
            Require(!paintFailed, "独立指针绘制失败。");
        }
        protected override void WndProc(ref Message msg) {
            if (msg.Msg == 0x0084) { msg.Result = new IntPtr(-1); return; } // HTTRANSPARENT
            if (msg.Msg == 0x0021) { msg.Result = new IntPtr(3); return; }  // MA_NOACTIVATE
            if (msg.Msg == 0x007e) LayoutChanged = true;                  // WM_DISPLAYCHANGE
            if (msg.Msg != 0x000f) { base.WndProc(ref msg); return; }
            Paint paint; IntPtr dc = BeginPaint(msg.HWnd, out paint);
            try {
                using (var g = Graphics.FromHdc(dc))
                using (var fill = new SolidBrush(Color.FromArgb(61,252,182)))
                using (var outline = new Pen(Color.FromArgb(25,44,59), 2)) {
                    g.Clear(Color.Magenta);
                    Point[] arrow = {new Point(3,3),new Point(5,27),new Point(11,20),new Point(17,31),
                        new Point(21,28),new Point(15,17),new Point(25,16)};
                    g.FillPolygon(fill, arrow); g.DrawPolygon(outline, arrow);
                }
            } catch { paintFailed = true; }
            finally { EndPaint(msg.HWnd, ref paint); }
            msg.Result = IntPtr.Zero;
        }
        public void Dispose() { if (Handle != IntPtr.Zero) DestroyHandle(); }
    }

    sealed class Target {
        readonly IntPtr window, root;
        readonly uint thread, process;
        public readonly Point client, logicalScreen;
        Target(IntPtr window, IntPtr root, uint thread, uint process, Point client, Point logicalScreen) {
            this.window=window; this.root=root; this.thread=thread; this.process=process;
            this.client=client; this.logicalScreen=logicalScreen;
        }
        public bool SameWindow(Target other) {
            return other != null && window == other.window && root == other.root && thread == other.thread && process == other.process;
        }
        public static Target Hit(Point screen, IntPtr overlay) {
            IntPtr window=WindowFromPoint(screen), root=GetAncestor(window, 2);
            Require(window!=overlay, "独立指针遮挡目标，动作已停止。");
            if(window==IntPtr.Zero || root==IntPtr.Zero || root==GetDesktopWindow() || root==GetShellWindow()
                || !IsWindowVisible(window) || !IsWindowEnabled(window) || !IsWindowEnabled(root) || IsIconic(root)) return null;
            uint process; uint thread=GetWindowThreadProcessId(window,out process);
            Require(process!=0 && thread!=0, Changed);

            // Mouse messages carry coordinates in the recipient's own DPI model.
            // The wheel uses logical screen pixels; the other messages use client pixels.
            Point logical=screen;
            Require(PhysicalToLogicalPointForPerMonitorDPI(window,ref logical), Changed);
            IntPtr previous=SetThreadDpiAwarenessContext(GetWindowDpiAwarenessContext(window));
            Require(previous!=IntPtr.Zero, Changed);
            Point client=logical; Rect bounds=new Rect();
            try {
                SetLastError(0);
                int offset=MapWindowPoints(IntPtr.Zero,window,ref client,1);
                int failure=Marshal.GetLastWin32Error();
                Require((offset!=0 || failure==0) && GetClientRect(window,out bounds), Changed);
            } finally { Require(SetThreadDpiAwarenessContext(previous)!=IntPtr.Zero, Unsupported); }
            if(!bounds.Bounds.Contains(client)) return null; // title bars and other nonclient regions
            return new Target(window,root,thread,process,client,logical);
        }
        public void Post(uint message, int flags, Point coords) {
            uint owner;
            Require(GetWindowThreadProcessId(window,out owner)==thread && owner==process && GetAncestor(window,2)==root, Changed);
            Require(coords.X>=short.MinValue && coords.X<=short.MaxValue && coords.Y>=short.MinValue && coords.Y<=short.MaxValue,
                "窗口坐标超出 Windows 鼠标消息范围。");
            int packed=(coords.Y<<16) | (coords.X & 0xffff);
            Require(PostMessage(window,message,new IntPtr(flags),new IntPtr(packed)), "目标窗口拒绝了独立鼠标消息。");
        }
    }

    struct Button {
        public uint down, up;
        public int mask;
        public Button(uint down, int mask) { this.down=down; this.up=down+1; this.mask=mask; }
        public static Button Parse(string name) {
            if(name=="left") return new Button(0x0201,1);
            if(name=="right") return new Button(0x0204,2);
            if(name=="middle") return new Button(0x0207,16);
            throw new PointerError(Invalid);
        }
    }
    sealed class Seat : IDisposable {
        readonly Overlay overlay;
        public readonly Rectangle[] screens;
        Point position;
        Target last, held;
        Button pressed;
        public bool Interrupted { get; private set; }
        public Seat() { CheckDesktop(); screens=Displays(); overlay=new Overlay(); }
        void CheckLayout() {
            CheckDesktop();
            Require(!overlay.LayoutChanged && screens.SequenceEqual(Displays()), "显示器布局已改变，请重新核对桌面坐标。");
        }
        Target Current() {
            Target now=Target.Hit(position,overlay.Handle);
            Require(last!=null && last.SameWindow(now) && last.client==now.client, last==null ? NoTarget : Changed);
            return now;
        }
        public void Move(int x,int y) {
            CheckLayout();
            Point next=new Point(x,y);
            Require(screens.Any(r=>r.Contains(next)), "鼠标坐标不在可用显示器内。");
            overlay.MoveTo(next);
            Target hit=Target.Hit(next,overlay.Handle);
            if(held!=null) Require(held.SameWindow(hit), "拖动离开原控件或目标被遮挡，已停止。");
            // A move may traverse desktop/background pixels. Only visible client
            // areas receive mouse messages; button/wheel independently re-hit.
            if(hit!=null) hit.Post(MoveMessage,held!=null ? pressed.mask : 0,hit.client);
            position=next; last=hit;
        }
        public void SetButton(Button button,bool down) {
            if(!down && held==null) return; // idempotent release after a rejected DOWN
            if(down) {
                Require(held==null,Invalid); CheckLayout(); Target recipient=Current();
                recipient.Post(button.down,button.mask,recipient.client);
                held=recipient; pressed=button;
            } else {
                Require(pressed.mask==button.mask,Invalid);
                if(Interrupted) { Release(); return; }
                try { CheckLayout(); Current(); }
                finally { Release(); }
            }
        }
        public void Wheel(int delta) {
            Require(delta!=0 && delta>=-1200 && delta<=1200 && held==null,Invalid);
            CheckLayout(); Target recipient=Current();
            recipient.Post(WheelMessage,delta<<16,recipient.logicalScreen);
        }
        void Release() {
            if(held==null) return;
            CheckDesktop();
            // Cleanup always uses the original recipient, even if covered since
            // DOWN. No retry is routed to the newly exposed window.
            held.Post(pressed.up,0,last.client);
            held=null;
        }
        public void Interrupt() { Interrupted=true; Release(); }
        public void Dispose() { try { Release(); } finally { overlay.Dispose(); } }
    }

    static int Number(Dictionary<string,object> data, string name, int min, int max) {
        object value; Require(data.TryGetValue(name,out value) && value is int,Invalid);
        int n=(int)value; Require(n>=min && n<=max,Invalid); return n;
    }
    static string Line() {
        var result=new StringBuilder(128);
        while(true) {
            int c=Console.In.Read();
            if(c<0) { Require(result.Length==0,Invalid); return null; }
            if(c=='\n') return result.ToString().TrimEnd('\r');
            Require(result.Length<512,Invalid); result.Append((char)c);
        }
    }
    static int sessionExit;
    static bool Request(Seat seat,string line,ref int lastId) {
        int id=0;
        try {
            var data=Json.Deserialize<Dictionary<string,object>>(line);
            Require(data!=null,Invalid); id=Number(data,"id",1,int.MaxValue); Require(id>lastId,Invalid); lastId=id;
            object op; Require(data.TryGetValue("op",out op) && op is string,Invalid);
            if(seat.Interrupted) Require((string)op=="close" || ((string)op=="button" && data.ContainsKey("down")
                && Object.Equals(data["down"],false)), "本次指针连接已停止操作，只能释放。");
            switch((string)op) {
                case "move":
                    Require(data.Count==4,Invalid);
                    seat.Move(Number(data,"x",short.MinValue,short.MaxValue),Number(data,"y",short.MinValue,short.MaxValue)); break;
                case "button":
                    object name, down;
                    Require(data.Count==4 && data.TryGetValue("button",out name) && name is string && data.TryGetValue("down",out down) && down is bool,Invalid);
                    seat.SetButton(Button.Parse((string)data["button"]),(bool)data["down"]); break;
                case "wheel":
                    Require(data.Count==3,Invalid); seat.Wheel(Number(data,"delta",-1200,1200)); break;
                case "close":
                    Require(data.Count==2,Invalid); seat.Dispose(); Reply(new {id=id,ok=true}); return false;
                default: throw new PointerError(Invalid);
            }
            Reply(new {id=id,ok=true});
        } catch(Exception error) {
            string reason=Safe(error);
            try { seat.Interrupt(); } catch { reason="未能确认独立鼠标已松开，请核对窗口。"; }
            Reply(new {id=id,ok=false,error=reason});
            // Keep the pipe alive for the parent's idempotent UP/CLOSE exchange.
            // An uncorrelatable input frame terminates the stream instead.
            if(id==0) { sessionExit=1; return false; }
        }
        return true;
    }
    [STAThread] static int Main(string[] args) {
        Console.InputEncoding=new UTF8Encoding(false,true); Console.OutputEncoding=new UTF8Encoding(false);
        Seat seat=null;
        try {
            Require(args.Length==0 && Console.IsInputRedirected && Console.IsOutputRedirected,Invalid);
            using(var identity=WindowsIdentity.GetCurrent())
                Require(!new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator),
                    "请从普通用户权限启动鲸鲸以控制桌面鼠标。");
            SetProcessDpiAwarenessContext(new IntPtr(-4));
            Require(GetAwarenessFromDpiAwarenessContext(GetThreadDpiAwarenessContext())==2,Unsupported);
            seat=new Seat();
            using(var dispatch=new Control()) {
                var handle=dispatch.Handle;
                Reply(new {ready=true,screens=seat.screens.Select(r=>new {x=r.X,y=r.Y,w=r.Width,h=r.Height}).ToArray()});
                int lastId=0;
                var reader=new Thread(delegate() {
                    try {
                        string line;
                        while((line=Line())!=null && (bool)dispatch.Invoke(new Func<bool>(()=>Request(seat,line,ref lastId)))) {}
                    } catch { sessionExit=1; }
                    finally { try { dispatch.BeginInvoke(new Action(Application.ExitThread)); } catch { sessionExit=1; } }
                });
                reader.IsBackground=true; reader.Start(); Application.Run();
            }
        } catch(Exception error) {
            sessionExit=1;
            try { Reply(new {ready=false,error=Safe(error)}); } catch(IOException) {}
        } finally {
            try { if(seat!=null) seat.Dispose(); } catch { sessionExit=1; }
        }
        return sessionExit;
    }
}
