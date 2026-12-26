using System;
using System.IO;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;

namespace NativeAudioRouter
{
    public enum EDataFlow
    {
        eRender = 0,
        eCapture = 1,
        eAll = 2
    }

    public enum ERole
    {
        eConsole = 0,
        eMultimedia = 1,
        eCommunications = 2
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROPERTYKEY
    {
        public Guid fmtid;
        public uint pid;
        public PROPERTYKEY(Guid f, uint p)
        {
            fmtid = f;
            pid = p;
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROPVARIANT
    {
        public ushort vt;
        public ushort wReserved1;
        public ushort wReserved2;
        public ushort wReserved3;
        public IntPtr p;
        public int p2;

        public string GetValue()
        {
            if (vt == 31 && p != IntPtr.Zero)
            {
                return Marshal.PtrToStringUni(p);
            }
            return string.Empty;
        }
    }

    [ComImport]
    [Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IPropertyStore
    {
        int GetCount(out uint cProps);
        int GetAt(uint iProp, out PROPERTYKEY pkey);
        int GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
        int SetValue(ref PROPERTYKEY key, ref PROPVARIANT propvar);
        int Commit();
    }

    [ComImport]
    [Guid("D666063F-1587-4E43-81F1-B948E807363F")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IMMDevice
    {
        int Activate(ref Guid iid, uint dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
        int OpenPropertyStore(uint stgmAccess, out IPropertyStore ppProperties);
        int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
        int GetState(out uint pdwState);
    }

    [ComImport]
    [Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IMMDeviceCollection
    {
        int GetCount(out uint pcDevices);
        int Item(uint nDevice, out IMMDevice ppDevice);
    }

    [ComImport]
    [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IMMDeviceEnumerator
    {
        int EnumAudioEndpoints(EDataFlow dataFlow, uint dwStateMask, out IMMDeviceCollection ppDevices);
        int GetDefaultAudioEndpoint(EDataFlow dataFlow, ERole role, out IMMDevice ppEndpoint);
        int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string pwstrId, out IMMDevice ppDevice);
        int RegisterEndpointNotificationCallback(IntPtr pClient);
        int UnregisterEndpointNotificationCallback(IntPtr pClient);
    }

    [ComImport]
    [Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    public class MMDeviceEnumeratorComObject
    {
    }

    [ComImport]
    [Guid("5CDF2C82-841E-4546-9722-0CF74078229A")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAudioEndpointVolume
    {
        int RegisterControlChangeNotify(IntPtr pNotify);
        int UnregisterControlChangeNotify(IntPtr pNotify);
        int GetChannelCount(out uint pnChannelCount);
        int SetMasterVolumeLevel(float fLevelDB, ref Guid pguidEventContext);
        int SetMasterVolumeLevelScalar(float fLevel, ref Guid pguidEventContext);
        int GetMasterVolumeLevel(out float pfLevelDB);
        int GetMasterVolumeLevelScalar(out float pfLevel);
        int SetChannelVolumeLevel(uint nChannel, float fLevelDB, ref Guid pguidEventContext);
        int SetChannelVolumeLevelScalar(uint nChannel, float fLevel, ref Guid pguidEventContext);
        int GetChannelVolumeLevel(uint nChannel, out float pfLevelDB);
        int GetChannelVolumeLevelScalar(uint nChannel, out float pfLevel);
        int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, ref Guid pguidEventContext);
        int GetMute(out bool pbMute);
    }

    [ComImport]
    [Guid("f8679f50-850a-41cf-9c72-430f290290c8")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IPolicyConfig
    {
        int GetMixFormat([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, IntPtr ppFormat);
        int GetDeviceFormat([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int bDefault, IntPtr ppFormat);
        int ResetDeviceFormat([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName);
        int SetDeviceFormat([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, IntPtr pEndpointFormat, IntPtr mixFormat);
        int GetProcessingPeriod([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int bDefault, IntPtr pmftDefaultPeriod, IntPtr pmftMinimumPeriod);
        int SetProcessingPeriod([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, IntPtr pmftPeriod);
        int GetShareMode([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, IntPtr pMode);
        int SetShareMode([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, IntPtr mode);
        int GetPropertyValue([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int bFxStore, ref PROPERTYKEY key, out PROPVARIANT pv);
        int SetPropertyValue([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int bFxStore, ref PROPERTYKEY key, ref PROPVARIANT pv);
        int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, ERole role);
        int SetEndpointVisibility([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int bVisible);
    }

    [ComImport]
    [Guid("568b9108-44bf-40b4-9006-86afe5b5a620")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IPolicyConfigVista
    {
        int GetMixFormat([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, IntPtr ppFormat);
        int GetDeviceFormat([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int bDefault, IntPtr ppFormat);
        int SetDeviceFormat([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, IntPtr pEndpointFormat, IntPtr mixFormat);
        int GetProcessingPeriod([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int bDefault, IntPtr pmftDefaultPeriod, IntPtr pmftMinimumPeriod);
        int SetProcessingPeriod([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, IntPtr pmftPeriod);
        int GetShareMode([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, IntPtr pMode);
        int SetShareMode([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, IntPtr mode);
        int GetPropertyValue([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int bFxStore, ref PROPERTYKEY key, out PROPVARIANT pv);
        int SetPropertyValue([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int bFxStore, ref PROPERTYKEY key, ref PROPVARIANT pv);
        int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, ERole role);
        int SetEndpointVisibility([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int bVisible);
    }

    [ComImport]
    [Guid("870af99c-171d-4f9e-af0d-e63df40c2bc9")]
    public class PolicyConfigClientComObject
    {
    }

    public class EndpointInfo
    {
        public string Id;
        public string Name;
        public string Flow; // "render" or "capture"
        public uint State;
        public bool IsDefaultConsole;
        public bool IsDefaultComms;
    }

    public class Program
    {
        private static PROPERTYKEY PKEY_Device_FriendlyName = new PROPERTYKEY(
            new Guid(0xa45c254e, 0xdf1c, 0x4efd, 0x80, 0x20, 0x67, 0xd1, 0x46, 0xa8, 0x50, 0xe0), 14
        );

        private static string EscapeJson(string s)
        {
            if (s == null) return "";
            return s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "").Replace("\n", "");
        }

        public static List<EndpointInfo> EnumerateEndpoints()
        {
            List<EndpointInfo> list = new List<EndpointInfo>();
            IMMDeviceEnumerator enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());

            EDataFlow[] flows = new EDataFlow[] { EDataFlow.eRender, EDataFlow.eCapture };
            foreach (EDataFlow flow in flows)
            {
                string defConsole = "";
                string defComms = "";
                try
                {
                    IMMDevice dCon;
                    if (enumerator.GetDefaultAudioEndpoint(flow, ERole.eConsole, out dCon) == 0 && dCon != null)
                    {
                        dCon.GetId(out defConsole);
                    }
                }
                catch { }

                try
                {
                    IMMDevice dCom;
                    if (enumerator.GetDefaultAudioEndpoint(flow, ERole.eCommunications, out dCom) == 0 && dCom != null)
                    {
                        dCom.GetId(out defComms);
                    }
                }
                catch { }

                IMMDeviceCollection col;
                // 0x1 = DEVICE_STATE_ACTIVE
                enumerator.EnumAudioEndpoints(flow, 0x1, out col);
                uint count = 0;
                col.GetCount(out count);

                for (uint i = 0; i < count; i++)
                {
                    IMMDevice dev;
                    col.Item(i, out dev);
                    string id;
                    dev.GetId(out id);
                    uint state;
                    dev.GetState(out state);

                    IPropertyStore store;
                    dev.OpenPropertyStore(0, out store);
                    PROPVARIANT pv;
                    store.GetValue(ref PKEY_Device_FriendlyName, out pv);
                    string name = pv.GetValue();

                    EndpointInfo info = new EndpointInfo();
                    info.Id = id ?? "";
                    info.Name = name ?? "Audio Device";
                    info.Flow = (flow == EDataFlow.eRender) ? "render" : "capture";
                    info.State = state;
                    info.IsDefaultConsole = (info.Id == defConsole);
                    info.IsDefaultComms = (info.Id == defComms);
                    list.Add(info);
                }
            }
            return list;
        }

        public static bool SetDefaultEndpoint(string deviceId)
        {
            if (string.IsNullOrEmpty(deviceId)) return false;
            object policyObj = new PolicyConfigClientComObject();

            // Un-mute and ensure volume 100%
            EnsureDeviceUnmuted(deviceId);

            IPolicyConfig policy = policyObj as IPolicyConfig;
            if (policy != null)
            {
                try { policy.SetEndpointVisibility(deviceId, 1); } catch { }
                policy.SetDefaultEndpoint(deviceId, ERole.eConsole);
                policy.SetDefaultEndpoint(deviceId, ERole.eMultimedia);
                policy.SetDefaultEndpoint(deviceId, ERole.eCommunications);
                return true;
            }

            IPolicyConfigVista policyVista = policyObj as IPolicyConfigVista;
            if (policyVista != null)
            {
                try { policyVista.SetEndpointVisibility(deviceId, 1); } catch { }
                policyVista.SetDefaultEndpoint(deviceId, ERole.eConsole);
                policyVista.SetDefaultEndpoint(deviceId, ERole.eMultimedia);
                policyVista.SetDefaultEndpoint(deviceId, ERole.eCommunications);
                return true;
            }
            return false;
        }

        public static void EnsureDeviceUnmuted(string deviceId)
        {
            if (string.IsNullOrEmpty(deviceId)) return;
            try
            {
                IMMDeviceEnumerator enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
                IMMDevice dev;
                if (enumerator.GetDevice(deviceId, out dev) == 0 && dev != null)
                {
                    Guid iid = new Guid("5CDF2C82-841E-4546-9722-0CF74078229A");
                    object volObj;
                    if (dev.Activate(ref iid, 23, IntPtr.Zero, out volObj) == 0 && volObj != null)
                    {
                        IAudioEndpointVolume vol = (IAudioEndpointVolume)volObj;
                        Guid ctx = Guid.Empty;
                        vol.SetMute(false, ref ctx);
                        vol.SetMasterVolumeLevelScalar(1.0f, ref ctx);
                    }
                }
            }
            catch { }
        }

        public static EndpointInfo FindPhysicalMicrophone(List<EndpointInfo> endpoints)
        {
            EndpointInfo best = null;
            int bestScore = int.MinValue;

            foreach (EndpointInfo ep in endpoints)
            {
                if (ep.Flow != "capture") continue;
                string lower = ep.Name.ToLowerInvariant();
                int score = 0;

                // ROG DELTA priorité absolue
                if (lower.Contains("rog delta") || (lower.Contains("rog") && lower.Contains("delta"))) score += 10000;
                else if (lower.Contains("rog") || lower.Contains("delta")) score += 5000;
                else if (lower.Contains("hyperx") || lower.Contains("cloud")) score += 400;
                else if (lower.Contains("corsair") || lower.Contains("sennheiser") || lower.Contains("epos")) score += 300;
                else if (lower.Contains("headset") || lower.Contains("casque")) score += 200;
                else if (lower.Contains("microphone")) score += 100;
                else if (lower.Contains("realtek")) score += 50;

                // Pénalité webcam et micro d'appoint (Kiyo)
                if (lower.Contains("kiyo") || lower.Contains("razer kiyo")) score -= 20000;
                if (lower.Contains("webcam") || lower.Contains("camera") || lower.Contains("brio") || lower.Contains("c920") || lower.Contains("camo") || lower.Contains("droidcam")) score -= 10000;
                if (lower.Contains("réseau de microphones") || lower.Contains("microphone array") || lower.Contains("intégré")) score -= 5000;

                // Ignorer les périphériques virtuels de retour
                if (lower.Contains("steelseries sonar") || lower.Contains("mixage st") || lower.Contains("cable") || lower.Contains("voicemeeter")) score -= 8000;

                if (score > bestScore)
                {
                    bestScore = score;
                    best = ep;
                }
            }
            return best;
        }

        public static void ScanAndReport()
        {
            List<EndpointInfo> endpoints = EnumerateEndpoints();
            EndpointInfo physicalMic = FindPhysicalMicrophone(endpoints);

            // Recherche du pont d'injection Render (où Electron envoie le mixage Soundboard + Voix)
            // PRIORITÉ ABSOLUE : SteelSeries Sonar - Microphone (Render endpoint) -> Directement bouclé vers Discord
            EndpointInfo bridgeRender = null;
            foreach (EndpointInfo ep in endpoints)
            {
                if (ep.Flow != "render") continue;
                string lower = ep.Name.ToLowerInvariant();
                if (lower.Contains("sonar - microphone") || lower.Contains("sonar microphone"))
                {
                    bridgeRender = ep;
                    break;
                }
            }
            if (bridgeRender == null)
            {
                foreach (EndpointInfo ep in endpoints)
                {
                    if (ep.Flow != "render") continue;
                    string lower = ep.Name.ToLowerInvariant();
                    if (lower.Contains("cable input") || lower.Contains("vb-audio")) { bridgeRender = ep; break; }
                }
            }
            if (bridgeRender == null)
            {
                foreach (EndpointInfo ep in endpoints)
                {
                    if (ep.Flow != "render") continue;
                    string lower = ep.Name.ToLowerInvariant();
                    if (lower.Contains("stereo mix") || lower.Contains("mixage")) { bridgeRender = ep; break; }
                }
            }

            // Recherche du périphérique Chat (Casque Discord pour l'écoute locale)
            EndpointInfo chatRender = null;
            foreach (EndpointInfo ep in endpoints)
            {
                if (ep.Flow != "render") continue;
                string lower = ep.Name.ToLowerInvariant();
                if (lower.Contains("sonar - chat") || lower.Contains("sonar chat"))
                {
                    chatRender = ep;
                    break;
                }
            }
            if (chatRender == null)
            {
                foreach (EndpointInfo ep in endpoints)
                {
                    if (ep.Flow != "render") continue;
                    string lower = ep.Name.ToLowerInvariant();
                    if (lower.Contains("rog delta") || lower.Contains("casque"))
                    {
                        chatRender = ep;
                        break;
                    }
                }
            }

            // Recherche du pont d'injection Capture (ce que Discord et les jeux captent comme micro)
            EndpointInfo bridgeCapture = null;
            foreach (EndpointInfo ep in endpoints)
            {
                if (ep.Flow != "capture") continue;
                string lower = ep.Name.ToLowerInvariant();
                if (lower.Contains("sonar - microphone") || lower.Contains("steelseries sonar - microphone")) { bridgeCapture = ep; break; }
            }
            if (bridgeCapture == null)
            {
                foreach (EndpointInfo ep in endpoints)
                {
                    if (ep.Flow != "capture") continue;
                    string lower = ep.Name.ToLowerInvariant();
                    if (lower.Contains("cable output")) { bridgeCapture = ep; break; }
                }
            }
            if (bridgeCapture == null)
            {
                foreach (EndpointInfo ep in endpoints)
                {
                    if (ep.Flow != "capture") continue;
                    string lower = ep.Name.ToLowerInvariant();
                    if (lower.Contains("mixage stéréo") || lower.Contains("mixage st") || lower.Contains("stereo mix")) { bridgeCapture = ep; break; }
                }
            }

            // Récupère l'ancien micro par défaut
            EndpointInfo prevDef = null;
            foreach (EndpointInfo ep in endpoints)
            {
                if (ep.Flow == "capture" && (ep.IsDefaultConsole || ep.IsDefaultComms))
                {
                    prevDef = ep;
                    break;
                }
            }

            StringBuilder sb = new StringBuilder();
            sb.Append("{");
            sb.Append("\"ok\":true,");
            sb.Append("\"physicalMic\":");
            if (physicalMic != null)
                sb.Append("{\"id\":\"" + EscapeJson(physicalMic.Id) + "\",\"name\":\"" + EscapeJson(physicalMic.Name) + "\"},");
            else
                sb.Append("null,");

            sb.Append("\"bridgeRenderEndpoint\":");
            if (bridgeRender != null)
                sb.Append("{\"id\":\"" + EscapeJson(bridgeRender.Id) + "\",\"name\":\"" + EscapeJson(bridgeRender.Name) + "\"},");
            else
                sb.Append("null,");

            sb.Append("\"bridgeCaptureEndpoint\":");
            if (bridgeCapture != null)
                sb.Append("{\"id\":\"" + EscapeJson(bridgeCapture.Id) + "\",\"name\":\"" + EscapeJson(bridgeCapture.Name) + "\"},");
            else
                sb.Append("null,");

            sb.Append("\"chatRenderEndpoint\":");
            if (chatRender != null)
                sb.Append("{\"id\":\"" + EscapeJson(chatRender.Id) + "\",\"name\":\"" + EscapeJson(chatRender.Name) + "\"},");
            else
                sb.Append("null,");

            sb.Append("\"previousDefaultMic\":");
            if (prevDef != null)
                sb.Append("{\"id\":\"" + EscapeJson(prevDef.Id) + "\",\"name\":\"" + EscapeJson(prevDef.Name) + "\"}");
            else
                sb.Append("null");

            sb.Append("}");
            Console.WriteLine(sb.ToString());
        }

        [STAThread]
        public static void Main(string[] args)
        {
            Console.OutputEncoding = Encoding.UTF8;
            try
            {
                if (args.Length == 0 || args[0] == "--scan")
                {
                    ScanAndReport();
                    return;
                }

                if (args[0] == "--set-default" && args.Length > 1)
                {
                    string targetId = args[1];
                    bool ok = SetDefaultEndpoint(targetId);
                    Console.WriteLine("{\"ok\":" + (ok ? "true" : "false") + ",\"defaultMicId\":\"" + EscapeJson(targetId) + "\"}");
                    return;
                }

                if (args[0] == "--restore-default")
                {
                    List<EndpointInfo> endpoints = EnumerateEndpoints();
                    EndpointInfo physicalMic = FindPhysicalMicrophone(endpoints);
                    if (physicalMic != null)
                    {
                        bool ok = SetDefaultEndpoint(physicalMic.Id);
                        Console.WriteLine("{\"ok\":" + (ok ? "true" : "false") + ",\"restoredMicId\":\"" + EscapeJson(physicalMic.Id) + "\",\"restoredMicName\":\"" + EscapeJson(physicalMic.Name) + "\"}");
                    }
                    else
                    {
                        Console.WriteLine("{\"ok\":false,\"error\":\"Microphone physique non trouvé\"}");
                    }
                    return;
                }

                if (args[0] == "--unmute" && args.Length > 1)
                {
                    EnsureDeviceUnmuted(args[1]);
                    Console.WriteLine("{\"ok\":true}");
                    return;
                }

                ScanAndReport();
            }
            catch (Exception ex)
            {
                Console.WriteLine("{\"ok\":false,\"error\":\"" + EscapeJson(ex.Message) + "\"}");
            }
        }
    }
}
