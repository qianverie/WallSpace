// Compiled alongside wallpaper.ps1's native types by monitor-samples.ps1.
// Only these four COM reads are legal during enumeration.
public sealed class MonitorFixture : IDesktopWallpaper {
    public string[] Ids;
    public int[] Results;

    public int GetMonitorDevicePathCount(out uint count) {
        count = (uint)Ids.Length;
        return 0;
    }
    public int GetMonitorDevicePathAt(uint index, out IntPtr pointer) {
        pointer = Marshal.StringToCoTaskMemUni(Ids[index]);
        return 0;
    }
    public int GetMonitorRECT(string id, out WspNative.RECT rect) {
        int left = id == "second" ? 100 : 0;
        rect = new WspNative.RECT { Left = left, Right = left + 100, Bottom = 100 };
        return Results[Array.IndexOf(Ids, id)];
    }
    public int GetWallpaper(string id, out IntPtr pointer) {
        if (Results[Array.IndexOf(Ids, id)] != 0) throw new InvalidOperationException(id);
        pointer = Marshal.StringToCoTaskMemUni(id + ".png");
        return 0;
    }
    public int SetWallpaper(string id, string path) { throw new NotSupportedException(); }
    public int SetBackgroundColor(uint color) { throw new NotSupportedException(); }
    public int GetBackgroundColor(out uint color) { throw new NotSupportedException(); }
    public int SetPosition(int position) { throw new NotSupportedException(); }
    public int GetPosition(out int position) { throw new NotSupportedException(); }
    public int SetSlideshow(IntPtr items) { throw new NotSupportedException(); }
    public int GetSlideshow(out IntPtr items) { throw new NotSupportedException(); }
    public int SetSlideshowOptions(uint options, uint tick) { throw new NotSupportedException(); }
    public int GetSlideshowOptions(out uint options, out uint tick) { throw new NotSupportedException(); }
    public int AdvanceSlideshow(string id, int direction) { throw new NotSupportedException(); }
    public int GetStatus(out uint status) { throw new NotSupportedException(); }
    public int Enable(bool enabled) { throw new NotSupportedException(); }
}
