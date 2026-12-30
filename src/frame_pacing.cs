using System;
using HarmonyLib;
using UnityEngine;
using Stopwatch = System.Diagnostics.Stopwatch;

namespace Lila.OniOptimization
{
    internal static class FramePacing
    {
        private static readonly FrameBudget budget = new FrameBudget();
        private static float initial, current, scale, fixedStep;
        private static long published;
        private static int sampleFrame = -1;
        private static bool failed;

        internal static void Install(PatchSet patches)
        {
            var tick = PatchSet.Require(typeof(Game), "SimEveryTick", new[] { typeof(float) });
            PatchSet.Require(typeof(Game), "UnsafeSim200ms");
            PatchSet.Require(typeof(Game), "StepTheSim");
            var message = PatchSet.Require(typeof(Sim), nameof(Sim.HandleMessage));
            var cleanup = AccessTools.DeclaredMethod(typeof(Game), "OnCleanUp");
            patches.Add(tick, typeof(FramePacing), nameof(Frame), HarmonyPatchType.Prefix);
            patches.Add(message, typeof(FramePacing), nameof(Before), HarmonyPatchType.Prefix);
            patches.Add(message, typeof(FramePacing), nameof(After), HarmonyPatchType.Postfix);
            patches.Add(cleanup, typeof(FramePacing), nameof(Stop), HarmonyPatchType.Prefix);
            Application.focusChanged += FocusChanged;
            Application.quitting += Stop;
        }

        private static void FocusChanged(bool focused)
        {
            if (!focused) Stop();
        }

        private static void Frame(Game __instance, float __0, float ___simDt)
        {
            if (failed) return;
            try
            {
                sampleFrame = -1;
                if (current != 0 && (Time.maximumDeltaTime != current || Time.fixedDeltaTime != fixedStep))
                {
                    // 有别的系统接管时直接退让，不能写回一个过期的值。
                    Stop();
                    failed = true;
                    Debug.LogWarning("[Lila.OniOptimization] pacing disabled by external timing change");
                    return;
                }
                float speed = Time.timeScale;
                if (Grid.CellCount < IdleGate.MinimumCells || __0 <= 0 ||
                    (speed != 1f && speed != 2f && speed != 3f) ||
                    !Application.isFocused || __instance.IsLoading() || Game.IsQuitting() ||
                    GameUtil.IsCapturingTimeLapse() || Time.captureFramerate != 0 ||
                    __instance.SandboxModeActive || DebugHandler.InstantBuildMode ||
                    (DebugPaintElementScreen.Instance != null && DebugPaintElementScreen.Instance.gameObject.activeSelf))
                {
                    if (current != 0) Stop();
                    return;
                }
                if (scale != speed)
                {
                    Stop();
                    scale = speed;
                    initial = current = Time.maximumDeltaTime;
                    fixedStep = Time.fixedDeltaTime;
                }
                // 计入原版累积的子步余量。忽略只会触发零时间刷新的帧。
                if (___simDt + __0 >= 1f / 60f) sampleFrame = Time.frameCount;
            }
            catch (Exception e) { Fail(e); }
        }

        private static void Before(SimMessageHashes __0, out long __state)
        {
            __state = __0 == SimMessageHashes.PrepareGameData && sampleFrame != -1 &&
                sampleFrame == Time.frameCount ? Stopwatch.GetTimestamp() : 0;
        }

        private static void After(long __state, IntPtr __result)
        {
            if (__state == 0 || __result == IntPtr.Zero) return;
            long now = Stopwatch.GetTimestamp();
            long prior = published;
            published = now;
            sampleFrame = -1;
            if (prior == 0) return;
            try
            {
                budget.Observe((double)(now - prior) / Stopwatch.Frequency,
                    (double)(now - __state) / Stopwatch.Frequency, scale, fixedStep);
                float next = budget.Limit(initial, fixedStep);
                if (next != current && Time.maximumDeltaTime == current)
                {
                    Time.maximumDeltaTime = next;
                    current = Time.maximumDeltaTime;
                }
            }
            catch (Exception e) { Fail(e); }
        }

        private static void Stop()
        {
            if (current != 0 && current != initial && Time.maximumDeltaTime == current)
                Time.maximumDeltaTime = initial;
            current = scale = 0;
            published = 0;
            sampleFrame = -1;
            budget.Reset();
        }

        private static void Fail(Exception error)
        {
            failed = true;
            Stop();
            Optimization.Warn("pacing", error);
        }
    }
}
