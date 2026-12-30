using System;
using System.Collections.Generic;
using System.Reflection;
using HarmonyLib;
using UnityEngine;
using Stopwatch = System.Diagnostics.Stopwatch;

namespace Lila.OniOptimization
{
    // 只合并连续、已稳定的暂停刷新。任何正时间步均由游戏原方法完整处理。
    internal static class IdleRefresh
    {
        private static readonly IdleGate gate = new IdleGate(Stopwatch.Frequency);
        private static volatile bool watching;
        private static bool failed;

        internal static void Install(PatchSet patches)
        {
            var sim = PatchSet.Require(typeof(Game), "UnsafeSim200ms", new[] { typeof(float) });
            var prepare = PatchSet.Require(typeof(Sim), nameof(Sim.HandleMessage));
            PatchSet.Require(typeof(Game), "StepTheSim");
            PatchSet.Require(typeof(SimMessages), nameof(SimMessages.NewGameFrame));
            PatchSet.Require(typeof(GeothermalVent), nameof(GeothermalVent.ProcessEmittedMass));
            PatchSet.Require(typeof(World), nameof(World.UpdateCellInfo));
            // SimMessages 直接调用多个原生入口，不能只观察 Sim.HandleMessage。
            // 仅给无返回值的方法挂无参通知，不读写消息参数、不取消调用、不碰原生函数。
            foreach (var method in typeof(SimMessages).GetMethods(BindingFlags.Public | BindingFlags.Static))
            {
                if (method.ReturnType != typeof(void) || method.Name == nameof(SimMessages.NewGameFrame) ||
                    method.Name == nameof(SimMessages.SetDebugProperties)) continue;
                patches.Add(method, typeof(IdleRefresh), nameof(OnMessage), HarmonyPatchType.Prefix);
            }
            patches.Add(prepare, typeof(IdleRefresh), nameof(OnPublished), HarmonyPatchType.Postfix);
            patches.Add(sim, typeof(IdleRefresh), nameof(Refresh), HarmonyPatchType.Prefix);
        }

        private static void OnMessage()
        {
            if (watching) gate.Invalidate();
        }

        // 只在游戏取到结果的当下查看通知计数，不保存指针。常驻的温度和物质表并非待办事件。
        private static unsafe void OnPublished(SimMessageHashes __0, IntPtr __result)
        {
            if (!watching) return;
            if (__0 != SimMessageHashes.PrepareGameData || __result == IntPtr.Zero ||
                HasEvents((Sim.GameDataUpdate*)__result)) gate.Invalidate();
        }

        internal static unsafe bool HasEvents(Sim.GameDataUpdate* data)
        {
            return data->numFramesProcessed != 1 || data->numSolidInfo != 0 ||
                data->numLiquidChangeInfo != 0 || data->numSolidSubstanceChangeInfo != 0 ||
                data->numSubstanceChangeInfo != 0 || data->numCallbackInfo != 0 ||
                data->numSpawnFallingLiquidInfo != 0 || data->numDigInfo != 0 || data->numSpawnOreInfo != 0 ||
                data->numSpawnFXInfo != 0 || data->numUnstableCellInfo != 0 || data->numWorldDamageInfo != 0 ||
                data->numRemovedMassEntries != 0 || data->numMassConsumedCallbacks != 0 || data->numMassEmittedCallbacks != 0 ||
                data->numDiseaseConsumptionCallbacks != 0 || data->numComponentStateChangedMessages != 0 ||
                data->numElementChunkMeltedInfos != 0 || data->numBuildingOverheatInfos != 0 ||
                data->numBuildingNoLongerOverheatedInfos != 0 || data->numBuildingMeltedInfos != 0 ||
                data->numCellMeltedInfos != 0 || data->numBackwallElementChangedInfos != 0 ||
                data->numBackwallShouldTransitionInfos != 0 || data->numRadiationConsumedCallbacks != 0;
        }

        private static bool SameRegions(List<Game.SimActiveRegion> previous, List<WorldContainer> worlds)
        {
            int index = 0;
            foreach (var world in worlds)
            {
                if (!world.IsDiscovered) continue;
                if (index == previous.Count) return false;
                var prior = previous[index++];
                var origin = world.WorldOffset;
                var end = origin + world.WorldSize;
                if (prior.region.first.x != origin.x || prior.region.first.y != origin.y ||
                    prior.region.second.x != end.x || prior.region.second.y != end.y ||
                    prior.currentSunlightIntensity != world.currentSunlightIntensity ||
                    prior.currentCosmicRadiationIntensity != world.currentCosmicIntensity) return false;
            }
            return index != 0 && index == previous.Count;
        }

        private static bool Refresh(Game __instance, float __0, bool ___IsPaused,
            List<Game.SimActiveRegion> ___simActiveRegions, List<Klei.SolidInfo> ___gameSolidInfo,
            List<Klei.SolidInfo> ___solidInfo, List<Klei.CallbackInfo> ___callbackInfo)
        {
            if (failed) return true;
            try
            {
                var cluster = ClusterManager.Instance;
                if (__0 != 0f || !___IsPaused || Time.timeScale != 0f || Grid.CellCount < IdleGate.MinimumCells ||
                    SpeedControlScreen.Instance == null || !SpeedControlScreen.Instance.IsPaused ||
                    __instance.IsLoading() || Game.IsQuitting() || __instance.SandboxModeActive ||
                    DebugHandler.InstantBuildMode || GameUtil.IsCapturingTimeLapse() ||
                    (DebugPaintElementScreen.Instance != null && DebugPaintElementScreen.Instance.gameObject.activeSelf) ||
                    // 相机平移使用右键或中键。拖动镜头时仍观察实际模拟消息。
                    Input.GetMouseButton(0) || (Input.anyKeyDown && !Input.GetMouseButtonDown(1) && !Input.GetMouseButtonDown(2)) ||
                    cluster == null || ___gameSolidInfo.Count != 0 || ___solidInfo.Count != 0 ||
                    ___callbackInfo.Count != 0 || __instance.callbackManagerManuallyReleasedHandles.Count != 0 ||
                    !SameRegions(___simActiveRegions, cluster.WorldContainers))
                {
                    watching = false;
                    gate.Reset();
                    return true;
                }
                watching = true;
                if (!gate.CanSkip(__instance.GetInstanceID(), cluster.activeWorldId, Time.frameCount,
                    Stopwatch.GetTimestamp())) return true;
            }
            catch (Exception e)
            {
                watching = false;
                failed = true;
                Optimization.Warn("idle", e);
                return true;
            }
            // 导航脏格也能来自托管层，保持逐帧处理，不能和整图往返一起跳过。
            Pathfinding.Instance.UpdateNavGrids();
            return false;
        }
    }
}
