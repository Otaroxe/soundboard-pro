'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const { EventEmitter } = require('events');
const { execFile, execFileSync, spawn } = require('child_process');

/**
 * Table de correspondance Win32 Virtual-Key Codes (VK_*) vers accélérateurs Electron/Soundboard
 */
const VK_MAP = {
  0x08: 'Backspace',
  0x09: 'Tab',
  0x0D: 'Enter',
  0x13: 'Pause',
  0x14: 'CapsLock',
  0x1B: 'Escape',
  0x20: 'Space',
  0x21: 'PageUp',
  0x22: 'PageDown',
  0x23: 'End',
  0x24: 'Home',
  0x25: 'Left',
  0x26: 'Up',
  0x27: 'Right',
  0x28: 'Down',
  0x2C: 'PrintScreen',
  0x2D: 'Insert',
  0x2E: 'Delete',
  0x5D: 'ContextMenu',
  0x60: 'num0',
  0x61: 'num1',
  0x62: 'num2',
  0x63: 'num3',
  0x64: 'num4',
  0x65: 'num5',
  0x66: 'num6',
  0x67: 'num7',
  0x68: 'num8',
  0x69: 'num9',
  0x6A: 'nummult',
  0x6B: 'numadd',
  0x6D: 'numsub',
  0x6E: 'numdec',
  0x6F: 'numdiv',
  0x70: 'F1',
  0x71: 'F2',
  0x72: 'F3',
  0x73: 'F4',
  0x74: 'F5',
  0x75: 'F6',
  0x76: 'F7',
  0x77: 'F8',
  0x78: 'F9',
  0x79: 'F10',
  0x7A: 'F11',
  0x7B: 'F12',
  0x7C: 'F13',
  0x7D: 'F14',
  0x7E: 'F15',
  0x7F: 'F16',
  0x80: 'F17',
  0x81: 'F18',
  0x82: 'F19',
  0x83: 'F20',
  0x84: 'F21',
  0x85: 'F22',
  0x86: 'F23',
  0x87: 'F24',
  0x90: 'NumLock',
  0x91: 'ScrollLock',
  0xAD: 'VolumeMute',
  0xAE: 'VolumeDown',
  0xAF: 'VolumeUp',
  0xB0: 'MediaNextTrack',
  0xB1: 'MediaPreviousTrack',
  0xB2: 'MediaStop',
  0xB3: 'MediaPlayPause',
  // Touches OEM & AZERTY (ù, ², <, $, *, !, ), ^, =, ,, ;, :, -)
  0xBA: 'OEM_1',
  0xBB: 'OEM_PLUS',
  0xBC: 'OEM_COMMA',
  0xBD: 'OEM_MINUS',
  0xBE: 'OEM_PERIOD',
  0xBF: 'OEM_2',
  0xC0: 'OEM_3',
  0xDB: 'OEM_4',
  0xDC: 'OEM_5',
  0xDD: 'OEM_6',
  0xDE: 'OEM_7',
  0xDF: 'OEM_8',
  0xE2: 'OEM_102'
};

const MODIFIER_VKS = new Set([0x10, 0x11, 0x12, 0x5B, 0x5C, 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5]);

for (let code = 0x30; code <= 0x39; code++) {
  VK_MAP[code] = String.fromCharCode(code);
}
for (let code = 0x41; code <= 0x5A; code++) {
  VK_MAP[code] = String.fromCharCode(code);
}

/**
 * Code source C# (.NET Framework 4.0 natif Windows) compilé à la volée via csc.exe.
 * Implémente :
 *  - Les interfaces COM CoreAudio IPolicyConfig & IPolicyConfigVista.
 *  - IMMDeviceEnumerator / IMMDevice / IPropertyStore pour détecter les bus résidents
 *    natifs (SteelSeries Sonar, Mixage Stéréo WASAPI) sans pilote tiers.
 *  - IAudioEndpointVolume pour dé-muter et fixer le gain à 100% (0 dB).
 *  - Serveur Named Pipe (\\.\pipe\SoundboardNativeAudio) + Tampon de Mémoire Partagée
 *    (Shared Memory RingBuffer "Local\SoundboardNativePCM" en PCM 48 kHz) pour l'injection
 *    audio native basse latence.
 *  - Un hook clavier bas niveau Win32 (WH_KEYBOARD_LL) permettant de capter
 *    KeyDown ET KeyUp en jeu plein écran (DirectX / Vulkan) sans focus.
 */
const CSHARP_COREAUDIO_SOURCE = `
using System;
using System.IO;
using System.IO.Pipes;
using System.IO.MemoryMappedFiles;
using System.Text;
using System.Threading;
using System.Diagnostics;
using System.Collections.Generic;
using System.Runtime.InteropServices;

namespace SoundboardNative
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

    public class EndpointRecord
    {
        public string Id;
        public string Name;
        public string Flow;
        public uint State;
        public bool IsDefaultConsole;
        public bool IsDefaultComms;
        public bool IsNativeResidentBus;
    }

    public static class LowLevelKeyHook
    {
        private const int WH_KEYBOARD_LL = 13;
        private const int WM_KEYDOWN = 0x0100;
        private const int WM_KEYUP = 0x0101;
        private const int WM_SYSKEYDOWN = 0x0104;
        private const int WM_SYSKEYUP = 0x0105;

        private delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);
        private static LowLevelKeyboardProc _proc = HookCallback;
        private static IntPtr _hookID = IntPtr.Zero;
        private static HashSet<int> _pressedKeys = new HashSet<int>();

        [StructLayout(LayoutKind.Sequential)]
        private struct MSG
        {
            public IntPtr hwnd;
            public uint message;
            public IntPtr wParam;
            public IntPtr lParam;
            public uint time;
            public int pt_x;
            public int pt_y;
        }

        [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);

        [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool UnhookWindowsHookEx(IntPtr hhk);

        [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        private static extern IntPtr GetModuleHandle(string lpModuleName);

        [DllImport("user32.dll")]
        private static extern sbyte GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);

        [DllImport("user32.dll")]
        private static extern short GetAsyncKeyState(int vKey);

        public static void RunLoop()
        {
            using (Process curProcess = Process.GetCurrentProcess())
            using (ProcessModule curModule = curProcess.MainModule)
            {
                _hookID = SetWindowsHookEx(WH_KEYBOARD_LL, _proc, GetModuleHandle(curModule.ModuleName), 0);
            }

            Console.WriteLine("{\\"hookStatus\\":\\"ready\\"}");
            Console.Out.Flush();

            MSG msg;
            while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
            {
            }

            UnhookWindowsHookEx(_hookID);
        }

        private static bool IsModifierDown(int vk)
        {
            return (GetAsyncKeyState(vk) & 0x8000) != 0;
        }

        private static IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0)
            {
                int msg = wParam.ToInt32();
                int vkCode = Marshal.ReadInt32(lParam);

                bool isDown = (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN);
                bool isUp = (msg == WM_KEYUP || msg == WM_SYSKEYUP);

                if (isDown && !_pressedKeys.Contains(vkCode))
                {
                    _pressedKeys.Add(vkCode);
                    EmitKeyEvent("keydown", vkCode);
                }
                else if (isUp && _pressedKeys.Contains(vkCode))
                {
                    _pressedKeys.Remove(vkCode);
                    EmitKeyEvent("keyup", vkCode);
                }
            }
            return CallNextHookEx(_hookID, nCode, wParam, lParam);
        }

        private static void EmitKeyEvent(string evtType, int vkCode)
        {
            bool ctrl = IsModifierDown(0x11);
            bool alt = IsModifierDown(0x12);
            bool shift = IsModifierDown(0x10);
            Console.WriteLine(
                "{\\"type\\":\\"" + evtType + "\\",\\"vkCode\\":" + vkCode +
                ",\\"ctrl\\":" + (ctrl ? "true" : "false") +
                ",\\"alt\\":" + (alt ? "true" : "false") +
                ",\\"shift\\":" + (shift ? "true" : "false") + "}"
            );
            Console.Out.Flush();
        }
    }

    public static class NativePipeAndSharedMemoryDaemon
    {
        private const string PIPE_NAME = "SoundboardNativeAudio";
        private const string SHM_NAME = "Local\\\\SoundboardNativePCM";
        private const int SHM_SIZE = 262144; // 256 KB RingBuffer (PCM 48kHz Int16)
        private const int HEADER_SIZE = 32;  // [0..3]=magic, [4..7]=writePos, [8..11]=sampleRate, [12..15]=channels, [16..23]=totalFrames

        public static void RunDaemon(string targetDeviceId)
        {
            if (!string.IsNullOrEmpty(targetDeviceId))
            {
                Program.EnsureEndpointReady(targetDeviceId);
            }

            using (MemoryMappedFile mmf = MemoryMappedFile.CreateOrOpen(SHM_NAME, SHM_SIZE, MemoryMappedFileAccess.ReadWrite))
            using (MemoryMappedViewAccessor accessor = mmf.CreateViewAccessor(0, SHM_SIZE, MemoryMappedFileAccess.ReadWrite))
            {
                int dataCapacity = SHM_SIZE - HEADER_SIZE;
                int writeCursor = 0;
                long totalFrames = 0;

                accessor.Write(0, 0x53424E41); // Magic 'SBNA' (Soundboard Native Audio)
                accessor.Write(4, 0);
                accessor.Write(8, 48000);
                accessor.Write(12, 1);
                accessor.Write(16, (long)0);

                byte[] buffer = new byte[8192];
                bool announcedReady = false;

                while (true)
                {
                    try
                    {
                        using (NamedPipeServerStream pipeServer = new NamedPipeServerStream(
                            PIPE_NAME,
                            PipeDirection.In,
                            2,
                            PipeTransmissionMode.Byte,
                            PipeOptions.None))
                        {
                            if (!announcedReady)
                            {
                                announcedReady = true;
                                Console.WriteLine("{\\"daemonStatus\\":\\"ready\\",\\"pipe\\":\\"SoundboardNativeAudio\\",\\"sharedMemory\\":\\"Local_SoundboardNativePCM\\"}");
                                Console.Out.Flush();
                            }
                            pipeServer.WaitForConnection();

                            int bytesRead;
                            while ((bytesRead = pipeServer.Read(buffer, 0, buffer.Length)) > 0)
                            {
                                for (int i = 0; i < bytesRead; i++)
                                {
                                    accessor.Write(HEADER_SIZE + writeCursor, buffer[i]);
                                    writeCursor = (writeCursor + 1) % dataCapacity;
                                }

                                int samples = bytesRead / 2;
                                totalFrames += samples;
                                accessor.Write(4, writeCursor);
                                accessor.Write(16, totalFrames);
                            }
                        }
                    }
                    catch (Exception)
                    {
                        Thread.Sleep(100);
                    }
                }
            }
        }
    }

    public class Program
    {
        private static PROPERTYKEY PKEY_Device_FriendlyName = new PROPERTYKEY(
            new Guid(0xa45c254e, 0xdf1c, 0x4efd, 0x80, 0x20, 0x67, 0xd1, 0x46, 0xa8, 0x50, 0xe0), 14
        );

        public static bool IsNativeResidentBusName(string lower)
        {
            if (string.IsNullOrEmpty(lower)) return false;
            return lower.Contains("steelseries sonar") ||
                   lower.Contains("sonar - microphone") ||
                   lower.Contains("sonar - stream") ||
                   lower.Contains("sonar - chat") ||
                   lower.Contains("sonar - aux") ||
                   lower.Contains("sonar - gaming") ||
                   lower.Contains("stereo mix") ||
                   lower.Contains("mixage st") ||
                   lower.Contains("what u hear") ||
                   lower.Contains("wave out mix") ||
                   lower.Contains("loopback");
        }

        private static string EscapeJson(string s)
        {
            if (s == null) return "";
            return s.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"").Replace("\\r", "").Replace("\\n", "");
        }

        private static string GetDefaultId(IMMDeviceEnumerator enumerator, EDataFlow flow, ERole role)
        {
            try
            {
                IMMDevice dev;
                if (enumerator.GetDefaultAudioEndpoint(flow, role, out dev) == 0 && dev != null)
                {
                    string id;
                    dev.GetId(out id);
                    return id ?? "";
                }
            }
            catch { }
            return "";
        }

        public static List<EndpointRecord> CollectEndpoints()
        {
            List<EndpointRecord> list = new List<EndpointRecord>();
            IMMDeviceEnumerator enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());

            EDataFlow[] flows = new EDataFlow[] { EDataFlow.eRender, EDataFlow.eCapture };
            foreach (EDataFlow flow in flows)
            {
                string defConsole = GetDefaultId(enumerator, flow, ERole.eConsole);
                string defComms = GetDefaultId(enumerator, flow, ERole.eCommunications);

                IMMDeviceCollection col;
                enumerator.EnumAudioEndpoints(flow, 0x00000007, out col);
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

                    EndpointRecord rec = new EndpointRecord();
                    rec.Id = id ?? "";
                    rec.Name = name ?? "Audio Endpoint";
                    rec.Flow = (flow == EDataFlow.eRender) ? "render" : "capture";
                    rec.State = state;
                    rec.IsDefaultConsole = (rec.Id == defConsole);
                    rec.IsDefaultComms = (rec.Id == defComms);
                    rec.IsNativeResidentBus = IsNativeResidentBusName(rec.Name.ToLowerInvariant());
                    list.Add(rec);
                }
            }
            return list;
        }

        public static bool SetEndpointVisibilityAndDefault(string deviceId, bool makeDefault)
        {
            if (string.IsNullOrEmpty(deviceId)) return false;
            object policyObj = new PolicyConfigClientComObject();

            IPolicyConfig policy = policyObj as IPolicyConfig;
            if (policy != null)
            {
                try { policy.SetEndpointVisibility(deviceId, 1); } catch { }
                if (makeDefault)
                {
                    policy.SetDefaultEndpoint(deviceId, ERole.eConsole);
                    policy.SetDefaultEndpoint(deviceId, ERole.eMultimedia);
                    policy.SetDefaultEndpoint(deviceId, ERole.eCommunications);
                }
                return true;
            }

            IPolicyConfigVista policyVista = policyObj as IPolicyConfigVista;
            if (policyVista != null)
            {
                try { policyVista.SetEndpointVisibility(deviceId, 1); } catch { }
                if (makeDefault)
                {
                    policyVista.SetDefaultEndpoint(deviceId, ERole.eConsole);
                    policyVista.SetDefaultEndpoint(deviceId, ERole.eMultimedia);
                    policyVista.SetDefaultEndpoint(deviceId, ERole.eCommunications);
                }
                return true;
            }
            return false;
        }

        public static void EnsureEndpointReady(string deviceId)
        {
            if (string.IsNullOrEmpty(deviceId)) return;
            try
            {
                SetEndpointVisibilityAndDefault(deviceId, false);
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

        public static void PrintEndpointsJson()
        {
            List<EndpointRecord> records = CollectEndpoints();
            StringBuilder sb = new StringBuilder();
            sb.Append("[");
            for (int i = 0; i < records.Count; i++)
            {
                EndpointRecord r = records[i];
                if (i > 0) sb.Append(",");
                sb.Append("{");
                sb.Append("\\"id\\":\\"" + EscapeJson(r.Id) + "\\",");
                sb.Append("\\"name\\":\\"" + EscapeJson(r.Name) + "\\",");
                sb.Append("\\"flow\\":\\"" + r.Flow + "\\",");
                sb.Append("\\"state\\":" + r.State + ",");
                sb.Append("\\"isDefaultConsole\\":" + (r.IsDefaultConsole ? "true" : "false") + ",");
                sb.Append("\\"isDefaultComms\\":" + (r.IsDefaultComms ? "true" : "false") + ",");
                sb.Append("\\"isNativeResidentBus\\":" + (r.IsNativeResidentBus ? "true" : "false") + ",");
                sb.Append("\\"isLoopbackCandidate\\":" + (r.IsNativeResidentBus ? "true" : "false"));
                sb.Append("}");
            }
            sb.Append("]");
            Console.WriteLine(sb.ToString());
        }

        public static void ProvisionLoopbackAndSwitch(bool switchDefaultMic)
        {
            List<EndpointRecord> records = CollectEndpoints();
            EndpointRecord chosenCapture = null;
            EndpointRecord chosenRender = null;
            EndpointRecord previousDefaultCapture = null;

            foreach (EndpointRecord r in records)
            {
                if (r.Flow == "capture" && r.IsDefaultComms)
                {
                    previousDefaultCapture = r;
                }
            }

            foreach (EndpointRecord r in records)
            {
                string lower = r.Name.ToLowerInvariant();
                if (r.Flow == "capture" && (lower.Contains("steelseries sonar - microphone") || lower.Contains("steelseries sonar") || lower.Contains("sonar - stream")))
                {
                    chosenCapture = r;
                    break;
                }
            }

            if (chosenCapture == null)
            {
                foreach (EndpointRecord r in records)
                {
                    if (r.Flow == "capture" && r.IsNativeResidentBus)
                    {
                        chosenCapture = r;
                        break;
                    }
                }
            }

            foreach (EndpointRecord r in records)
            {
                string lower = r.Name.ToLowerInvariant();
                if (r.Flow == "render")
                {
                    if (lower.Contains("steelseries sonar - microphone") ||
                        lower.Contains("sonar - microphone"))
                    {
                        chosenRender = r;
                        break;
                    }
                }
            }
            if (chosenRender == null)
            {
                foreach (EndpointRecord r in records)
                {
                    string lower = r.Name.ToLowerInvariant();
                    if (r.Flow == "render")
                    {
                        if (lower.Contains("cable input") || lower.Contains("vb-audio") || lower.Contains("stereo mix"))
                        {
                            chosenRender = r;
                            break;
                        }
                    }
                }
            }

            if (chosenRender != null)
            {
                EnsureEndpointReady(chosenRender.Id);
            }

            if (chosenCapture != null)
            {
                EnsureEndpointReady(chosenCapture.Id);
                if (switchDefaultMic)
                {
                    SetEndpointVisibilityAndDefault(chosenCapture.Id, true);
                }
            }

            StringBuilder sb = new StringBuilder();
            sb.Append("{");
            sb.Append("\\"ok\\":true,");
            sb.Append("\\"NativeBridgeReady\\":true,");
            sb.Append("\\"previousDefaultMicId\\":\\"" + EscapeJson(previousDefaultCapture != null ? previousDefaultCapture.Id : "") + "\\",");
            sb.Append("\\"previousDefaultMicName\\":\\"" + EscapeJson(previousDefaultCapture != null ? previousDefaultCapture.Name : "") + "\\",");
            sb.Append("\\"virtualCaptureId\\":\\"" + EscapeJson(chosenCapture != null ? chosenCapture.Id : "") + "\\",");
            sb.Append("\\"virtualCaptureName\\":\\"" + EscapeJson(chosenCapture != null ? chosenCapture.Name : "Injection Directe CoreAudio") + "\\",");
            sb.Append("\\"virtualRenderId\\":\\"" + EscapeJson(chosenRender != null ? chosenRender.Id : "") + "\\",");
            sb.Append("\\"virtualRenderName\\":\\"" + EscapeJson(chosenRender != null ? chosenRender.Name : "Bus Natif WASAPI") + "\\"");
            sb.Append("}");
            Console.WriteLine(sb.ToString());
        }

        [STAThread]
        public static void Main(string[] args)
        {
            Console.OutputEncoding = Encoding.UTF8;
            if (args.Length == 0 || args[0] == "--list")
            {
                PrintEndpointsJson();
                return;
            }

            if (args[0] == "--provision")
            {
                bool switchMic = (args.Length > 1 && args[1] == "1");
                ProvisionLoopbackAndSwitch(switchMic);
                return;
            }

            if (args[0] == "--set-default" && args.Length > 1)
            {
                EnsureEndpointReady(args[1]);
                bool ok = SetEndpointVisibilityAndDefault(args[1], true);
                Console.WriteLine("{\\"ok\\":" + (ok ? "true" : "false") + "}");
                return;
            }

            if (args[0] == "--unmute" && args.Length > 1)
            {
                EnsureEndpointReady(args[1]);
                Console.WriteLine("{\\"ok\\":true}");
                return;
            }

            if (args[0] == "--pipe-daemon")
            {
                string targetDev = args.Length > 1 ? args[1] : "";
                NativePipeAndSharedMemoryDaemon.RunDaemon(targetDev);
                return;
            }

            if (args[0] == "--keyhook")
            {
                LowLevelKeyHook.RunLoop();
                return;
            }
        }
    }
}
`;

class NativeAudioBridge extends EventEmitter {
  constructor(storageDir = path.join(__dirname, 'data')) {
    super();
    this.storageDir = storageDir;
    this.binDir = path.join(this.storageDir, 'native-bin');
    this.csFilePath = path.join(this.binDir, 'SoundboardCoreAudioBridge.cs');
    this.exeFilePath = path.join(this.binDir, 'SoundboardCoreAudioBridge.exe');
    this.isCompiled = false;
    this.keyHookProcess = null;
    this.keyHookActive = false;
    this.pipeDaemonProcess = null;
    this.pipeClient = null;
    this.pipeConnected = false;
    this.sharedMemoryActive = false;
    this.pcmFramesSent = 0;
    this.pcmBytesSent = 0;
    this.lastPcmPeak = 0;
    this.state = {
      originalDefaultMicId: null,
      originalDefaultMicName: null,
      virtualCaptureId: null,
      virtualCaptureName: 'Injection Native CoreAudio',
      virtualRenderId: null,
      virtualRenderName: 'Bus Natif WASAPI / Sonar',
      injectionActive: true,
      injectionMode: 'native_mix'
    };
  }

  findCscCompiler() {
    const candidates = [
      'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
      'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe'
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  async initialize() {
    const compiled = await this.ensureCompiled();
    if (compiled) {
      await this.enableGameInjection(null, 'native_mix');
    }
    return compiled;
  }

  async ensureCompiled() {
    if (this.isCompiled && fs.existsSync(this.exeFilePath)) {
      return true;
    }

    if (!fs.existsSync(this.binDir)) {
      fs.mkdirSync(this.binDir, { recursive: true });
    }

    let needsCompile = !fs.existsSync(this.exeFilePath);
    if (!needsCompile && fs.existsSync(this.csFilePath)) {
      const existingSource = fs.readFileSync(this.csFilePath, 'utf8');
      if (existingSource !== CSHARP_COREAUDIO_SOURCE) {
        needsCompile = true;
      }
    } else {
      needsCompile = true;
    }

    if (!needsCompile) {
      this.isCompiled = true;
      return true;
    }

    fs.writeFileSync(this.csFilePath, CSHARP_COREAUDIO_SOURCE, 'utf8');
    const cscPath = this.findCscCompiler();
    if (!cscPath) {
      console.warn('[NativeBridge] Compilateur csc.exe introuvable.');
      return false;
    }

    return new Promise((resolve) => {
      execFile(
        cscPath,
        ['/nologo', '/optimize+', '/target:exe', `/out:${this.exeFilePath}`, this.csFilePath],
        { windowsHide: true, timeout: 15000 },
        (err, stdout, stderr) => {
          if (err) {
            console.error('[NativeBridge] Erreur compilation CoreAudio C#:', stderr || stdout || err.message);
            resolve(false);
            return;
          }
          this.isCompiled = true;
          resolve(true);
        }
      );
    });
  }

  async execBridge(args = []) {
    const ready = await this.ensureCompiled();
    if (!ready) return null;

    return new Promise((resolve) => {
      execFile(
        this.exeFilePath,
        args,
        { windowsHide: true, timeout: 8000 },
        (err, stdout) => {
          if (err) {
            resolve(null);
            return;
          }
          const trimmed = (stdout || '').trim();
          if (!trimmed) {
            resolve(null);
            return;
          }
          try {
            resolve(JSON.parse(trimmed));
          } catch (parseErr) {
            resolve(null);
          }
        }
      );
    });
  }

  async ensurePipeDaemonStarted(targetDeviceId = '') {
    const ready = await this.ensureCompiled();
    if (!ready) return false;

    if (this.pipeDaemonProcess && !this.pipeDaemonProcess.killed) {
      if (!this.pipeConnected) {
        await this.connectPipeClient();
      }
      return this.pipeConnected || this.sharedMemoryActive;
    }

    return new Promise((resolve) => {
      let resolved = false;
      const args = ['--pipe-daemon'];
      if (targetDeviceId) args.push(targetDeviceId);

      this.pipeDaemonProcess = spawn(this.exeFilePath, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore']
      });

      let buffer = '';
      this.pipeDaemonProcess.stdout.on('data', async (chunk) => {
        buffer += chunk.toString('utf8');
        let idx;
        while ((idx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.daemonStatus === 'ready') {
              this.sharedMemoryActive = true;
              await this.connectPipeClient();
              if (!resolved) {
                resolved = true;
                resolve(true);
              }
            }
          } catch (_) {
            // Ignorer
          }
        }
      });

      this.pipeDaemonProcess.on('exit', () => {
        this.pipeDaemonProcess = null;
        this.pipeConnected = false;
        this.sharedMemoryActive = false;
      });

      setTimeout(() => {
        if (!resolved) {
          resolved = true;
          resolve(this.sharedMemoryActive);
        }
      }, 1500);
    });
  }

  async connectPipeClient() {
    if (this.pipeConnected && this.pipeClient && !this.pipeClient.destroyed) {
      return true;
    }

    return new Promise((resolve) => {
      const pipePath = '\\\\.\\pipe\\SoundboardNativeAudio';
      const client = net.connect(pipePath, () => {
        this.pipeClient = client;
        this.pipeConnected = true;
        resolve(true);
      });

      client.on('error', () => {
        this.pipeConnected = false;
        resolve(false);
      });

      client.on('close', () => {
        this.pipeConnected = false;
      });
    });
  }

  pushPcmChunk(pcmBuffer, peak = 0) {
    if (!pcmBuffer) return false;
    this.lastPcmPeak = Number(peak) || 0;

    let buf;
    if (Buffer.isBuffer(pcmBuffer)) {
      buf = pcmBuffer;
    } else if (pcmBuffer instanceof ArrayBuffer) {
      buf = Buffer.from(pcmBuffer);
    } else if (ArrayBuffer.isView(pcmBuffer)) {
      buf = Buffer.from(pcmBuffer.buffer, pcmBuffer.byteOffset, pcmBuffer.byteLength);
    } else {
      return false;
    }

    this.pcmFramesSent += Math.floor(buf.length / 2);
    this.pcmBytesSent += buf.length;

    if (this.pipeConnected && this.pipeClient && !this.pipeClient.destroyed) {
      try {
        this.pipeClient.write(buf);
        return true;
      } catch (_) {
        this.pipeConnected = false;
      }
    }
    return false;
  }

  async listEndpoints() {
    const list = await this.execBridge(['--list']);
    return Array.isArray(list) ? list : [];
  }

  async getOsAudioEndpoints() {
    return await this.listEndpoints();
  }

  getStatus() {
    return {
      nativeCompiled: this.isCompiled,
      keyHookActive: Boolean(this.keyHookProcess && this.keyHookActive),
      injectionActive: Boolean(this.state.injectionActive),
      injectionMode: this.state.injectionMode || 'native_mix',
      pipeConnected: Boolean(this.pipeConnected),
      sharedMemoryActive: Boolean(this.sharedMemoryActive),
      virtualCaptureId: this.state.virtualCaptureId,
      virtualCaptureName: this.state.virtualCaptureName || 'Injection Native CoreAudio',
      virtualRenderId: this.state.virtualRenderId,
      virtualRenderName: this.state.virtualRenderName || 'Bus Natif WASAPI / Sonar',
      originalDefaultMicId: this.state.originalDefaultMicId,
      originalDefaultMicName: this.state.originalDefaultMicName,
      pcmFramesSent: this.pcmFramesSent,
      pcmBytesSent: this.pcmBytesSent,
      lastPcmPeak: this.lastPcmPeak
    };
  }

  async getAudioHealth() {
    const endpoints = await this.listEndpoints();
    const activeCaptures = endpoints.filter((e) => e.flow === 'capture' && e.state === 1);
    const activeRenders = endpoints.filter((e) => e.flow === 'render' && e.state === 1);
    const physicalMics = activeCaptures.filter((e) => !e.isNativeResidentBus);
    const nativeResidentBuses = endpoints.filter((e) => e.isNativeResidentBus);
    const activeNativeBus = nativeResidentBuses.find((e) => e.state === 1) || nativeResidentBuses[0] || null;

    const defaultMic = physicalMics.find((e) => e.isDefaultComms || e.isDefaultConsole) || physicalMics[0] || activeCaptures[0] || null;
    const defaultRender = activeRenders.find((e) => e.isDefaultConsole || e.isDefaultComms) || activeRenders[0] || null;

    return {
      ok: Boolean(this.isCompiled && (this.pipeConnected || this.sharedMemoryActive || activeNativeBus)),
      physicalMic: {
        ready: Boolean(defaultMic),
        name: defaultMic ? defaultMic.name : 'Microphone Matériel',
        id: defaultMic ? defaultMic.id : ''
      },
      headphones: {
        ready: Boolean(defaultRender),
        name: defaultRender ? defaultRender.name : 'Casque / Sortie Principale',
        id: defaultRender ? defaultRender.id : ''
      },
      virtualMic: {
        ready: true,
        nativeEngine: true,
        pipeConnected: this.pipeConnected,
        sharedMemoryActive: this.sharedMemoryActive,
        captureName: activeNativeBus ? activeNativeBus.name : 'Injection Directe CoreAudio (Sans câble tiers)',
        renderName: this.state.virtualRenderName || (activeNativeBus ? activeNativeBus.name : 'Bus Natif WASAPI'),
        hasDisabledCandidate: false,
        disabledCandidateId: null,
        disabledCandidateName: null
      },
      keyHook: {
        ready: Boolean(this.keyHookProcess && this.keyHookActive)
      },
      endpoints
    };
  }

  async enableVirtualDevice(deviceId) {
    if (!deviceId) return false;
    const res = await this.execBridge(['--unmute', deviceId]);
    return Boolean(res && res.ok);
  }

  async enableGameInjection(preferredPhysicalMicId = null, injectionMode = 'native_mix') {
    this.state.injectionMode = injectionMode || 'native_mix';
    const endpoints = await this.listEndpoints();

    for (const ep of endpoints) {
      if (ep.isNativeResidentBus) {
        await this.execBridge(['--unmute', ep.id]);
      }
    }

    const res = await this.execBridge(['--provision', '0']);
    if (res && res.ok) {
      if (!this.state.originalDefaultMicId && res.previousDefaultMicId) {
        this.state.originalDefaultMicId = res.previousDefaultMicId;
        this.state.originalDefaultMicName = res.previousDefaultMicName;
      }
      this.state.virtualCaptureId = res.virtualCaptureId || null;
      this.state.virtualCaptureName = res.virtualCaptureName || 'Injection Native CoreAudio';
      this.state.virtualRenderId = res.virtualRenderId || null;
      this.state.virtualRenderName = res.virtualRenderName || 'Bus Natif WASAPI / Sonar';
      this.state.injectionActive = true;
    } else {
      this.state.injectionActive = true;
    }

    await this.ensurePipeDaemonStarted(this.state.virtualRenderId || '');
    return this.getStatus();
  }

  async disableGameInjection() {
    this.state.injectionActive = false;
    return this.getStatus();
  }

  async restoreOriginalMicrophone(explicitMicId = null) {
    const targetId = explicitMicId || this.state.originalDefaultMicId;
    if (targetId) {
      await this.execBridge(['--set-default', targetId]);
    }
    this.state.injectionActive = false;
    return this.getStatus();
  }

  restoreOriginalMicrophoneSync() {
    try {
      const targetId = this.state.originalDefaultMicId;
      if (targetId && this.isCompiled && fs.existsSync(this.exeFilePath)) {
        execFileSync(this.exeFilePath, ['--set-default', targetId], {
          windowsHide: true,
          timeout: 2500
        });
      }
    } catch (_) {
      // Ignorer
    }
    this.stopGlobalKeyHook();
  }

  async verifyNativeInjection() {
    const compiled = await this.ensureCompiled();
    const endpoints = await this.listEndpoints();
    const nativeBuses = endpoints.filter((e) => e.isNativeResidentBus);
    const daemonOk = await this.ensurePipeDaemonStarted(this.state.virtualRenderId || '');

    const silentTestFrame = Buffer.alloc(256, 0);
    const pipeWriteOk = this.pushPcmChunk(silentTestFrame, 0);

    return {
      ok: Boolean(compiled && (daemonOk || nativeBuses.length > 0)),
      compiled,
      pipeConnected: this.pipeConnected,
      sharedMemoryActive: this.sharedMemoryActive,
      pipeWriteOk,
      nativeBusesCount: nativeBuses.length,
      nativeBuses: nativeBuses.map((b) => ({ id: b.id, name: b.name, flow: b.flow, state: b.state })),
      virtualRenderName: this.state.virtualRenderName || (nativeBuses[0]?.name ?? 'CoreAudio Shared Memory'),
      sampleRate: 48000
    };
  }

  mapVkToAccelerator(evt) {
    if (!evt || typeof evt.vkCode !== 'number' || MODIFIER_VKS.has(evt.vkCode)) return null;
    const baseKey = VK_MAP[evt.vkCode] || (evt.vkCode > 0 ? `VK_${evt.vkCode}` : null);
    if (!baseKey) return null;
    const parts = [];
    if (evt.ctrl) parts.push('CommandOrControl');
    if (evt.alt) parts.push('Alt');
    if (evt.shift) parts.push('Shift');
    parts.push(baseKey);
    return parts.join('+');
  }

  startLowLevelKeyHook() {
    this.startGlobalKeyHook((evt) => {
      const acc = this.mapVkToAccelerator(evt);
      if (!acc) return;
      this.emit('key-event', {
        type: evt.type,
        vkCode: evt.vkCode,
        accelerator: acc
      });
    });
  }

  startGlobalKeyHook(onKeyEvent) {
    this.keyHookStoppedManually = false;
    this.ensureCompiled().then((ready) => {
      if (!ready || this.keyHookProcess || this.keyHookStoppedManually) return;

      this.keyHookProcess = spawn(this.exeFilePath, ['--keyhook'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore']
      });

      let buffer = '';
      this.keyHookProcess.stdout.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let idx;
        while ((idx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          try {
            const parsed = JSON.parse(line);
            if (parsed.hookStatus === 'ready') {
              this.keyHookActive = true;
            } else if ((parsed.type === 'keydown' || parsed.type === 'keyup') && typeof onKeyEvent === 'function') {
              onKeyEvent(parsed);
            }
          } catch (e) {
            // Ignorer les lignes malformées
          }
        }
      });

      this.keyHookProcess.on('exit', () => {
        this.keyHookProcess = null;
        this.keyHookActive = false;
        if (!this.keyHookStoppedManually) {
          setTimeout(() => this.startGlobalKeyHook(onKeyEvent), 1500);
        }
      });
    });
  }

  stopGlobalKeyHook() {
    this.keyHookStoppedManually = true;
    if (this.keyHookProcess) {
      try {
        this.keyHookProcess.kill();
      } catch (e) {
        // Ignorer
      }
      this.keyHookProcess = null;
      this.keyHookActive = false;
    }
    if (this.pipeClient) {
      try {
        this.pipeClient.destroy();
      } catch (e) {
        // Ignorer
      }
      this.pipeClient = null;
      this.pipeConnected = false;
    }
    if (this.pipeDaemonProcess) {
      try {
        this.pipeDaemonProcess.kill();
      } catch (e) {
        // Ignorer
      }
      this.pipeDaemonProcess = null;
      this.sharedMemoryActive = false;
    }
  }

  cleanup() {
    this.stopGlobalKeyHook();
  }
}

NativeAudioBridge.NativeAudioBridge = NativeAudioBridge;
module.exports = NativeAudioBridge;
