using System;
using System.Collections.Generic;
using System.Reflection;
using System.Reflection.Emit;
using System.Runtime.CompilerServices;
using HarmonyLib;
using UnityEngine;

namespace Lila.OniOptimization
{
    internal static class TextureUpload
    {
        internal sealed class Publication
        {
            private long stamp = -1;
            private uint version;
            private IntPtr address;
            private int length;

            internal bool Current(long generation, uint updateCount, IntPtr source, int bytes)
            {
                return generation == stamp && updateCount == version && bytes > 0 && length == bytes &&
                    source != IntPtr.Zero && address == source;
            }

            internal void Begin(IntPtr source, int bytes)
            {
                stamp = -1;
                address = source;
                length = bytes;
            }

            internal void Commit(long generation, uint updateCount)
            {
                version = updateCount;
                stamp = generation;
            }
        }

        private static readonly ConditionalWeakTable<Texture2D, Publication> published =
            new ConditionalWeakTable<Texture2D, Publication>();
        private static bool failed;
        private static long generation;

        internal static void Install(PatchSet patches)
        {
            var update = PatchSet.Require(typeof(PropertyTextures), "UpdateProperty");
            PatchSet.Require(typeof(PropertyTextures), "LateUpdate");
            var step = PatchSet.Require(typeof(Game), "StepTheSim");
            var start = PatchSet.Require(typeof(Sim), nameof(Sim.Start));
            patches.Add(start, typeof(TextureUpload), nameof(Publish), HarmonyPatchType.Prefix);
            patches.Add(step, typeof(TextureUpload), nameof(Publish), HarmonyPatchType.Prefix);
            patches.Add(update, typeof(TextureUpload), nameof(ReplaceUploads), HarmonyPatchType.Transpiler);
        }

        // U60 只有 Sim.Start 与 Game.StepTheSim 会发布这五个缓冲区。
        // 每次发布都强制重新上传，即使地址没换，也不遍历整张地图做比较。
        private static void Publish() { unchecked { generation++; } }

        // 仅改这一处五个外部纹理分支。保留原来的选择、坐标、内部纹理、插值和着色器调用。
        internal static IEnumerable<CodeInstruction> ReplaceUploads(IEnumerable<CodeInstruction> instructions,
            ILGenerator generator)
        {
            var load = AccessTools.Method(typeof(Texture2D), nameof(Texture2D.LoadRawTextureData),
                new[] { typeof(IntPtr), typeof(int) });
            var apply = AccessTools.Method(typeof(Texture2D), nameof(Texture2D.Apply), Type.EmptyTypes);
            var code = new List<CodeInstruction>(instructions);
            if (code.FindAll(i => i.Calls(load)).Count != 5 || code.FindAll(i => i.Calls(apply)).Count != 1 ||
                code.FindIndex(i => i.Calls(apply)) < code.FindLastIndex(i => i.Calls(load)))
                throw new InvalidOperationException("Unexpected external texture upload sequence");
            var read = AccessTools.Method(typeof(TextureUpload), nameof(Load));
            var commit = AccessTools.Method(typeof(TextureUpload), nameof(Apply));
            var unchanged = generator.DeclareLocal(typeof(Texture2D));
            yield return new CodeInstruction(OpCodes.Ldnull);
            yield return new CodeInstruction(OpCodes.Stloc, unchanged);
            foreach (var instruction in code)
            {
                if (instruction.Calls(load))
                {
                    instruction.opcode = OpCodes.Call;
                    instruction.operand = read;
                    yield return instruction;
                    yield return new CodeInstruction(OpCodes.Stloc, unchanged);
                }
                else if (instruction.Calls(apply))
                {
                    yield return new CodeInstruction(OpCodes.Ldloc, unchanged).MoveLabelsFrom(instruction);
                    instruction.opcode = OpCodes.Call;
                    instruction.operand = commit;
                    yield return instruction;
                }
                else yield return instruction;
            }
        }

        // 地址仅作为额外的失效条件。插件自身不解引用、不修改原生纹理内存。
        private static Texture2D Load(Texture2D texture, IntPtr source, int bytes)
        {
            if (!failed && source != IntPtr.Zero && bytes > 0)
            {
                try
                {
                    var last = published.GetValue(texture, _ => new Publication());
                    if (last.Current(generation, texture.updateCount, source, bytes) && texture.isReadable &&
                        !GameUtil.IsCapturingTimeLapse()) return texture;
                    last.Begin(source, bytes);
                }
                catch (Exception e)
                {
                    failed = true;
                    Optimization.Warn("textures", e);
                }
            }
            texture.LoadRawTextureData(source, bytes);
            return null;
        }

        private static void Apply(Texture2D texture, Texture2D unchanged)
        {
            if (!ReferenceEquals(unchanged, null) && ReferenceEquals(unchanged, texture)) return;
            texture.Apply();
            if (failed) return;
            try
            {
                if (published.TryGetValue(texture, out var last)) last.Commit(generation, texture.updateCount);
            }
            catch (Exception e)
            {
                failed = true;
                Optimization.Warn("textures", e);
            }
        }
    }
}
