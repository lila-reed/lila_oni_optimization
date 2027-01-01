using System;
using System.Buffers.Binary;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Reflection.Emit;
using System.Reflection.Metadata;
using System.Reflection.Metadata.Ecma335;
using System.Reflection.PortableExecutable;
using HarmonyLib;
using Lila.OniOptimization;
using UnityEngine;

internal static class Checks
{
    private static void Check(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }

    private static void Idle()
    {
        var gate = new IdleGate(1000);
        for (int f = 0; f < 3; ++f) Check(!gate.CanSkip(1, 1, f, f * 10), "initial publication");
        Check(gate.CanSkip(1, 1, 3, 219), "steady pause");
        Check(!gate.CanSkip(1, 1, 4, 220), "heartbeat");
        Check(gate.CanSkip(1, 1, 5, 230), "post-heartbeat");
        gate.Invalidate();
        for (int f = 6; f <= 8; ++f) Check(!gate.CanSkip(1, 1, f, 230 + f), "message drain");
        Check(gate.CanSkip(1, 1, 9, 242), "message cleared");
        Check(!gate.CanSkip(1, 2, 10, 245), "changed world");
        Check(!gate.CanSkip(1, 2, 11, 247) && !gate.CanSkip(1, 2, 12, 250), "settle after change");
        Check(!gate.CanSkip(2, 2, 13, 254), "new session");
        gate.CanSkip(2, 2, 14, 255);
        gate.CanSkip(2, 2, 15, 256);
        Check(!gate.CanSkip(2, 2, 17, 260), "missed frame");
        gate.CanSkip(2, 2, 18, 261);
        gate.CanSkip(2, 2, 19, 262);
        Check(!gate.CanSkip(2, 2, 20, 260), "clock moved backwards");
        gate.CanSkip(2, 2, 21, 264);
        gate.CanSkip(2, 2, 22, 265);
        gate.Reset();
        Check(!gate.CanSkip(2, 2, 23, 266), "resume, input or editing");
    }

    private static void Pacing()
    {
        var budget = new FrameBudget();
        const float initial = 0.33333334f, fixedStep = 0.02f;
        for (int i = 0; i < 50; ++i) budget.Observe(0.067, 0.001, 3f, fixedStep);
        Check(budget.Limit(initial, fixedStep) == initial, "fast simulation unchanged");
        for (int i = 0; i < 2; ++i) budget.Observe(0.23, 0.18, 3f, fixedStep);
        Check(budget.Divisions == 1, "ignore isolated stalls");
        for (int i = 0; i < 50; ++i) budget.Observe(0.23, 0.08, 3f, fixedStep);
        Check(budget.Divisions == 10 && budget.Limit(initial, fixedStep) == fixedStep, "respect physics minimum");
        for (int i = 0; i < 30; ++i) budget.Observe(0.19, 0.001, 3f, fixedStep);
        Check(budget.Limit(initial, fixedStep) == initial, "restore after recovery");
        budget.Observe(5.0, 2.0, 3f, fixedStep);
        Check(budget.Divisions == 1, "ignore loading");
        for (int i = 0; i < 30; ++i) budget.Observe(0.17, 0.07, 1f, fixedStep);
        Check(budget.Divisions == 1, "no limiting at requested speed");
        for (int i = 0; i < 40; ++i) budget.Observe(0.22, 0.15, 3f, 0.03f);
        Check(budget.Limit(initial, 0.03f) == 0.03f, "U60 physics floor");
        for (int i = 0; i < 2; ++i) budget.Observe(0.28, 0.018, 3f, 0.03f);
        Check(budget.Divisions == 6, "leave more time for expensive rendering");
        for (int i = 0; i < 20; ++i) budget.Observe(0.27, 0.037, 3f, 0.03f);
        Check(budget.Divisions == 6, "dead band avoids oscillation");
        Check(budget.Limit(0.031f, 0.03f) == 0.031f, "never raise the existing limit");
        budget.Reset();
        Check(budget.Limit(initial, 0.03f) == initial, "restore on focus or world change");
    }

    private static unsafe void Events()
    {
        var data = new Sim.GameDataUpdate();
        Check(IdleRefresh.HasEvents(&data), "unprocessed frame");
        data.numFramesProcessed = 1;
        Check(!IdleRefresh.HasEvents(&data), "clean publication");
        // These five tables are published by address, even while nothing is happening.
        var tables = new HashSet<string> { "numBuildingTemperatures", "numEmittedMassEntries",
            "numElementChunkInfos", "numDiseaseEmittedInfos", "numDiseaseConsumedInfos" };
        foreach (var field in typeof(Sim.GameDataUpdate).GetFields(BindingFlags.Instance | BindingFlags.Public))
        {
            if (!field.Name.StartsWith("num", StringComparison.Ordinal)) continue;
            object update = data;
            field.SetValue(update, 2);
            var pending = (Sim.GameDataUpdate)update;
            Check(IdleRefresh.HasEvents(&pending) == !tables.Contains(field.Name), "publication " + field.Name);
        }
    }

    private static void Uploads()
    {
        var publication = new TextureUpload.Publication();
        var address = new IntPtr(1);
        Check(!publication.Current(0, 0, address, 32), "never skip the first upload");
        publication.Begin(address, 32);
        Check(!publication.Current(0, 0, address, 32), "incomplete upload");
        publication.Commit(1, 2);
        Check(publication.Current(1, 2, address, 32), "unchanged publication");
        Check(!publication.Current(2, 2, address, 32), "reused native buffer");
        Check(!publication.Current(1, 3, address, 32), "Unity texture modified");
        Check(!publication.Current(1, 2, address, 33), "size changed");
        Check(!publication.Current(1, 2, new IntPtr(2), 32), "new buffer");
        Check(!publication.Current(1, 2, IntPtr.Zero, 32), "null buffer");
        var original = PatchSet.Require(typeof(PropertyTextures), "UpdateProperty");
        var game = PatchProcessor.GetOriginalInstructions(original, out var generator);
        var patched = TextureUpload.ReplaceUploads(game, generator).ToList();
        int Calls(string method) => patched.Count(i => i.Calls(AccessTools.Method(typeof(TextureUpload), method)));
        Check(Calls("Load") == 5 && Calls("Apply") == 1, "unexpected texture IL");
        try
        {
            TextureUpload.ReplaceUploads(new[] { new CodeInstruction(OpCodes.Ret) }, generator).ToList();
            throw new Exception("unexpected IL must be rejected");
        }
        catch (InvalidOperationException) { }
        // StepTheSim 局部变量引用了音频库。只读同一程序集内 stsfld 的操作码和字段令牌，
        // 不必在离线工作区加载 FMOD 及其他游戏运行依赖。
        using var stream = File.OpenRead(typeof(Game).Assembly.Location);
        using var image = new PEReader(stream);
        var metadata = image.GetMetadataReader();
        var publishers = new HashSet<int>
        {
            AccessTools.DeclaredMethod(typeof(Sim), nameof(Sim.Start)).MetadataToken,
            AccessTools.DeclaredMethod(typeof(Game), "StepTheSim").MetadataToken,
            AccessTools.DeclaredMethod(typeof(PropertyTextures), "DestroyInstance").MetadataToken
        };
        // 卸载会清空指针。新增写入点也需要复核，否则即使原方法没变仍可能复用过期数据。
        var stores = new Dictionary<string, (byte[] signature, HashSet<int> methods)>();
        foreach (var field in new[] { "externalFlowTex", "externalLiquidTex", "externalLiquidDataTex",
            "externalMaterialDataTex", "externalExposedToSunlight" })
        {
            var signature = new byte[5];
            signature[0] = (byte)OpCodes.Stsfld.Value;
            BinaryPrimitives.WriteInt32LittleEndian(signature.AsSpan(1),
                AccessTools.Field(typeof(PropertyTextures), field).MetadataToken);
            stores.Add(field, (signature, new HashSet<int>()));
        }
        foreach (var handle in metadata.MethodDefinitions)
        {
            int offset = metadata.GetMethodDefinition(handle).RelativeVirtualAddress;
            if (offset == 0) continue;
            var il = image.GetMethodBody(offset).GetILContent().AsSpan();
            foreach (var item in stores.Values)
                if (il.IndexOf(item.signature) >= 0) item.methods.Add(MetadataTokens.GetToken(handle));
        }
        foreach (var item in stores)
            Check(item.Value.methods.SetEquals(publishers), "review texture writers " + item.Key);
    }

    private static void CheckFields(MethodInfo original, MethodInfo prefix)
    {
        foreach (var param in prefix.GetParameters().Where(p => p.Name.StartsWith("___", StringComparison.Ordinal)))
        {
            var field = AccessTools.Field(original.DeclaringType, param.Name.Substring(3));
            Check(field?.FieldType == param.ParameterType, "mismatched field " + param.Name);
        }
    }

    private static void SimulationContract()
    {
        var tick = PatchSet.Require(typeof(Game), "SimEveryTick", new[] { typeof(float) });
        var idle = PatchSet.Require(typeof(Game), "UnsafeSim200ms", new[] { typeof(float) });
        CheckFields(idle, AccessTools.Method(typeof(IdleRefresh), "Refresh"));
        CheckFields(tick, AccessTools.Method(typeof(FramePacing), "Frame"));
        var original = PatchProcessor.GetOriginalInstructions(tick, out _);
        var steps = new List<float>();
        for (int i = 1; i < original.Count; ++i)
            if (original[i].Calls(idle) && original[i - 1].opcode == OpCodes.Ldc_R4)
                steps.Add((float)original[i - 1].operand);
        Check(steps.SequenceEqual(new[] { FrameBudget.Step, 0f }), "unexpected positive or paused steps");
        var publish = AccessTools.DeclaredMethod(typeof(Game), "StepTheSim");
        var nav = AccessTools.Method(typeof(Pathfinding), nameof(Pathfinding.UpdateNavGrids));
        var path = PatchProcessor.GetOriginalInstructions(idle, out _);
        Check(path.Count(i => i.Calls(publish)) == 1 && path.Count(i => i.Calls(nav)) == 1,
            "review original publication and navigation effects");
    }

    public static int Main()
    {
        try
        {
            Idle();
            Pacing();
            Events();
            Uploads();
            SimulationContract();
            Console.WriteLine("Optimization checks passed");
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error);
            return 1;
        }
    }
}
