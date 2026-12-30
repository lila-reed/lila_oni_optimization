using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using HarmonyLib;
using KMod;
using UnityEngine;

namespace Lila.OniOptimization
{
    public sealed class Optimization : UserMod2
    {
        private const string Tag = "[Lila.OniOptimization] ";
        private const uint SupportedBuild = 766861;

        // 不使用 PatchAll。先看已加载的补丁和运行版本，再逐项决定能否安装。
        public override void OnLoad(Harmony harmony) { }

        public override void OnAllModsLoaded(Harmony harmony, IReadOnlyList<KMod.Mod> mods)
        {
            try
            {
                // KleiVersion.ChangeList 是 const，直接引用会把编译时的值内联进 DLL。
                var build = typeof(KleiVersion).GetField("ChangeList")?.GetRawConstantValue();
                if (!Equals(build, SupportedBuild))
                {
                    Debug.LogWarning(Tag + "Unsupported build " + build + ". No patches applied.");
                    return;
                }
                // ONI normally initializes the active locale after loading mod DLLs.
                try { ModText.Register(mod, Localization.GetCurrentLanguageCode()); }
                catch (Exception e) { Warn("localization", e); }

                var disabled = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                string file = Path.Combine(path, "disabled.txt");
                if (File.Exists(file))
                    foreach (string line in File.ReadAllLines(file)) disabled.Add(line.Trim());

                Install(harmony, disabled, "idle", IdleRefresh.Install);
                Install(harmony, disabled, "textures", TextureUpload.Install);
                Install(harmony, disabled, "pacing", FramePacing.Install);
            }
            catch (Exception e) { Warn("initialization", e); }
        }

        private static void Install(Harmony harmony, HashSet<string> disabled, string feature,
            System.Action<PatchSet> install)
        {
            if (disabled.Contains(feature))
            {
                Debug.Log(Tag + feature + " disabled by configuration");
                return;
            }
            var patches = new PatchSet(harmony);
            try
            {
                install(patches);
                Debug.Log(Tag + feature + " enabled");
            }
            catch (Exception e)
            {
                patches.Revert();
                Warn(feature, e);
            }
        }

        internal static void Warn(string feature, Exception e)
        {
            Debug.LogWarning(Tag + feature + " disabled. " + e.GetType().Name + " " + e.Message);
        }
    }

    internal sealed class PatchSet
    {
        private readonly Harmony harmony;
        private readonly List<KeyValuePair<MethodInfo, MethodInfo>> applied =
            new List<KeyValuePair<MethodInfo, MethodInfo>>();

        internal PatchSet(Harmony harmony) { this.harmony = harmony; }

        internal static MethodInfo Require(Type type, string method, Type[] arguments = null)
        {
            MethodInfo original = AccessTools.DeclaredMethod(type, method, arguments);
            if (original == null || original.GetMethodBody() == null)
                throw new MissingMethodException(type.FullName, method);
            var info = Harmony.GetPatchInfo(original);
            if (info != null && info.Prefixes.Concat(info.Postfixes).Concat(info.Transpilers).Concat(info.Finalizers)
                .Any(p => p.PatchMethod.Module.Assembly != typeof(Optimization).Assembly))
                throw new InvalidOperationException(type.Name + "." + method + " patched by " + string.Join(", ", info.Owners));
            return original;
        }

        internal void Add(MethodInfo original, Type type, string patchName, HarmonyPatchType kind)
        {
            var patch = AccessTools.DeclaredMethod(type, patchName);
            if (patch == null) throw new MissingMethodException(type.FullName, patchName);
            var method = new HarmonyMethod(patch);
            applied.Add(new KeyValuePair<MethodInfo, MethodInfo>(original, patch));
            harmony.Patch(original,
                prefix: kind == HarmonyPatchType.Prefix ? method : null,
                postfix: kind == HarmonyPatchType.Postfix ? method : null,
                transpiler: kind == HarmonyPatchType.Transpiler ? method : null);
        }

        internal void Revert()
        {
            for (int i = applied.Count - 1; i >= 0; i--)
            {
                try { harmony.Unpatch(applied[i].Key, applied[i].Value); }
                catch (Exception e) { Optimization.Warn("unpatch " + applied[i].Key.Name, e); }
            }
        }
    }
}
