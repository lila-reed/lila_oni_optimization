using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Reflection.Emit;
using System.Runtime.InteropServices;
using System.Text;
using HarmonyLib;
using KMod;
using UnityEngine;
using Stopwatch = System.Diagnostics.Stopwatch;

namespace Lila.OniPerfProbe
{
    // 开发专用，和正式优化包分开安装。无网络、无游戏控制，原样计入掉帧和 GC。
    public sealed class Probe : UserMod2
    {
        private sealed class Timer
        {
            internal string name;
            internal long ticks;
            internal int calls;
        }

        // 当前主线程自己的 CPU 时间不包含等待模拟线程的时间。仅按整段汇总解释。
        private static class CpuTimer
        {
            internal static readonly Timer total = new Timer { name = "cpu.PrepareGameData" };

            [DllImport("kernel32.dll")]
            private static extern IntPtr GetCurrentThread();

            [DllImport("kernel32.dll")]
            private static extern bool GetThreadTimes(IntPtr thread, out long created, out long exited,
                out long kernel, out long user);

            private static long Read()
            {
                return GetThreadTimes(GetCurrentThread(), out _, out _, out long kernel, out long user)
                    ? kernel + user : -1;
            }

            internal static void Before(SimMessageHashes __0, out long __state)
            {
                __state = active && __0 == SimMessageHashes.PrepareGameData &&
                    Environment.CurrentManagedThreadId == mainThread ? Read() : -1;
            }

            internal static void After(long __state)
            {
                if (__state < 0) return;
                long end = Read();
                if (end < __state) return;
                total.ticks += (end - __state) * Stopwatch.Frequency / TimeSpan.TicksPerSecond;
                total.calls++;
            }
        }

        private static readonly Dictionary<MethodBase, Timer> timers = new Dictionary<MethodBase, Timer>();
        private static readonly Dictionary<string, Timer> buckets = new Dictionary<string, Timer>();
        private static readonly Dictionary<Type, Timer> jobs = new Dictionary<Type, Timer>();
        private static readonly Dictionary<MethodBase, Timer> messages = new Dictionary<MethodBase, Timer>();
        private static readonly CultureInfo invariant = CultureInfo.InvariantCulture;
        private static StreamWriter frames;
        private static StreamWriter methods;
        private static long lastTick;
        private static long lastFlush;
        private static float lastScale, lastDelta, lastMaximum, lastFixed;
        private static int subTicks, positive, zero;
        private static int mainThread;
        private static bool active;
        private static int frameCount;

        public override void OnAllModsLoaded(Harmony harmony, IReadOnlyList<KMod.Mod> mods)
        {
            try
            {
                mainThread = Environment.CurrentManagedThreadId;
                string name = Path.Combine(path, System.DateTime.UtcNow.ToString("yyyyMMdd_HHmmss", invariant));
                string details = Path.Combine(path, "details.txt");
                if (File.Exists(details))
                {
                    foreach (string line in File.ReadAllLines(details)) Measure(harmony, line.Trim());
                    methods = Open(name + "_methods.csv", "endFrame,method,calls,totalMs");
                }
                frames = Open(name + "_frames.csv",
                    "frame,ms,scale,gameSeconds,gc0,focused,world,width,height,dupes,brains,pickups,buildings,delta,maximum,fixedStep,subTicks,positive,zero");
                harmony.Patch(AccessTools.Method(typeof(Game), "Update"),
                    prefix: new HarmonyMethod(typeof(Probe), nameof(Frame)) { priority = Priority.First });
                Application.quitting += Close;
                UnityEngine.Debug.Log("[Lila.OniPerfProbe] Ready, detailed timers=" + timers.Count);
            }
            catch (Exception e) { Fail(e); }
        }

        private static StreamWriter Open(string file, string header)
        {
            var output = new StreamWriter(new FileStream(file, FileMode.CreateNew, FileAccess.Write, FileShare.Read),
                new UTF8Encoding(false), 65536);
            output.WriteLine(header);
            return output;
        }

        // 在游戏托管层按方法测包容耗时，嵌套计时不可相加。仅在诊断轮安装。
        private static void Measure(Harmony harmony, string name)
        {
            if (name == "@cpu")
            {
                if (Environment.OSVersion.Platform == PlatformID.Win32NT)
                {
                    harmony.Patch(AccessTools.Method(typeof(Sim), nameof(Sim.HandleMessage)),
                        new HarmonyMethod(typeof(CpuTimer), nameof(CpuTimer.Before)),
                        new HarmonyMethod(typeof(CpuTimer), nameof(CpuTimer.After)));
                    buckets["@cpu"] = CpuTimer.total;
                }
                return;
            }
            if (name == "@jobs")
            {
                harmony.Patch(AccessTools.Method(typeof(GlobalJobManager), "Run"),
                    new HarmonyMethod(typeof(Probe), nameof(BeginJob)),
                    new HarmonyMethod(typeof(Probe), nameof(EndJob)));
                return;
            }
            if (name == "@messages")
            {
                harmony.Patch(AccessTools.Method(typeof(Sim), nameof(Sim.HandleMessage)),
                    postfix: new HarmonyMethod(typeof(Probe), nameof(PausedPublication)));
                foreach (var msg in typeof(SimMessages).GetMethods(BindingFlags.Static | BindingFlags.Public))
                {
                    if (msg.ReturnType != typeof(void) || msg.IsGenericMethod || msg.GetMethodBody() == null) continue;
                    messages.Add(msg, new Timer { name = "paused." + msg.Name });
                    harmony.Patch(msg, new HarmonyMethod(typeof(Probe), nameof(CountPaused)));
                }
                return;
            }
            if (name == "@buckets")
            {
                harmony.Patch(AccessTools.Method(typeof(StateMachineUpdater), "AdvanceOneSimSubTick"),
                    prefix: new HarmonyMethod(typeof(Probe), nameof(CountSubTick)));
                harmony.Patch(AccessTools.Method(typeof(Game), "StepTheSim"),
                    prefix: new HarmonyMethod(typeof(Probe), nameof(CountStep)));
                harmony.Patch(AccessTools.Method(typeof(StateMachineUpdater.BucketGroup), "AdvanceOneSubTick"),
                    transpiler: new HarmonyMethod(typeof(Probe), nameof(ObserveBuckets)));
                return;
            }
            int dot = name.LastIndexOf('.');
            if (dot < 1 || name.StartsWith("#", StringComparison.Ordinal)) return;
            try
            {
                string typeName = name.Substring(0, dot);
                Type type = typeof(Game).Assembly.GetType(typeName) ?? typeof(StateMachineUpdater).Assembly.GetType(typeName);
                MethodInfo method = type?.GetMethod(name.Substring(dot + 1),
                    BindingFlags.Instance | BindingFlags.Static | BindingFlags.NonPublic | BindingFlags.Public | BindingFlags.DeclaredOnly);
                if (method == null || method.GetMethodBody() == null) throw new MissingMethodException(name);
                if (timers.ContainsKey(method)) return;
                harmony.Patch(method, new HarmonyMethod(typeof(Probe), nameof(StartTimer)),
                    new HarmonyMethod(typeof(Probe), nameof(StopTimer)));
                timers.Add(method, new Timer { name = name });
            }
            catch (Exception e) { UnityEngine.Debug.LogWarning("[Lila.OniPerfProbe] Skipped " + name + " " + e.Message); }
        }

        private static void CountSubTick() { subTicks++; }

        private static void CountStep(float __0)
        {
            if (__0 > 0) positive++;
            else zero++;
        }

        // 只记录已稳定暂停时收到的通知类型和计数，原生数据仅在调用内有效。
        private static unsafe void PausedPublication(SimMessageHashes __0, IntPtr __result)
        {
            if (__0 != SimMessageHashes.PrepareGameData || __result == IntPtr.Zero ||
                lastScale != 0 || frameCount < 60 || captured) return;
            captured = true;
            var report = new StringBuilder("[Lila.OniPerfProbe] Paused publication");
            object data = *(Sim.GameDataUpdate*)__result;
            foreach (var field in typeof(Sim.GameDataUpdate).GetFields(BindingFlags.Instance | BindingFlags.Public))
            {
                if (field.FieldType != typeof(int)) continue;
                int count = (int)field.GetValue(data);
                if (count != 0) report.Append(" ").Append(field.Name).Append("=").Append(count);
            }
            UnityEngine.Debug.Log(report.ToString());
        }

        private static bool captured;

        private static void CountPaused(MethodBase __originalMethod)
        {
            if (active && lastScale == 0 && Environment.CurrentManagedThreadId == mainThread &&
                messages.TryGetValue(__originalMethod, out var timer)) timer.calls++;
        }

        private static void BeginJob(out long __state) => StartTimer(out __state);

        private static void EndJob(long __state, IWorkItemCollection __0)
        {
            if (__state == 0) return;
            long elapsed = Stopwatch.GetTimestamp() - __state;
            Type type = __0.GetType();
            if (!jobs.TryGetValue(type, out var timer))
            {
                var item = type.IsGenericType ? type.GetGenericArguments()[0] : type;
                jobs[type] = timer = new Timer { name = "job." + (item.DeclaringType?.Name ?? type.Name) + "." + item.Name };
            }
            timer.ticks += elapsed;
            timer.calls++;
        }

        private static void ReportCluster()
        {
            int discovered = 0;
            long area = 0;
            foreach (var world in ClusterManager.Instance.WorldContainers)
            {
                if (!world.IsDiscovered) continue;
                discovered++;
                area += (long)world.WorldSize.x * world.WorldSize.y;
            }
            object custom = null;
            try
            {
                foreach (var module in AppDomain.CurrentDomain.GetAssemblies())
                {
                    var cgm = module.GetType("ClusterTraitGenerationManager.ClusterData.SaveGameData");
                    if (cgm == null) continue;
                    custom = cgm.GetMethod("IsCustomCluster", BindingFlags.Public | BindingFlags.Static)?.Invoke(null, null);
                    break;
                }
            }
            catch (Exception) { /* 没有可读取的 CGM 标识时仍可记录网格规模。 */ }
            UnityEngine.Debug.Log("[Lila.OniPerfProbe] CGM=" + (custom ?? "unknown") +
                " discovered=" + discovered + "/" + ClusterManager.Instance.WorldContainers.Count +
                " area=" + area + " grid=" + Grid.CellCount);
        }

        private static IEnumerable<CodeInstruction> ObserveBuckets(IEnumerable<CodeInstruction> instructions)
        {
            var update = AccessTools.Method(typeof(StateMachineUpdater.BaseUpdateBucket), "Update");
            var measure = AccessTools.Method(typeof(Probe), nameof(UpdateBucket));
            foreach (var instruction in instructions)
            {
                if (instruction.Calls(update))
                {
                    instruction.opcode = OpCodes.Call;
                    instruction.operand = measure;
                }
                yield return instruction;
            }
        }

        private static void UpdateBucket(StateMachineUpdater.BaseUpdateBucket bucket, float dt)
        {
            if (!active || string.IsNullOrEmpty(bucket.name))
            {
                bucket.Update(dt);
                return;
            }
            if (!buckets.TryGetValue(bucket.name, out var timer))
                buckets[bucket.name] = timer = new Timer { name = "bucket." + bucket.name.Replace(',', '_') };
            long start = Stopwatch.GetTimestamp();
            bucket.Update(dt);
            timer.ticks += Stopwatch.GetTimestamp() - start;
            timer.calls++;
        }

        private static void StartTimer(out long __state)
        {
            __state = active && Environment.CurrentManagedThreadId == mainThread ? Stopwatch.GetTimestamp() : 0;
        }

        private static void StopTimer(long __state, MethodBase __originalMethod)
        {
            if (__state != 0 && timers.TryGetValue(__originalMethod, out var timer))
            {
                timer.ticks += Stopwatch.GetTimestamp() - __state;
                timer.calls++;
            }
        }

        private static void Frame(Game __instance)
        {
            if (frames == null) return;
            try
            {
                if (__instance.IsLoading() || Game.IsQuitting() || GameClock.Instance == null || ClusterManager.Instance == null)
                {
                    active = false;
                    frameCount = 0;
                    captured = false;
                    return;
                }
                if (++frameCount == 30) ReportCluster();
                long now = Stopwatch.GetTimestamp();
                if (active)
                {
                    // 连续两次 Game.Update 入口间隔，速度取该间隔开始时的值。
                    frames.WriteLine(string.Format(invariant,
                        "{0},{1:F4},{2:F3},{3:F5},{4},{5},{6},{7},{8},{9},{10},{11},{12},{13:F7},{14:F7},{15:F7},{16},{17},{18}",
                        Time.frameCount, (now - lastTick) * 1000.0 / Stopwatch.Frequency, lastScale,
                        GameClock.Instance.GetTimeAsDouble(), GC.CollectionCount(0), Application.isFocused ? 1 : 0,
                        ClusterManager.Instance.activeWorldId, Grid.WidthInCells, Grid.HeightInCells,
                        Components.LiveMinionIdentities.Count, Components.Brains.Count,
                        Components.Pickupables.Count, Components.BuildingCompletes.Count, lastDelta, lastMaximum,
                        lastFixed, subTicks, positive, zero));
                    if (now - lastFlush >= Stopwatch.Frequency)
                    {
                        Flush();
                        lastFlush = now;
                    }
                }
                lastTick = now;
                lastScale = Time.timeScale;
                lastDelta = Time.deltaTime;
                lastMaximum = Time.maximumDeltaTime;
                lastFixed = Time.fixedDeltaTime;
                subTicks = positive = zero = 0;
                active = true;
            }
            catch (Exception e) { Fail(e); }
        }

        private static void Flush()
        {
            frames?.Flush();
            if (methods == null) return;
            WriteTimers(timers.Values);
            WriteTimers(buckets.Values);
            WriteTimers(jobs.Values);
            WriteTimers(messages.Values);
            methods.Flush();
        }

        private static void WriteTimers(IEnumerable<Timer> values)
        {
            foreach (Timer timer in values)
            {
                if (timer.calls == 0) continue;
                methods.WriteLine(string.Format(invariant, "{0},{1},{2},{3:F4}",
                    Time.frameCount, timer.name, timer.calls, timer.ticks * 1000.0 / Stopwatch.Frequency));
                timer.calls = 0;
                timer.ticks = 0;
            }
        }

        private static void Fail(Exception error)
        {
            UnityEngine.Debug.LogWarning("[Lila.OniPerfProbe] Stopped: " + error.Message);
            Close();
        }

        private static void Close()
        {
            active = false;
            try { Flush(); } catch (IOException) { }
            try { frames?.Dispose(); } catch (IOException) { }
            try { methods?.Dispose(); } catch (IOException) { }
            frames = methods = null;
        }
    }
}
