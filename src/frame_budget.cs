using System;

namespace Lila.OniOptimization
{
    // 一轮原生模拟推进 200 ms。仅当上一轮明显阻塞主线程时，
    // 才尝试把这段游戏时间分摊到更多 Unity 帧，并预留少量等待避免拖慢模拟。
    internal sealed class FrameBudget
    {
        internal const float Step = 0.2f;
        internal int Divisions { get; private set; } = 1;
        private int strong;
        private int weak;

        internal void Reset()
        {
            Divisions = 1;
            strong = weak = 0;
        }

        internal void Observe(double period, double waited, float scale, float fixedStep)
        {
            if (period <= 0 || waited < 0 || waited > period || period > 0.75 ||
                scale <= 0 || fixedStep <= 0)
            {
                Reset();
                return;
            }
            int maximum = Math.Min(12, (int)Math.Ceiling(Step / fixedStep - 0.0001f));
            if (maximum < 2) { Reset(); return; }
            if (Divisions == 1)
            {
                if (waited < 0.045 || period < Step / scale * 1.02) strong = 0;
                else if (++strong >= 3)
                {
                    Divisions = Math.Min(4, maximum);
                    strong = 0;
                }
                return;
            }
            // 后期基地每多画一帧也会执行动画和任务搜索。保留一部分等待余量，
            // 以免主线程在下一批模拟数据就绪后还在做上一轮的渲染工作。
            if (waited >= Math.Max(0.040, period * 0.20))
            {
                weak = 0;
                if (++strong >= 3)
                {
                    Divisions = Math.Min(Divisions + (waited >= 0.100 ? 2 : 1), maximum);
                    strong = 0;
                }
            }
            else if (waited < Math.Max(0.016, period * 0.10))
            {
                strong = 0;
                if (++weak >= 2)
                {
                    Divisions--;
                    weak = 0;
                }
            }
            else strong = weak = 0;
        }

        internal float Limit(float initial, float fixedStep)
        {
            return Divisions == 1 ? initial : Math.Min(initial, Math.Max(fixedStep, Step / Divisions));
        }
    }
}
