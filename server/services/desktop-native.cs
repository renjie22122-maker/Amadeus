using System.Windows.Automation;
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;
public class DesktopBridge {
 delegate bool EnumWindowProc(IntPtr h,IntPtr parameter);
 [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowProc callback,IntPtr parameter);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h,StringBuilder text,int size);
 [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint processId);
 [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h,int attribute,out RECT r,int size);
 [DllImport("dwmapi.dll",EntryPoint="DwmGetWindowAttribute")] static extern int GetCloaked(IntPtr h,int attribute,out int value,int size);
 [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h,uint command);
 static AutomationElement FindControl(IntPtr handle,object runtimeId){
  var queue=new Queue<AutomationElement>();queue.Enqueue(AutomationElement.FromHandle(handle));var timer=Stopwatch.StartNew();int seen=0;
  while(queue.Count>0&&seen++<2000&&timer.ElapsedMilliseconds<3000){var el=queue.Dequeue();try{if(json.Serialize(el.GetRuntimeId())==json.Serialize(runtimeId))return el;var child=TreeWalker.ControlViewWalker.GetFirstChild(el);for(int n=0;child!=null&&n<200&&queue.Count<2000;n++){queue.Enqueue(child);child=TreeWalker.ControlViewWalker.GetNextSibling(child);}}catch(ElementNotAvailableException){}}
  throw new Exception("DESKTOP_STALE: observed control is no longer available");
 }
 [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("shell32.dll",CharSet=CharSet.Unicode,ExactSpelling=true)]
 static extern IntPtr ShellExecuteW(IntPtr owner,string verb,string file,string parameters,string directory,int show);
 // One helper per call. Exit 11 with a matching marker is reserved for a
 // pre-dispatch refusal. Crashes, timeouts and partial actions stay uncertain.
 static bool attempted;
 [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h,int command);
 [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point p);
 [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h,uint flag);
 [DllImport("user32.dll")] static extern bool SetCursorPos(int x,int y);
 [DllImport("user32.dll",EntryPoint="GetAsyncKeyState")] static extern short MouseButtonState(int button);
 static Point expectedPointer;
 static bool holdingLeft;
 static void CheckPointer(){
  Point observed=Cursor.Position;
  // Only query physical mouse buttons. No event hook or keyboard sampling.
  if(Math.Abs(observed.X-expectedPointer.X)>4||Math.Abs(observed.Y-expectedPointer.Y)>4||
     (!holdingLeft&&MouseButtonState(1)<0)||MouseButtonState(2)<0||MouseButtonState(4)<0||
     MouseButtonState(5)<0||MouseButtonState(6)<0)
   throw new Exception("DESKTOP_POINTER_CHANGED: pointer moved externally or mouse button held; input stopped. Inspect before resuming");
 }
 [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT {public int dx,dy;public uint mouseData,flags,time;public UIntPtr extra;}
 [StructLayout(LayoutKind.Sequential)] struct KEYINPUT {public ushort vk,scan;public uint flags,time;public UIntPtr extra;}
 [StructLayout(LayoutKind.Explicit)] struct INPUTUNION {[FieldOffset(0)]public MOUSEINPUT mouse;[FieldOffset(0)]public KEYINPUT key;}
 [StructLayout(LayoutKind.Sequential)] struct INPUT {public uint type;public INPUTUNION data;}
 [DllImport("user32.dll",SetLastError=true)] static extern uint SendInput(uint count,INPUT[] inputs,int size);
 static void Emit(INPUT value){attempted=true;if(SendInput(1,new[]{value},Marshal.SizeOf(typeof(INPUT)))!=1)throw new Exception("Windows rejected input; possible privilege boundary");}
 static void mouse_event(uint f,uint x,uint y,uint d,UIntPtr e){Emit(new INPUT{type=0,data=new INPUTUNION{mouse=new MOUSEINPUT{flags=f,mouseData=d}}});}
 static void Key(ushort vk,ushort scan,uint flags){Emit(new INPUT{type=1,data=new INPUTUNION{key=new KEYINPUT{vk=vk,scan=scan,flags=flags}}});}
 static void MovePointer(Dictionary<string,object>a,int x,int y,bool dragging){
  var start=Cursor.Position;double distance=Math.Sqrt((double)(x-start.X)*(x-start.X)+(double)(y-start.Y)*(y-start.Y));
  int duration=a.ContainsKey("pointerDurationMs")&&a["pointerDurationMs"]!=null?Number(a,"pointerDurationMs"):(int)Math.Min(650,Math.Max(120,120+distance/3));
  if(duration<80||duration>1500)throw new Exception("DESKTOP_POINTER_DURATION: unsupported duration");
  var timer=Stopwatch.StartNew();int steps=0;
  do {
   CheckTarget(a);
   double t=Math.Min(1,(double)timer.ElapsedMilliseconds/duration);double eased=t*t*(3-2*t);
   var next=new Point((int)Math.Round(start.X+(x-start.X)*eased),(int)Math.Round(start.Y+(y-start.Y)*eased));
   if(dragging&&GetAncestor(WindowFromPoint(next),2)!=new IntPtr(Int64.Parse(Text(a,"windowId"))))throw new Exception("DESKTOP_POINTER_COVERED: drag path crosses another window");
   attempted=true;
   if(!SetCursorPos(next.X,next.Y))throw new Exception("DESKTOP_POINTER_FAILED: cursor movement rejected");
   expectedPointer=next;steps++;if(t>=1)break;Thread.Sleep(16);
  }while(true);
  CheckTarget(a);
  pointerSteps+=steps;pointerElapsed+=timer.ElapsedMilliseconds;
 }
 static int pointerSteps=0;static long pointerElapsed=0;
 static RECT? inputBounds=null;
 static uint inputPid=0;
 static uint ProcessFor(IntPtr handle){
  uint pid;
  if(GetWindowThreadProcessId(handle,out pid)==0||pid==0)throw new Exception("CAPTURE_CHANGED: target process unavailable");
  return pid;
 }
 static uint VerifyProcess(Dictionary<string,object> a,IntPtr handle){
  var pid=ProcessFor(handle);
  if(a.ContainsKey("expectedProcessId")&&Convert.ToUInt32(a["expectedProcessId"])!=pid)
   throw new Exception("DESKTOP_STALE: target process changed");
  return pid;
 }
 static void CheckTarget(Dictionary<string,object>a){
  CheckPointer();
  var h=new IntPtr(Int64.Parse(Text(a,"windowId")));
  if(GetForegroundWindow()!=h)throw new Exception("Target lost foreground; stopped input");
  if(inputPid!=0&&ProcessFor(h)!=inputPid)throw new Exception("DESKTOP_STALE: target process changed during input");
  if(inputBounds.HasValue){RECT r;var expected=inputBounds.Value;
   if(!GetWindowRect(h,out r)||r.L!=expected.L||r.T!=expected.T||r.R!=expected.R||r.B!=expected.B)throw new Exception("DESKTOP_STALE: target moved or resized during input; stopped");
  }
 }

 [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
 [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h,out RECT r);
 [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
 [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
 static void PhysicalCoordinates(){
  try {if(SetProcessDpiAwarenessContext(new IntPtr(-4)))return;}catch(EntryPointNotFoundException){}
  SetProcessDPIAware();
 }
 [DllImport("user32.dll",SetLastError=true)] static extern bool PrintWindow(IntPtr hwnd,IntPtr hdc,uint flags);
 [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
 [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
 [StructLayout(LayoutKind.Sequential)] struct RECT { public int L,T,R,B; }
 static JavaScriptSerializer json=new JavaScriptSerializer { MaxJsonLength=32*1024*1024 };
 static int Number(Dictionary<string,object> a,string k) {if(!a.ContainsKey(k))throw new Exception("Missing "+k);return Convert.ToInt32(a[k]);}
 static string Text(Dictionary<string,object>a,string k) {return a.ContainsKey(k)?Convert.ToString(a[k]):"";}

 static Rectangle Rect(RECT r){return Rectangle.FromLTRB(r.L,r.T,r.R,r.B);}
 static Rectangle CaptureBounds(IntPtr h,RECT r,Dictionary<string,object> expected){
  var actual=r;
  if(Text(expected,"backend")=="windows-graphics-capture"&&DwmGetWindowAttribute(h,9,out actual,Marshal.SizeOf(typeof(RECT)))<0)
   throw new Exception("DESKTOP_STALE: capture bounds unavailable");
  var result=Rect(actual);
  if(result!=new Rectangle(Number(expected,"x"),Number(expected,"y"),Number(expected,"width"),Number(expected,"height"))||
     (expected.ContainsKey("processId")&&expected["processId"]!=null&&Convert.ToUInt32(expected["processId"])!=ProcessFor(h)))
   throw new Exception("DESKTOP_STALE: captured window moved, resized or changed process");
  return result;
 }

 // No cursor movement, activation, input hooks, screenshots or global topmost window.
 // The content is clipped to the selected window and one monitor in physical pixels.
 sealed class Guide : Form {
  readonly IntPtr target;
  readonly Dictionary<string,object> expected;
  readonly Rectangle original, area, shape, caption;
  readonly Point anchor;
  readonly bool box;
  readonly string label;
  readonly long deadline;
  readonly Stopwatch age=Stopwatch.StartNew();
  readonly System.Windows.Forms.Timer timer=new System.Windows.Forms.Timer { Interval=50 };
  volatile bool disconnected;
  public Guide(IntPtr h,RECT r,Dictionary<string,object> a){
   target=h;
   original=Rect(r);
   expected=(Dictionary<string,object>)a["expectedCapture"];
   if(!expected.ContainsKey("processId")||Convert.ToUInt32(expected["processId"])==0)throw new Exception("DESKTOP_STALE: missing process");
   deadline=Convert.ToInt64(a["expiresAt"]);
   anchor=new Point(Number(a,"x"),Number(a,"y"));
   var clip=Rectangle.Intersect(CaptureBounds(h,r,expected),Screen.FromPoint(anchor).Bounds);
   clip=Rectangle.Intersect(original,clip);
   if(!clip.Contains(anchor))throw new Exception("DESKTOP_POINT: target outside visible display");
   box=a.ContainsKey("toX")||a.ContainsKey("toY");
   if(box){
    var end=new Point(Number(a,"toX"),Number(a,"toY"));
    if(!clip.Contains(end)||end.X==anchor.X||end.Y==anchor.Y)throw new Exception("DESKTOP_POINT: rectangle requires one visible display");
    shape=Rectangle.FromLTRB(Math.Min(anchor.X,end.X),Math.Min(anchor.Y,end.Y),Math.Max(anchor.X,end.X),Math.Max(anchor.Y,end.Y));
   }else shape=new Rectangle(anchor.X-14,anchor.Y-14,28,28);
   area=Rectangle.Intersect(clip,Rectangle.Inflate(shape,4,4));
   label=Text(a,"label");
   if(label.Length>0){
    if(label.Length>48||System.Text.RegularExpressions.Regex.IsMatch(label,@"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]")||clip.Width<130||clip.Height<56)
     throw new Exception("DESKTOP_POINT: unsuitable label or insufficient space");
    label="Amadeus  |  "+label;
    int width=Math.Min(clip.Width,Math.Min(480,TextRenderer.MeasureText(label,SystemFonts.MessageBoxFont).Width+18));
    int y=shape.Top>=clip.Top+34 ? shape.Top-34 : Math.Min(clip.Bottom-28,shape.Bottom+6);
    caption=new Rectangle(Math.Max(clip.Left,Math.Min(clip.Right-width,shape.Left)),y,width,28);
    area=Rectangle.Union(area,caption);
   }
   if(area.Width<1||area.Height<1||(long)area.Width*area.Height>16000000)throw new Exception("DESKTOP_POINT: invalid guide size");
   FormBorderStyle=FormBorderStyle.None;
   ShowInTaskbar=false;
   StartPosition=FormStartPosition.Manual;
   AutoScaleMode=AutoScaleMode.None;
   BackColor=TransparencyKey=Color.Fuchsia;
   Bounds=area;
   timer.Tick+=delegate {try {ValidateTarget();}catch {Close();}};
  }
  protected override bool ShowWithoutActivation { get{return true;} }
  protected override CreateParams CreateParams {
   get {
    var c=base.CreateParams;
    // WS_EX_NOACTIVATE | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW
    c.ExStyle|=0x08000000|0x00080000|0x00000020|0x00000080;
    return c;
   }
  }
  protected override void OnPaint(PaintEventArgs e){
   var g=e.Graphics;
   var local=shape;local.Offset(-area.X,-area.Y);
   foreach(var color in new[]{Color.FromArgb(27,31,49),Color.FromArgb(92,237,205)}){
    using(var pen=new Pen(color,color.R==27?6:3)){
     if(box)g.DrawRectangle(pen,local);else g.DrawEllipse(pen,local);
    }
   }
   if(!box)g.FillEllipse(Brushes.Turquoise,anchor.X-area.X-3,anchor.Y-area.Y-3,7,7);
   if(label.Length>0){
    local=caption;local.Offset(-area.X,-area.Y);
    using(var bg=new SolidBrush(Color.FromArgb(27,31,49)))g.FillRectangle(bg,local);
    local.Inflate(-6,0);
    TextRenderer.DrawText(g,label,SystemFonts.MessageBoxFont,local,Color.White,TextFormatFlags.NoPrefix|TextFormatFlags.SingleLine|TextFormatFlags.VerticalCenter|TextFormatFlags.EndEllipsis);
   }
  }
  void ValidateTarget(){
   RECT r;int cloaked;
   if(disconnected||age.ElapsedMilliseconds>=6000||(DateTime.UtcNow.Ticks-621355968000000000L)/10000>=deadline)
    throw new Exception("DESKTOP_STALE: guide expired");
   if(GetForegroundWindow()!=target||!IsWindowVisible(target)||IsIconic(target)||
       (GetCloaked(target,14,out cloaked,4)==0&&cloaked!=0)||!GetWindowRect(target,out r)||Rect(r)!=original||
       !CaptureBounds(target,r,expected).Contains(area)||!Screen.FromPoint(anchor).Bounds.Contains(area)||
       (Visible&&(!IsWindowVisible(Handle)||!GetWindowRect(Handle,out r)||Rect(r)!=area)))
    throw new Exception("DESKTOP_STALE: guide needs the original visible foreground window");
   var hit=GetAncestor(WindowFromPoint(anchor),2);
   if(hit!=target&&(!Visible||hit!=Handle))throw new Exception("DESKTOP_POINT: point covered");
   // Reject even partial overlap by another top-level window, including a menu
   // whose owner still has foreground. Fail closed if the Z-order keeps changing.
   int remaining=256;
   for(var w=GetWindow(target,3);w!=IntPtr.Zero;w=GetWindow(w,3)){
    if(--remaining<0)throw new Exception("DESKTOP_POINT: unstable Z-order");
    if((Visible&&w==Handle)||!IsWindowVisible(w)||IsIconic(w)||(GetCloaked(w,14,out cloaked,4)==0&&cloaked!=0))continue;
    if(!GetWindowRect(w,out r)||area.IntersectsWith(Rect(r)))throw new Exception("DESKTOP_POINT: guide covered by another window");
   }
  }
  public void Display(){
   ThreadPool.QueueUserWorkItem(delegate {try {Console.ReadLine();}catch{}finally{disconnected=true;}});
   ValidateTarget();
   Show();
   // A hidden console startup flag can suppress the first native ShowWindow.
   if(!IsWindowVisible(Handle))ShowWindow(Handle,4); // SW_SHOWNOACTIVATE
   Refresh();
   if(!Visible||!IsWindowVisible(Handle))throw new Exception("DESKTOP_POINT: guide unavailable");
   ValidateTarget();
   timer.Start();
  }
  protected override void Dispose(bool disposing){if(disposing)timer.Dispose();base.Dispose(disposing);}
 }
 static Guide guide;
 [STAThread] public static int Main(string[] args) {
  using(var gate=new Mutex(false,"Local\\AgentDemoDesktopInput")){
   bool owned=false;
   try {try{owned=gate.WaitOne(5000);}catch(AbandonedMutexException){owned=true;}
    if(!owned){Console.Error.WriteLine("DESKTOP_NOT_STARTED: Desktop busy in another conversation");return 11;}
    int result=Run(args);
    if(guide!=null)using(guide){
     // Keep the input lock only until the validation and display handshake.
     gate.ReleaseMutex();owned=false;
     if(result==0)Application.Run(guide);
    }
    return result;
   }finally{if(owned)gate.ReleaseMutex();}
  }
 }
 static int Run(string[] args) {
  try {PhysicalCoordinates(); bool showGuide=args[0]=="--guide";
   var a=json.Deserialize<Dictionary<string,object>>(System.Text.Encoding.UTF8.GetString(Convert.FromBase64String(showGuide?Console.ReadLine():args[0])));
   if(showGuide&&Text(a,"action")!="point")throw new Exception("DESKTOP_POINT: invalid guide action");
   string action=Text(a,"action"); var bounds=SystemInformation.VirtualScreen;
   // Internal preflight. Approval may have focused Amadeus. Never activate a
   // different window, enumerate titles, or send input while waiting.
   if(action=="await_foreground"){
    var h=new IntPtr(Int64.Parse(Text(a,"windowId")));var watch=System.Diagnostics.Stopwatch.StartNew();
    bool ready=false;
    do {
     if(!IsWindow(h)||!IsWindowVisible(h))break;
     VerifyProcess(a,h);
     if(GetForegroundWindow()==h&&!IsIconic(h)){ready=true;break;}
     Thread.Sleep(80);
    } while(watch.ElapsedMilliseconds<3500);
    Console.WriteLine(json.Serialize(new {ready=ready}));return 0;
   }
   if(action=="windows"){var windows=new List<object>();EnumWindows((h,p)=>{if(IsWindowVisible(h)){var title=new StringBuilder(1024);GetWindowText(h,title,title.Capacity);uint pid;GetWindowThreadProcessId(h,out pid);RECT r;if(GetWindowRect(h,out r)&&r.R>r.L&&r.B>r.T)windows.Add(new {windowId=h.ToInt64().ToString(),title=title.ToString(),processId=pid,foreground=h==GetForegroundWindow(),ownerWindowId=GetWindow(h,4).ToInt64().ToString(),minimized=IsIconic(h),x=r.L,y=r.T,width=r.R-r.L,height=r.B-r.T});}return true;},IntPtr.Zero);Console.WriteLine(json.Serialize(new {windows=windows}));return 0;}
   if(action!="point"&&action!="inspect"&&action!="cursor"&&action!="screenshot"){
    expectedPointer=Cursor.Position;
    if(a.ContainsKey("expectedPointer")){
     var previous=(Dictionary<string,object>)a["expectedPointer"];
     expectedPointer=new Point(Number(previous,"x"),Number(previous,"y"));
    }
    CheckPointer();
   }
   if(action=="open_url"){
    // The host has already validated the canonical URL and all DNS answers.
    // Use the OS protocol handler without a shell, command line or browser flags.
    string url=Text(a,"url");Uri target;
    if(url.Length>2048||!url.StartsWith("https://",StringComparison.Ordinal)||
       !Uri.TryCreate(url,UriKind.Absolute,out target)||target.Scheme!=Uri.UriSchemeHttps||
       target.Port!=443||target.IsLoopback||target.HostNameType!=UriHostNameType.Dns||
       !target.Host.Contains(".")||target.UserInfo.Length!=0||
       url.IndexOfAny(new[]{'\\','"','\r','\n','\0'})>=0)
      throw new Exception("DESKTOP_URL: invalid public HTTPS address");
    CheckPointer();attempted=true;
    long status=ShellExecuteW(IntPtr.Zero,"open",url,null,null,1).ToInt64();
    if(status<=32){
     Console.WriteLine(json.Serialize(new {action=action,failed=true,code="BROWSER_HANDOFF_DENIED",windowsCode=status,
      inputDispatched=false,launchRequested=false,applicationEffectVerified=false,
      guidance="Windows rejected the HTTPS handoff. Check the default browser association."}));
    }else{
     Console.WriteLine(json.Serialize(new {action=action,launchRequested=true,pageLoadVerified=false,
      applicationEffectVerified=false,inputDispatched=false,
      guidance="Windows accepted the request for the default browser. Page load is unverified. List windows again if verification is needed."}));
    }
    return 0;
   }
   if(action=="activate"){
    var h=new IntPtr(Int64.Parse(Text(a,"windowId")));if(!IsWindow(h))throw new Exception("Window unavailable");
    var pid=VerifyProcess(a,h);bool restoreRequested=IsIconic(h);
    if(restoreRequested){attempted=true;ShowWindow(h,9);}
    CheckPointer();if(ProcessFor(h)!=pid)throw new Exception("DESKTOP_STALE: target process changed");
    // Request foreground once. Never synthesize input or attach threads to
    // circumvent the Windows foreground policy.
    attempted=true;SetForegroundWindow(h);var timer=Stopwatch.StartNew();
    while(GetForegroundWindow()!=h&&timer.ElapsedMilliseconds<600)Thread.Sleep(50);
    if(ProcessFor(h)!=pid)throw new Exception("DESKTOP_STALE: target process changed");
    bool activated=GetForegroundWindow()==h&&!IsIconic(h);
    if(!activated){
     Console.WriteLine(json.Serialize(new {action=action,failed=true,code="ACTIVATION_DENIED",activated=false,
      restoreRequested=restoreRequested,windowId=Text(a,"windowId"),processId=pid,inputDispatched=false,
      guidance="Windows did not grant foreground. No keyboard or mouse input sent. For an explicitly requested public site use open_url. Otherwise ask the user to focus the target."}));
     return 0;
    }
    Console.WriteLine(json.Serialize(new {activated=true,windowId=Text(a,"windowId"),processId=pid,inputPointer=new {x=expectedPointer.X,y=expectedPointer.Y}}));return 0;
   }
   if(action=="inspect"){
    var handle=new IntPtr(Int64.Parse(Text(a,"windowId")));if(!IsWindow(handle))throw new Exception("Window unavailable");
    var pid=VerifyProcess(a,handle);
    var root=AutomationElement.FromHandle(handle);var queue=new Queue<AutomationElement>();queue.Enqueue(root);var controls=new List<object>();var timer=Stopwatch.StartNew();bool incomplete=false;
    while(queue.Count>0 && controls.Count<(a.ContainsKey("maxControls")?Math.Min(1000,Number(a,"maxControls")):300) && timer.ElapsedMilliseconds<3000){
     var element=queue.Dequeue();try{var cur=element.Current;var rect=cur.BoundingRectangle;
      object pattern; string value=null, selectedText=null, toggle=null, expanded=null; bool? selected=null; bool readOnly=true;
      if(!cur.IsPassword){
       if(element.TryGetCurrentPattern(ValuePattern.Pattern,out pattern)){var v=((ValuePattern)pattern).Current;value=v.Value;if(value!=null&&value.Length>2000)value=value.Substring(0,2000);readOnly=v.IsReadOnly;}
       if(element.TryGetCurrentPattern(TextPattern.Pattern,out pattern)){var ranges=((TextPattern)pattern).GetSelection();if(ranges.Length>0)selectedText=ranges[0].GetText(2000);}
       if(element.TryGetCurrentPattern(TogglePattern.Pattern,out pattern))toggle=((TogglePattern)pattern).Current.ToggleState.ToString();
       if(element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern,out pattern))expanded=((ExpandCollapsePattern)pattern).Current.ExpandCollapseState.ToString();
       if(element.TryGetCurrentPattern(SelectionItemPattern.Pattern,out pattern))selected=((SelectionItemPattern)pattern).Current.IsSelected;
      }
      controls.Add(new {value=value,selectedText=selectedText,readOnly=readOnly,toggle=toggle,expanded=expanded,selected=selected,offscreen=cur.IsOffscreen,name=cur.IsPassword?"[protected]":cur.Name,runtimeId=element.GetRuntimeId(),focused=cur.HasKeyboardFocus,role=cur.ControlType.ProgrammaticName,automationId=cur.AutomationId,enabled=cur.IsEnabled,password=cur.IsPassword,x=rect.X,y=rect.Y,width=rect.Width,height=rect.Height});
      var child=TreeWalker.ControlViewWalker.GetFirstChild(element);
      for(int n=0;child!=null && n<100 && queue.Count<2000;n++){queue.Enqueue(child);child=TreeWalker.ControlViewWalker.GetNextSibling(child);}
      if(child!=null)incomplete=true;
     }catch(ElementNotAvailableException){incomplete=true;}catch(InvalidOperationException){incomplete=true;}
    }
    if(ProcessFor(handle)!=pid)throw new Exception("DESKTOP_STALE: target process changed during inspection");
    Console.WriteLine(json.Serialize(new {windowId=Text(a,"windowId"),processId=pid,controls=controls,truncated=incomplete||queue.Count>0,source="UI Automation"}));return 0;
   }
   if(action=="cursor"){Console.WriteLine(json.Serialize(new {x=Cursor.Position.X,y=Cursor.Position.Y}));return 0;}
   if(action=="screenshot"){
    bool window=a.ContainsKey("windowId");IntPtr handle=IntPtr.Zero;uint pid=0;
    if(window){
     handle=new IntPtr(Int64.Parse(Text(a,"windowId")));RECT r;
     if(!IsWindow(handle)||!IsWindowVisible(handle)||!GetWindowRect(handle,out r))throw new Exception("CAPTURE_UNAVAILABLE: window is closed or hidden");
     if(IsIconic(handle))throw new Exception("CAPTURE_MINIMIZED: restore the window before capturing");
     pid=ProcessFor(handle);
     if(a.ContainsKey("expectedProcessId")&&Convert.ToUInt32(a["expectedProcessId"])!=pid)throw new Exception("CAPTURE_CHANGED: target process changed");
     bounds=Rectangle.FromLTRB(r.L,r.T,r.R,r.B);
    }
    if(bounds.Width<=0||bounds.Height<=0||(long)bounds.Width*bounds.Height>16000000)throw new Exception("CAPTURE_SIZE: invalid dimensions or more than 16 million pixels");
    using(var b=new Bitmap(bounds.Width,bounds.Height))using(var g=Graphics.FromImage(b))using(var stream=new MemoryStream()){
     if(window){
      g.Clear(Color.FromArgb(255,1,254,3));
      IntPtr dc=g.GetHdc();bool ok;
      try{ok=PrintWindow(handle,dc,2);}finally{g.ReleaseHdc(dc);}
      if(!ok)throw new Exception("CAPTURE_UNSUPPORTED: application rejected PrintWindow; no screen fallback");
      bool painted=false;
      for(int y=0;y<b.Height&&!painted;y+=Math.Max(1,b.Height/32))
       for(int x=0;x<b.Width;x+=Math.Max(1,b.Width/32))
        if(b.GetPixel(x,y).ToArgb()!=Color.FromArgb(255,1,254,3).ToArgb()){painted=true;break;}
      if(!painted)throw new Exception("CAPTURE_EMPTY: application did not paint window pixels");
      RECT after;
      if(!IsWindow(handle)||!IsWindowVisible(handle)||IsIconic(handle)||ProcessFor(handle)!=pid||!GetWindowRect(handle,out after)||after.L!=bounds.Left||after.T!=bounds.Top||after.R!=bounds.Right||after.B!=bounds.Bottom)
       throw new Exception("CAPTURE_CHANGED: window changed during capture; inspect before retrying");
     }else g.CopyFromScreen(bounds.Left,bounds.Top,0,0,bounds.Size);
     b.Save(stream,ImageFormat.Png);
     Console.WriteLine(json.Serialize(new {image=Convert.ToBase64String(stream.ToArray()),x=bounds.Left,y=bounds.Top,width=bounds.Width,height=bounds.Height,capture=window?"window-print":"visible-screen",windowId=window?handle.ToInt64().ToString():null,processId=pid,contentVerified=false,limitations=window?"PrintWindow is application-dependent; black, stale or incomplete frames remain possible. Not Windows.Graphics.Capture.":"Visible desktop pixels only."}));
    }return 0;}
   {
    var h=new IntPtr(Int64.Parse(Text(a,"windowId")));RECT r;
    if(!IsWindow(h)||!IsWindowVisible(h)||IsIconic(h)||!GetWindowRect(h,out r))throw new Exception("DESKTOP_STALE: target unavailable");
    if(action!="point"&&GetForegroundWindow()!=h)throw new Exception("Target must be the existing foreground window; no input sent");
    inputPid=VerifyProcess(a,h);
    if(a.ContainsKey("expectedCapture"))CaptureBounds(h,r,(Dictionary<string,object>)a["expectedCapture"]);
    if(action=="point"){
     if(!a.ContainsKey("expectedCapture")||ProcessFor(h)!=inputPid)throw new Exception("DESKTOP_STALE: missing or changed screenshot");
     if(showGuide){guide=new Guide(h,r,a);attempted=true;guide.Display();}
     Console.WriteLine(json.Serialize(new {geometryMatched=true,inputDispatched=false,overlayShown=showGuide}));Console.Out.Flush();return 0;
    }
    inputBounds=r;
    bounds=Rectangle.Intersect(bounds,Rectangle.FromLTRB(r.L,r.T,r.R,r.B));
   }
   if(action=="focus_element"||action=="set_value"||action=="invoke_element"||action=="select_element"||action=="expand_element"||action=="collapse_element"){
    var element=FindControl(new IntPtr(Int64.Parse(Text(a,"windowId"))),a["runtimeId"]);var cur=element.Current;
    if(cur.IsPassword||!cur.IsEnabled||cur.Name!=Text(a,"expectedName")||cur.ControlType.ProgrammaticName!=Text(a,"expectedRole"))throw new Exception("DESKTOP_STALE: control changed or is protected");
    CheckTarget(a);object pattern;
    if(action=="focus_element"){attempted=true;element.SetFocus();}
    else if(action=="set_value"&&element.TryGetCurrentPattern(ValuePattern.Pattern,out pattern)){var v=(ValuePattern)pattern;if(v.Current.IsReadOnly)throw new Exception("DESKTOP_READ_ONLY: control cannot be edited");attempted=true;v.SetValue(Text(a,"text"));}
    else if(action=="invoke_element"&&element.TryGetCurrentPattern(InvokePattern.Pattern,out pattern)){attempted=true;((InvokePattern)pattern).Invoke();}
    else if(action=="select_element"&&element.TryGetCurrentPattern(SelectionItemPattern.Pattern,out pattern)){attempted=true;((SelectionItemPattern)pattern).Select();}
    else if((action=="expand_element"||action=="collapse_element")&&element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern,out pattern)){var p=(ExpandCollapsePattern)pattern;attempted=true;if(action=="expand_element")p.Expand();else p.Collapse();}
    else throw new Exception("DESKTOP_PATTERN: control does not support the requested action");
   }else if(action=="move"||action=="click"||action=="double_click"||action=="drag"){
    int x=Number(a,"x"),y=Number(a,"y");if(!bounds.Contains(x,y))throw new Exception("Point outside target");if(GetAncestor(WindowFromPoint(new Point(x,y)),2)!=new IntPtr(Int64.Parse(Text(a,"windowId"))))throw new Exception("Point covered by another window; inspect again");
    if(action=="drag"&&!bounds.Contains(Number(a,"toX"),Number(a,"toY")))throw new Exception("Drag outside target");
    MovePointer(a,x,y,false);
    if(action!="move"){
     var target=new IntPtr(Int64.Parse(Text(a,"windowId")));
     int count=action=="double_click"?2:1;
     for(int i=0;i<count;i++){
      CheckTarget(a);
      if(Cursor.Position!=new Point(x,y))throw new Exception("DESKTOP_POINTER_CHANGED: pointer changed before click");
      if(GetAncestor(WindowFromPoint(new Point(x,y)),2)!=target)throw new Exception("DESKTOP_POINTER_COVERED: target covered during movement");
      if(action=="drag"){
       int endX=Number(a,"toX"),endY=Number(a,"toY");
       mouse_event(2,0,0,0,UIntPtr.Zero);holdingLeft=true;
       try{MovePointer(a,endX,endY,true);}finally{holdingLeft=false;mouse_event(4,0,0,0,UIntPtr.Zero);}
      }else{
       uint down=Text(a,"button")=="right"?8u:Text(a,"button")=="middle"?32u:2u;
       mouse_event(down,0,0,0,UIntPtr.Zero);mouse_event(down*2,0,0,0,UIntPtr.Zero);
      }
     }
    }
   }else if(action=="type"){var focused=AutomationElement.FocusedElement;if(focused==null||focused.Current.IsPassword)throw new Exception("Protected or unavailable focused input; user interaction required");string s=Text(a,"text");if(s.Length>2000)throw new Exception("Text too long");foreach(char c in s){CheckTarget(a);Key(0,(ushort)c,4);Key(0,(ushort)c,6);}}
   else if(action=="key"){
    string[] parts=Text(a,"key").Split('+');var held=new List<ushort>();
    try{for(int i=0;i<parts.Length-1;i++){ushort mod=parts[i]=="CTRL"?(ushort)17:parts[i]=="ALT"?(ushort)18:parts[i]=="SHIFT"?(ushort)16:(ushort)0;if(mod==0)throw new Exception("Unsupported modifier");CheckTarget(a);Key(mod,0,0);held.Add(mod);}
     string k=parts[parts.Length-1];var names=new[]{"ENTER","ESC","TAB","BACKSPACE","UP","DOWN","LEFT","RIGHT","DELETE","HOME","END","PAGEUP","PAGEDOWN","SPACE"};ushort[] codes={13,27,9,8,38,40,37,39,46,36,35,33,34,32};int index=Array.IndexOf(names,k);ushort code;
     int f;if(index>=0)code=codes[index];else if(k.Length==1&&((k[0]>='A'&&k[0]<='Z')||(k[0]>='0'&&k[0]<='9')))code=k[0];else if(k.StartsWith("F")&&int.TryParse(k.Substring(1),out f)&&f>=1&&f<=12)code=(ushort)(111+f);else throw new Exception("Unsupported key");CheckTarget(a);Key(code,0,0);try{CheckTarget(a);}finally{Key(code,0,2);}
    }finally{held.Reverse();foreach(var mod in held)Key(mod,0,2);}
   }
   else if(action=="scroll"){int delta=Number(a,"delta");if(Math.Abs(delta)>1200)throw new Exception("Scroll too large");CheckTarget(a);var point=Cursor.Position;if(!bounds.Contains(point)||GetAncestor(WindowFromPoint(point),2)!=new IntPtr(Int64.Parse(Text(a,"windowId"))))throw new Exception("Scroll cursor is outside or covered; move inside target first");mouse_event(a.ContainsKey("horizontal")&&Convert.ToBoolean(a["horizontal"])?4096u:2048u,0,0,unchecked((uint)delta),UIntPtr.Zero);}
   else throw new Exception("Unsupported action");
   Console.WriteLine(json.Serialize(new {completed=true,inputDispatched=true,processId=inputPid,applicationEffectVerified=false,action=action,pointerSteps=pointerSteps,pointerElapsedMs=pointerElapsed,inputPointer=new {x=expectedPointer.X,y=expectedPointer.Y}}));return 0;
  }catch(Exception e){
   if(!attempted){Console.Error.WriteLine("DESKTOP_NOT_STARTED: "+e.Message);return 11;}
   Console.Error.WriteLine(e.Message);return 1;
  }
 }
}
